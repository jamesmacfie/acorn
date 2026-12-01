// A stand-in for Claude Code waking itself: it answers a prompt, then starts work of its own the way
// Claude does when a background command ends, and runs until it is cancelled. It reports running and
// idle the way claude-agent-acp forwards `session_state_changed`, for the prompt and for its own work.
// Shape from a live capture on adapter 0.54.1: `idle` arrives just after the prompt's response.
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const state = (sessionId, value) =>
  send({
    method: '_claude/sdkMessage',
    params: { sessionId, message: { type: 'system', subtype: 'session_state_changed', state: value } },
  })
const say = (sessionId, text) =>
  send({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  })

let working = null

function handle(message) {
  switch (message.method) {
    case 'initialize':
      return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    case 'session/new':
      return send({ id: message.id, result: { sessionId: 'waking-session' } })
    case 'session/prompt': {
      const { sessionId } = message.params
      // A prompt that arrives during its own work joins that work: no running of its own, and no
      // answer, as claude-agent-acp 0.54.1 does. The work then finishes and goes idle.
      if (working) {
        say(working, 'folded')
        setTimeout(() => {
          state(sessionId, 'idle')
          working = null
        }, 20)
        return
      }
      state(sessionId, 'running')
      say(sessionId, 'answered')
      send({ id: message.id, result: { stopReason: 'end_turn' } })
      state(sessionId, 'idle')
      setTimeout(() => {
        working = sessionId
        state(sessionId, 'running')
        say(sessionId, 'woke')
      }, 20)
      return
    }
    case 'session/cancel':
      if (!working) return
      say(working, 'interrupted')
      state(working, 'idle')
      working = null
      return
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
  }
}

let buffered = ''
process.stdin.on('data', (chunk) => {
  buffered += chunk
  const lines = buffered.split('\n')
  buffered = lines.pop() ?? ''
  for (const line of lines) if (line.trim()) handle(JSON.parse(line))
})
