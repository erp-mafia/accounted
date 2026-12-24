/**
 * The size class (ÅRL 1 kap. 3 §) against figures Accounted does not know,
 * over three years of books in the in-memory ledger: 2025 is reported, 2024
 * is the year before. A större företag exceeded more than one of the limits
 * in each of the two years, so a figure that is not known (last year's
 * medelantal anställda when nobody typed it and Löner does not have the
 * people the year paid, or every figure of a year kept in another system) is
 * not under its limit. It leaves the class open where it decides it, and
 * nowhere else.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { issuesByFlowStep, requiredQuestions } from '../flow/issues'
import { buildCanonicalAnnualReport } from '../model'

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01', includeIxbrl: false }

interface Case {
  framework?: 'k2' | 'k3'
  /** Kronor on the bank since before 2024, against equity. */
  assets?: number
  /** Sales of 2025, and of 2024 unless said, spent on goods in the same year. */
  sales?: number
  sales2024?: number
  /** The medelantal typed on each year's årsredovisning. Both years pay salaries and Löner has nobody. */
  typed2025?: number | null
  typed2024?: number | null
  /** 2024 was kept in another system: Accounted has nothing of it, or only its ingående balans. */
  elsewhere2024?: 'empty' | 'opening_balance'
  /** The comparison column, typed on 2025's årsredovisning (K2). */
  statedColumn?: Record<string, number>
}

function tables(options: Case): Record<string, LedgerRow[]> {
  const books = reportBooks('aktiebolag', { salaryYears: ['2024', '2025'] })
  const line = (entryId: unknown, account_number: string, debit_amount: number, credit_amount: number) =>
    books.journal_entry_lines.push({
      id: `size-${books.journal_entry_lines.length}`,
      company_id: BOOKS_COMPANY_ID, journal_entry_id: entryId, account_number, debit_amount, credit_amount, line_description: null, dimensions: {},
    })
  const { assets = 0, sales = 0, sales2024 = sales } = options
  for (const period of books.fiscal_periods) {
    if (period.name !== '2023' && assets > 0) {
      line(period.opening_balance_entry_id, '1930', assets, 0)
      line(period.opening_balance_entry_id, '2081', 0, assets)
    }
    const sold = period.name === '2025' ? sales : period.name === '2024' ? sales2024 : 0
    if (sold > 0) {
      const id = `sales-${period.name}`
      books.journal_entries.push({
        id, company_id: BOOKS_COMPANY_ID, fiscal_period_id: period.id, entry_date: `${period.name}-06-15`, description: 'Sales', voucher_series: 'A',
        voucher_number: 900, status: 'posted', source_type: 'manual', reverses_id: null, correction_of_id: null, created_at: `${period.name}-06-15T12:00:00Z`,
      })
      line(id, '1930', sold, 0)
      line(id, '3001', 0, sold)
      line(id, '4010', sold, 0)
      line(id, '1930', 0, sold)
    }
  }
  if (options.elsewhere2024) {
    const kept = (entry: LedgerRow) =>
      entry.fiscal_period_id === 'fp-2025' ||
      (options.elsewhere2024 === 'opening_balance' && entry.fiscal_period_id === 'fp-2024' && entry.source_type === 'opening_balance')
    books.journal_entries = books.journal_entries.filter(kept)
    const ids = new Set(books.journal_entries.map((entry) => entry.id))
    books.journal_entry_lines = books.journal_entry_lines.filter((row) => ids.has(row.journal_entry_id))
    books.fiscal_periods = books.fiscal_periods
      .filter((period) => period.id !== 'fp-2023')
      .map((period) => (period.id === 'fp-2024' ? { ...period, previous_period_id: null, closing_entry_id: null, closed_externally: true } : period))
  }
  const typed = (fiscal_period_id: string, figure: number | null | undefined) => ({
    company_id: BOOKS_COMPANY_ID, fiscal_period_id, medelantal_anstallda_override: figure ?? null,
  })
  return {
    ...books,
    arsredovisning_narratives: [
      { ...typed('fp-2025', options.typed2025), ...(options.statedColumn ? { comparison_figures: options.statedColumn } : {}) },
      typed('fp-2024', options.typed2024),
    ],
    fiscal_period_frameworks: [
      { company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2025', framework: options.framework ?? 'k2', source: 'election' },
    ],
  }
}

async function sizeOf(options: Case) {
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables: tables(options) })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
  const open = model.validation.issues.filter((issue) => /^AR-K\d-SIZE-UNKNOWN$/.test(issue.code))
  return {
    size: model.eligibility.size_classification,
    open: open.map((issue) => `${issue.message} ${issue.remediation}`),
    severity: open.map((issue) => issue.severity),
    step: issuesByFlowStep(model.validation.issues, model.report).company,
  }
}

