import { describe, expect, it } from 'vitest'
import { includeAllState, setIncludeAll, startPlacing, stopPlacing } from '../UnderlagImportWizard'

const candidate = (id: string, period_locked = false) => ({
  journal_entry_id: id,
  voucher_label: id,
  source_voucher_label: id,
  entry_date: '2024-07-07',
  description: null,
  period_locked,
})

// A name that starts with a bare number can find nothing but wrong verifikat.
// The person names another one, and the wrong one must not slip through.
describe('underlag review: naming another verifikat than the filename found', () => {
  const found = { id: 'row', candidates: [candidate('A7')], targetId: 'A7' as string | null, selected: true }

  it('lets go of the found verifikat at once, also for "tick every row"', () => {
    const placing = { ...found, ...startPlacing() }
    expect(placing.targetId).toBeNull()
    expect(setIncludeAll([placing], true)[0].selected).toBe(false)
    expect(includeAllState([placing])).toBe('none')
  })

  it('goes back to the found verifikat, unticked, when the field is left empty', () => {
    expect({ ...found, ...startPlacing(), ...stopPlacing(found) }).toMatchObject({
      placing: false,
      targetId: 'A7',
      selected: false,
    })
  })

  it('proposes nothing when several were found, or the only one is in a locked year', () => {
    expect(stopPlacing({ candidates: [candidate('A7'), candidate('B7')] }).targetId).toBeNull()
    expect(stopPlacing({ candidates: [candidate('A7', true)] }).targetId).toBeNull()
  })
})
