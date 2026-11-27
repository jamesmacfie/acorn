// The single authenticated WebSocket hub (docs/api-reference/websocket.md § WebSocket). It lives in the
// utility service beside the PTY engine: terminal.ts registers the stream handlers and notify.ts
// broadcasts pings through it. Attached to the @hono/node-server http.Server's 'upgrade' event so it
// shares the loopback listener and its Host guard.
import { authenticateInternalToken, type InternalClaims } from '../auth/internalTokens'
import type { ActiveCredentials } from '../auth/activeCredentials'
import { isLoopbackPeer } from './loopbackPeer'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
// Type-only. The `ws` package is loaded on the first upgrade (attachWsHub), never at module load, so a
// loaded-plugin bundle that reaches wsBroadcast/onWsBroadcast through notify.ts does not inline it. The
// plugin builder inlines every non-builtin (apps/node/scripts/build-plugin.mjs), and ws is CommonJS, so
// inlining it makes the bundler emit `createRequire` from `node:module`, which the plugin sandbox
// forbids (server/plugins/nodePluginWorker.ts), taking the whole plugin down with it.
import type { WebSocketServer } from 'ws'
import type { DeviceService } from '../auth/deviceTokens'
import {
  MAX_NODE_WS_MESSAGE_BYTES,
  encodeIdFrame,
  WS_PATH,
  WS_VIEWERS_HEADER,
  type WsClientFrame,
  type WsServerFrame,
  type WsServerWireFrame,
} from '@acorn/protocol/ws.ts'
import { WsViewers, type EventViewer } from './wsViewers'
import { createWsViewerDispatch, isTaskConfinedWs } from './wsViewerDispatch'
import { parsePluginChannel } from '@acorn/protocol/plugin/state.ts'
import { emitEvent, measure } from '../telemetry/collector'
import { watchHostPressure } from '../telemetry/hostPressure'
import { createLogger } from '../telemetry/logger'

const log = createLogger('ws')

// Owners may implement a void hook with an async function. Observe both synchronous throws and
// returned rejections; cleanup invokes each owner independently so a failure cannot strand peers.
function invokeOwner(action: () => unknown, failed: () => void = () => {}): void {
  const reject = (): void => {
    failed()
    log.warn('WebSocket owner handler failed.')
  }
  try {
    void Promise.resolve(action()).catch(reject)
  } catch {
    reject()
  }
}

// A sink is one connection's outlet for stream frames. The owner defines the rest of each payload.
type StreamMsg =
  | { type: 'output'; data: string }
  | { type: 'ready'; session: unknown; replayed: boolean }
  | { type: 'exit'; exitCode: number | null; signal: string | null }
  | { type: 'error'; code: string; message: string }

// terminal.ts adds and removes it
// from a session's subscriber set on attach/detach and calls it to push output.
export type StreamSink = (msg: StreamMsg) => void

// The engine handlers the hub routes client frames to (registered by terminal.ts). attach registers
// the sink synchronously; the terminal engine owns canonical-snapshot-before-live ordering. `size` is
// the viewer's cols and rows when its attach frame carried them, so the engine can size the stream
// before it takes the snapshot instead of the client posting a resize first and waiting for it.
export type StreamHandlers = {
  input(id: string, data: string): void
  attach(id: string, sink: StreamSink, size?: { cols: number; rows: number }): void
  detach(id: string, sink: StreamSink): void
  // Which task a stream belongs to, or null/undefined when the id is unknown. Required for the
  // task-scope check in onConnect: a task-scoped internal credential may only drive its own task's
  // streams, and only the engine that owns the sessions can answer that question.
  streamTaskId(id: string): string | null | undefined
  // Stop and start the thing producing this stream's bytes. The hub calls this when a socket buffers
  // past its mark, so a build spewing output slows down instead of having its frames thrown away
  // (docs/terminal/activity.md § Backpressure). Optional because not every stream has a producer that can be
  // paused; a stream owner that offers none is shed instead, and told so.
  flowControl?(id: string, paused: boolean): void
}

