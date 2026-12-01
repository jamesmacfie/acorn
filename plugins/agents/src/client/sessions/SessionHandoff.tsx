import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { Alert, Button, Card, Checkbox, Field, Modal, SectionHeader, Select, Stack, Text } from '@acorn/plugin-api/ui'
import type { AgentProviderDescriptor, AgentSession } from '../../contract/wire.ts'
import type { NewSessionChoice } from '../../contract/newSessionChoices'
import type { SessionHandoffTarget } from '../../shared/schemas'
import { accountLabel, sessionAccount } from '../../shared/accounts'
import { advertisedOptionsByProvider } from '../settings/agentConfigOptions'
import { agentUsageStore } from '../usage/usageStore'
import { compactQuotas } from '../usage/usageModel'
import { managedAgentStore } from './managedStore'
import { choiceLabel, type HandoffTarget } from './handoff'
import { selectManagedSession } from './managedSelection'

// The handoff picker, the new session's banner and the old session's pointer (./handoff.ts).

/** The harness and account a session runs on, in the words New uses. */
const sessionWhere = (session: AgentSession, providers: readonly AgentProviderDescriptor[] = []): string => {
  const provider = providers.find((candidate) => candidate.id === session.providerId)
  const account = sessionAccount(session.config)
  return choiceLabel({
    provider: provider ?? ({ id: session.providerId, label: session.providerId } as AgentProviderDescriptor),
    ...(account ? { account } : {}),
  })
}

export function SessionHandoffModal(props: {
  session: AgentSession
  providers: readonly AgentProviderDescriptor[]
  targets: HandoffTarget[]
  queued: number
  onDismiss(): void
  onHandoff(target: SessionHandoffTarget): Promise<void>
}) {
  onMount(() => onCleanup(agentUsageStore.init()))
  const [picked, setPicked] = createSignal(props.targets.find((target) => !target.current)?.choice)
  const [options, setOptions] = createSignal<Record<string, string>>({})
  const [copyHistory, setCopyHistory] = createSignal(true)
  const [moveQueued, setMoveQueued] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const groups = createMemo(() => [...new Set(props.targets.map((target) => target.choice.provider))])
  // Pickers only for what a recent session on that harness advertised, as Settings does.
  const pickable = createMemo(() =>
    (advertisedOptionsByProvider(props.providers)[picked()?.provider.id ?? ''] ?? []).filter(
      (option) => option.category === 'model' || option.category === 'reasoning',
    ),
  )
  const usage = (choice: NewSessionChoice): string | undefined => {
    const reading = agentUsageStore
      .snapshot()
      ?.providers.find(
        (candidate) =>
          candidate.provider === choice.provider.id && (candidate.accountName ?? null) === (choice.account ?? null),
      )
    const quotas = reading ? compactQuotas(reading) : []
    return quotas.length ? quotas.map((quota) => `${quota.value} of ${quota.label} left`).join(' · ') : undefined
  }
  const pick = (choice: NewSessionChoice) => {
    if (choice.provider.id !== picked()?.provider.id) setOptions({})
    setPicked(choice)
  }
  const submit = async () => {
    const choice = picked()
    if (!choice || busy()) return
    setBusy(true)
    try {
      await props.onHandoff({
        providerId: choice.provider.id,
        ...(choice.account ? { account: choice.account } : {}),
        ...(Object.keys(options()).length ? { requestedConfigOptions: options() } : {}),
        copyHistory: copyHistory(),
        moveQueued: moveQueued(),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={`Hand off “${props.session.title}”`} onDismiss={props.onDismiss} size="md">
      <Modal.Body>
        <Stack gap="section">
          <Text emphasis="muted" wrap>
            Starts a new session in this task’s worktree. This one stops and stays in the list.
          </Text>
          <For each={groups()}>
            {(provider) => (
              <Stack gap="row">
                <SectionHeader level="group">{provider.label}</SectionHeader>
                <For each={props.targets.filter((target) => target.choice.provider === provider)}>
                  {(target) => (
                    <Card
                      interactive
                      pad="sm"
                      disabled={target.current}
                      selected={picked() === target.choice}
                      onPress={() => pick(target.choice)}
                    >
                      <Stack gap="inline">
                        <Text>
                          {target.choice.account ? accountLabel(provider, target.choice.account) : 'Default login'}
                          {target.current ? ' · current' : ''}
                        </Text>
                        <Show when={usage(target.choice)}>{(line) => <Text emphasis="muted">{line()}</Text>}</Show>
                      </Stack>
                    </Card>
                  )}
                </For>
              </Stack>
            )}
          </For>
          <For each={pickable()}>
            {(option) => (
              <Field label={option.label}>
                <Select
                  label={option.label}
                  value={options()[option.id] ?? ''}
                  options={[
                    { value: '', label: 'Harness default' },
                    ...option.values.map((value) => ({ value: value.value, label: value.label })),
                  ]}
                  onChange={(value) =>
                    setOptions(({ [option.id]: _dropped, ...rest }) => (value ? { ...rest, [option.id]: value } : rest))
                  }
                />
              </Field>
            )}
          </For>
          <Stack gap="row">
            <Checkbox
              label="Copy the conversation"
              hint="The new agent also gets this session’s ID, so it can read anything older than the copy."
              checked={copyHistory()}
              onChange={setCopyHistory}
            />
            <Show when={props.queued}>
              <Checkbox
                label={props.queued === 1 ? 'Move the queued follow-up' : `Move ${props.queued} queued follow-ups`}
                hint="Cancels them here, including a wait for a usage reset, so only the new session sends them."
                checked={moveQueued()}
                onChange={setMoveQueued}
              />
            </Show>
          </Stack>
        </Stack>
      </Modal.Body>
      <Modal.Actions>
        <Button variant="ghost" onPress={props.onDismiss}>
          Cancel
        </Button>
        <Button variant="solid" disabled={!picked()} busy={busy()} onPress={() => void submit()}>
          {picked() ? `Hand off to ${choiceLabel(picked()!)}` : 'Hand off'}
        </Button>
      </Modal.Actions>
    </Modal>
  )
}

/** Over a session that was handed off from another, naming the source and opening it. */
export function HandoffBanner(props: { session: AgentSession; providers?: readonly AgentProviderDescriptor[] }) {
  const source = () =>
    props.session.config.forkKind === 'handoff'
      ? managedAgentStore
          .sessionsForTask(props.session.taskId)
          .find((candidate) => candidate.id === props.session.config.forkSourceSessionId)
      : undefined
  return (
    <Show when={source()}>
      {(from) => (
        <Alert
          tone="muted"
          actions={
            <Button size="sm" variant="ghost" onPress={() => selectManagedSession(from().taskId, from().id)}>
              Open
            </Button>
          }
        >
          Handed off from {sessionWhere(from(), props.providers)}.
        </Alert>
      )}
    </Show>
  )
}

/** In place of the old session's composer, so nobody types into the stale one by accident. */
export function HandoffPointer(props: {
  successor: AgentSession
  providers?: readonly AgentProviderDescriptor[]
  onKeepUsing(): void
}) {
  return (
    <Alert
      tone="muted"
      actions={
        <>
          <Button size="sm" variant="ghost" onPress={props.onKeepUsing}>
            Keep using this one
          </Button>
          <Button
            size="sm"
            variant="solid"
            onPress={() => selectManagedSession(props.successor.taskId, props.successor.id)}
          >
            Open new session
          </Button>
        </>
      }
    >
      Handed off to {sessionWhere(props.successor, props.providers)}.
    </Alert>
  )
}
