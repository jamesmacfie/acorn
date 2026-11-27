import { render } from 'solid-js/web'
import { createSignal } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentSession } from '../../contract/wire.ts'

// Attach, end to end through the platform seam. The stub is a host on `window.acorn` rather than a
// mocked module, so what this drives is the real `pickFiles` — the button, the seam's dispatch, and
// the upload the bytes end up in are all the shipped code.

vi.mock('@tanstack/solid-query', () => ({ createQuery: () => ({ data: undefined }) }))

const uploadAttachment = vi.fn(async (_taskId: string, file: File) => ({
  id: 'att-1',
  filename: file.name,
  mediaType: file.type,
  byteSize: file.size,
}))
const patch = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({}))
vi.mock('../sessions/managedClient', () => ({
  managedAgentApi: {
    uploadAttachment: (taskId: string, file: File) => uploadAttachment(taskId, file),
    attachment: async () => null,
    removeAttachment: async () => ({ removed: true }),
    patch: (...args: unknown[]) => patch(...args),
    cancel: async () => ({}),
  },
}))

// Every route the composer reads on its own, so a test can see which ones it asked for and when.
const readJson = vi.fn(async (_path: string): Promise<unknown> => [])
vi.mock('@acorn/plugin-api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@acorn/plugin-api/client')>()),
  readJson: (path: string) => readJson(path),
}))

const { default: AgentComposer } = await import('./AgentComposer')
const { clearComposerDrafts } = await import('./composerState')
const { selectManagedSession } = await import('../sessions/managedSelection')

const session = {
  id: 's1',
  taskId: 't1',
  title: 'A session',
  config: {},
  runtimeState: 'ready',
  controller: 'acorn',
} as unknown as AgentSession

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  vi.unstubAllGlobals()
  uploadAttachment.mockClear()
  readJson.mockClear()
  patch.mockReset()
  // The draft outlives the render: it is the session's, in a module map (`composerDraftState`), so
  // one test's attachment is the next one's starting state.
  clearComposerDrafts()
})

const mount = (
  options: {
    session?: () => AgentSession
    autoFocus?: boolean
    disabled?: boolean
    onSessionUpdated?: (session: AgentSession) => void
  } = {},
) => {
  const host = document.createElement('div')
  document.body.append(host)
  cleanups.push(
    render(
      () => (
        <AgentComposer
          session={options.session?.() ?? session}
          autoFocus={options.autoFocus}
          disabled={options.disabled}
          onSessionUpdated={options.onSessionUpdated ?? (() => {})}
          onSent={() => {}}
        />
      ),
      host,
    ),
  )
  cleanups.push(() => host.remove())
  return host
}

const attachButton = (host: HTMLElement) =>
  [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('Attach'))!

describe('composer navigation focus', () => {
  it('focuses on entry and session changes without taking focus on metadata updates', async () => {
    const [current, setCurrent] = createSignal(session)
    const host = mount({ session: current, autoFocus: true })
    const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message agent"]')!
    await vi.waitFor(() => expect(document.activeElement).toBe(field))

    const attach = attachButton(host)
    attach.focus()
    setCurrent({ ...session, title: 'Updated title' })
    await new Promise<void>((resolve) => queueMicrotask(resolve))
    expect(document.activeElement).toBe(attach)

    setCurrent({ ...session, id: 's2' })
    await vi.waitFor(() => expect(document.activeElement).toBe(field))
    attach.focus()
    selectManagedSession('t1', 's2')
    await vi.waitFor(() => expect(document.activeElement).toBe(field))
  })

  it('focuses when returning to a session while another surface shows its composer', async () => {
    mount()
    const host = mount({ autoFocus: true })
    const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message agent"]')!
    await vi.waitFor(() => expect(document.activeElement).toBe(field))
    cleanups.splice(0).forEach((dispose) => dispose())

    const returned = mount({ autoFocus: true })
    await vi.waitFor(() => expect(document.activeElement).toBe(returned.querySelector('textarea')))
  })

  it('leaves focus alone for a disabled composer', async () => {
    const focused = document.createElement('button')
    document.body.append(focused)
    cleanups.push(() => focused.remove())
    focused.focus()
    mount({ autoFocus: true, disabled: true })
    await new Promise<void>((resolve) => queueMicrotask(resolve))
    expect(document.activeElement).toBe(focused)
  })
})

