import { createSignal, For, Show } from 'solid-js'
import type { AgentRequest } from '../../contract/wire.ts'
import { AGENT_REQUEST_CARD_POINT, type AgentRequestCardProps } from '@acorn/protocol/extensionPoints.ts'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  CodeBlock,
  Field,
  Heading,
  Inline,
  Input,
  Select,
  Stack,
  Text,
  Toolbar,
} from '@acorn/plugin-api/ui'
import { formFactor } from '@acorn/plugin-api/client'
import { Slot } from '@acorn/plugin-api/ui/host'
import { managedAgentApi } from './managedClient'
import { appApprovalOf, approvalScopeNote, approvalTarget } from '../../contract/appApproval.ts'
import { originLine, requestOriginOf } from './requestOrigin'
import RequestExplain, { retainedExplanation } from './RequestExplain'
import AgentMarkdown from './ManagedAgentMarkdown'

// A question the harness is blocked on: a permission, a choice, a form. Drawn in the transcript at the
// point the agent asked, by the card for its own `request` event (`AgentEventCard`), so that
// answering it happens where the reader is already looking and the thread keeps the interruption in
// order. The task sidebar's "Needs you" list is how a reader reaches one in a session they are not on.
export default function AgentRequestCard(props: {
  request: AgentRequest
  taskId: string
  focused?: boolean
  onResolved?: () => void
}) {
  // Answers are the option's label rather than its id, because that is what both harnesses record as
  // what the person said: Codex numbers its options positionally, so an id would reach the agent as "0".
  const [answers, setAnswers] = createSignal<Record<string, string | string[]>>({})
  const typed = (id: string): string => {
    const answer = answers()[id]
    return typeof answer === 'string' ? answer : ''
  }
  const ticked = (id: string): string[] => {
    const answer = answers()[id]
    return Array.isArray(answer) ? answer : []
  }
  const tick = (id: string, label: string, on: boolean): void => {
    setAnswers((current) => {
      const chosen = ticked(id)
      return { ...current, [id]: on ? [...chosen, label] : chosen.filter((value) => value !== label) }
    })
  }
  // The control the person pressed, which shows the spinner while the others wait disabled.
  const [busy, setBusy] = createSignal<string | null>(null)
  const [error, setError] = createSignal('')
  const [explanation, setExplanation] = createSignal(retainedExplanation(props.request.id))
  const [explainError, setExplainError] = createSignal('')
  const payload = () => props.request.payload
  const options = () =>
    Array.isArray(payload().options) ? (payload().options as Array<{ id: string; label: string; kind?: string }>) : []
  const questions = () =>
    Array.isArray(payload().questions)
      ? (payload().questions as Array<{
          id: string
          header?: string
          prompt: string
          multiple?: boolean
          secret?: boolean
          options?: Array<{ id: string; label: string }>
        }>)
      : []
  const approval = () => appApprovalOf(payload().approval)
  const command = () => (typeof payload().command === 'string' ? (payload().command as string) : '')
  // Codex's detail is the command itself, which the block below already shows.
  const detail = () => (props.request.detail && props.request.detail !== command() ? props.request.detail : '')
  // On a phone every choice is a full-width button, and a lone single-choice question is answered by
  // the tap on its option, with no select to open and no Submit to find.
  const narrow = () => formFactor() === 'narrow'
  const tapToAnswer = () => {
    const [only] = questions()
    return narrow() && questions().length === 1 && !only!.multiple && only!.options?.length ? only : undefined
  }

  async function resolve(resolution: unknown, pressed: string) {
    if (busy() || props.request.status !== 'pending') return
    setBusy(pressed)
    setError('')
    try {
      await managedAgentApi.resolve(props.request.sessionId, props.request.providerRequestId, resolution)
      props.onResolved?.()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to resolve this request.')
    } finally {
      setBusy(null)
    }
  }

  return (
    // The stripe carries "this is waiting on you" without a border colour the kit has no role for.
    // `focus` is how the notice that opened this pane lands the reader on the request it named.
    <Card stripe="warn" pad="sm" selected={props.focused} focus={props.focused ?? false}>
      <Stack gap="row">
        <Heading level={3} eyebrow={props.request.kind.replace('_', ' ')}>
          {props.request.title}
        </Heading>
        <Show when={requestOriginOf(payload().origin)}>
          {(origin) => (
            <Text emphasis="muted" wrap>
              {originLine(origin())}
            </Text>
          )}
        </Show>
        <Show when={props.request.status === 'resolving'}>
          <Text emphasis="muted" wrap>
            Response sent; waiting for the provider to acknowledge it…
          </Text>
        </Show>
        <Show when={command()}>
          {(shown) => (
            <CodeBlock wrap maxHeight="block">
              {shown()}
            </CodeBlock>
          )}
        </Show>
        <Show when={detail()}>
          {(shown) => (
            <Text emphasis="muted" wrap>
              {shown()}
            </Text>
          )}
        </Show>
        <Show when={payload().truncated === true}>
          <Alert tone="warn">
            This request was too long to keep in full, so the card shows only part of it. Check the agent's tool call in
            the transcript before you allow it.
          </Alert>
        </Show>
        <Show when={approval()}>
          {(shown) => (
            <Stack gap="row">
              <Text wrap>{`App: ${approvalTarget(shown())}`}</Text>
              <Text emphasis="muted" wrap>
                {approvalScopeNote(shown())}
              </Text>
              <Show when={shown().warning}>{(warning) => <Alert tone="warn">{warning()}</Alert>}</Show>
            </Stack>
          )}
        </Show>
        <For each={questions()}>
          {(question) => (
            <Field label={`${question.header ? `${question.header}: ` : ''}${question.prompt}`}>
              <Show
                when={question.options?.length}
                fallback={
                  <Input
                    type={question.secret ? 'password' : 'text'}
                    value={typed(question.id)}
                    onInput={(value) => setAnswers((current) => ({ ...current, [question.id]: value }))}
                  />
                }
              >
                <Show
                  when={question.multiple}
                  fallback={
                    <Show
                      when={question !== tapToAnswer()}
                      fallback={
                        <Inline wrap even>
                          <For each={question.options}>
                            {(option) => (
                              <Button
                                disabled={!!busy() || props.request.status !== 'pending'}
                                busy={busy() === `answer:${question.id}:${option.label}`}
                                onPress={() =>
                                  void resolve(
                                    { answers: { [question.id]: option.label } },
                                    `answer:${question.id}:${option.label}`,
                                  )
                                }
                              >
                                {option.label}
                              </Button>
                            )}
                          </For>
                        </Inline>
                      }
                    >
                      <Select
                        label={question.prompt}
                        value={typed(question.id)}
                        onChange={(value) => setAnswers((current) => ({ ...current, [question.id]: value }))}
                        options={[
                          { value: '', label: 'Choose…' },
                          ...(question.options ?? []).map((option) => ({ value: option.label, label: option.label })),
                        ]}
                      />
                    </Show>
                  }
                >
                  <Stack gap="row">
                    <For each={question.options ?? []}>
                      {(option) => (
                        <Checkbox
                          label={option.label}
                          checked={ticked(question.id).includes(option.label)}
                          onChange={(on) => tick(question.id, option.label, on)}
                        />
                      )}
                    </For>
                  </Stack>
                </Show>
              </Show>
            </Field>
          )}
        </For>
        <Inline wrap even={narrow()}>
          <Show when={questions().length && !tapToAnswer()}>
            <Button
              disabled={!!busy() || props.request.status !== 'pending'}
              busy={busy() === 'submit'}
              onPress={() => void resolve({ answers: answers() }, 'submit')}
            >
              Submit answers
            </Button>
          </Show>
          <For each={options()}>
            {(option) => (
              <Button
                tone={option.kind?.startsWith('reject') ? 'danger' : 'neutral'}
                disabled={!!busy() || props.request.status !== 'pending'}
                busy={busy() === `option:${option.id}`}
                onPress={() => void resolve({ optionId: option.id }, `option:${option.id}`)}
              >
                {option.label}
              </Button>
            )}
          </For>
          <Show when={props.request.kind === 'permission' && props.request.status === 'pending'}>
            {/* Pushed to the row's end on a wide card. On a phone it wraps under the answers instead. */}
            <Show when={!narrow()}>
              <Toolbar.Spacer />
            </Show>
            <RequestExplain
              request={props.request}
              explained={!!explanation()}
              onExplained={setExplanation}
              onFailed={setExplainError}
            />
          </Show>
        </Inline>
        <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>
        <Show when={explainError()}>{(message) => <Alert tone="warn">{message()}</Alert>}</Show>
        <Show when={explanation()}>{(text) => <AgentMarkdown text={text()} taskId={props.taskId} />}</Show>
        {/* Another plugin's note on this request, under the buttons. It gets the request's identity
            and title, and no way to answer it. */}
        <Show when={props.request.status === 'pending'}>
          <Slot
            point={AGENT_REQUEST_CARD_POINT}
            taskId={props.taskId}
            props={(): AgentRequestCardProps => ({
              taskId: props.taskId,
              sessionId: props.request.sessionId,
              requestId: props.request.providerRequestId,
              kind: props.request.kind,
              title: props.request.title,
            })}
          />
        </Show>
      </Stack>
    </Card>
  )
}
