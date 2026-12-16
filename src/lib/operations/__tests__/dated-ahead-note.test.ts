/**
 * The approval card's note when a staged booking or rättelse dates a
 * verifikat after today (datedAheadNote in ../preview-warnings-note.ts): on
 * a proposal the approval is the click past the warning the dashboard's doors
 * ask. Pinned here on the three operations that carry it, from their dry
 * run's preview.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { journalEntriesCorrectMetadata, journalEntriesRedate } from '../journal-entries'
import { transactionsBulkBook } from '../transactions'
import { datedAheadNote } from '../preview-warnings-note'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-16T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

const extrasOf = (op: { mcp?: { stage?: { extras?: (input: Record<string, unknown>, preview: Record<string, unknown>) => unknown } } }) =>
  op.mcp!.stage!.extras!

const NOTE = 'Verifikationen är daterad 2027-01-20, efter dagens datum 2026-12-16. Stäm av datumet mot underlaget.'

describe('datedAheadNote', () => {
  it('notes a date after today, and nothing for today, an unchanged date or no date', () => {
    expect(datedAheadNote('2027-01-20')).toEqual({ complianceNote: NOTE })
    expect(datedAheadNote('2026-12-16')).toEqual({})
    expect(datedAheadNote('2027-01-20', '2027-01-20')).toEqual({})
    expect(datedAheadNote(undefined)).toEqual({})
  })
})

describe('the staged proposals that carry it', () => {
  it('a metadata rättelse that moves the date after today', () => {
    const extras = extrasOf(journalEntriesCorrectMetadata)
    expect(extras({}, { old_entry_date: '2026-12-10', new_entry_date: '2027-01-20' })).toEqual({ complianceNote: NOTE })
    expect(extras({}, { old_entry_date: '2027-01-20', new_entry_date: '2027-01-20' })).toEqual({})
    expect(extras({}, { old_entry_date: '2026-12-10', new_entry_date: '2026-12-12' })).toEqual({})
  })

  it('a verifikat moved to a date after today', () => {
    const extras = extrasOf(journalEntriesRedate)
    expect(extras({}, { old_entry_date: '2026-12-10', new_entry_date: '2027-01-20' })).toEqual({ complianceNote: NOTE })
    expect(extras({}, { old_entry_date: '2026-12-10', new_entry_date: '2026-11-30' })).toEqual({})
  })

  it('a new samlingsverifikat dated after today, never a link to one already posted', () => {
    const extras = extrasOf(transactionsBulkBook)
    expect(extras({}, { mode: 'create_new', tx_date: '2027-01-20' })).toMatchObject({ complianceNote: NOTE, periodDate: '2027-01-20' })
    expect(extras({}, { mode: 'create_new', tx_date: '2026-12-16' })).not.toHaveProperty('complianceNote')
    expect(extras({}, { mode: 'link_existing', tx_date: '2027-01-20', existing_entry_date: '2027-01-20' })).not.toHaveProperty('complianceNote')
  })
})