describe('attaching files', () => {
  it('keeps the message field focused after a pasted image finishes uploading', async () => {
    const host = mount()
    const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message agent"]')!
    field.focus()
    const image = new File(['image'], 'pasted.png', { type: 'image/png' })
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { files: [image] } })

    field.dispatchEvent(paste)

    await vi.waitFor(() => expect(host.textContent).toContain('pasted.png'))
    expect(document.activeElement).toBe(field)
  })

  it('uploads the bytes the host dialog returned', async () => {
    const pick = vi.fn(async (_options: { accept?: readonly string[] }) => [
      { name: 'notes.md', type: 'text/markdown', bytes: new Uint8Array([104, 105]) },
    ])
    vi.stubGlobal('window', Object.assign(globalThis.window, { acorn: { files: { pick, save: vi.fn() } } }))

    const host = mount()
    attachButton(host).click()
    await vi.waitFor(() => expect(uploadAttachment).toHaveBeenCalled())

    // Bare extensions, no dots and no media types: the one spelling every host can honour.
    expect(pick.mock.calls[0]?.[0]).toMatchObject({ accept: expect.arrayContaining(['md', 'png', 'pdf']) })
    const [taskId, file] = uploadAttachment.mock.calls[0]!
    expect(taskId).toBe('t1')
    expect(file.name).toBe('notes.md')
    expect(file.type).toBe('text/markdown')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([104, 105]))
  })

  it('shows what one composer attached in every composer open on the session', async () => {
    const pick = vi.fn(async () => [{ name: 'notes.md', type: 'text/markdown', bytes: new Uint8Array([104, 105]) }])
    vi.stubGlobal('window', Object.assign(globalThis.window, { acorn: { files: { pick, save: vi.fn() } } }))

    // What the Workflows run pane and the Agent pane are, side by side on one session.
    const first = mount()
    const second = mount()
    attachButton(first).click()

    await vi.waitFor(() => expect(second.textContent).toContain('notes.md'))
    expect(first.textContent).toContain('notes.md')
    // One upload, and one durable draft. Two component copies of the array would mean two writers of
    // the session's localStorage key, and an upload that vanishes when the other pane saves.
    expect(uploadAttachment).toHaveBeenCalledTimes(1)
  })

  it("shows the Node's reason when it turns a file down", async () => {
    uploadAttachment.mockRejectedValueOnce(new Error('Unsupported attachment type.'))
    const host = mount()
    const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message agent"]')!
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', {
      value: { files: [new File(['x'], 'tabs.gp5', { type: 'application/octet-stream' })] },
    })

    field.dispatchEvent(paste)

    await vi.waitFor(() =>
      expect(host.textContent).toContain('Unable to upload tabs.gp5. Unsupported attachment type.'),
    )
  })

  it('uploads nothing when the owner dismisses the dialog', async () => {
    vi.stubGlobal(
      'window',
      Object.assign(globalThis.window, { acorn: { files: { pick: async () => [], save: vi.fn() } } }),
    )
    const host = mount()
    attachButton(host).click()
    await Promise.resolve()
    expect(uploadAttachment).not.toHaveBeenCalled()
  })
})