let handlers: StreamHandlers | null = null
export const setStreamHandlers = (h: StreamHandlers | null): void => void (handlers = h)

// Generic channel handlers: a plugin claims a channel prefix (the token before the first ':', e.g.
// 'docker') and receives every client frame on it plus a disconnect signal per connection. `conn` is
// an opaque per-connection identity token. Key subscription maps by it, never look inside.
export type WsChannelHandler = {
  onFrame(frame: WsClientFrame, send: (frame: WsServerFrame) => void, conn: object): void
  onDisconnect(conn: object): void
}

const channelHandlers = new Map<string, WsChannelHandler>()

export function registerWsChannelHandler(prefix: string, handler: WsChannelHandler | null): void {
  if (handler) channelHandlers.set(prefix, handler)
  else channelHandlers.delete(prefix)
}

// What the hub needs of a socket: a `ws` WebSocket, or a phone's channel standing in for one
// (./channel.ts). The hub counts what it has written but not yet flushed, which is why `bufferedAmount`
// is here.
export type HubSocket = {
  readonly OPEN: number
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: string | Uint8Array, options?: { binary?: boolean }, callback?: (error?: Error) => void): void
  send(data: string | Uint8Array, callback?: (error?: Error) => void): void
  ping(): void
  terminate(): void
  close(): void
  on(event: 'message', listener: (raw: { toString(): string }) => void): unknown
  on(event: 'pong' | 'close' | 'error', listener: () => void): unknown
}

// `deviceId` is null for an internal-token socket, the one credential kind with no device row to
// revoke. `seq` is this connection's own counter (docs/api-reference/websocket.md § Events), so a
// reconnect legitimately restarts at 1 and the client compares only within one socket's lifetime.
type Conn = {
  ws: HubSocket
  viewers: WsViewers
  multiplexed: boolean
  deviceId: string | null
  seq: number
  // The claims of an internal credential, when this socket authenticated with one. Retained rather
  // than discarded at the door: this is what onConnect and mayDriveStream need to enforce task scope
  // (docs/security/transport-and-auth.md § Transport and auth).
  internal?: InternalClaims
  phoneWithoutShell?: true
  missedPongs: number
  // Streams this connection has asked the engine to pause, and whether it has already told the client
  // that non-stream frames are being shed. Both are cleared when the socket drains or closes.
  held: Set<string>
  shedding: boolean
  drainTimer: ReturnType<typeof setInterval> | null
  // Where this socket's buffer is considered too far behind. Per connection rather than a module
  // constant only so a test can drive the behaviour with a real socket instead of four megabytes of
  // real traffic (see `maxBufferedBytes` on WsAuthDeps).
  mark: number
}
const conns = new Set<Conn>()
const hubDisposers = new WeakMap<Server, () => void>()

// Two unanswered pings, not one: a single miss on a congested link is not evidence, and the cost of
// being wrong is tearing down a working socket and every stream attached to it. The ping rides the
// existing revocation sweep rather than a second timer, so there is one cadence and one thing to
// unref.
const MISSED_PONGS_BEFORE_DEAD = 2

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024
// Where a paused producer is let go again: half the mark rather than the mark itself, so a socket
// hovering at the line does not pause and resume once per frame.
const resumeBelow = (mark: number) => mark / 2
// `ws` has no drain event, so the mark is polled. 50 ms is a frame or three of terminal output at the
// engine's 16 ms coalescing tick, which is short enough that a resumed build does not stutter.
const DRAIN_POLL_MS = 50

// How many connections are holding each stream paused. A session attached to two clients is paused
// while either of them is behind, and resumed only when both have caught up: `pause()` is a property
// of the producer, not of one socket.
const holds = new Map<string, number>()

