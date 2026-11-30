import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PrefKeys } from '@acorn/plugin-api/client'
import { defaultAgentSessionDefaults } from '../../shared/sessionDefaults'
import { startupContextInjection } from './startupContext'

// Settings → Agents → Harnesses and defaults. What is pinned: every harness shows whether this machine
// can run it, the terminal's startup-context switch lives here and writes core's preference, the
// transcript row says it belongs to this device, and a default that seeds new sessions says how to
// change an open one.

const mocks = vi.hoisted(() => ({
  prefs: {} as Record<string, string>,
  providers: [
    {
      id: 'claude',
      profileId: 'claude-code',
      label: 'Claude Code',
      installed: true,
      executableVersion: '2.1.0',
      executable: '/home/owner/.local/bin/claude',
      authenticated: true,
      diagnostics: [],
      configOptions: [],
      accounts: [{ name: 'work', authenticated: false, loginCommand: "CLAUDE_CONFIG_DIR='/a/work' claude auth login" }],
      defaultAccount: 'work',
    },
    {
      id: 'codex',
      profileId: 'codex',
      label: 'Codex',
      installed: false,
      authenticated: null,
      diagnostics: [],
      configOptions: [],
    },
  ],
  hidden: [] as string[],
  saveStartup: vi.fn(async (_client: unknown, _on: boolean) => true),
  writeDefaults: vi.fn(async (_client: unknown, current: object, patch: object) => ({ ...current, ...patch })),
  providerRead: vi.fn(),
  cacheWrite: vi.fn(),
}))
vi.mock('@tanstack/solid-query', () => ({
  createQuery: (options: () => { queryKey: readonly string[] }) => ({
    get data() {
      const key = options().queryKey
      if (key.includes('session-defaults')) return { ...defaultAgentSessionDefaults(), hiddenProviders: mocks.hidden }
      if (key.includes('providers')) return mocks.providers
      if (key.includes('model-backends'))
        return {
          backends: [
            {
              id: 'harness:claude',
              kind: 'harness',
              label: 'Claude Code',
              models: [{ id: 'opus', label: 'Opus' }],
              defaultModelId: 'opus',
            },
          ],
          missing: [],
        }
      return mocks.prefs
    },
  }),
  useQueryClient: () => ({ setQueryData: mocks.cacheWrite }),
}))
vi.mock('./startupContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./startupContext')>()),
  saveStartupContextInjection: (client: unknown, on: boolean) => mocks.saveStartup(client, on),
}))
vi.mock('./sessionDefaultsClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sessionDefaultsClient')>()),
  writeAgentSessionDefaults: (client: unknown, current: object, patch: object) =>
    mocks.writeDefaults(client, current, patch),
}))
vi.mock('../sessions/managedClient', () => ({
  managedAgentApi: {
    providers: async (force?: boolean) => {
      mocks.providerRead(force)
      return mocks.providers
    },
  },
}))

const { default: AgentSessionDefaultsSettings } = await import('./AgentSessionDefaultsSettings')

let host: HTMLElement
let dispose: (() => void) | undefined
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const row = (label: string) =>
  [...host.querySelectorAll('.ui-setting-row')].find((each) =>
    each.querySelector('.ui-setting-label')?.textContent?.startsWith(label),
  )

const mount = () => {
  host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <AgentSessionDefaultsSettings />, host)
}
const remount = async () => {
  dispose?.()
  host.remove()
  mount()
  await settle()
}

beforeEach(() => {
  mocks.prefs = {}
  mocks.hidden = []
  mocks.saveStartup.mockClear()
  mocks.writeDefaults.mockClear()
  mocks.providerRead.mockClear()
  mocks.cacheWrite.mockClear()
  mount()
})
afterEach(() => {
  dispose?.()
  host.remove()
})

describe('the harnesses and defaults page', () => {
  it('says which harnesses this machine can run', async () => {
    await settle()
    expect(row('Claude Code')?.textContent).toContain('Version 2.1.0.')
    expect(row('Claude Code')?.textContent).toContain('/home/owner/.local/bin/claude')
    expect(row('Codex')?.querySelector('[aria-label="Not installed"]')).not.toBeNull()
  })

  it('refreshes harness discovery and shares the result with other provider pickers', async () => {
    await settle()
    const refresh = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Refresh harnesses')!
    refresh.click()
    await settle()
    expect(mocks.providerRead).toHaveBeenLastCalledWith(true)
    expect(mocks.cacheWrite).toHaveBeenCalledWith(['agents', 'providers'], mocks.providers)
  })

  it('switches a harness out of New, but not the only one that can start a session', async () => {
    await settle()
    const shown = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="Show ${label} in New"]`)!
    // Neither can start here: Claude Code's only account is signed out and Codex isn't installed.
    expect(shown('Claude Code').checked).toBe(true)
    expect(shown('Claude Code').disabled).toBe(false)
    shown('Claude Code').click()
    await settle()
    expect(mocks.writeDefaults).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      hiddenProviders: ['claude'],
    })

    mocks.hidden = ['claude']
    const codex = mocks.providers[1]!
    mocks.providers[1] = { ...codex, installed: true, authenticated: true } as typeof codex
    try {
      await remount()
      expect(shown('Claude Code').checked).toBe(false)
      expect(shown('Codex').disabled).toBe(true)
    } finally {
      mocks.providers[1] = codex
    }
  })

  it("shows a signed-out account's sign-in command", async () => {
    await settle()
    expect(row('Claude Code · work')?.textContent).toContain("CLAUDE_CONFIG_DIR='/a/work' claude auth login")
    expect(row('Add a Claude Code account')).toBeDefined()
  })

  it('draws the startup-context switch on for an untouched preference and writes a change to it', async () => {
    await settle()
    const toggle = row('Send task context at startup')!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(toggle.checked).toBe(true)
    expect(row('Send task context at startup')?.textContent).toContain('On for new sessions only')
    toggle.click()
    await settle()
    expect(mocks.saveStartup).toHaveBeenCalledWith(expect.anything(), false)
  })

  it('marks generation and tool call defaults as this device’s', () => {
    expect(row('Generate with')?.querySelector('.ui-setting-scope')?.textContent).toBe('This device')
    expect(row('Generate with')?.textContent).toContain('Opus')
    expect(row('Tool call display')?.querySelector('.ui-setting-scope')?.textContent).toBe('This device')
    expect(row('Carry my last session')?.querySelector('.ui-setting-scope')).toBeFalsy()
  })
})

describe('the startup-context preference', () => {
  it('is on unless the reader has said not to, which is what an opt-out means', () => {
    expect(startupContextInjection(undefined)).toBe(true)
    expect(startupContextInjection({ [PrefKeys.startupContextInjection]: 'true' })).toBe(true)
    // Only an explicit `false` turns it off. Anything else is a value nobody chose.
    expect(startupContextInjection({ [PrefKeys.startupContextInjection]: 'false' })).toBe(false)
    expect(startupContextInjection({ [PrefKeys.startupContextInjection]: 'nonsense' })).toBe(true)
  })
})