describe('unguarded commands warning', () => {
  it('draws the danger border and warning mark only while the mode skips both sandbox and approval', async () => {
    const withMode = (value: string) =>
      ({
        ...session,
        config: {
          configOptions: [
            {
              id: 'mode',
              label: 'Mode',
              category: 'mode',
              currentValue: value,
              values: [
                { value: 'default', label: 'Default' },
                { value: 'bypassPermissions', label: 'Bypass Permissions' },
              ],
            },
          ],
        },
      }) as unknown as AgentSession
    const [current, setCurrent] = createSignal(withMode('bypassPermissions'))
    const host = mount({ session: current })
    const box = host.querySelector<HTMLElement>('.ui-mentionfield')!
    const mark = () => host.querySelector('button[aria-label="Commands run without a sandbox or approval"]')

    expect(box.dataset.tone).toBe('danger')
    expect(mark()?.getAttribute('data-tip-sub')).toContain('Set Mode to Auto or Default')

    setCurrent(withMode('default'))
    await vi.waitFor(() => expect(box.dataset.tone).toBeUndefined())
    expect(mark()).toBeNull()
  })
})

// A model or reasoning pick shows before the node answers. Any other option can be a permission mode,
// so the select waits for the node instead and is disabled meanwhile.
describe('changing a session option', () => {
  const option = (id: string, category: string, currentValue: string) => ({
    id,
    label: id,
    category,
    currentValue,
    values: [
      { value: 'a', label: `${id} A` },
      { value: 'b', label: `${id} B` },
    ],
  })
  const withOptions = (model: string, mode = 'a') =>
    ({
      ...session,
      config: { configOptions: [option('model', 'model', model), option('mode', 'mode', mode)] },
    }) as unknown as AgentSession
  const native = (host: HTMLElement, index: number) => host.querySelectorAll<HTMLSelectElement>('select')[index]!
  // What the trigger buttons say, which is what a person reads. The hidden native select keeps
  // whatever the test wrote into it.
  const shown = (host: HTMLElement) =>
    [...host.querySelectorAll('button')].map((button) => button.textContent?.replace('▾', '').trim())
  const choose = (select: HTMLSelectElement, value: string) => {
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const deferred = () => {
    let settle!: { resolve: (value: unknown) => void; reject: (error: Error) => void }
    const promise = new Promise((resolve, reject) => (settle = { resolve, reject }))
    return { promise, ...settle }
  }

  it('shows a model pick at once and keeps it when the node agrees', async () => {
    const [current, setCurrent] = createSignal(withOptions('a'))
    const host = mount({ session: current, onSessionUpdated: setCurrent })
    const answer = deferred()
    patch.mockReturnValueOnce(answer.promise)

    choose(native(host, 0), 'b')
    await vi.waitFor(() => expect(shown(host)).toContain('model B'))

    answer.resolve(withOptions('b'))
    await vi.waitFor(() => expect(current().config.configOptions).toEqual(withOptions('b').config.configOptions))
    expect(shown(host)).toContain('model B')
  })

  it("puts a model pick back and shows the node's error when it refuses", async () => {
    const host = mount({ session: () => withOptions('a') })
    const answer = deferred()
    patch.mockReturnValueOnce(answer.promise)

    choose(native(host, 0), 'b')
    await vi.waitFor(() => expect(shown(host)).toContain('model B'))

    answer.reject(new Error("Provider did not advertise value 'b' for 'model'."))
    await vi.waitFor(() => expect(shown(host)).toContain('model A'))
    expect(host.textContent).toContain("Provider did not advertise value 'b'")
  })

  it('waits for the node before showing a mode, with the select disabled meanwhile', async () => {
    const [current, setCurrent] = createSignal(withOptions('a', 'a'))
    const host = mount({ session: current, onSessionUpdated: setCurrent })
    const answer = deferred()
    patch.mockReturnValueOnce(answer.promise)

    choose(native(host, 1), 'b')
    await vi.waitFor(() => expect(native(host, 1).disabled).toBe(true))
    expect(shown(host)).toContain('mode A')

    answer.resolve(withOptions('a', 'b'))
    await vi.waitFor(() => expect(native(host, 1).disabled).toBe(false))
    expect(shown(host)).toContain('mode B')
  })
})