function holdStream(conn: Conn, id: string): void {
  if (conn.held.has(id)) return
  conn.held.add(id)
  const next = (holds.get(id) ?? 0) + 1
  holds.set(id, next)
  if (next === 1) invokeOwner(() => handlers?.flowControl?.(id, true))
}

function releaseStream(conn: Conn, id: string): void {
  if (!conn.held.delete(id)) return
  const next = (holds.get(id) ?? 1) - 1
  if (next <= 0) {
    holds.delete(id)
    invokeOwner(() => handlers?.flowControl?.(id, false))
  } else {
    holds.set(id, next)
  }
}

function releaseAll(conn: Conn): void {
  for (const id of [...conn.held]) releaseStream(conn, id)
  conn.shedding = false
  if (conn.drainTimer) clearInterval(conn.drainTimer)
  conn.drainTimer = null
}

function watchDrain(conn: Conn): void {
  if (conn.drainTimer) return
  conn.drainTimer = setInterval(() => {
    if (conn.ws.readyState !== conn.ws.OPEN || conn.ws.bufferedAmount <= resumeBelow(conn.mark)) releaseAll(conn)
  }, DRAIN_POLL_MS)
  conn.drainTimer.unref?.()
}

// One frame out, and the whole of this node's backpressure policy.
//
// A stream frame over the mark is still sent, and its producer is paused until the socket drains.
// Nothing is dropped, so nothing is lost. A frame with no producer to pause, such as an invalidation
// ping, is shed, and a `ws:shed` marker takes its sequence number so the client is told it missed
// something and the broker sees no gap. A gap would make the broker read loss and close the socket
// (the custody package's nodeBroker), and the reconnect would add load at the moment the node is
// busiest. Later sheds in the same congested window consume no sequence number at all, because one
// "you are behind" is the whole message.
//
// Serialising and writing one frame is timed as a histogram per channel. At sixty frames a second
// across every attached socket this is a metric and could never be a span
// (docs/telemetry/model.md § Hot seams are metrics).
//
// The channel is `<owner>:<verb>`, so the prefix is the label and a plugin's own channel names the
// plugin as owner. Terminal output is not counted here: it takes the binary path below, which
// exists precisely so those bytes are never serialised.
const channelPrefix = (channel: string): string => channel.split(':', 1)[0]
const frameOwner = (channel: string): string => parsePluginChannel(channel)?.pluginId ?? 'core'

function sendFrame(conn: Conn, frame: WsServerFrame, viewerId?: string | null): void {
  try {
    if (conn.ws.readyState !== conn.ws.OPEN) {
      // Nobody will read this socket's sequence again. Kept incrementing so the counter still describes
      // what was offered to a connection that is on its way out.
      conn.seq += 1
      return
    }
    // Admission is a response to this viewer's request, so invalidation shedding cannot replace it.
    if (conn.ws.bufferedAmount > conn.mark && frame.channel !== 'ws:viewer-error') {
      const { id } = frame as { id?: unknown }
      const streamId = frame.channel === 'term:out' && typeof id === 'string' ? id : null
      if (streamId) {
        holdStream(conn, streamId)
        watchDrain(conn)
        // and fall through: the frame goes out. Dropping bytes out of the middle of a terminal stream
        // corrupts the screen, and there is no cursor to replay from.
      } else {
        watchDrain(conn)
        if (conn.shedding) return
        conn.shedding = true
        conn.seq += 1
        // One event per congested window, not per shed frame, because the socket falls silent after
        // this until it drains and one "you are behind" is the whole message.
        emitEvent(frameOwner(frame.channel), 'ws.shed', { seam: 'ws.frame', channel: channelPrefix(frame.channel) })
        conn.ws.send(JSON.stringify({ channel: 'ws:shed', seq: conn.seq } satisfies WsServerWireFrame), (error) => {
          if (error) conn.ws.terminate()
        })
        return
      }
    }
    conn.seq += 1
    const seq = conn.seq
    const routed = viewerId ? { channel: 'ws:viewer', viewerId, frame } : frame
    measure(
      frameOwner(frame.channel),
      'ws.frame',
      () =>
        conn.ws.send(JSON.stringify({ ...routed, seq } satisfies WsServerWireFrame), (error) => {
          if (error) conn.ws.terminate()
        }),
      {
        channel: channelPrefix(frame.channel),
      },
    )
  } catch {
    conn.ws.terminate()
  }
}

