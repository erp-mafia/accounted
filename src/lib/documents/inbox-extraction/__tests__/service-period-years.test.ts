import { describe, it, expect } from 'vitest'
import { settleServicePeriodYears, SERVICE_PERIOD_RULE } from '@/lib/documents/inbox-extraction/service-period-years'
import { statedServicePeriod } from '@/lib/bookkeeping/accruals/stated-period'

const read = (invoiceDate: string | null, servicePeriodStart: string | null, servicePeriodEnd: string | null) =>
  settleServicePeriodYears({ invoiceDate, servicePeriodStart, servicePeriodEnd, invoiceNumber: '1001' })

const period = (result: { invoice: { servicePeriodStart?: string | null; servicePeriodEnd?: string | null } }) => [
  result.invoice.servicePeriodStart,
  result.invoice.servicePeriodEnd,
]

describe('settleServicePeriodYears', () => {
  describe('a period printed with its years', () => {
    it('is returned as the same object, untouched', () => {
      const invoice = { invoiceDate: '2027-02-15', servicePeriodStart: '2027-03-01', servicePeriodEnd: '2027-06-30' }
      const result = settleServicePeriodYears(invoice)
      expect(result.invoice).toBe(invoice)
      expect(result.settledBy).toBeNull()
    })

    it('leaves a reading without a period, and one with keys left out, as it was', () => {
      const none = { invoiceDate: '2027-02-15', servicePeriodStart: null, servicePeriodEnd: null }
      expect(settleServicePeriodYears(none).invoice).toBe(none)
      const leftOut = { invoiceDate: '2027-02-15' }
      expect(settleServicePeriodYears(leftOut).invoice).toBe(leftOut)
      expect('servicePeriodStart' in settleServicePeriodYears(leftOut).invoice).toBe(false)
    })

    it('leaves a value that is not a day without a year to the reader that checks dates', () => {
      const odd = { invoiceDate: '2027-02-15', servicePeriodStart: '--3-1', servicePeriodEnd: '03-01' }
      expect(settleServicePeriodYears(odd).invoice).toBe(odd)
    })
  })

  describe('neither boundary printed with a year: the invoice date settles it', () => {
    it('reads "1 mars - 30 juni" on an invoice of 15 February as this year, billed in advance', () => {
      const result = read('2027-02-15', '--03-01', '--06-30')
      expect(period(result)).toEqual(['2027-03-01', '2027-06-30'])
      expect(result.settledBy).toBe('invoice_date')
      // The rest of the invoice is kept.
      expect(result.invoice.invoiceNumber).toBe('1001')
    })

    it('puts "1 januari - 31 mars" on a December invoice in the year ahead', () => {
      expect(period(read('2026-12-15', '--01-01', '--03-31'))).toEqual(['2027-01-01', '2027-03-31'])
    })

    it('keeps "1 mars - 30 juni" on a July invoice in the same year, billed afterwards', () => {
      expect(period(read('2027-07-05', '--03-01', '--06-30'))).toEqual(['2027-03-01', '2027-06-30'])
    })

    it('takes the period the invoice date lies in', () => {
      expect(period(read('2027-04-10', '--03-01', '--06-30'))).toEqual(['2027-03-01', '2027-06-30'])
    })

    it('lets "1 november - 28 februari" cross the year, before it starts and inside it', () => {
      expect(period(read('2026-10-20', '--11-01', '--02-28'))).toEqual(['2026-11-01', '2027-02-28'])
      expect(period(read('2027-01-10', '--11-01', '--02-28'))).toEqual(['2026-11-01', '2027-02-28'])
    })

    it('reads a year billed shortly before it starts as the year ahead, not the year the invoice falls in', () => {
      expect(period(read('2027-02-20', '--03-01', '--02-28'))).toEqual(['2027-03-01', '2028-02-28'])
    })

    it('places 29 February in a leap year', () => {
      expect(period(read('2028-02-10', '--12-01', '--02-29'))).toEqual(['2027-12-01', '2028-02-29'])
    })

    it('gives no period when its 29 February lands outside a leap year, never the next leap year', () => {
      const result = read('2027-02-10', '--12-01', '--02-29')
      expect(period(result)).toEqual([null, null])
      expect(result.settledBy).toBe('unplaced')
    })

    it('gives no period without an invoice date, or with one that is not a date', () => {
      expect(period(read(null, '--03-01', '--06-30'))).toEqual([null, null])
      expect(period(read('2027-02-30', '--03-01', '--06-30'))).toEqual([null, null])
      expect(read(null, '--03-01', '--06-30').settledBy).toBe('unplaced')
    })

    it('gives no period when no year starts near the invoice date, holds it or ended near it', () => {
      // March to April on an invoice of 1 September: ended 124 days before, the next starts in 182.
      expect(period(read('2027-09-01', '--03-01', '--04-30'))).toEqual([null, null])
    })

    it('gives no period for a day no year has', () => {
      expect(period(read('2027-02-15', '--02-30', '--06-30'))).toEqual([null, null])
    })
  })

  describe('a month printed without its year or a day', () => {
    it('starts on its first day and ends on its last, in the year it lands in', () => {
      expect(period(read('2027-02-15', '--03', '--06'))).toEqual(['2027-03-01', '2027-06-30'])
    })

    it('ends February on the 29th in a leap year and on the 28th otherwise', () => {
      expect(period(read('2027-10-20', '--11', '--02'))).toEqual(['2027-11-01', '2028-02-29'])
      expect(period(read('2026-10-20', '--11', '--02'))).toEqual(['2026-11-01', '2027-02-28'])
    })

    it('keeps a printed 28 February as printed, also in a leap year', () => {
      expect(period(read('2027-10-20', '--11-01', '--02-28'))).toEqual(['2027-11-01', '2028-02-28'])
    })

    it('takes its year from the other boundary', () => {
      expect(period(read(null, '--03', '2027-06-30'))).toEqual(['2027-03-01', '2027-06-30'])
      expect(period(read(null, '2027-11-01', '--02'))).toEqual(['2027-11-01', '2028-02-29'])
    })

    it('mixes with a printed day', () => {
      expect(period(read('2027-02-15', '--03-15', '--06'))).toEqual(['2027-03-15', '2027-06-30'])
    })

    it('leaves a month that is no month to the reader that checks dates', () => {
      const odd = { invoiceDate: '2027-02-15', servicePeriodStart: '--13', servicePeriodEnd: '--06-30' }
      // The end is a day without a year; the start no form this module reads, so it cannot be anchored.
      expect(period(settleServicePeriodYears(odd))).toEqual(['--13', null])
    })
  })

  describe('one boundary printed with its year: the other takes its year from it', () => {
    it('reads "1 mars - 30 juni 2027" as 2027-03-01 to 2027-06-30', () => {
      const result = read('2027-02-15', '--03-01', '2027-06-30')
      expect(period(result)).toEqual(['2027-03-01', '2027-06-30'])
      expect(result.settledBy).toBe('other_boundary')
    })

    it('starts "1 november - 28 februari 2027" in 2026', () => {
      expect(period(read(null, '--11-01', '2027-02-28'))).toEqual(['2026-11-01', '2027-02-28'])
    })

    it('ends "1 mars 2027 - 30 juni" in 2027, and "15 juni 2027 - 14 juni" in 2028', () => {
      expect(period(read(null, '2027-03-01', '--06-30'))).toEqual(['2027-03-01', '2027-06-30'])
      expect(period(read(null, '2027-06-15', '--06-14'))).toEqual(['2027-06-15', '2028-06-14'])
    })

    it('empties only the boundary it cannot place, and keeps the one printed with its year', () => {
      const leap = read(null, '--02-29', '2027-06-30')
      expect(period(leap)).toEqual([null, '2027-06-30'])
      expect(leap.settledBy).toBe('unplaced')
      expect(period(read(null, '--03-01', 'juni'))).toEqual([null, 'juni'])
    })
  })

  it('turns a period the accrual rule could not read into one it suggests, and only then', () => {
    // Negative control: the reading as the model writes it is no period to the accrual rule.
    expect(statedServicePeriod('--03-01', '--06-30')).toBeNull()
    const { invoice } = read('2027-02-15', '--03-01', '--06-30')
    expect(statedServicePeriod(invoice.servicePeriodStart, invoice.servicePeriodEnd)).toEqual({
      start: '2027-03-01',
      end: '2027-06-30',
      months: 4,
    })
  })

  it('tells the model never to add a year and how to write a day or a month without one', () => {
    expect(SERVICE_PERIOD_RULE).toContain('Never infer the period from invoice/due dates, and never add a year')
    expect(SERVICE_PERIOD_RULE).toContain('a day as --MM-DD, a month printed without a day as --MM.')
    expect(SERVICE_PERIOD_RULE).toContain('"1 mars - 30 juni" is --03-01 and --06-30')
    expect(SERVICE_PERIOD_RULE).toContain('"mars - juni" is --03 and --06')
    expect(SERVICE_PERIOD_RULE).toContain('"1 mars - 30 juni 2027" is --03-01 and 2027-06-30')
    // The prompt is code text: no dash a guard refuses.
    expect(SERVICE_PERIOD_RULE).not.toMatch(/[\u2013\u2014]/)
  })
})
