/**
 * When a self-saving field of the Noter and Förvaltningsberättelse steps has
 * an edit left to save. The case that matters: text A is stored, a save of B
 * runs, and the field is typed back to A before the step is left. A has to
 * be saved after B, or B is what the årsredovisning keeps.
 */
import { describe, expect, it } from 'vitest'
import { editNeedsSave } from '../saved-value'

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