// Terminal output, as one binary frame instead of an escaped JSON string.
//
// The bytes were bytes when the pseudo-terminal produced them, so JSON would re-escape them once per
// attached socket and again on the helper hop, at 60 frames a second while a build talks. The frame is
// the session id and then the payload (@acorn/protocol/ws.ts § The one binary frame); the desktop
// broker forwards it without looking inside, and the renderer's bridge tags it with the node id.
//
// Everything the JSON path does is still done here: the same backpressure decision, and the same
// refusal to drop bytes out of the middle of a stream. What it does not do is take a sequence number,
// because output has never been part of the invalidation channel's gap detection.
const encoder = new TextEncoder()
// One encode per broadcast rather than one per socket: the engine hands the same ServerMsg to every
// sink attached to a session, so the frame is built by whichever sink asks first. Weak, so a message
// nobody holds any more takes its frame with it.
const encodedOutput = new WeakMap<StreamMsg, Uint8Array | null>()

function outputFrame(id: string, msg: Extract<StreamMsg, { type: 'output' }>): Uint8Array | null {
  let frame = encodedOutput.get(msg)
  if (frame === undefined) {
    frame = encodeIdFrame(id, encoder.encode(msg.data))
    encodedOutput.set(msg, frame)
  }
  return frame
}

function sendStreamFrame(conn: Conn, owner: EventViewer, id: string, msg: StreamMsg): void {
  try {
    if (!owner.active) return
    // `ready`, `exit` and `error` are one frame per attach or per lifetime, and they carry a session
    // object rather than bytes. They stay JSON.
    if (msg.type !== 'output') return sendFrame(conn, { channel: 'term:out', id, msg }, owner.id)
    const frame = outputFrame(id, msg)
    // An id this frame cannot spell (@acorn/protocol/ws.ts). The JSON path still works, so say it that
    // way rather than dropping a terminal's output.
    if (!frame) return sendFrame(conn, { channel: 'term:out', id, msg }, owner.id)
    if (conn.ws.readyState !== conn.ws.OPEN) return
    if (conn.ws.bufferedAmount > conn.mark) {
      holdStream(conn, id)
      watchDrain(conn)
      // and fall through, for the reason sendFrame gives: there is no cursor to replay a hole from.
    }
    conn.ws.send(owner.id ? encodeIdFrame(owner.id, frame)! : frame, { binary: true }, (error) => {
      if (error) conn.ws.terminate()
    })
  } catch {
    conn.ws.terminate()
  }
}

// Is this connection confined to a single task? The socket-level twin of requireUser.ts's
// `isTaskConfined`, kept here rather than imported because that one reads a Hono context and this one
// reads a Conn: same rule, two different carriers of the same claims.
const isConfined = isTaskConfinedWs

// Session-status pings and workflow notices go to every open socket (notify.ts); a session's own
// output goes only to attached sockets, through their per-session sink. A task-confined socket
// receives none of this (docs/security/transport-and-auth.md § Transport and auth).
export function wsBroadcast(frame: WsServerFrame): void {
  for (const c of conns) {
    if (isConfined(c)) continue
    sendFrame(c, frame)
  }
  for (const listener of nodeListeners) {
    // A plugin's listener throwing must not cost the other subscribers their frame, and must not
    // unwind into whatever core call did the broadcast.
    invokeOwner(() => listener(frame))
  }
}

// Node-side subscribers on the same frames the sockets get: `ctx.events.on`
// (server/pluginHost/types.ts, docs/plugins/events.md § Hearing another plugin). They receive whether or not a client
// is connected, which is the point — a node with nobody attached still has to react to its own events.
const nodeListeners = new Set<(frame: WsServerFrame) => void>()

