import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusFirst, helpTriggersLast } from '../dialog-keyboard'

const read = (path: string) => readFileSync(join(__dirname, path), 'utf8')

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * Eleven dialogs (the four verifikat rättelse dialogs, the match dialogs,
 * Koppla bank, ...) opened with the keyboard focus on the help "?" after the
 * title: Radix focuses the first tabbable, and convention 7 puts the "?"
 * there. The focus now starts on the first field.
 */
describe('helpTriggersLast', () => {
  const element = (name: string, help = false) => ({
    name,
    hasAttribute: (attribute: string) => help && attribute === 'data-help-trigger',
  })
  const names = (order: ReturnType<typeof element>[] | null) => order?.map((e) => e.name) ?? null

  it('moves the help "?" behind the first field', () => {
    const order = helpTriggersLast([element('help', true), element('description'), element('date'), element('close')])
    expect(names(order)).toEqual(['description', 'date', 'close', 'help'])
  })

  it('skips every help "?" in the dialog', () => {
    const order = helpTriggersLast([element('help', true), element('field-help', true), element('amount')])
    expect(names(order)).toEqual(['amount', 'help', 'field-help'])
  })

  it('leaves a dialog without a help "?" to Radix', () => {
    expect(helpTriggersLast([element('tab'), element('date')])).toBeNull()
  })

  it('still focuses the "?" when it is all there is', () => {
    expect(names(helpTriggersLast([element('help', true)]))).toEqual(['help'])
  })
})

describe('focusFirst', () => {
  type Fake = { tagName: string; focus: () => void; select: ReturnType<typeof vi.fn> }
  function setup() {
    const doc: { activeElement: unknown } = { activeElement: null }
    vi.stubGlobal('document', doc)
    const make = (tagName: string, shown = true): Fake => {
      const fake: Fake = {
        tagName,
        select: vi.fn(),
        focus: () => {
          // An element that is not shown refuses the focus.
          if (shown) doc.activeElement = fake
        },
      }
      return fake
    }
    return { doc, make }
  }

  it('focuses the first field and selects its text, as Radix does', () => {
    const { doc, make } = setup()
    const input = make('INPUT')
    const container = make('DIV')
    expect(focusFirst([input, make('BUTTON')], container)).toBe(input)
    expect(doc.activeElement).toBe(input)
    expect(input.select).toHaveBeenCalledOnce()
  })

  it('passes over a candidate that is not shown', () => {
    const { doc, make } = setup()
    const hidden = make('INPUT', false)
    const button = make('BUTTON')
    expect(focusFirst([hidden, button], make('DIV'))).toBe(button)
    expect(doc.activeElement).toBe(button)
    expect(button.select).not.toHaveBeenCalled()
  })

  it('focuses the dialog itself when nothing takes the focus', () => {
    const { doc, make } = setup()
    const container = make('DIV')
    expect(focusFirst([make('INPUT', false)], container)).toBe(container)
    expect(doc.activeElement).toBe(container)
  })
})

describe('the dialog wiring', () => {
  const dialog = read('../dialog.tsx')

  it('runs a dialog\'s own onOpenAutoFocus first and skips the "?" only when it did not choose', () => {
    expect(dialog).toContain('onOpenAutoFocus?.(event)')
    expect(dialog).toContain('if (!event.defaultPrevented) focusPastHelpTrigger(event)')
  })

  it('marks the help "?" so the dialog can tell it apart', () => {
    expect(read('../help-popover.tsx')).toContain('data-help-trigger=""')
  })
})
