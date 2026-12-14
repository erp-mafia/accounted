import { describe, it, expect } from 'vitest'
import {
  calculateEgenavgifter,
  egenavgiftBirthYearRow,
  egenavgiftReducedBornUpTo,
  EGENAVGIFTER_UNDER_1000,
} from '../enskild-firma/egenavgifter-calculator'

describe('calculateEgenavgifter', () => {
  it('full rate: 25 % schablonavdrag on positive surplus', () => {
    const r = calculateEgenavgifter({
      surplusBeforeEgenavgifter: 200_000,
      category: 'full',
    })
    // No prior-year adjustments → net = 200 000, schablon 25 % = 50 000
    expect(r.amount).toBe(50_000)
    expect(r.ne_ruta).toBe('R43')
  })

  it('pensioner: 10 % schablonavdrag', () => {
    const r = calculateEgenavgifter({
      surplusBeforeEgenavgifter: 200_000,
      category: 'pensioner',
    })
    expect(r.amount).toBe(20_000)
  })

  it('passive: 20 % schablonavdrag (SLP base)', () => {
    const r = calculateEgenavgifter({
      surplusBeforeEgenavgifter: 200_000,
      category: 'passive',
    })
    expect(r.amount).toBe(40_000)
  })

  it('takes the schablon of R42 as given: the R40/R41 avstämning is already in it', () => {
    // R42 = 200 000 + 30 000 (R40) - 25 000 (R41) = 205 000, summed by the
    // preview (ef-declaration-preview.test.ts). 25 % = 51 250.
    const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 205_000, category: 'full' })
    expect(r.amount).toBe(51_250)
    expect(r.computation).toMatchObject({ surplusBeforeEgenavgifter: 205_000, schablonavdrag: 51_250 })
  })

  it('drops the öre of the schablon: the NE-bilaga takes hela kronor', () => {
    // 25 % of 100 003 = 25 000,75
    expect(calculateEgenavgifter({ surplusBeforeEgenavgifter: 100_003 }).amount).toBe(25_000)
  })

  it('returns 0 amount on loss year and emits warning', () => {
    const r = calculateEgenavgifter({
      surplusBeforeEgenavgifter: -10_000,
      category: 'full',
    })
    expect(r.amount).toBe(0)
    expect(r.warnings).toContainEqual(expect.stringMatching(/inget överskott/i))
  })

  it('surfaces the 7.5 % nedsättning hint for active surplus > 40 000', () => {
    const r = calculateEgenavgifter({
      surplusBeforeEgenavgifter: 100_000,
      category: 'full',
    })
    expect(r.warnings.some((w) => /7,5/.test(w))).toBe(true)
  })
})

