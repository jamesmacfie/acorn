import { For, Show, createSignal, onCleanup, onMount, type JSX } from 'solid-js'
import { ATTACHMENT_MAX_BYTES, TURN_TEXT_MAX_CHARS } from '@acorn/protocol/extensionBridge.ts'
import { Text } from '@acorn/client-core/kit/components/content'
import { IconButton } from '@acorn/client-core/kit/components/inputs'
import { Button, Kbd, Toolbar, ToolbarSpacer } from '@acorn/client-core/kit/components/primitives.tsx'
import { formatChord } from '@acorn/client-core/kit/lib/formatChord'
import type { BrowserApi } from '../browser'
import { CallFailure, isUncertain } from '../messages'
import type { BridgeClient } from './bridgeClient'
import { CaptureFailure, screenshotData, turnInput, withCapture, type PageCapture } from '../capture'
import { errorGuidance } from './guidance'
import {
  acknowledged,
  changeDraft,
  changedCaptures,
  loadDraft,
  saveDraft,
  type Draft,
  type DraftTarget,
} from '../localState'

export const CAPTURE_NAMES: Record<PageCapture['kind'], string> = {
  link: 'Page',
  selection: 'Selected text',
  screenshot: 'Screenshot',
  context: 'Item',
  file: 'File',
}

const attachmentOf = (capture: PageCapture) =>
  capture.kind === 'screenshot' || capture.kind === 'file' ? capture.attachmentId : undefined

// A file's bytes as base64, the form an upload crosses the bridge in.
const base64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, ''))
    reader.onerror = () => reject(reader.error ?? new Error(`The browser couldn't read ${file.name}.`))
    reader.readAsDataURL(file)
  })

const sameIds = (left: readonly string[] | undefined, right: readonly string[]) =>
  (left ?? []).length === right.length && right.every((id, index) => left?.[index] === id)