/** Subscribe to every broadcast frame. Filtering by channel, and the grant that decides which channels
 *  a plugin may name, both belong to the caller (server/pluginHost/context.ts). */
export function onWsBroadcast(listener: (frame: WsServerFrame) => void): () => void {
  nodeListeners.add(listener)
  return () => void nodeListeners.delete(listener)
}

export type WsAuthDeps = {
  internalToken: string
  // The live task token ids (../auth/activeCredentials.ts), checked at upgrade like HTTP checks them.
  internalCredentials: Pick<ActiveCredentials, 'isActive'>
  // Held by reference and filled in once the listener knows its port (server/transport/listener.ts). A copy taken at
  // attach time is empty forever, which refuses every upgrade with no log line.
  allowedHosts: ReadonlySet<string>
  // Resolves the device bearer at upgrade and tells the hub when a device is revoked.
  devices: DeviceService
  // How often the backstop sweep re-checks each connection's device. docs/api-reference/transport.md § Pairing pins the
  // production value at 60s; tests inject a short one instead of faking timers.
  revocationCheckMs?: number
  // Where a socket's buffer counts as too far behind, in bytes. Production is the 4 MiB constant above;
  // a test sets it low so the pause and the resume can be driven over a real socket rather than by
  // pushing megabytes through one.
  maxBufferedBytes?: number
  // Lower-only injection for bounded carrier regressions.
  maxMessageBytes?: number
  // An upgrade on any other path, such as a dev server's live reload on a loopback route. The listener
  // answers it through the app, so it gets the same checks a request does. Without it, the socket is destroyed.
  upgrade?(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>
}

// What a successful upgrade resolved to. `deviceId` is what makes revocation actionable later: a
// socket holds no bearer to re-present, so the connection has to remember which device it belongs to.
// `phoneWithoutShell` holds a phone a computer hasn't given shell access to the frames that only watch
// (./wsViewerDispatch.ts).
type Authorized = { deviceId: string | null; internal?: InternalClaims; phoneWithoutShell?: true }

// Exported for the one property a loopback test socket can't reach: an internal token from a remote peer.
export async function authorizeWsUpgrade(req: IncomingMessage, deps: WsAuthDeps): Promise<Authorized | null> {
  if (!deps.allowedHosts.has(req.headers.host ?? '')) return null
  const bearer = req.headers.authorization
  if (bearer?.startsWith('Bearer ')) {
    // A bearer that fails does not fall through to the internal token: presenting a credential and
    // having it rejected is a rejection, not an invitation to try the next mechanism.
    const authenticated = await deps.devices.authenticate(bearer.slice('Bearer '.length).trim())
    if (!authenticated) return null
    return {
      deviceId: authenticated.deviceId,
      ...(authenticated.kind === 'phone' && !authenticated.shellAccess ? { phoneWithoutShell: true as const } : {}),
    }
  }
  const token = req.headers['x-acorn-internal']
  // HMAC-verified, not compared with `===`, which would leak the token's length and a prefix-match
  // position through timing. INTERNAL_TOKEN is a signing key rather than the credential
  // (server/auth/internalTokens.ts). An internal socket gets `deviceId: null`, since it has no device
  // row to revoke, but its claims are carried for the task-scope checks.
  if (!isLoopbackPeer(req.socket.remoteAddress) || typeof token !== 'string' || !token) return null
  const claims = authenticateInternalToken(deps.internalToken, deps.internalCredentials, token)
  return claims ? { deviceId: null, internal: claims } : null
}

function onConnect(ws: HubSocket, authorized: Authorized, mark: number, multiplexed: boolean): void {
  const conn: Conn = {
    ws,
    viewers: new WsViewers(),
    multiplexed,
    deviceId: authorized.deviceId,
    seq: 0,
    internal: authorized.internal,
    phoneWithoutShell: authorized.phoneWithoutShell,
    missedPongs: 0,
    held: new Set(),
    shedding: false,
    drainTimer: null,
    mark,
  }
  conns.add(conn)
  ws.on('pong', () => {
    conn.missedPongs = 0
  })
  const dispatch = createWsViewerDispatch(conn, () => handlers, channelHandlers, {
    send: (frame, viewerId) => sendFrame(conn, frame, viewerId),
    stream: (owner, id, message) => sendStreamFrame(conn, owner, id, message),
    release: (id) => releaseStream(conn, id),
    invoke: (action) => invokeOwner(action),
  })
  ws.on('message', (raw) =>
    invokeOwner(
      () => dispatch.receive(raw.toString()),
      () => ws.terminate(),
    ),
  )
  const cleanup = () => {
    if (!conns.delete(conn)) return // 'error' and 'close' can both fire, run once
    // Before the detaches: a socket that died while it was behind must not leave the PTY it was
    // holding paused forever. That would be a session that never produces output again.
    releaseAll(conn)
    dispatch.close()
  }
  ws.on('close', cleanup)
  ws.on('error', cleanup)
}

// Terminate every socket belonging to a revoked device. `terminate()` rather than `close()`: an
// invalidated credential must not keep a socket alive for a graceful closing handshake
// (docs/api-reference/transport.md § Pairing).
function dropDevice(deviceId: string): void {
  for (const conn of [...conns]) {
    if (conn.deviceId === deviceId) conn.ws.terminate()
  }
}

// How something other than a WebSocket upgrade joins the hub: a phone's channel (./channel.ts), which has
// authenticated nobody yet. It's let in as a device presenting `token` for the Node name it reached the
// Node by, and told whether the hub took it.
export type WsHub = { join(socket: HubSocket, host: string, token: string): Promise<boolean> }

export function attachWsHub(server: Server, deps: WsAuthDeps): WsHub {
  // Created on the first upgrade, not here, so importing this module does not import the `ws` package.
  // See the import note at the top for why that matters to loaded-plugin bundles.
  let wss: WebSocketServer | null = null
  let loading: Promise<WebSocketServer> | null = null
  let disposed = false
  const pending = new Set<Duplex>()
  const ready = (socket: Duplex): boolean => !disposed && !socket.destroyed && socket.writable
  const refuse = (socket: Duplex): void => {
    if (ready(socket)) {
      try {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy())
      } catch {
        socket.destroy()
      }
    } else socket.destroy()
  }
  // Immediate path: the revoke that happened in this process tells us directly.
  const offRevoked = deps.devices.onRevoked(dropDevice)
  // The grant is read once, when a socket joins, so a change closes the phone's sockets and it rejoins.
  const offShellAccess = deps.devices.onShellAccessChanged(dropDevice)
  // Backstop for long-lived streams (docs/api-reference/transport.md § Pairing, docs/security/transport-and-auth.md § Transport and
  // auth). It covers a revoke this hub never heard about, another process, or a listener registered
  // after the revoke, which is exactly the case a live socket cannot detect since it holds no bearer
  // to re-present.
  const sweep = setInterval(() => {
    for (const conn of [...conns]) {
      // Liveness first, and synchronously: a socket whose peer has vanished is one this hub should stop
      // holding stream subscriptions open for, and asking the database whether its device is still active
      // tells us nothing about that. Checked before the ping is sent, so the count read here is of pings
      // that have already had a full interval to be answered.
      if (conn.missedPongs >= MISSED_PONGS_BEFORE_DEAD) {
        conn.ws.terminate()
        continue
      }
      conn.missedPongs += 1
      try {
        conn.ws.ping()
      } catch {
        conn.ws.terminate()
        continue
      }
    }
    void (async () => {
      for (const conn of [...conns]) {
        if (conn.deviceId && !(await deps.devices.isActive(conn.deviceId).catch(() => false))) conn.ws.terminate()
      }
    })()
  }, deps.revocationCheckMs ?? 60_000)
  // A background sweep must never be the reason the process stays alive.
  sweep.unref?.()
  // Tells every window, while the machine is saturated, to slow its background refresh (docs/schedules.md
  // § Under load).
  const stopPressure = watchHostPressure(wsBroadcast)
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    // This is the listener's only upgrade handler, so it answers or destroys an upgrade to any other
    // path. Node stops doing that once an 'upgrade' listener exists, and an unanswered socket would stay
    // open for the life of the process and hang `server.close()`.
    let path: string
    try {
      // Only a syntactic base for parsing the path out. A request with no Host is refused by
      // authorizeWsUpgrade() below regardless, so the placeholder never decides anything.
      path = new URL(req.url ?? '', `http://${req.headers.host ?? 'placeholder.invalid'}`).pathname
    } catch {
      socket.destroy()
      return
    }
    // Tracked from here for any path, so disposing the hub also closes a proxied socket.
    pending.add(socket)
    const onPeerError = (): void => {
      socket.destroy()
    }
    socket.on('error', onPeerError)
    socket.once('close', () => pending.delete(socket))
    if (path !== WS_PATH) {
      if (deps.upgrade) void deps.upgrade(req, socket, head).catch(() => socket.destroy())
      else socket.destroy()
      return
    }
    void (async () => {
      const authorized = await authorizeWsUpgrade(req, deps)
      if (!ready(socket) || !authorized) return refuse(socket)
      // Cache the import-and-construction promise, so concurrent first upgrades share one server.
      loading ??= import('ws').then(({ WebSocketServer }) => {
        if (disposed) throw new Error('WebSocket hub disposed')
        return (wss = new WebSocketServer({
          noServer: true,
          maxPayload: Math.min(deps.maxMessageBytes ?? MAX_NODE_WS_MESSAGE_BYTES, MAX_NODE_WS_MESSAGE_BYTES),
        }))
      })
      const loaded = await loading
      if (!ready(socket)) return refuse(socket)
      loaded.handleUpgrade(req, socket, head, (ws) => {
        pending.delete(socket)
        if (disposed) {
          ws.on('error', () => {})
          ws.terminate()
          return
        }
        onConnect(ws, authorized, deps.maxBufferedBytes ?? MAX_BUFFERED_BYTES, req.headers[WS_VIEWERS_HEADER] === '1')
        socket.off('error', onPeerError)
      })
    })().catch(() => refuse(socket))
  }
  server.on('upgrade', onUpgrade)
  const hub: WsHub = {
    async join(socket, host, token) {
      // The same checks an upgrade runs, on the one part of a request that carries them.
      const request = { headers: { host, authorization: `Bearer ${token}` }, socket: {} } as IncomingMessage
      const authorized = await authorizeWsUpgrade(request, deps)
      if (!authorized || disposed) return false
      onConnect(socket, authorized, deps.maxBufferedBytes ?? MAX_BUFFERED_BYTES, false)
      return true
    },
  }
  hubDisposers.set(server, () => {
    disposed = true
    server.off('upgrade', onUpgrade)
    clearInterval(sweep)
    stopPressure()
    offRevoked()
    offShellAccess()
    for (const socket of pending) socket.destroy()
    pending.clear()
    for (const conn of [...conns]) conn.ws.terminate()
    for (const ws of wss?.clients ?? []) ws.terminate()
    wss?.close()
  })
  return hub
}

export function disposeWsHub(server: Server): void {
  hubDisposers.get(server)?.()
  hubDisposers.delete(server)
}

// Test-only reset so the module singleton doesn't leak connections between cases.
export function _resetWsHub(): void {
  for (const c of conns) {
    if (c.drainTimer) clearInterval(c.drainTimer)
    c.ws.close()
  }
  conns.clear()
  holds.clear()
  handlers = null
  channelHandlers.clear()
}
