import { describe, it, expect } from 'vitest'
import { parseSIESeries, resolveSIESelection, sieExportFilename } from '../sie-export-selection'

describe('parseSIESeries', () => {
  it('reads an absent parameter as every series', () => {
    expect(parseSIESeries(null)).toEqual({ ok: true, series: null })
  })

  it.each([
    ['B', ['B']],
    ['B,C', ['B', 'C']],
    [' B , C,B', ['B', 'C']],
    ['A_IM,1,LEV1', ['A_IM', '1', 'LEV1']],
  ])('reads %j', (raw, series) => {
    expect(parseSIESeries(raw)).toEqual({ ok: true, series })
  })

  // Read as "every series", each would answer the whole ledger to someone
  // who asked for a part of it.
  it.each(['', ' ', 'B,', ',', 'B;C', 'B"', 'B)'])('refuses %j', (raw) => {
    expect(parseSIESeries(raw)).toEqual({ ok: false, error: expect.stringContaining('voucher_series') })
  })
})

describe('resolveSIESelection', () => {
  const year = { period_start: '2026-01-01', period_end: '2026-12-31' }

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