// The message box of one conversation, and the page captures waiting to go with it. The draft belongs
// to `target` alone. An upload, send, or capture that finishes after the person switched away still
// lands in this conversation's stored draft, never in the one showing.
export function Composer(props: {
  client: BridgeClient
  storage: BrowserApi['storage']
  target: DraftTarget
  // Why sending is off right now, or null. The message box shows it in place of its placeholder.
  blocked: string | null
  // Put the cursor in the message box when the composer opens.
  focused: boolean
  // A send finished, either way. The conversation reads itself again.
  settled(): void
  // What the agent is doing, drawn above the message box.
  activity?: JSX.Element
  // Hands the conversation a way to add text to this draft, for an app's Ask the agent button.
  insertRef?(insert: (text: string) => Promise<{ ok: boolean; reason?: string }>): void
  // The picture of an attached image, read from the Node, or null.
  preview?(attachmentId: string): Promise<string | null>
}) {
  const target = props.target
  const [draft, setDraft] = createSignal<Draft>({ text: '' })
  const [loaded, setLoaded] = createSignal(false)
  const [sending, setSending] = createSignal(false)
  const [attaching, setAttaching] = createSignal(false)
  const [dropping, setDropping] = createSignal(false)
  const [note, setNote] = createSignal<string | null>(null)
  // The desktop composer's keys. The panel runs no keymap, so the field reads its own: Enter sends,
  // Shift with Enter adds a line, and Command or Control with Shift and Enter toggles the size. A key
  // that ends an input method's composition sends nothing.
  const [expanded, setExpanded] = createSignal(false)
  const keys = (event: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => {
    if (event.key !== 'Enter' || event.isComposing) return
    if (event.shiftKey && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      setExpanded((open) => !open)
    } else if (!event.shiftKey) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    }
  }
  let mounted = true
  let typed = false
  // A capture stored from elsewhere, such as the page's right-click menu, joins the visible draft, so
  // the next save here keeps it. This composer's own saves come back with the same captures.
  const followStorage = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    const stored = area === 'local' ? changedCaptures(target, changes) : undefined
    if (
      !stored ||
      !loaded() ||
      sameIds(
        stored.map((capture) => capture.id),
        captures().map((capture) => capture.id),
      )
    )
      return
    setDraft((current) => ({ ...current, captures: stored }))
  }
  props.storage.onChanged.addListener(followStorage)
  onCleanup(() => {
    mounted = false
    props.storage.onChanged.removeListener(followStorage)
  })

  let box!: HTMLTextAreaElement
  onMount(() => {
    if (props.focused) box.focus()
    // Text typed before storage answered wins over the stored text.
    void loadDraft(props.storage.local, target).then((stored) => {
      if (!mounted) return
      setDraft(typed ? { ...stored, text: draft().text } : stored)
      setLoaded(true)
    })
  })

  // Every change to this conversation's draft goes through here: to the visible draft while mounted,
  // otherwise to the stored one.
  const apply = async (change: (current: Draft) => Draft): Promise<void> => {
    if (!mounted) return changeDraft(props.storage.local, target, change)
    const previous = draft()
    const next = change(previous)
    setDraft(next)
    await saveDraft(props.storage.local, target, next, previous)
  }

  // Added on a line of its own after any text already there, as the desktop's composer adds it. It
  // never sends.
  props.insertRef?.(async (value) => {
    typed = true
    try {
      await apply((current) => {
        const before = current.text && !current.text.endsWith('\n') ? `${current.text}\n` : current.text
        return { ...current, text: `${before}${value}` }
      })
      return { ok: true }
    } catch {
      return { ok: false, reason: 'Browser storage is full, so the text may not survive closing the sidebar.' }
    }
  })

  const text = () => draft().text
  const captures = () => draft().captures ?? []
  const edit = (value: string) => {
    typed = true
    setNote(null)
    void apply((current) => ({ ...current, text: value })).catch(() =>
      setNote('Browser storage is full, so this draft may not survive closing the sidebar.'),
    )
  }

  // A capture the Node already holds is deleted there too, unless another capture in this draft has the
  // same content: the Node keeps one attachment per task and content. The Node refuses to delete an
  // attachment a turn has sent, so a capture that went with an unconfirmed send stays safe.
  const remove = (removed: PageCapture) => {
    setNote(null)
    void apply((current) => ({
      ...current,
      captures: (current.captures ?? []).filter((other) => other.id !== removed.id),
    }))
    const attachmentId = attachmentOf(removed)
    if (attachmentId && !captures().some((other) => attachmentOf(other) === attachmentId))
      void props.client
        .call({ op: 'attachment.delete', nodeId: target.nodeId, taskId: target.taskId, attachmentId })
        .catch(() => undefined)
  }

  // Each file goes to the Node the moment it's added, as the desktop composer sends them, so the draft
  // keeps only its name. The Node reads the bytes and refuses a type it doesn't take, with the reason.
  const attach = async (files: readonly File[]) => {
    if (!files.length || attaching()) return
    setAttaching(true)
    setNote(null)
    try {
      for (const file of files) {
        if (file.size > ATTACHMENT_MAX_BYTES)
          throw new CaptureFailure('limit', `${file.name} is over the 10 MB limit for one file.`)
        const capture = (attachmentId: string, mediaType: string, byteSize: number): PageCapture => ({
          id: crypto.randomUUID(),
          kind: 'file',
          url: '',
          title: file.name || 'Pasted file',
          capturedAt: Date.now(),
          mediaType,
          byteSize,
          attachmentId,
        })
        // Says which limit the file would pass before sending any bytes.
        withCapture(captures(), capture('', file.type, file.size))
        const { attachment } = await props.client.call({
          op: 'attachment.upload',
          nodeId: target.nodeId,
          taskId: target.taskId,
          filename: (file.name || 'Pasted file').slice(-200),
          mediaType: file.type || 'application/octet-stream',
          data: await base64(file),
        })
        // The same bytes added twice come back as the same attachment, which the draft holds once.
        await apply((current) =>
          (current.captures ?? []).some((other) => attachmentOf(other) === attachment.id)
            ? current
            : {
                ...current,
                captures: withCapture(
                  current.captures ?? [],
                  capture(attachment.id, attachment.mediaType, attachment.byteSize),
                ),
              },
        )
      }
    } catch (error) {
      if (!mounted) return
      setNote(
        error instanceof CaptureFailure
          ? error.message
          : errorGuidance(error instanceof CallFailure ? error : new CallFailure('node_error', String(error))),
      )
    } finally {
      if (mounted) setAttaching(false)
    }
  }
  let picker!: HTMLInputElement
  // Only a drag that carries files is taken; dragged text still drops into the message box.
  const carriesFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files')

  const retrying = () => {
    const pending = draft().pending
    return (
      !!pending &&
      pending.text === text().trim() &&
      sameIds(
        pending.captures,
        captures().map((c) => c.id),
      )
    )
  }

  const send = async (event: SubmitEvent) => {
    event.preventDefault()
    const message = text().trim()
    const sent = captures()
    if ((!message && !sent.length) || sending() || attaching() || props.blocked) return
    const ids = sent.map((capture) => capture.id)
    // The same text and captures as an unconfirmed send go with that send's key, so the Node makes at
    // most one turn.
    const key = retrying() ? draft().pending!.key : crypto.randomUUID()
    setSending(true)
    setNote(null)
    let stage: 'upload' | 'submit' = 'upload'
    try {
      await apply((current) => ({ ...current, pending: { key, text: message, captures: ids } }))
      // Each screenshot's attachment is stored the moment the Node names it, so a retry reuses it.
      const attachmentIds = new Map<string, string>()
      for (const capture of sent) {
        if (capture.kind !== 'screenshot') continue
        let attachmentId = capture.attachmentId
        if (!attachmentId) {
          const uploaded = await props.client.call({
            op: 'attachment.upload',
            nodeId: target.nodeId,
            taskId: target.taskId,
            filename: `Screenshot of ${new URL(capture.url).hostname || 'page'}.jpg`,
            mediaType: capture.mediaType,
            data: screenshotData(capture),
          })
          attachmentId = uploaded.attachment.id
          const id = attachmentId
          await apply((current) => ({
            ...current,
            captures: (current.captures ?? []).map((other) =>
              other.id === capture.id ? { ...other, attachmentId: id } : other,
            ),
          }))
        }
        attachmentIds.set(capture.id, attachmentId)
      }
      stage = 'submit'
      await props.client.call({
        op: 'turn.submit',
        nodeId: target.nodeId,
        sessionId: target.sessionId,
        input: turnInput(message, sent, attachmentIds),
        key,
      })
      await apply(acknowledged(message, ids))
    } catch (error) {
      if (!mounted) return
      const failure = error instanceof CallFailure ? error : new CallFailure('node_error', String(error))
      if (isUncertain(failure.code))
        setNote(
          stage === 'upload'
            ? "The Node didn't confirm a screenshot upload. Retry sends it again, and the Node keeps one copy."
            : "The Node didn't confirm this message, so it may have arrived. The conversation was read again; if the message isn't there, Retry sends it once, never twice.",
        )
      else if (failure.code === 'not_selected') setNote('That Node is no longer selected, so nothing was sent.')
      else setNote(errorGuidance(failure))
    } finally {
      if (mounted) setSending(false)
      props.settled()
    }
  }

  return (
    <form
      class="composer"
      classList={{ dropping: dropping() }}
      onSubmit={(event) => void send(event)}
      onDragOver={(event) => {
        if (!carriesFiles(event)) return
        event.preventDefault()
        setDropping(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={(event) => {
        if (!carriesFiles(event)) return
        event.preventDefault()
        setDropping(false)
        void attach([...(event.dataTransfer?.files ?? [])])
      }}
    >
      {props.activity}
      <Show when={captures().length}>
        {/* Each capture is a chip; opening it shows exactly what goes to the agent. */}
        <ul class="chips" aria-label="Captures">
          <For each={captures()}>
            {(capture) => {
              const [thumb, setThumb] = createSignal(capture.kind === 'screenshot' ? capture.dataUrl : null)
              if (capture.kind === 'file' && capture.mediaType.startsWith('image/'))
                void props.preview?.(capture.attachmentId).then(setThumb)
              return (
                <li class="chip" data-testid="capture">
                  <details>
                    <summary>
                      <Show when={thumb()}>
                        {(source) => (
                          <img
                            class="thumb"
                            src={source()}
                            alt={capture.kind === 'screenshot' ? `Screenshot of ${capture.title}` : capture.title}
                          />
                        )}
                      </Show>
                      <strong>
                        {CAPTURE_NAMES[capture.kind]}
                        {' · '}
                        {capture.title}
                      </strong>
                    </summary>
                    <Show when={capture.url}>
                      <span class="quiet">{capture.url}</span>
                    </Show>
                    <Show when={capture.kind === 'selection' && capture.text}>
                      {(selected) => <blockquote>{selected()}</blockquote>}
                    </Show>
                    <Show when={capture.kind === 'context' && capture.content}>
                      {(content) => <pre class="context">{content()}</pre>}
                    </Show>
                  </details>
                  <IconButton
                    icon="x"
                    label={`Remove ${CAPTURE_NAMES[capture.kind]}: ${capture.title}`}
                    disabled={sending()}
                    onPress={() => remove(capture)}
                  />
                </li>
              )
            }}
          </For>
        </ul>
      </Show>
      <div class="field">
        <textarea
          ref={box}
          name="message"
          rows={expanded() ? 18 : 3}
          maxLength={TURN_TEXT_MAX_CHARS}
          placeholder={props.blocked ?? 'Ask the agent…'}
          value={text()}
          onInput={(event) => edit(event.currentTarget.value)}
          onKeyDown={keys}
          onPaste={(event) => {
            const files = [...(event.clipboardData?.files ?? [])]
            if (!files.length) return
            event.preventDefault()
            void attach(files)
          }}
        />
        <IconButton
          icon={expanded() ? 'minimize-2' : 'maximize-2'}
          label={expanded() ? 'Collapse the message box' : 'Expand the message box'}
          pressed={expanded()}
          tip={expanded() ? 'Collapse' : 'Expand'}
          tipKey={formatChord('meta+shift+enter')}
          onPress={() => setExpanded((open) => !open)}
        />
      </div>
      <Toolbar variant="actions" size="sm">
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])]
            event.currentTarget.value = ''
            void attach(files)
          }}
        />
        <IconButton
          icon="paperclip"
          label="Attach files"
          tip="Attach files"
          busy={attaching()}
          disabled={attaching() || sending()}
          onPress={() => picker.click()}
        />
        <ToolbarSpacer />
        <Text emphasis="muted">
          <Kbd size="xs">{formatChord('shift+enter')}</Kbd> for newline
        </Text>
        <Button
          submit
          variant="solid"
          tone="accent"
          size="sm"
          busy={sending()}
          disabled={(!text().trim() && !captures().length) || attaching() || props.blocked !== null}
        >
          {retrying() ? 'Retry' : 'Send'}
        </Button>
      </Toolbar>
      {/* The placeholder says why sending is off, until a draft in the box hides it. */}
      <Show when={note() ?? (text() || captures().length ? props.blocked : null)}>
        {(shown) => <p class="notice">{shown()}</p>}
      </Show>
    </form>
  )
}
