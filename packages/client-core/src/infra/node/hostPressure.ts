import { registerWsChannel } from './wsChannels'

// The Node sends `host:pressure` every ten seconds while its machine is saturated (node-core
// server/telemetry/hostPressure.ts). Each frame extends a lease, so a window that joined late or missed
// one catches up on the next, and one that stops hearing them goes back to its own pace.
//
// shortcut: one lease for the window, not one per Node. In a fleet, a saturated remote Node slows this
// window's background clocks for every Node; key it by Node once the socket router hands frames a Node id.
const LEASE_MS = 25_000
let leaseUntil = 0

registerWsChannel('host', (frame) => {
  if (frame.channel === 'host:pressure') leaseUntil = Date.now() + LEASE_MS
})

/** Whether the Node says its machine is saturated, so a clock nobody asked for should wait. */
export const hostPressured = (): boolean => Date.now() < leaseUntil
