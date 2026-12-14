import { describe, expect, it } from 'vitest'
import { getApplicableDeadlineConfigs, TAX_DEADLINE_CONFIGS } from '../deadline-config'
import type { CompanySettingsForDeadlines } from '../deadline-config'
import { adjustDeadlineToNextBankingDay } from '../swedish-holidays'
import { formatDateISO } from '@/lib/calendar/utils'
import { deadlineMatchesKind } from '@/lib/portfolio/overview'

/**
 * Inkomstdeklaration 3 for an ideell förening (#47). Skatteverket's table
 * ("Du ska ha skickat in inkomstdeklaration 3") for a return filed
 * electronically (SFL 32 kap. 2 § andra stycket; paper is due one month
 * earlier and is not modelled), with no byråanstånd:
 *
 *   räkenskapsår ends January-April   -> 1 December the same year
 *   räkenskapsår ends May-June        -> 15 January the year after
 *   räkenskapsår ends July-August     -> 1 April the year after
 *   räkenskapsår ends September-December -> 1 August the year after
 *
 * The generator moves a date on a weekend or holiday to the next banking day,
 * like INK2: Skatteverket lists 2 August 2027 for a 2026 calendar year.
 */

const config = TAX_DEADLINE_CONFIGS.find((c) => c.type === 'inkomstdeklaration_ideell_forening')!

function settings(overrides: Partial<CompanySettingsForDeadlines> = {}): CompanySettingsForDeadlines {
  return {
    entity_type: 'ideell_forening',
    moms_period: null,
    f_skatt: false,
    preliminary_tax_monthly: null,
    vat_registered: false,
    pays_salaries: false,
    employer_registered: null,
    employer_seasonal: false,
    fiscal_year_start_month: 1,
    vat_taxable_base_over_40m: false,
    vat_has_eu_trade: false,
    vat_filing_method: 'electronic',
    periodisk_sammanstallning_enabled: false,
    periodisk_sammanstallning_period: 'monthly',
    periodisk_sammanstallning_filing_method: 'electronic',
    kontrolluppgifter_enabled: false,
    rot_rut_enabled: false,
    oss_enabled: false,
    ioss_enabled: false,
    intrastat_enabled: false,
    punktskatt_enabled: false,
    fyllnadsinbetalning_enabled: false,
    tax_assessment_notices: [],
    ...overrides,
  }
}

/** The due date the generator writes: the raw date moved to a banking day. */
function dueDates(year: number, fiscalYearStartMonth: number) {
  return config.generateDates(year, settings({ fiscal_year_start_month: fiscalYearStartMonth })).map((d) => ({
    due: formatDateISO(adjustDeadlineToNextBankingDay(new Date(d.year, d.month, d.day))),
    period: d.period,
  }))
}

describe('inkomstdeklaration_ideell_forening', () => {
  it('applies to the form whose return is INK3, and to no other', () => {
    expect(config).toBeDefined()
    expect(config.priority).toBe('critical')
    expect(config.linkedReportType).toBe('ink3-declaration')
    expect(config.skipBankingDayAdjustment).toBeUndefined()
    expect(getApplicableDeadlineConfigs(settings()).map((c) => c.type)).toContain('inkomstdeklaration_ideell_forening')
    for (const form of ['aktiebolag', 'enskild_firma', 'ekonomisk_forening'] as const) {
      expect(config.condition(settings({ entity_type: form })), form).toBe(false)
    }
  })

  it('a calendar year 2026 is due 2 August 2027 (1 August is a Sunday)', () => {
    expect(dueDates(2027, 1)).toEqual([{ due: '2027-08-02', period: '2026' }])
  })

  it.each([
    // [räkenskapsår starts, deadline year, due date, period label]
    [2, 2026, '2026-12-01', '2025/2026'], // ends January 2026
    [5, 2026, '2026-12-01', '2025/2026'], // ends April 2026
    [6, 2027, '2027-01-15', '2025/2026'], // ends May 2026
    [7, 2027, '2027-01-15', '2025/2026'], // ends June 2026
    [8, 2027, '2027-04-01', '2025/2026'], // ends July 2026
    [9, 2027, '2027-04-01', '2025/2026'], // ends August 2026
    [10, 2027, '2027-08-02', '2025/2026'], // ends September 2026
    [1, 2027, '2027-08-02', '2026'], // ends December 2026
  ])('a räkenskapsår starting in month %i is due %s', (startMonth, deadlineYear, due, period) => {
    expect(dueDates(deadlineYear, startMonth)).toEqual([{ due, period }])
  })

  it("counts as an inkomstdeklaration in the byrå's client overview filter", () => {
    expect(deadlineMatchesKind('inkomstdeklaration_ideell_forening', 'inkomstdeklaration')).toBe(true)
  })

  it('moves a weekend date to the next banking day (15 January 2028 is a Saturday)', () => {
    expect(dueDates(2028, 7)).toEqual([{ due: '2028-01-17', period: '2026/2027' }])
  })
})

