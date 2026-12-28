import { describe, expect, it } from 'vitest'
import { includeAllState, setIncludeAll, settleLookup, startPlacing, stopPlacing, typeManualRef } from '../UnderlagImportWizard'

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
  const byName = { candidates: [candidate('A7')], status: 'needs_confirmation' as const }
  const found = { id: 'row', ...byName, found: byName, manual: false, targetId: 'A7' as string | null, selected: true }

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

  it('goes back to what the filename found, not to a verifikat placed by hand before', () => {
    const placed = { ...found, candidates: [candidate('D1')], targetId: 'D1', manual: true }
    const back = { ...placed, ...startPlacing(), ...stopPlacing(placed) }
    expect(back).toMatchObject({ ...byName, targetId: 'A7', manual: false, selected: false })

    const unread = { candidates: [], status: 'unparsed' as const }
    expect(stopPlacing({ found: unread })).toMatchObject({ ...unread, targetId: null, manual: false })
  })

  it('takes the answer of the lookup the row waits for, and no answer the person has moved on from', () => {
    const waiting = { ...found, ...startPlacing(), manualRef: 'D1', lookup: 1 as number | null }
    const answer = { targetId: 'D1', selected: true, manual: true, placing: false }
    expect(settleLookup(waiting, 1, answer)).toMatchObject({ ...answer, lookup: null })

    // Typed on, left the field empty, opened it again, or asked for another reference.
    for (const since of [typeManualRef('D12'), stopPlacing(waiting), startPlacing(), { lookup: 2 }]) {
      const row = { ...waiting, ...since }
      expect(settleLookup(row, 1, answer)).toBe(row)
    }
  })

  it('proposes nothing when several were found, or the only one is in a locked year', () => {
    const back = (...candidates: ReturnType<typeof candidate>[]) =>
      stopPlacing({ found: { candidates, status: 'ambiguous' } }).targetId
    expect(back(candidate('A7'), candidate('B7'))).toBeNull()
    expect(back(candidate('A7', true))).toBeNull()
  })
})