const THIS_YEAR = 'medelantalet anställda för räkenskapsåret inte är angivet'
const LAST_YEAR = 'medelantalet anställda för föregående räkenskapsår inte är angivet'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe.each(['k2', 'k3'] as const)('the size class when a medelantal is not known, %s', (framework) => {
  /** Over the limit for balansomslutning in both years, under the one for nettoomsättning: the employees decide. */
  const decided = { framework, assets: 45_000_000, sales: 60_000_000 }

  it("is open, and names last year's medelantal, when that figure decides it", async () => {
    const { size, open, severity } = await sizeOf({ ...decided, typed2025: 60 })
    expect(size).toBe('unknown')
    expect(open).toHaveLength(1)
    expect(open[0]).toContain(LAST_YEAR)
    expect(open[0]).not.toContain(THIS_YEAR)
    expect(severity).toEqual(['error'])
  })

  it("is open, and names this year's, when that is the missing one", async () => {
    const { size, open } = await sizeOf({ ...decided, typed2024: 60 })
    expect(size).toBe('unknown')
    expect(open[0]).toContain(THIS_YEAR)
    expect(open[0]).not.toContain(LAST_YEAR)
  })

  it.each([[60, 'larger'], [50, 'smaller'], [0, 'smaller']] as const)('is settled by the figure typed for 2024: %i gives %s', async (typed2024, expected) => {
    const { size, open } = await sizeOf({ ...decided, typed2025: 60, typed2024 })
    expect(size).toBe(expected)
    expect(open).toEqual([])
  })

  it.each([
    ['a small company', {}],
    ['one limit exceeded in both years, and few employees this year', { assets: 45_000_000, typed2025: 4 }],
  ])('is not asked about where the figure does not decide it: %s', async (_what, books) => {
    const { size, open } = await sizeOf({ framework, typed2025: 60, ...books })
    expect(size).toBe('smaller')
    expect(open).toEqual([])
  })

  it('is a större företag whatever the medelantal, when the other two limits are exceeded in both years', async () => {
    const { size, open } = await sizeOf({ framework, assets: 45_000_000, sales: 90_000_000 })
    expect(size).toBe('larger')
    expect(open).toEqual([])
  })
})

describe('the size class of a K2 year whose previous year was kept in another system', () => {
  const large = { assets: 45_000_000, sales: 90_000_000, typed2025: 10 }

  it.each(['empty', 'opening_balance'] as const)('is open for a year over the limits: %s', async (elsewhere2024) => {
    const { size, open } = await sizeOf({ ...large, elsewhere2024 })
    expect(size).toBe('unknown')
    expect(open).toHaveLength(1)
    expect(open[0]).toContain('föregående räkenskapsårs siffror saknas')
  })

  it('is read from the figures typed in the comparison column', async () => {
    const column = { Nettoomsattning: 85_000_000, KassaBankExklRedovisningsmedel: 45_000_000 }
    expect((await sizeOf({ ...large, elsewhere2024: 'empty', statedColumn: column })).size).toBe('larger')
    // One limit is exceeded, and the column has personnel costs: the medelantal decides, and is asked for by name.
    const oneLimit = { ...large, elsewhere2024: 'empty' as const, statedColumn: { ...column, KassaBankExklRedovisningsmedel: 9_000_000, Personalkostnader: -30_000_000 } }
    const { size, open } = await sizeOf(oneLimit)
    expect(size).toBe('unknown')
    expect(open[0]).toContain(LAST_YEAR)
    expect((await sizeOf({ ...oneLimit, typed2024: 3 })).size).toBe('smaller')
  })

  it.each(['empty', 'opening_balance'] as const)('is a mindre företag for a small year: %s', async (elsewhere2024) => {
    const { size, open } = await sizeOf({ typed2025: 2, elsewhere2024 })
    expect(size).toBe('smaller')
    expect(open).toEqual([])
  })
})

it('is shown on step 1 without holding it: the figures are given elsewhere', async () => {
  const { step } = await sizeOf({ assets: 45_000_000, sales: 60_000_000, typed2025: 60 })
  expect(step.deviations.map((issue) => issue.code)).toContain('AR-K2-SIZE-UNKNOWN')
  expect(requiredQuestions(step).map((issue) => issue.code)).not.toContain('AR-K2-SIZE-UNKNOWN')
})