describe('inkomstdeklaration_ideell_forening while a befrielse from särskild uppgift lasts', () => {
  // SFL 33 kap. 4 §: "Ett beslut om undantag ska avse en viss tid"; SKV 2501:
  // "Ni kommer inte att få någon deklaration på fem år om Skatteverket
  // godkänner er ansökan."
  const exempt = (through: string | null, startMonth = 1) =>
    settings({ fiscal_year_start_month: startMonth, ink3_exempt_through: through })

  it('gives no row for a räkenskapsår that ends on or before the last day of the decision', () => {
    expect(config.generateDates(2027, exempt('2030-12-31'))).toEqual([])
    expect(config.generateDates(2031, exempt('2030-12-31'))).toEqual([])
    // Ends on the last day itself.
    expect(config.generateDates(2027, exempt('2026-12-31'))).toEqual([])
  })

  it('gives the row again for the first räkenskapsår after it', () => {
    expect(config.generateDates(2032, exempt('2030-12-31')).map((d) => d.period)).toEqual(['2031'])
    expect(config.generateDates(2027, exempt('2026-12-30')).map((d) => d.period)).toEqual(['2026'])
  })

  it('reads the end of a broken räkenskapsår, not the deadline year', () => {
    // Ends 30 June 2026, due 15 January 2027.
    expect(config.generateDates(2027, exempt('2026-06-30', 7))).toEqual([])
    expect(config.generateDates(2027, exempt('2026-06-29', 7)).map((d) => d.period)).toEqual(['2025/2026'])
  })

  it('changes nothing without a decision', () => {
    expect(config.generateDates(2027, exempt(null))).toEqual(config.generateDates(2027, settings()))
  })

  it('reads each räkenskapsår by its own end, also two that share a label after an omläggning', () => {
    // Ending 31 January 2027 (due 1 December 2027) and 30 June 2027 (due 15
    // January 2028): both are "2026/2027".
    const omlaggning = (through: string | null) =>
      settings({
        fiscal_year_start_month: 7,
        ink3_exempt_through: through,
        fiscal_years: [
          { start: '2026-02-01', end: '2027-01-31' },
          { start: '2027-02-01', end: '2027-06-30' },
        ],
      })
    expect(config.generateDates(2027, omlaggning(null)).map((d) => d.period)).toEqual(['2026/2027'])
    // The decision covers the year ending in January, not the one ending in June.
    expect(config.generateDates(2027, omlaggning('2027-03-31'))).toEqual([])
    expect(config.generateDates(2028, omlaggning('2027-03-31')).map((d) => d.period)).toEqual(['2026/2027'])
  })
})

describe("the förening's answer whether it files an inkomstdeklaration", () => {
  // SFL 30 kap. 4 § 2-4: an ideell förening files only as its income says.
  // Without the duty an allmännyttig förening still files the särskild
  // uppgift "senast den sista dagen för inkomstdeklaration enligt 32 kap.
  // 2 §" (33 kap. 3 och 10 §§), on the INK3 form's first page.
  const ink3Configs = (over: Partial<CompanySettingsForDeadlines>) =>
    getApplicableDeadlineConfigs(settings(over)).filter((c) => c.type === 'inkomstdeklaration_ideell_forening')
  const titled = (over: Partial<CompanySettingsForDeadlines>, year: number) =>
    ink3Configs(over).flatMap((c) =>
      c.generateDates(year, settings(over)).map((d) => ({
        title: c.titleTemplate.replace('{periodLabel}', d.periodLabel),
        due: formatDateISO(adjustDeadlineToNextBankingDay(new Date(d.year, d.month, d.day))),
      })),
    )

  it('gives exactly one INK3 row whatever the answer', () => {
    for (const answer of [null, true, false, undefined]) {
      expect(ink3Configs({ income_return_required: answer }), String(answer)).toHaveLength(1)
    }
  })

  it('names the row Inkomstdeklaration 3 while the förening files or has not answered', () => {
    for (const answer of [null, true, undefined]) {
      expect(titled({ income_return_required: answer }, 2027), String(answer)).toEqual([
        { title: 'Inkomstdeklaration 3 2026', due: '2027-08-02' },
      ])
    }
  })

  it('makes it the särskild uppgift of an allmännyttig förening, on the same day, after a no', () => {
    expect(titled({ income_return_required: false }, 2027)).toEqual([
      { title: 'Särskild uppgift 2026 (allmännyttig förening)', due: '2027-08-02' },
    ])
    const [row] = ink3Configs({ income_return_required: false })
    expect(row.priority).toBe('critical')
    expect(row.linkedReportType).toBe('ink3-declaration')
  })

  it('lets a befrielse remove the särskild uppgift, but not an inkomstdeklaration the förening files', () => {
    expect(titled({ income_return_required: false, ink3_exempt_through: '2030-12-31' }, 2027)).toEqual([])
    expect(titled({ income_return_required: null, ink3_exempt_through: '2030-12-31' }, 2027)).toEqual([])
    // SFL 33 kap. 4 §: "undantag från skyldigheten att lämna särskilda uppgifter enligt 3 §".
    expect(titled({ income_return_required: true, ink3_exempt_through: '2030-12-31' }, 2027)).toEqual([
      { title: 'Inkomstdeklaration 3 2026', due: '2027-08-02' },
    ])
  })

  it('reads no answer for another form', () => {
    for (const form of ['aktiebolag', 'enskild_firma', 'ekonomisk_forening'] as const) {
      expect(ink3Configs({ entity_type: form, income_return_required: false }), form).toEqual([])
    }
  })
})
