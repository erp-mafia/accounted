import { describe, it, expect } from 'vitest'
import { datesInYear, parseSIESeries, resolveSIESelection, sieExportFilename } from '../sie-export-selection'

describe('parseSIESeries', () => {
  it('reads an absent parameter as every series', () => {
    expect(parseSIESeries(null)).toEqual({ ok: true, series: null })
  })

  it.each([
    ['B', ['B']],
    ['B,C', ['B', 'C']],
    [' B , C,B', ['B', 'C']],
    ['A_IM,1,LEV1', ['A_IM', '1', 'LEV1']],
    ['EXTERNAL EXTERNAL A,B', ['EXTERNAL EXTERNAL A', 'B']],
  ])('reads %j', (raw, series) => {
    expect(parseSIESeries(raw)).toEqual({ ok: true, series })
  })

  // Read as "every series", each would answer the whole ledger to someone
  // who asked for a part of it.
  it.each(['', ' ', 'B,', ',', 'B;C', 'B"', 'B)'])('refuses %j', (raw) => {
    expect(parseSIESeries(raw)).toEqual({ ok: false, error: expect.stringContaining('voucher_series') })
  })
})

const year = { period_start: '2026-01-01', period_end: '2026-12-31' }

describe('datesInYear', () => {
  it.each([
    ['2026-02-01', '2026-02-28', true],
    ['2026-01-01', '2026-12-31', true],
    // What the date field hands over for a text that is not a date.
    ['2026-02-01', '', false],
    ['', '2026-02-28', false],
    ['', '', false],
    ['2025-12-31', '2026-02-28', false],
    ['2026-02-01', '2027-01-01', false],
    ['2026-03-01', '2026-02-28', false],
  ])('%j to %j is %j', (from, to, ok) => {
    expect(datesInYear(year, from, to)).toBe(ok)
  })
})

describe('resolveSIESelection', () => {

  it('is the complete file without dates or series, and with dates that cover the year', () => {
    expect(resolveSIESelection(year, {}, null)).toBeNull()
    expect(resolveSIESelection(year, { fromDate: '2026-01-01', toDate: '2026-12-31' }, null)).toBeNull()
  })

  it('takes the open end of a range from the year', () => {
    expect(resolveSIESelection(year, { fromDate: '2026-03-01' }, null)).toEqual({
      from_date: '2026-03-01', to_date: '2026-12-31', voucher_series: null,
    })
    expect(resolveSIESelection(year, { toDate: '2026-03-31' }, null)).toEqual({
      from_date: '2026-01-01', to_date: '2026-03-31', voucher_series: null,
    })
  })

  it('is a selection with a series chosen, whatever the dates', () => {
    expect(resolveSIESelection(year, {}, ['B'])).toEqual({
      from_date: '2026-01-01', to_date: '2026-12-31', voucher_series: ['B'],
    })
  })
})

describe('sieExportFilename', () => {
  it('is .se for the complete file and .si, named by its dates and series, for a selection', () => {
    expect(sieExportFilename({ fiscal_period_id: 'p-1', selection: null })).toBe('export_p-1.se')
    const march = { from_date: '2026-03-01', to_date: '2026-03-31', voucher_series: null }
    expect(sieExportFilename({ fiscal_period_id: 'p-1', selection: march })).toBe('export_2026-03-01_2026-03-31.si')
    expect(sieExportFilename({ fiscal_period_id: 'p-1', selection: { ...march, voucher_series: ['B', 'C'] } }))
      .toBe('export_2026-03-01_2026-03-31_B-C.si')
  })
})