describe('egenavgift category from the birth year (Skatteverket, Avgift och schablonavdrag för inkomstår 2025 and 2026)', () => {
  // 12-digit personnummer as the NE file states them; fictitious (0000).
  const born = (year: number) => `${year}06150000`

  it.each([2025, 2026])('reads the table rows for inkomstår %i: 1959 full, 1938-1958 reduced, 1937 none', (year) => {
    expect(egenavgiftBirthYearRow(born(1959), year)?.category).toBe('full')
    expect(egenavgiftBirthYearRow(born(1958), year)?.category).toBe('pensioner')
    expect(egenavgiftBirthYearRow(born(1938), year)?.category).toBe('pensioner')
    expect(egenavgiftBirthYearRow(born(1937), year)?.category).toBe('none')
    expect(egenavgiftReducedBornUpTo(year)).toBe(1958)
  })

  it('reads the year by birth year: born 1 January 1959 is still full in 2026', () => {
    expect(egenavgiftBirthYearRow('195901010000', 2026)?.category).toBe('full')
    expect(egenavgiftBirthYearRow('195812310001', 2026)?.category).toBe('pensioner')
  })

  it('applies 67 at the year start from 2026 on (socialavgiftslagen 3 kap. 15 §): born 1959 is reduced in 2027', () => {
    expect(egenavgiftReducedBornUpTo(2027)).toBe(1959)
    expect(egenavgiftBirthYearRow(born(1959), 2027)?.category).toBe('pensioner')
    expect(egenavgiftBirthYearRow(born(1960), 2027)?.category).toBe('full')
  })

  it('gives no row before 2025, without a personnummer, or for a legal person', () => {
    expect(egenavgiftReducedBornUpTo(2024)).toBeNull()
    expect(egenavgiftBirthYearRow(born(1950), 2024)).toBeNull()
    expect(egenavgiftBirthYearRow(null, 2026)).toBeNull()
    expect(egenavgiftBirthYearRow('169690000000', 2026)).toBeNull()
  })

  it('uses the row when the owner has chosen nothing, and says why for a reduced one', () => {
    const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 200_000, birthYearRow: egenavgiftBirthYearRow(born(1950), 2026) })
    expect(r.amount).toBe(20_000)
    expect(r.computation).toMatchObject({ category: 'pensioner', categorySource: 'birth_year', birthYear: 1950, egenavgifterRate: 0.1021 })
    expect(r.warnings.join(' ')).toMatch(/födelseår 1950/)
  })

  it("adds no note when the birth year's row is full", () => {
    const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 30_000, birthYearRow: egenavgiftBirthYearRow(born(1980), 2026) })
    expect(r.amount).toBe(7_500)
    expect(r.warnings).toEqual([])
  })

  it('none: born 1937 or earlier, 0 % and no schablonavdrag', () => {
    const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 200_000, category: 'none' })
    expect(r.amount).toBe(0)
    expect(r.computation).toMatchObject({ schablonavdragRate: 0, egenavgifterRate: 0, estimatedEgenavgifter: 0 })
  })

  it('keeps a chosen category and names the row the table gives instead', () => {
    const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 200_000, category: 'full', birthYearRow: egenavgiftBirthYearRow(born(1930), 2026) })
    expect(r.amount).toBe(50_000)
    expect(r.computation).toMatchObject({ category: 'full', categorySource: 'chosen' })
    expect(r.warnings.join(' ')).toMatch(/födelseår 1930.*inga egenavgifter.*Kontrollera vald kategori/)
  })

  it('reminds a younger owner who chose the reduced rate of its condition', () => {
    const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 200_000, category: 'pensioner', birthYearRow: egenavgiftBirthYearRow(born(1980), 2026) })
    expect(r.amount).toBe(20_000)
    expect(r.warnings.join(' ')).toMatch(/sjuk- eller aktivitetsersättning.*ålderspension/)
  })

  it('never compares passive with the birth year: the table has no age rows for it', () => {
    const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 200_000, category: 'passive', birthYearRow: egenavgiftBirthYearRow(born(1950), 2026) })
    expect(r.amount).toBe(40_000)
    expect(r.warnings.join(' ')).not.toMatch(/födelseår/)
  })
})

describe('R42 under 1 000 kr: no avgifter, so R43 is 0 (SAL 3 kap. 14 §, lag 1990:659 2 §)', () => {
  it("makes no schablonavdrag and quotes Skatteverket's NE instruction", () => {
    const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 999, category: 'full' })
    expect(r.amount).toBe(0)
    expect(r.computation).toMatchObject({ schablonavdrag: 0, estimatedEgenavgifter: 0, netSurplusForSchablon: 999 })
    expect(r.warnings).toContain(EGENAVGIFTER_UNDER_1000)
    expect(EGENAVGIFTER_UNDER_1000).toContain('Du behöver inte göra något schablonavdrag i ruta 43')
    expect(r.description).toMatch(/under 1 000 kr/)
  })

  it('reads "mindre än 1 000 kronor" to the öre: 999,99 kr still gives 0', () => {
    expect(calculateEgenavgifter({ surplusBeforeEgenavgifter: 999.99, category: 'full' }).amount).toBe(0)
  })

  it('takes the schablonavdrag again from 1 000 kr', () => {
    const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 1_000, category: 'full' })
    expect(r.amount).toBe(250)
    expect(r.warnings).not.toContain(EGENAVGIFTER_UNDER_1000)
  })

  it('holds for pensioner and passive too (särskild löneskatt: "Skatt betalas inte då skatteunderlaget understiger 1 000 kronor")', () => {
    for (const category of ['pensioner', 'passive'] as const) {
      const r = calculateEgenavgifter({ surplusBeforeEgenavgifter: 500, category })
      expect(r.amount).toBe(0)
      expect(r.warnings).toContain(EGENAVGIFTER_UNDER_1000)
      expect(r.description).toMatch(/särskild löneskatt/)
    }
  })

  it('says nothing at a loss or for none, where R43 is 0 anyway', () => {
    expect(calculateEgenavgifter({ surplusBeforeEgenavgifter: 0, category: 'full' }).warnings).not.toContain(EGENAVGIFTER_UNDER_1000)
    const none = calculateEgenavgifter({ surplusBeforeEgenavgifter: 500, category: 'none' })
    expect(none.amount).toBe(0)
    expect(none.warnings).not.toContain(EGENAVGIFTER_UNDER_1000)
  })
})
