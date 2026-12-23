import { describe, expect, it } from 'vitest'
import {
  ink3AfterDiscard,
  ink3AfterFailedSave,
  ink3AfterReload,
  ink3AfterSave,
  ink3DraftFromInputs,
  ink3DraftUnsaved,
  type Ink3Draft,
  type Ink3Editing,
} from '../draft'
import type { Ink3Inputs } from '../types'

const stored: Ink3Inputs = {
  allmannyttig: true,
  accountTreatments: { '3010': 'taxable', '3990': 'exempt' },
  fieldOverrides: { '7.1': 5000, '8.4': true },
  firstPage: { '1.3': 1200 },
}

type Edit = (d: Ink3Draft) => Ink3Draft

const opened = () => ink3AfterReload(null, stored)
const type = (e: Ink3Editing, edit: Edit): Ink3Editing => ({ ...e, draft: edit(e.draft) })
const press = (e: Ink3Editing): Ink3Editing => ({ ...e, sent: e.draft })
const unsaved = (e: Ink3Editing) => ink3DraftUnsaved(e.draft, e.saved)
const value =
  (code: string, text: string): Edit =>
  (d) => ({ ...d, values: { ...d.values, [code]: text } })

describe('the INK3 draft through Spara and the reload after it', () => {
  it('keeps a figure typed while Spara saves, through the answer and the reload, and it stays unsaved', () => {
    const afterSave = ink3AfterSave(type(press(opened()), value('7.1', '6000')), stored)
    expect(afterSave.draft.values['7.1']).toBe('6000')
    expect(unsaved(afterSave)).toBe(true)

    const afterReload = ink3AfterReload(afterSave, stored)
    expect(afterReload.draft.values['7.1']).toBe('6000')
    expect(unsaved(afterReload)).toBe(true)
  })

  it('keeps a figure typed while the page reloads after the save, and it stays unsaved', () => {
    const afterSave = ink3AfterSave(press(opened()), stored)
    const typed = type(afterSave, (d) => ({ ...d, firstPage: { ...d.firstPage, '1.4': '300' } }))
    const afterReload = ink3AfterReload(typed, stored)

    expect(afterReload.draft.firstPage['1.4']).toBe('300')
    expect(unsaved(afterReload)).toBe(true)
  })

  it('keeps a cleared figure, a changed treatment and a changed statement made during the save', () => {
    const typed = type(press(opened()), (d) => {
      const values = { ...d.values }
      delete values['8.4']
      return { ...d, allmannyttig: false, values, treatments: { ...d.treatments, '3010': 'shared' } }
    })
    const { draft, saved } = ink3AfterReload(ink3AfterSave(typed, stored), stored)

    expect(draft.values).not.toHaveProperty('8.4')
    expect(draft.treatments['3010']).toBe('shared')
    expect(draft.allmannyttig).toBe(false)
    expect(ink3DraftUnsaved(draft, saved)).toBe(true)
  })

  it('shows what the save sent as the server stored it, and nothing is unsaved', () => {
    const afterSave = ink3AfterSave(press(type(opened(), value('7.1', '5 000'))), stored)

    expect(afterSave).toEqual({ saved: stored, draft: ink3DraftFromInputs(stored), sent: null })
    expect(unsaved(afterSave)).toBe(false)
    expect(unsaved(ink3AfterReload(afterSave, stored))).toBe(false)
  })

  it('takes a reload that reads something new where nothing was typed', () => {
    const elsewhere: Ink3Inputs = { ...stored, fieldOverrides: { ...stored.fieldOverrides, '7.2': 40 } }
    const { draft } = ink3AfterReload(type(opened(), value('7.1', '6000')), elsewhere)

    expect(draft.values['7.2']).toBe('40')
    expect(draft.values['7.1']).toBe('6000')
  })

  describe('a reload that lands while a second save is in flight', () => {
    const second: Ink3Inputs = { ...stored, fieldOverrides: { ...stored.fieldOverrides, '7.1': 6000 } }

    it('does not turn a figure stored by someone else into an edit made here', () => {
      const elsewhere: Ink3Inputs = { ...stored, fieldOverrides: { ...stored.fieldOverrides, '7.2': 40 } }
      const saving = press(type(opened(), value('7.1', '6000')))
      const afterSave = ink3AfterSave(ink3AfterReload(saving, elsewhere), second)

      expect(afterSave.draft).toEqual(ink3DraftFromInputs(second))
      expect(unsaved(afterSave)).toBe(false)
      expect(unsaved(ink3AfterReload(afterSave, second))).toBe(false)
    })

    it('keeps a figure put back to its old value after Spara was pressed', () => {
      const saving = press(type(opened(), value('7.1', '6000')))
      const putBack = type(saving, value('7.1', '5000'))
      const afterSave = ink3AfterSave(ink3AfterReload(putBack, second), second)

      expect(afterSave.draft.values['7.1']).toBe('5000')
      expect(unsaved(afterSave)).toBe(true)
    })

    it('is taken when that save fails, so what is stored shows as stored', () => {
      const elsewhere: Ink3Inputs = { ...stored, fieldOverrides: { ...stored.fieldOverrides, '7.2': 40 } }
      const saving = press(type(opened(), value('7.1', '6000')))
      const failed = ink3AfterFailedSave(ink3AfterReload(saving, elsewhere))

      expect(failed).toMatchObject({ saved: elsewhere, sent: null })
      expect(failed.draft.values).toMatchObject({ '7.1': '6000', '7.2': '40' })
      expect(unsaved(failed)).toBe(true)
    })

    it('keeps a figure put back to its old value when only the answer of that save was lost', () => {
      const saving = press(type(opened(), value('7.1', '6000')))
      const putBack = type(saving, value('7.1', '5000'))
      const readFirst = ink3AfterFailedSave(ink3AfterReload(putBack, second))
      const failedFirst = ink3AfterReload(ink3AfterFailedSave(putBack), second)

      for (const after of [readFirst, failedFirst]) {
        expect(after.draft.values['7.1']).toBe('5000')
        expect(unsaved(after)).toBe(true)
      }
    })
  })

  it('keeps the typed figure unsaved, and Spara open, after a failed save', () => {
    const failed = ink3AfterFailedSave(press(type(opened(), value('7.1', '6000'))))

    expect(failed).toMatchObject({ saved: stored, sent: null })
    expect(failed.draft.values['7.1']).toBe('6000')
    expect(unsaved(failed)).toBe(true)
  })

  it('takes a reload that lands after Ångra as stored, also when a save failed before it', () => {
    const elsewhere: Ink3Inputs = { ...stored, fieldOverrides: { ...stored.fieldOverrides, '7.1': 7000 } }
    const discarded = ink3AfterDiscard(ink3AfterFailedSave(press(type(opened(), value('7.1', '6000')))))
    const afterReload = ink3AfterReload(discarded, elsewhere)

    expect(discarded.draft).toEqual(ink3DraftFromInputs(stored))
    expect(afterReload.draft.values['7.1']).toBe('7000')
    expect(unsaved(afterReload)).toBe(false)
  })

  it('has nothing unsaved when a figure is cleared and typed again', () => {
    const retyped = type(opened(), (d) => {
      const values = { ...d.values }
      delete values['7.1']
      return { ...d, values: { ...values, '7.1': '5000' } }
    })

    expect(unsaved(retyped)).toBe(false)
  })
})
