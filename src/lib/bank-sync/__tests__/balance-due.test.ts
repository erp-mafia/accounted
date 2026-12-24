import { describe, expect, it } from 'vitest'
import { accountReadAt, balanceReadDue, BALANCE_MAX_AGE_MS } from '../balance-due'
import { SYNC_COOLDOWN_MS } from '../trigger-sync-contract'

const now = Date.parse('2026-12-19T10:00:00Z')
const readAt = (ageMs: number) => new Date(now - ageMs).toISOString()

describe('balanceReadDue', () => {
  it('spares the daily budget in the background until the stored balance is 12 hours old', () => {
    expect(balanceReadDue({ balanceUpdatedAt: readAt(0), personPresent: false, now })).toBe(false)
    expect(balanceReadDue({ balanceUpdatedAt: readAt(BALANCE_MAX_AGE_MS - 1), personPresent: false, now })).toBe(false)
    expect(balanceReadDue({ balanceUpdatedAt: readAt(BALANCE_MAX_AGE_MS), personPresent: false, now })).toBe(true)
  })

  it('reads for a person, however fresh the stored balance is', () => {
    expect(balanceReadDue({ balanceUpdatedAt: readAt(0), personPresent: true, now })).toBe(true)
  })

  it('reads when the stored time says nothing: missing, malformed or in the future', () => {
    for (const balanceUpdatedAt of [null, undefined, '', 'not a time', readAt(-60_000)]) {
      expect(balanceReadDue({ balanceUpdatedAt, personPresent: false, now })).toBe(true)
    }
  })
})

describe('accountReadAt', () => {
  const syncedAt = readAt(0)

  it('is the connection\'s sync while the account\'s balance is as young as a sync leaves it', () => {
    for (const age of [0, BALANCE_MAX_AGE_MS, BALANCE_MAX_AGE_MS + SYNC_COOLDOWN_MS]) {
      expect(accountReadAt({ syncedAt, balanceUpdatedAt: readAt(age) })).toBe(syncedAt)
    }
  })

  it('is the account\'s own balance time when the sync passed the account by', () => {
    const balanceUpdatedAt = readAt(BALANCE_MAX_AGE_MS + SYNC_COOLDOWN_MS + 1)
    expect(accountReadAt({ syncedAt, balanceUpdatedAt })).toBe(balanceUpdatedAt)
  })

  it('goes by the connection when the balance time says nothing, and is null when it never synced', () => {
    for (const balanceUpdatedAt of [null, undefined, '', 'not a time']) {
      expect(accountReadAt({ syncedAt, balanceUpdatedAt })).toBe(syncedAt)
    }
    expect(accountReadAt({ syncedAt: null, balanceUpdatedAt: readAt(0) })).toBeNull()
  })
})
