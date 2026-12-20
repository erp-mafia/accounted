import { describe, it, expect } from 'vitest'
import { deriveTaxColumn, getTaxColumnOption, salaryTaxColumn, taxColumnAgeLimit, taxColumnOptions } from '../tax-column'

describe('deriveTaxColumn', () => {
  it('returns column 1 for an employee comfortably under 66', () => {
    // Born 1990 → 36 in 2026
    expect(deriveTaxColumn('199003151234', 2026)).toBe(1)
  })

  it('returns column 1 at the exact under-66 boundary (born 1960 for 2026)', () => {
    // "född 1960 eller senare" = kolumn 1 för inkomståret 2026
    expect(deriveTaxColumn('196006151234', 2026)).toBe(1)
  })

  it('returns null (manual) for the 66+ group (born 1959 for 2026)', () => {
    // Column 2 (pension) vs 3 (working senior) can't be inferred from age.
    expect(deriveTaxColumn('195906151234', 2026)).toBeNull()
  })

  it('returns null for a clearly senior employee', () => {
    expect(deriveTaxColumn('194001011234', 2026)).toBeNull()
  })

  it('tracks the boundary with the income year', () => {
    // Born 1959: under-66 group for 2025 (year - 66 = 1959), 66+ group for 2026.
    expect(deriveTaxColumn('195906151234', 2025)).toBe(1)
    expect(deriveTaxColumn('195906151234', 2026)).toBeNull()
  })

  it('draws the line at 67 from income year 2027 (SKV 433 edition 37)', () => {
    // Turned 66, not 67, when 2027 began: still column 1.
    expect(deriveTaxColumn('196006151235', 2027)).toBe(1)
    expect(deriveTaxColumn('196106151234', 2027)).toBe(1)
    expect(deriveTaxColumn('195906151234', 2027)).toBeNull()
    expect(deriveTaxColumn('196106151234', 2026)).toBe(1)
  })

  it('keeps moving with the income year on both sides of the change', () => {
    expect(deriveTaxColumn('195806151234', 2025)).toBeNull()
    expect(deriveTaxColumn('196006151235', 2028)).toBeNull()
    expect(deriveTaxColumn('196106151234', 2028)).toBe(1)
  })

  it('works from a masked personnummer (YYYYMMDD-XXXX)', () => {
    expect(deriveTaxColumn('19900315-XXXX', 2026)).toBe(1)
  })

  it('returns null when there is not enough of a birthdate to decide', () => {
    expect(deriveTaxColumn('', 2026)).toBeNull()
    expect(deriveTaxColumn('1990', 2026)).toBeNull()
    expect(deriveTaxColumn('199003', 2026)).toBeNull()
  })

  it('returns null for an implausible birth year', () => {
    expect(deriveTaxColumn('180003151234', 2026)).toBeNull()
    // birth year after the income year
    expect(deriveTaxColumn('203003151234', 2026)).toBeNull()
  })
})

describe('salaryTaxColumn', () => {
  it.each([
    ['19600615-XXXX', 2026, 1],
    ['19590615-XXXX', 2026, 3],
    ['19600615-XXXX', 2027, 1],
    ['19590615-XXXX', 2027, 3],
    ['19400101-XXXX', 2026, 3],
  ])('puts salary to %s in income year %i in column %i', (personnummer, year, column) => {
    expect(salaryTaxColumn(personnummer, year)).toBe(column)
  })

  it('is null without a possible birth year', () => {
    expect(salaryTaxColumn('', 2026)).toBeNull()
    expect(salaryTaxColumn('18000315-XXXX', 2026)).toBeNull()
    expect(salaryTaxColumn('20300315-XXXX', 2026)).toBeNull()
  })
})

describe('taxColumnAgeLimit', () => {
  it('is 66 through income year 2026 and 67 from 2027', () => {
    expect([2025, 2026, 2027, 2028].map(taxColumnAgeLimit)).toEqual([66, 66, 67, 67])
  })
})

describe('taxColumnOptions', () => {
  it('covers all six Skatteverket columns in order', () => {
    expect(taxColumnOptions(2026).map((o) => o.value)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('looks up an option by value', () => {
    expect(getTaxColumnOption(1, 2026)?.label).toContain('under 66')
    expect(getTaxColumnOption(3, 2026)?.label).toContain('66+')
    expect(getTaxColumnOption(99, 2026)).toBeUndefined()
  })

  it('says which side of the limit each column is for', () => {
    expect(taxColumnOptions(2027).map((o) => o.label)).toEqual([
      'Anställd under 67 år',
      'Pensionär 67+ år',
      'Anställd 67+ år',
      'Sjuk- eller aktivitetsersättning, under 67 år',
      'Kolumn 5 (särskilda fall)',
      'Pension under 67 år',
    ])
  })

  it.each([
    [2026, '66', '67'],
    [2027, '67', '66'],
  ])('names the age limit of income year %i in every column drawn by age', (year, limit, other) => {
    for (const option of taxColumnOptions(year)) {
      const text = `${option.label} ${option.description}`
      expect(text).not.toContain(other)
      // Column 5 is the one column drawn by birth year, not by the age limit.
      if (option.value !== 5) expect(option.label).toContain(limit)
    }
  })
})
