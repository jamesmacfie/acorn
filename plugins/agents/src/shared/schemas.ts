import { z } from 'zod'
import type { AgentTurnSource } from '../contract/wire.ts'
import { ACCOUNT_NAME_PATTERN } from './accounts'

const agentInputPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().max(1_000_000) }),
  z.object({ type: z.literal('attachment'), attachmentId: z.string().min(1).max(200) }),
  z.object({
    type: z.literal('file'),
    path: z.string().min(1).max(4_096),
    lineStart: z.number().int().positive().optional(),
    lineEnd: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('context'),
    contextId: z.string().min(1).max(200),
    label: z.string().min(1).max(500),
    content: z.string().max(1_000_000),
    source: z.string().min(1).max(200),
    resourceId: z.string().max(1_000).optional(),
    provenance: z.string().max(2_000).optional(),
    deepLink: z
      .object({
        pane: z.string().min(1).max(200),
        intent: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
    byteSize: z.number().int().nonnegative().optional(),
    estimatedTokens: z.number().int().nonnegative().optional(),
    freshness: z.enum(['live', 'cached', 'stale', 'unknown']).optional(),
    sensitivity: z.enum(['public', 'workspace', 'private', 'secret']).optional(),
    capturedAt: z.number().int().nonnegative(),
    ref: z.string().min(2).max(300).optional(),
  }),
  z.object({
    type: z.literal('image'),
    attachmentId: z.string().min(1).max(200),
    alt: z.string().max(1_000).optional(),
  }),
])

export const createAgentSessionSchema = z
  .object({
    taskId: z.string().uuid(),
    providerId: z.string().min(1).max(100),
    profileId: z.string().min(1).max(100),
    title: z.string().trim().min(1).max(500).optional(),
    kind: z.enum(['interactive', 'workflow', 'delegated', 'imported']).default('interactive'),
    origin: z
      .discriminatedUnion('kind', [
        z.object({
          kind: z.literal('inline-diff'),
          source: z.enum(['changes', 'pull-request']),
          taskId: z.string().uuid(),
          path: z.string().min(1).max(4096),
          side: z.enum(['old', 'new']),
          line: z.number().int().positive(),
          patchKey: z.string().min(1).max(200),
          quote: z.string().max(2000),
          access: z.enum(['read-only', 'full']).optional(),
          scope: z.enum(['staged', 'unstaged']).optional(),
          pull: z.object({ owner: z.string().min(1), repo: z.string().min(1), number: z.string().min(1) }).optional(),
          notes: z
            .array(
              z.object({
                tone: z.enum(['neutral', 'warn', 'danger']).optional(),
                label: z.string().max(64).optional(),
                author: z.string().max(64).optional(),
                from: z.string().max(128).optional(),
                title: z.string().max(200).optional(),
                body: z.string().max(2000).optional(),
              }),
            )
            .max(4)
            .optional(),
        }),
        z.object({ kind: z.literal('btw'), sourceSessionId: z.string().uuid() }),
      ])
      .optional(),
    resumeProviderSessionRef: z.string().min(1).max(2_000).optional(),
    parentSessionId: z.string().uuid().optional(),
    parentTurnId: z.string().uuid().optional(),
    // Start from a saved custom agent. The node reads it and copies what the session keeps onto `config`,
    // so a caller names the agent and never sends its instructions
    // (docs/managed-agents/custom-agents.md § Custom agents).
    customAgentId: z.string().min(1).max(200).optional(),
    // One of the harness's extra logins, pinned for the life of the session. Absent is the harness's
    // default login (docs/managed-agents/accounts.md).
    account: z.string().regex(ACCOUNT_NAME_PATTERN).optional(),
    config: z.record(z.string(), z.unknown()).default({}),
  })
  .superRefine((input, context) => {
    if (!input.origin) return
    if (input.kind !== 'interactive') {
      context.addIssue({ code: 'custom', message: 'Sessions with an origin must be interactive.' })
    }
    if (input.origin.kind !== 'inline-diff') return
    if (input.origin.taskId !== input.taskId) {
      context.addIssue({ code: 'custom', message: 'Inline diff chats must be interactive sessions in the same task.' })
    }
    if (
      (input.origin.source === 'changes') !== !!input.origin.scope ||
      (input.origin.source === 'pull-request') !== !!input.origin.pull
    ) {
      context.addIssue({ code: 'custom', message: 'Inline diff origin must identify its source.' })
    }
  })

export const importAgentTranscriptSchema = z.object({
  taskId: z.string().uuid(),
  providerId: z.string().min(1).max(100),
  profileId: z.string().min(1).max(100),
  title: z.string().trim().min(1).max(500).optional(),
  content: z
    .string()
    .min(1)
    .max(10 * 1024 * 1024),
})

export const enqueueAgentTurnSchema = z.object({
  input: z.array(agentInputPartSchema).min(1).max(32),
  source: z
    .enum(['interactive', 'workflow', 'delegation', 'delegation_report', 'automation', 'import'])
    .default('interactive'),
  effectivePolicy: z
    .record(z.string(), z.unknown())
    .default({})
    .superRefine((policy, context) => {
      for (const key of [
        'attendance',
        'initialAttendance',
        'followUpOf',
        'continuationOf',
        'posture',
        'sentBy',
        'fromPhoneWithoutShell',
      ]) {
        if (Object.hasOwn(policy, key)) context.addIssue({ code: 'custom', message: `${key} is resolved by the host.` })
      }
    }),
  idempotencyKey: z.string().min(8).max(200),
})

export const resolveAgentRequestSchema = z.object({
  resolution: z.unknown(),
  idempotencyKey: z.string().min(8).max(200),
})

export const patchAgentSessionSchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  archived: z.boolean().optional(),
  lastReadSeq: z.number().int().nonnegative().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
})

// Where a handoff goes (docs/managed-agents/sessions.md § Handoffs). Absent `account` is the harness's
// default login; the two switches default on.
export const sessionHandoffSchema = z.object({
  providerId: z.string().min(1).max(100),
  account: z.string().regex(ACCOUNT_NAME_PATTERN).optional(),
  requestedConfigOptions: z.record(z.string(), z.string()).optional(),
  copyHistory: z.boolean().optional(),
  moveQueued: z.boolean().optional(),
})

export const sessionGoalSchema = z.object({ objective: z.string().trim().min(1).max(2_000).nullable() })

export const patchQueuedTurnSchema = z.object({
  input: z.array(agentInputPartSchema).min(1).max(32).optional(),
  ordinal: z.number().int().nonnegative().optional(),
})

export const agentWaitQuerySchema = z.object({
  afterSeq: z.coerce.number().int().nonnegative().default(0),
  until: z.enum(['ready', 'attention', 'turn_completed', 'stopped']).default('turn_completed'),
  timeoutMs: z.coerce.number().int().min(0).max(30_000).default(30_000),
})

export type CreateAgentSessionInput = z.infer<typeof createAgentSessionSchema>
export type SessionHandoffTarget = z.infer<typeof sessionHandoffSchema>
export type ImportAgentTranscriptInput = z.infer<typeof importAgentTranscriptSchema>
// `plugin` is the one source no HTTP caller may claim. Only the session messenger writes it, with the
// host's `sentBy` (`SessionMessages`), so the schema above leaves it out.
export type EnqueueAgentTurnInput = Omit<z.infer<typeof enqueueAgentTurnSchema>, 'source'> & { source: AgentTurnSource }
