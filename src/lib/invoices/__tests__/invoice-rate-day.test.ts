import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoiceRateDay } from '../invoice-rate-day'

describe('invoiceRateDay', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T08:00:00Z') })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is the invoice date, or the delivery date when the invoice states one', () => {
    expect(invoiceRateDay({ invoice_date: '2026-12-10' })).toBe('2026-12-10')
    expect(invoiceRateDay({ invoice_date: '2026-12-10', delivery_date: null })).toBe('2026-12-10')
    expect(invoiceRateDay({ invoice_date: '2026-12-10', delivery_date: '' })).toBe('2026-12-10')
    expect(invoiceRateDay({ invoice_date: '2026-12-10', delivery_date: '2026-11-30' })).toBe('2026-11-30')
    expect(invoiceRateDay({ invoice_date: '2026-12-28' })).toBe('2026-12-28')
  })

  it.each(['2026-12-29', '2027-01-01', '2027-01-04'])('is today for a day up to a week ahead (%s)', (day) => {
    expect(invoiceRateDay({ invoice_date: day })).toBe('2026-12-28')
    expect(invoiceRateDay({ invoice_date: '2026-12-10', delivery_date: day })).toBe('2026-12-28')
  })

  it('stays the day itself further ahead, which has no rate yet', () => {
    expect(invoiceRateDay({ invoice_date: '2027-01-05' })).toBe('2027-01-05')
  })

  it('takes today from the Swedish calendar', () => {
    // 00:30 on New Year's Day in Stockholm, still 31 December in UTC.
    vi.setSystemTime(new Date('2026-12-31T23:30:00Z'))
    expect(invoiceRateDay({ invoice_date: '2027-01-08' })).toBe('2027-01-01')
  })
})
