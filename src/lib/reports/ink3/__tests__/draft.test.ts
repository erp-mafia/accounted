import { describe, expect, it } from 'vitest'
import { ink3DraftAfterRead, ink3DraftFromInputs, ink3DraftUnsaved, type Ink3Draft } from '../draft'
import type { Ink3Inputs } from '../types'

const stored: Ink3Inputs = {
  allmannyttig: true,
  accountTreatments: { '3010': 'taxable', '3990': 'exempt' },
  fieldOverrides: { '7.1': 5000, '8.4': true },
  firstPage: { '1.3': 1200 },
}

/** The page as it runs: Spara sends `sent`, its answer lands, then the reload lands. */
function saveThenReload(
  sent: Ink3Draft,
  answer: Ink3Inputs,
  typedDuringSave: (d: Ink3Draft) => Ink3Draft,
  typedDuringReload: (d: Ink3Draft) => Ink3Draft,
  reloaded: Ink3Inputs = answer,
) {
  const afterSave = ink3DraftAfterRead(answer, typedDuringSave(sent), sent)
  const afterReload = ink3DraftAfterRead(reloaded, typedDuringReload(afterSave), ink3DraftFromInputs(answer))
  return { afterSave, afterReload }
}

const same = (d: Ink3Draft) => d

describe('ink3DraftAfterRead', () => {
  it('keeps a figure typed while Spara saves, through the answer and the reload, and it stays unsaved', () => {
    const sent = ink3DraftFromInputs(stored)
    const typed = (d: Ink3Draft) => ({ ...d, values: { ...d.values, '7.1': '6000' } })
    const { afterSave, afterReload } = saveThenReload(sent, stored, typed, same)

    expect(afterSave.values['7.1']).toBe('6000')
    expect(ink3DraftUnsaved(afterSave, stored)).toBe(true)
    expect(afterReload.values['7.1']).toBe('6000')
    expect(ink3DraftUnsaved(afterReload, stored)).toBe(true)
  })

  it('keeps a figure typed while the page reloads after the save, and it stays unsaved', () => {
    const sent = ink3DraftFromInputs(stored)
    const typed = (d: Ink3Draft) => ({ ...d, firstPage: { ...d.firstPage, '1.4': '300' } })
    const { afterReload } = saveThenReload(sent, stored, same, typed)

    expect(afterReload.firstPage['1.4']).toBe('300')
    expect(ink3DraftUnsaved(afterReload, stored)).toBe(true)
  })

  it('keeps a cleared figure, a changed treatment and a changed statement made during the save', () => {
    const sent = ink3DraftFromInputs(stored)
    const typed = (d: Ink3Draft): Ink3Draft => {
      const values = { ...d.values }
      delete values['8.4']
      return { ...d, allmannyttig: false, values, treatments: { ...d.treatments, '3010': 'shared' } }
    }
    const { afterReload } = saveThenReload(sent, stored, typed, same)

    expect(afterReload.values).not.toHaveProperty('8.4')
    expect(afterReload.treatments['3010']).toBe('shared')
    expect(afterReload.allmannyttig).toBe(false)
    expect(ink3DraftUnsaved(afterReload, stored)).toBe(true)
  })

  it('shows what the save sent as the server stored it, and nothing is unsaved', () => {
    const sent: Ink3Draft = { ...ink3DraftFromInputs(stored), values: { '7.1': '5 000', '8.4': true } }
    const { afterSave, afterReload } = saveThenReload(sent, stored, same, same)

    expect(afterSave).toEqual(ink3DraftFromInputs(stored))
    expect(ink3DraftUnsaved(afterSave, stored)).toBe(false)
    expect(ink3DraftUnsaved(afterReload, stored)).toBe(false)
  })

  it('takes a reload that reads something new where nothing was typed', () => {
    const sent = ink3DraftFromInputs(stored)
    const reloaded: Ink3Inputs = { ...stored, fieldOverrides: { ...stored.fieldOverrides, '7.2': 40 } }
    const typed = (d: Ink3Draft) => ({ ...d, values: { ...d.values, '7.1': '6000' } })
    const { afterReload } = saveThenReload(sent, stored, typed, same, reloaded)

    expect(afterReload.values['7.2']).toBe('40')
    expect(afterReload.values['7.1']).toBe('6000')
  })
})
