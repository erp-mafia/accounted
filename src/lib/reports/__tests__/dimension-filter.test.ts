import { describe, it, expect } from 'vitest'
import {
  MAX_DIMENSION_FILTER_CODES,
  dimensionFilterBags,
  dimensionFilterDisclosure,
  dimensionFilterFileSuffix,
  parseDimensionFilterParams,
  parseDimensionSelectionParams,
} from '../dimension-filter'

const params = (pairs: [string, string][]) => new URLSearchParams(pairs)

describe('parseDimensionFilterParams (one code)', () => {
  it('reads the pair, and no pair as no filter', () => {
    expect(parseDimensionFilterParams(params([['dim_no', '6'], ['dim_code', 'P001']]))).toEqual({
      ok: true,
      dimensions: { '6': 'P001' },
    })
    expect(parseDimensionFilterParams(params([]))).toEqual({ ok: true })
  })

  it('refuses a second code instead of reading the first', () => {
    const parsed = parseDimensionFilterParams(params([['dim_no', '1'], ['dim_code', 'F1'], ['dim_code', 'F2']]))
    expect(parsed).toEqual({ ok: false, error: 'dim_code may be given once' })
  })

  it('refuses a half pair, a second dimension and a code that breaks SIE framing', () => {
    expect(parseDimensionFilterParams(params([['dim_no', '6']])).ok).toBe(false)
    expect(parseDimensionFilterParams(params([['dim_code', 'P001']])).ok).toBe(false)
    expect(parseDimensionFilterParams(params([['dim_no', '6'], ['dim_code', '']])).ok).toBe(false)
    expect(parseDimensionFilterParams(params([['dim_no', '6'], ['dim_no', '1'], ['dim_code', 'P001']])).ok).toBe(false)
    expect(parseDimensionFilterParams(params([['dim_no', '6'], ['dim_code', 'P{1}']])).ok).toBe(false)
  })
})

describe('parseDimensionSelectionParams (several codes)', () => {
  it('reads several codes of one dimension, a repeated one once', () => {
    const parsed = parseDimensionSelectionParams(
      params([['dim_no', '1'], ['dim_code', 'F1'], ['dim_code', 'F2'], ['dim_code', 'F1']]),
    )
    expect(parsed).toEqual({ ok: true, dimensions: { '1': ['F1', 'F2'] } })
  })

  it('reads one code as the plain bag, so a one-code report is unchanged', () => {
    expect(parseDimensionSelectionParams(params([['dim_no', '6'], ['dim_code', 'P001']]))).toEqual({
      ok: true,
      dimensions: { '6': 'P001' },
    })
  })

  it('refuses more codes than a report takes, and any invalid code', () => {
    const many: [string, string][] = [['dim_no', '1']]
    for (let i = 0; i <= MAX_DIMENSION_FILTER_CODES; i++) many.push(['dim_code', `F${i}`])
    expect(parseDimensionSelectionParams(params(many)).ok).toBe(false)
    expect(parseDimensionSelectionParams(params(many.slice(0, -1))).ok).toBe(true)

    expect(parseDimensionSelectionParams(params([['dim_no', '1'], ['dim_code', 'F1'], ['dim_code', 'F"2']])).ok).toBe(
      false,
    )
    expect(parseDimensionSelectionParams(params([['dim_no', '1'], ['dim_code', 'F1'], ['dim_code', '']])).ok).toBe(false)
  })
})

describe('dimensionFilterBags', () => {
  it('is empty without a filter, and refuses a dimension with no code', () => {
    expect(dimensionFilterBags(undefined)).toEqual([])
    expect(dimensionFilterBags({})).toEqual([])
    // Read as no filter it would be the whole company under a filtered label.
    expect(() => dimensionFilterBags({ '1': [] })).toThrow()
  })

  it('is one bag per code, a repeated code once', () => {
    expect(dimensionFilterBags({ '6': 'P001' })).toEqual([{ '6': 'P001' }])
    expect(dimensionFilterBags({ '1': ['F1', 'F2', 'F1'] })).toEqual([{ '1': 'F1' }, { '1': 'F2' }])
  })

  it('keeps the AND across dimensions: one bag per combination', () => {
    expect(dimensionFilterBags({ '6': 'P1', '1': ['F1', 'F2'] })).toEqual([
      { '1': 'F1', '6': 'P1' },
      { '1': 'F2', '6': 'P1' },
    ])
  })
})

describe('the exported file names its filter', () => {
  it('lists every code inside the file and counts them in its name', () => {
    expect(dimensionFilterDisclosure({ '1': ['F1', 'F2'] })).toBe(
      'Filtrerad (dimension 1: F1 eller F2), inte en fullständig rapport',
    )
    expect(dimensionFilterFileSuffix({ '1': ['F1', 'F2'] })).toBe('-dim1-f1-f2')
    expect(dimensionFilterFileSuffix({ '1': ['F1', 'F2', 'F3', 'F4'] })).toBe('-dim1-4-objekt')
  })

  it('reads one code as before', () => {
    expect(dimensionFilterDisclosure({ '6': 'P001' })).toBe('Filtrerad (dimension 6: P001), inte en fullständig rapport')
    expect(dimensionFilterFileSuffix({ '6': 'P001' })).toBe('-dim6-p001')
    expect(dimensionFilterFileSuffix({ '6': ['P001'] })).toBe('-dim6-p001')
  })
})
