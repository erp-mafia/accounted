import { describe, expect, it } from 'vitest'
import { importedVoucherDatedAhead } from '../imported-voucher-dated-ahead'

describe('importedVoucherDatedAhead', () => {
  it('is true for a voucher dated after the Swedish day its import wrote it', () => {
    expect(importedVoucherDatedAhead({ entry_date: '2026-12-31', created_at: '2026-10-01T08:29:36.92227+00:00' })).toBe(true)
    expect(importedVoucherDatedAhead({ entry_date: '2026-10-02', created_at: '2026-10-01T21:00:00+00:00' })).toBe(true)
  })

  it('is false for a voucher dated on or before that day', () => {
    expect(importedVoucherDatedAhead({ entry_date: '2026-09-30', created_at: '2026-10-01T08:29:36.92227+00:00' })).toBe(false)
    expect(importedVoucherDatedAhead({ entry_date: '2026-10-01', created_at: '2026-10-01T08:29:36.92227+00:00' })).toBe(false)
  })

  it('reads the day in Stockholm, not UTC', () => {
    // 22:30 UTC on 30 September is 1 October in Stockholm.
    expect(importedVoucherDatedAhead({ entry_date: '2026-10-01', created_at: '2026-09-30T22:30:00+00:00' })).toBe(false)
  })

  it('counts a voucher without a created_at', () => {
    expect(importedVoucherDatedAhead({ entry_date: '2026-12-31', created_at: null })).toBe(false)
    expect(importedVoucherDatedAhead({ entry_date: '2026-12-31' })).toBe(false)
  })
})
