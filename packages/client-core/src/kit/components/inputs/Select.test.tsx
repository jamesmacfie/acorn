import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Select } from '../primitives'

let dispose: (() => void) | undefined
let host: HTMLElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  host.remove()
  for (const surface of document.querySelectorAll('.ui-popover')) surface.remove()
})

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve))
const row = (value: string) => document.querySelector<HTMLButtonElement>(`.ui-select-list [data-value="${value}"]`)!
const card = () => document.querySelector<HTMLElement>('.ui-select-detail')

describe('Select chips and detail', () => {
  it('draws chips and a card that follows the pointer and focus, then falls back to the value', async () => {
    dispose = render(
      () => (
        <Select
          label="Model"
          value="opus"
          options={[
            { value: 'haiku', label: 'Haiku', chips: ['$'], detail: 'Fastest.' },
            { value: 'opus', label: 'Opus', chips: ['$$$'], detail: 'Most capable.' },
            { value: 'plain', label: 'Plain' },
          ]}
        />
      ),
      host,
    )
    host.querySelector<HTMLButtonElement>('button.ui-select')!.click()
    await flush()

    expect(row('haiku').querySelector('.ui-badge')?.textContent).toBe('$')
    expect(card()?.textContent).toBe('Most capable.')
    expect(row('opus').getAttribute('aria-describedby')).toBe(card()?.id)

    row('haiku').dispatchEvent(new Event('pointerenter'))
    expect(card()?.textContent).toBe('Fastest.')

    // A row with no detail hides the card rather than leaving the last one up.
    row('plain').dispatchEvent(new Event('pointerenter'))
    expect(card()).toBeNull()

    document.querySelector('.ui-select-list')!.dispatchEvent(new Event('pointerleave'))
    row('haiku').focus()
    expect(card()?.textContent).toBe('Fastest.')
  })
})
