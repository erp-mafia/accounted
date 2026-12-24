import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { waitsForAnswer } from '../dialog'

/**
 * Three dialogs in four disable Avbryt while their action runs, but the X,
 * Escape and a click outside still closed most of them. The answer then came
 * to a closed dialog: a payment refused with "ser redan ut att vara bokförd,
 * bokför ändå?" was neither booked nor asked about. The three now follow
 * Avbryt.
 */
describe('waitsForAnswer', () => {
  type Fake = { disabled: boolean; busy?: boolean }
  const panel = (footer: Fake[]) =>
    ({
      querySelectorAll: (selector: string) =>
        selector === '[data-dialog-footer] button'
          ? footer.map(({ disabled, busy }) => ({ disabled, getAttribute: (name: string) => (name === 'aria-busy' && busy ? 'true' : null) }))
          : [],
    }) as unknown as Element
  const running: Fake = { disabled: true, busy: true }

  it('waits while the primary runs and Avbryt is disabled', () => {
    expect(waitsForAnswer(panel([{ disabled: true }, running]))).toBe(true)
    // "Spara utkast" and "Bokför", both held by the one that runs.
    expect(waitsForAnswer(panel([{ disabled: true }, { disabled: true }, running]))).toBe(true)
  })

  it('does not wait before the press, or once the answer is there', () => {
    expect(waitsForAnswer(panel([{ disabled: false }, { disabled: false }]))).toBe(false)
    // A primary that cannot be pressed yet runs nothing.
    expect(waitsForAnswer(panel([{ disabled: false }, { disabled: true }]))).toBe(false)
    expect(waitsForAnswer(panel([{ disabled: true }, { disabled: true }]))).toBe(false)
  })

  it('leaves a dialog open to leaving when it says so: Avbryt stays enabled, or there is none', () => {
    expect(waitsForAnswer(panel([{ disabled: false }, running]))).toBe(false)
    expect(waitsForAnswer(panel([running]))).toBe(false)
    expect(waitsForAnswer(panel([]))).toBe(false)
    expect(waitsForAnswer(null)).toBe(false)
  })
})

describe('DialogContent', () => {
  const source = readFileSync(join(__dirname, '../dialog.tsx'), 'utf8')

  it('holds all three ways out while it waits', () => {
    expect(source).toContain('if (waitsForAnswer(close.current?.parentElement)) event.preventDefault()')
    expect(source.match(/holdWhileWaiting\(event\)/g)).toHaveLength(2)
    expect(source).toContain('<DialogCloseButton ref={close} onClick={holdWhileWaiting} />')
  })

  it('knows the row with the buttons: DialogFooter, and ConfirmationDialog\'s own', () => {
    expect(source).toContain('data-dialog-footer=""')
    expect(readFileSync(join(__dirname, '../confirmation-dialog.tsx'), 'utf8')).toContain('data-dialog-footer=""')
  })
})
