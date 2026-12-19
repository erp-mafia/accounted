import { describe, it, expect } from 'vitest'
import { lastPostedMonth, rememberPostedMonth, voucherDateNotice } from '../voucher-date-notice'

const Y2025 = { id: 'p-2025', name: 'Räkenskapsår 2025' }
const Y2026 = { id: 'p-2026', name: 'Räkenskapsår 2026' }

/** A new verifikat as it opens: today's date, with a year picked in the sidebar. */
const base = { entryDate: '2026-12-19', dateIsStated: false, datePeriod: Y2026, workingPeriod: Y2026 }

describe('voucherDateNotice', () => {
  it("names both years when today's date lands outside the year picked in the sidebar", () => {
    expect(voucherDateNotice({ ...base, workingPeriod: Y2025 })).toEqual({
      kind: 'other_year',
      year: '2026',
      working: '2025',
    })
  })

  it('names both years for an earlier year too', () => {
    expect(voucherDateNotice({ ...base, entryDate: '2025-12-19', datePeriod: Y2025 })).toEqual({
      kind: 'other_year',
      year: '2025',
      working: '2026',
    })
  })

  it('compares räkenskapsår, not calendar years', () => {
    const broken = { id: 'p-broken', name: 'Räkenskapsår 2025/2026' }
    for (const entryDate of ['2025-09-01', '2026-03-01']) {
      expect(voucherDateNotice({ ...base, entryDate, datePeriod: broken, workingPeriod: broken })).toBeNull()
    }
  })

  it('keeps a name the person wrote whole', () => {
    const own = { id: 'p-own', name: 'Förlängt första år' }
    expect(voucherDateNotice({ ...base, workingPeriod: own })).toMatchObject({ working: 'Förlängt första år' })
  })

  it('is silent in the picked year, on all years, and when no year holds the date', () => {
    expect(voucherDateNotice(base)).toBeNull()
    expect(voucherDateNotice({ ...base, workingPeriod: null })).toBeNull()
    expect(voucherDateNotice({ ...base, datePeriod: null, workingPeriod: Y2025, previousMonth: '2025-11' })).toBeNull()
    expect(voucherDateNotice({ ...base, entryDate: '', workingPeriod: Y2025 })).toBeNull()
  })

  it('is silent on a date stated by what is being booked', () => {
    expect(
      voucherDateNotice({ ...base, dateIsStated: true, workingPeriod: Y2025, previousMonth: '2026-01' }),
    ).toBeNull()
  })

  it('says another month than the verifikat before, also on all years', () => {
    const notice = { kind: 'other_month', previous: '2026-11', current: '2026-12' }
    expect(voucherDateNotice({ ...base, previousMonth: '2026-11' })).toEqual(notice)
    expect(voucherDateNotice({ ...base, workingPeriod: null, previousMonth: '2026-11' })).toEqual(notice)
    expect(voucherDateNotice({ ...base, previousMonth: '2026-12' })).toBeNull()
  })

  it('says the year alone when both differ', () => {
    expect(voucherDateNotice({ ...base, workingPeriod: Y2025, previousMonth: '2025-12' })?.kind).toBe('other_year')
  })
})

describe('the month of the verifikat booked before', () => {
  it('is there for the next form, per company', () => {
    expect(lastPostedMonth('c-1')).toBeNull()
    rememberPostedMonth('c-1', '2026-11-03')
    expect(lastPostedMonth('c-1')).toBe('2026-11')
    expect(lastPostedMonth('c-2')).toBeNull()
    rememberPostedMonth('c-1', '2026-12-01')
    expect(lastPostedMonth('c-1')).toBe('2026-12')
  })

  it('keeps nothing without a company or a date', () => {
    rememberPostedMonth(undefined, '2026-11-03')
    rememberPostedMonth('c-3', '')
    expect(lastPostedMonth(undefined)).toBeNull()
    expect(lastPostedMonth('c-3')).toBeNull()
  })
})
