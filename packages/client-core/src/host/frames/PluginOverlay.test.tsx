import { MessageChannel, MessagePort } from 'node:worker_threads'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FrameBinding } from './broker'
import { closePluginOverlay, openPluginOverlay } from './overlays'
import PluginOverlay from './PluginOverlay'

vi.mock('@tanstack/solid-query', () => ({ useQueryClient: () => ({}) }))
vi.mock('@solidjs/router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('./frameServices', () => ({ createFrameServices: () => ({}) }))
vi.mock('../../kit/tokens/appearance', () => ({ watchAppearance: () => () => {} }))
vi.mock('../registries/commands/clientEvents', () => ({
  clientEvents: { on: () => () => {} },
  consumePaneIntent: () => undefined,
}))
vi.mock('../../infra/telemetry/emitter', () => ({
  startSpan: () => ({ end: () => {} }),
  emitError: vi.fn(),
  emitEvent: vi.fn(),
  emitLog: vi.fn(),
  recordDuration: vi.fn(),
}))

const binding: FrameBinding = {
  pluginId: 'costs',
  surface: 'breakdown',
  target: 'overlay',
  nodeId: 'node-a',
  api: [],
  events: [],
  panes: [],
  claimsKeys: [],
}

/** What the overlay's frame is told when it connects. */
function readyContext(): Promise<Record<string, unknown>> {
  const frame = document.querySelector<HTMLIFrameElement>('.plugin-overlay iframe')!
  const post = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
  frame.dispatchEvent(new Event('load'))
  const port = (post.mock.calls[0] as unknown[])[2] as MessagePort[]
  return new Promise((resolve) => {
    port[0]!.onmessage = (event) => {
      resolve((event.data as { context: Record<string, unknown> }).context)
      port[0]!.close()
    }
    port[0]!.start()
  })
}

let dispose: (() => void) | undefined
beforeEach(() => vi.stubGlobal('MessageChannel', MessageChannel))
afterEach(() => {
  closePluginOverlay()
  dispose?.()
  vi.unstubAllGlobals()
})

describe('PluginOverlay', () => {
  it("gives its frame the rail row that opened it as context.item, and only that row's ID", async () => {
    dispose = render(
      () => <PluginOverlay label="Breakdown" hash="abc123" open={() => true} binding={() => binding} />,
      document.body,
    )
    openPluginOverlay('costs', 'breakdown', 'task-7')
    const context = await readyContext()
    expect(context).toMatchObject({ surface: 'breakdown', target: 'overlay', item: 'task-7' })
    expect(context).not.toHaveProperty('input')
  })
})
