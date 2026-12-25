import { describe, expect, it } from 'vitest'
import { VAT_DRAFT_RETENTION_DAYS, vatDraftDeletionDay, vatDraftPastRetention } from '../vat-draft-retention'

// Tjänstebeskrivning API för Momsdeklaration 1.6, 2.2: a draft is "tas bort
// efter 30 dagar från den tidpunkt då det lästes in om ingen under den tiden
// arbetat med deklarationsutkastet eller skrivit under det".
describe('vatDraftPastRetention', () => {
  const now = new Date('2026-07-01T08:30:00Z')

  it('is 30 days, as the tjänstebeskrivning has said since dokumentversion 1.3', () => {
    expect(VAT_DRAFT_RETENTION_DAYS).toBe(30)
  })

  it('says to ask once more than 30 days have passed since the lock', () => {
    expect(vatDraftPastRetention('2026-06-01T08:29:59Z', now)).toBe(true)
    expect(vatDraftPastRetention('2026-05-25T07:00:00.000Z', now)).toBe(true)
  })

  it('not at or before 30 days', () => {
    expect(vatDraftPastRetention('2026-06-01T08:30:00Z', now)).toBe(false)
    expect(vatDraftPastRetention('2026-06-30T08:30:00Z', now)).toBe(false)
  })

  it('not for a missing or unreadable time', () => {
    expect(vatDraftPastRetention(null, now)).toBe(false)
    expect(vatDraftPastRetention(undefined, now)).toBe(false)
    expect(vatDraftPastRetention('igår', now)).toBe(false)
  })
})

describe('vatDraftDeletionDay', () => {
  it('is the Swedish day 30 days after the lock', () => {
    expect(vatDraftDeletionDay('2026-12-08T10:00:00Z')).toBe('2027-01-07')
    // 23:30 UTC on 1 June is already 2 June in Sweden.
    expect(vatDraftDeletionDay('2026-06-01T23:30:00Z')).toBe('2026-07-02')
  })

  it('is unknown for a missing or unreadable time', () => {
    expect(vatDraftDeletionDay(null)).toBeNull()
    expect(vatDraftDeletionDay('igår')).toBeNull()
  })
})
