import type { AgentSession } from '../../contract/wire.ts'
import type { NewSessionChoice } from '../../contract/newSessionChoices'
import { accountLabel, sessionAccount } from '../../shared/accounts'
import { managedAgentStore } from './managedStore'

// Moving a session onto another harness, account or model (docs/managed-agents/sessions.md § Handoffs).
// What the pane model and the picker share. The two sessions are linked only by the new one's
// `forkSourceSessionId`, so the pair is read off the task's sessions.

export type HandoffTarget = { choice: NewSessionChoice; current: boolean }

/** New's harness rows, with the one the session already runs on marked. Custom agents are left out: a
 *  handoff carries the session's own instructions across. */
export function handoffTargets(session: AgentSession, choices: readonly NewSessionChoice[]): HandoffTarget[] {
  const account = sessionAccount(session.config)
  return choices
    .filter((choice) => !choice.agent)
    .map((choice) => ({
      choice,
      current:
        choice.provider.id === session.providerId &&
        (choice.account ?? choice.provider.defaultAccount ?? null) === account,
    }))
}

/** Whether the session can be handed off at all, mid-turn or not: the Node refuses the rest. */
export const mayHandOff = (session: AgentSession, choices: readonly NewSessionChoice[]): boolean =>
  session.kind === 'interactive' &&
  session.controller === 'acorn' &&
  !session.archivedAt &&
  handoffTargets(session, choices).some((target) => !target.current)

export const choiceLabel = (choice: NewSessionChoice): string =>
  choice.account ? `${choice.provider.label} · ${accountLabel(choice.provider, choice.account)}` : choice.provider.label

/** The session another one was handed off to, if any. */
export const handoffSuccessor = (session: AgentSession): AgentSession | undefined =>
  managedAgentStore
    .sessionsForTask(session.taskId)
    .find((candidate) => candidate.config.forkKind === 'handoff' && candidate.config.forkSourceSessionId === session.id)
