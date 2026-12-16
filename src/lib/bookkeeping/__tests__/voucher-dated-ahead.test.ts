import { describe, expect, it } from 'vitest'
import { voucherDatedAheadWarning } from '../voucher-dated-ahead'

// 2026-12-14 at noon in Stockholm.
const now = new Date('2026-12-14T11:00:00Z')

describe('voucherDatedAheadWarning', () => {
  it('warns about a verifikat dated after today, with both dates', () => {
    const warning = voucherDatedAheadWarning('2027-01-20', { now })
    expect(warning).toMatchObject({ code: 'VOUCHER_DATED_AHEAD', details: { entry_date: '2027-01-20', today: '2026-12-14' } })
    expect(warning?.message_sv).toContain('2027-01-20')
    expect(warning?.message_en).toContain('2026-12-14')
  })

  it('leaves today and earlier days alone', () => {
    expect(voucherDatedAheadWarning('2026-12-14', { now })).toBeNull()
    expect(voucherDatedAheadWarning('2026-11-30', { now })).toBeNull()
  })

  it('reads today as the Swedish day: past midnight in Stockholm, still the evening before in UTC', () => {
    const justAfterMidnight = new Date('2026-12-14T23:30:00Z')
    expect(voucherDatedAheadWarning('2026-12-15', { now: justAfterMidnight })).toBeNull()
    expect(voucherDatedAheadWarning('2026-12-16', { now: justAfterMidnight })?.code).toBe('VOUCHER_DATED_AHEAD')
  })

  it('does not ask again about a rättelse that keeps its original\'s date', () => {
    expect(voucherDatedAheadWarning('2026-12-31', { replacesEntryDate: '2026-12-31', now })).toBeNull()
    expect(voucherDatedAheadWarning('2027-01-20', { replacesEntryDate: '2026-12-01', now })?.code).toBe('VOUCHER_DATED_AHEAD')
  })

  it('says nothing without a date', () => {
    expect(voucherDatedAheadWarning('', { now })).toBeNull()
  })
})
