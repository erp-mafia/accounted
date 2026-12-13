/**
 * When a self-saving field of the Noter and Förvaltningsberättelse steps has
 * an edit left to save. The case that matters: text A is stored, a save of B
 * runs, and the field is typed back to A before the step is left. A has to
 * be saved after B, or B is what the årsredovisning keeps.
 */
import { describe, expect, it } from 'vitest'
import { editNeedsSave, fieldCommit, fieldTextAfterSave } from '../saved-value'

const trimmed = (a: string, b: string) => a.trim() === b.trim()

describe('editNeedsSave', () => {
  it('saves an edit that differs from the saved value when no save runs', () => {
    expect(editNeedsSave('B', 'A', null, Object.is)).toBe(true)
  })

  it('saves nothing when the field holds the saved value and no save runs', () => {
    expect(editNeedsSave('A', 'A', null, Object.is)).toBe(false)
  })

  it('does not send the value a running save already carries', () => {
    expect(editNeedsSave('B', 'A', { value: 'B' }, Object.is)).toBe(false)
  })

  it('saves an edit made after the running save was sent', () => {
    expect(editNeedsSave('C', 'A', { value: 'B' }, Object.is)).toBe(true)
  })

  it('saves an edit back to the earlier value while another value is on its way', () => {
    expect(editNeedsSave('A', 'A', { value: 'B' }, Object.is)).toBe(true)
  })

  it('compares the way the save does', () => {
    expect(editNeedsSave('A ', 'A', null, trimmed)).toBe(false)
    expect(editNeedsSave('B ', 'A', { value: 'B' }, trimmed)).toBe(false)
    expect(editNeedsSave('A ', 'A', { value: 'B' }, trimmed)).toBe(true)
  })
})

/**
 * The typed fields of the Företaget and Resultatdisposition steps (the
 * dividend, the board's own disposition text, the revisionsbolag, the
 * building share): what typed text survives a save. A refused save used to
 * take the text with it, since the field let it go the moment it was left.
 */
describe('fieldCommit', () => {
  it('sends a value that differs from the one stored', () => {
    expect(fieldCommit(150_000, null, null)).toBe('send')
    expect(fieldCommit(150_000, 100_000, null)).toBe('send')
  })

  it('sends nothing for the value stored, or the one on its way', () => {
    expect(fieldCommit(150_000, 150_000, null)).toBe('unchanged')
    expect(fieldCommit(null, null, null)).toBe('unchanged')
  })

  it('waits for the save already carrying the value, though that value reads as stored while it is out', () => {
    // "Klar" right after the text was left: the save the leaving sent is the one to wait for.
    expect(fieldCommit('Eget förslag', 'Eget förslag', { value: 'Eget förslag' })).toBe('join')
  })

  it('sends a value typed after the running save was sent', () => {
    expect(fieldCommit(50_000, 150_000, { value: 150_000 })).toBe('send')
  })

  it('sends the stored value typed back while a save of another is on its way, on a page that shows only what is stored', () => {
    // The one-page view's comparison figures: 200 is on its way, the page still shows 100, and 100 is typed back.
    expect(fieldCommit(100, 100, { value: 200 })).toBe('send')
  })

  it('sends a refused value again, though it reads as stored while another save of the year keeps it on the page', () => {
    // The dividend was refused while the text's save was still out: the page shows the dividend as sent.
    expect(fieldCommit(150_000, 150_000, null, true)).toBe('send')
    expect(fieldCommit(150_000, 150_000, null, false)).toBe('unchanged')
  })

  it('waits for a running save of the refused value rather than sending it twice', () => {
    expect(fieldCommit(150_000, 150_000, { value: 150_000 }, true)).toBe('join')
  })
})

describe('fieldTextAfterSave', () => {
  it('lets the text go once its save is stored, and the field shows the stored value', () => {
    expect(fieldTextAfterSave('150000', '150000', true)).toBeNull()
  })

  it('keeps the text as typed when its save is refused', () => {
    expect(fieldTextAfterSave('150000', '150000', false)).toBe('150000')
  })

  it('keeps what was typed while the save ran, stored or not', () => {
    expect(fieldTextAfterSave('160000', '150000', true)).toBe('160000')
    expect(fieldTextAfterSave('160000', '150000', false)).toBe('160000')
  })

  it('leaves a field put back to the stored value meanwhile (Escape) as it is', () => {
    expect(fieldTextAfterSave(null, '150000', false)).toBeNull()
  })
})
