/**
 * The size class of 2025's årsredovisning, over the company's books in the
 * in-memory ledger. ÅRL 1 kap. 3 § first stycket 4: a större företag exceeded
 * more than one of the limits (50 anställda, 40 MSEK balansomslutning, 80 MSEK
 * nettoomsättning) in each of the two latest räkenskapsår, which are the two
 * before the report's (BFNAR 2006:11 punkt 6), the same limits in both
 * (exempel 1 and 2). So 2024 and 2023 decide it, and 2025 does not. A figure
 * Accounted does not know may be over its limit: it leaves the class open
 * where it decides it, and nowhere else.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { issuesByFlowStep, requiredQuestions } from '../flow/issues'
import { buildCanonicalAnnualReport } from '../model'
import { deriveAnnualReportWorkflow, stepForIssue } from '../workflow-steps'
import type { TrialBalanceRow } from '@/types'

// The SIE balance files of years whose books hold only their ingående balans.
const mockBalanceFiles = vi.hoisted(() => vi.fn())
vi.mock('../balance-file-year', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../balance-file-year')>()),
  loadBalanceFileYears: mockBalanceFiles,
}))

const M = 1_000_000
const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }

/** Medelantal anställda typed on the year's årsredovisning (null: not typed, and Löner has nobody), and in MSEK its assets and sales. */
type Year = readonly [employees: number | null, assets: number, sales: number]
const SMALL: Year = [2, 1, 1]
const LARGE: Year = [60, 45, 90]

interface Case {
  framework?: 'k2' | 'k3'
  2023?: Year | 'absent' | 'empty'
  2024?: Year | 'absent' | 'empty' | 'opening_balance'
  2025?: Year
  /** 2024 is the company's first räkenskapsår: no 2023, and no ingående balans. */
  startedIn2024?: boolean
  /** 2024 runs from 2023-07-01, eighteen months, and 2023 is the year before it. */
  longYear2024?: boolean
  /** 2024 is not marked as closed in another system: nothing happened in it. */
  dormant2024?: boolean
  /** The comparison column, typed on 2025's årsredovisning (K2). */
  statedColumn?: Record<string, number>
}

function tables(options: Case): Record<string, LedgerRow[]> {
  const years = { '2023': options[2023] ?? SMALL, '2024': options[2024] ?? SMALL, '2025': options[2025] ?? SMALL } as const
  // Every year paid a salary, so a medelantal nobody typed is not known.
  const books = reportBooks('aktiebolag', { salaryYears: ['2023', '2024', '2025'] })
  const book = (year: string, lines: Array<[account: string, debit: number, credit: number]>) => {
    const id = `size-${books.journal_entries.length}`
    books.journal_entries.push({
      id, company_id: BOOKS_COMPANY_ID, fiscal_period_id: `fp-${year}`, entry_date: `${year}-06-15`, description: 'Size', voucher_series: 'A',
      voucher_number: 900, status: 'posted', source_type: 'manual', reverses_id: null, correction_of_id: null, created_at: `${year}-06-15T12:00:00Z`,
    })
    for (const [account_number, debit_amount, credit_amount] of lines) {
      books.journal_entry_lines.push({
        id: `size-line-${books.journal_entry_lines.length}`, company_id: BOOKS_COMPANY_ID, journal_entry_id: id, account_number, debit_amount, credit_amount,
        line_description: null, dimensions: {},
      })
    }
  }
  const without = (gone: (entry: LedgerRow) => boolean) => {
    const ids = new Set(books.journal_entries.filter(gone).map((entry) => entry.id))
    books.journal_entries = books.journal_entries.filter((entry) => !ids.has(entry.id))
    books.journal_entry_lines = books.journal_entry_lines.filter((line) => !ids.has(line.journal_entry_id))
  }

  for (const [year, holds] of Object.entries(years)) {
    const period = books.fiscal_periods.find((row) => row.name === year)!
    if (typeof holds === 'string') {
      without((entry) => entry.fiscal_period_id === period.id && !(holds === 'opening_balance' && entry.source_type === 'opening_balance'))
      Object.assign(period, { closing_entry_id: null, closed_externally: !options.dormant2024, is_closed: !options.dormant2024 })
      if (holds === 'absent') books.fiscal_periods = books.fiscal_periods.filter((row) => row !== period)
    } else {
      // Share capital paid in, and sales that cost as much as they gave.
      book(year, [['1930', holds[1] * M, 0], ['2081', 0, holds[1] * M]])
      book(year, [['1930', holds[2] * M, 0], ['3001', 0, holds[2] * M], ['4010', holds[2] * M, 0], ['1930', 0, holds[2] * M]])
    }
  }
  const period2023 = books.fiscal_periods.find((row) => row.name === '2023')
  const period2024 = books.fiscal_periods.find((row) => row.name === '2024')
  if (options.startedIn2024) {
    without((entry) => entry.fiscal_period_id === 'fp-2023' || (entry.fiscal_period_id === 'fp-2024' && entry.source_type === 'opening_balance'))
    books.fiscal_periods = books.fiscal_periods.filter((row) => row !== period2023)
    Object.assign(period2024!, { previous_period_id: null, opening_balance_entry_id: null })
  }
  if (options.longYear2024) {
    Object.assign(period2023!, { period_start: '2022-07-01', period_end: '2023-06-30' })
    Object.assign(period2024!, { period_start: '2023-07-01' })
  }
  return {
    ...books,
    arsredovisning_narratives: Object.entries(years).map(([year, holds]) => ({
      company_id: BOOKS_COMPANY_ID, fiscal_period_id: `fp-${year}`,
      medelantal_anstallda_override: typeof holds === 'string' ? null : holds[0],
      ...(year === '2025' && options.statedColumn ? { comparison_figures: options.statedColumn } : {}),
    })),
    fiscal_period_frameworks: [
      { company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2025', framework: options.framework ?? 'k2', source: 'election' },
    ],
  }
}

async function reportOf(options: Case) {
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables: tables(options) })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
  const open = model.validation.issues.filter((issue) => /^AR-K\d-SIZE-UNKNOWN$/.test(issue.code))
  return { model, open, size: model.eligibility.size_classification, texts: open.map((issue) => `${issue.message} ${issue.remediation}`) }
}

beforeEach(() => {
  mockBalanceFiles.mockReset().mockResolvedValue(new Map())
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe.each(['k2', 'k3'] as const)('the size class from the books, %s', (framework) => {
  it.each([
    ['over the limits in 2023 and 2024, small in 2025', { 2023: LARGE, 2024: LARGE }, 'larger'],
    ['over them in 2024 and 2025, small in 2023', { 2024: LARGE, 2025: LARGE }, 'smaller'],
    ['over them in 2025 alone', { 2025: LARGE }, 'smaller'],
    ['two limits in each year, only one of them the same', { 2023: [60, 37, 90], 2024: [45, 42, 92] }, 'smaller'],
    ['the same two limits in both, the medelantal not known', { 2023: [null, 45, 90], 2024: [null, 45, 90] }, 'larger'],
  ] as const)('%s: %s', async (_what, years, expected) => {
    const { size, open } = await reportOf({ framework, ...years })
    expect(size).toBe(expected)
    expect(open).toEqual([])
  })

  it('is a mindre företag its two first räkenskapsår, whatever its figures', async () => {
    const { size, open } = await reportOf({ framework, startedIn2024: true, 2024: LARGE, 2025: LARGE })
    expect(size).toBe('smaller')
    expect(open).toEqual([])
  })

  // "12 månader/räkenskapsårets längd i antal månader x nettoomsättning" (BFNAR 2006:11, comment to punkt 5 c).
  it.each([[119, 'smaller'], [121, 'larger']] as const)('holds the sales of an eighteen-month 2024 against the limit for twelve months: %i MSEK is %s', async (sales, expected) => {
    expect((await reportOf({ framework, longYear2024: true, 2023: LARGE, 2024: [10, 45, sales] })).size).toBe(expected)
  })

  /** Over the limit for balansomslutning in both years and the one for nettoomsättning in neither: the medelantal decides. */
  it.each([
    ['2024', { 2023: [60, 45, 60], 2024: [null, 45, 60] }],
    ['2023', { 2023: [null, 45, 60], 2024: [60, 45, 60] }],
  ] as const)('is open when the medelantal of %s decides it and is not known, and names it', async (year, years) => {
    const { size, open, texts } = await reportOf({ framework, ...years })
    expect(size).toBe('unknown')
    expect(open.map((issue) => issue.severity)).toEqual(['error'])
    expect(texts[0]).toContain(`Medelantalet anställda för räkenskapsåret ${year} är inte känt`)
    for (const [typed, expected] of [[51, 'larger'], [50, 'smaller'], [0, 'smaller']] as const) {
      const settled = { ...years, [year]: [typed, 45, 60] }
      expect((await reportOf({ framework, ...settled })).size).toBe(expected)
    }
  })

  it.each([
    ['no other limit is exceeded in both years', { 2023: [10, 45, 90], 2024: [null, 9, 85] }],
    ['the company is small', { 2023: [null, 1, 1], 2024: [null, 1, 1], 2025: [null, 1, 1] }],
  ] as const)('is not open for a medelantal that does not decide it: %s', async (_what, years) => {
    const { size, open } = await reportOf({ framework, ...years })
    expect(size).toBe('smaller')
    expect(open).toEqual([])
  })

  it.each([
    ['empty', 'Räkenskapsåret 2023 saknar bokföring i Accounted'],
    ['absent', 'Räkenskapsåret före 2024 finns inte i Accounted'],
  ] as const)('is open for a 2024 over the limits when 2023 is %s', async (year2023, reason) => {
    // Over all three limits, and over the one for the medelantal and one more.
    for (const year2024 of [LARGE, [60, 45, 10]] as const) {
      const { size, texts } = await reportOf({ framework, 2023: year2023, 2024: year2024 })
      expect(size).toBe('unknown')
      expect(texts[0]).toContain(reason)
    }
    // A 2024 under them settles it.
    expect((await reportOf({ framework, 2023: year2023 })).size).toBe('smaller')
  })

  it.each([
    ['empty', 'Räkenskapsåret 2024 saknar bokföring i Accounted'],
    ['opening_balance', 'Räkenskapsåret 2024 har bara ingående balanser i Accounted'],
  ] as const)('is open when 2024 was kept in another system: %s', async (year2024, reason) => {
    for (const year2023 of ['absent', LARGE, [10, 45, 90]] as const) {
      const { size, texts } = await reportOf({ framework, 2023: year2023, 2024: year2024 })
      expect(size).toBe('unknown')
      expect(texts[0]).toContain(reason)
    }
    // A 2023 under them settles it.
    expect((await reportOf({ framework, 2024: year2024 })).size).toBe('smaller')
  })

  it.each([
    [{ kind: 'failed', filename: 'saldo-2024.se' }, 'Siffrorna för räkenskapsåret 2024 kunde inte läsas'],
    [{ kind: 'not_used', filename: 'saldo-2024.se', reason: 'filen saknar #UB' }, 'Räkenskapsåret 2024 har bara ingående balanser i Accounted'],
  ])('is open when the balance file of 2024 gives no figures: $kind', async (balanceFile, reason) => {
    mockBalanceFiles.mockResolvedValue(new Map([['fp-2024', balanceFile]]))
    const { size, texts } = await reportOf({ framework, 2023: LARGE, 2024: 'opening_balance', dormant2024: true })
    expect(size).toBe('unknown')
    expect(texts[0]).toContain(reason)
  })

  it.each([
    ['sold for 90 MSEK', [['1930', 45 * M], ['2081', -45 * M], ['3001', -90 * M], ['4010', 90 * M]], 'larger'],
    ['in which nothing happened', [], 'smaller'],
  ] as const)('is read from the balance file of 2024 when it can be: a year %s', async (_what, moved, expected) => {
    const row = (account_number: string, amount: number, opened = false): TrialBalanceRow => {
      const [debit, credit] = [Math.max(amount, 0), Math.max(-amount, 0)]
      return {
        account_number, account_name: account_number, account_class: Number(account_number[0]), closing_debit: debit, closing_credit: credit,
        opening_debit: opened ? debit : 0, opening_credit: opened ? credit : 0, period_debit: opened ? 0 : debit, period_credit: opened ? 0 : credit,
      }
    }
    const full = [row('1940', 45 * M, true), row('2091', -45 * M, true), ...moved.map(([account, amount]) => row(account, amount))]
    mockBalanceFiles.mockResolvedValue(
      new Map([['fp-2024', { kind: 'read', filename: 'saldo-2024.se', pair: { full, preClosing: full }, results: { current: 0, previous: null } }]]),
    )
    const { size, open } = await reportOf({ framework, 2023: LARGE, 2024: 'opening_balance' })
    expect(size).toBe(expected)
    expect(open).toEqual([])
  })

  it('reads a 2024 in which nothing happened as what it is', async () => {
    const { size, open } = await reportOf({ framework, 2023: LARGE, 2024: 'opening_balance', dormant2024: true })
    expect(size).toBe('smaller')
    expect(open).toEqual([])
  })
})

describe('a K2 year whose 2024 was kept in another system', () => {
  const column = { Nettoomsattning: 85 * M, KassaBankExklRedovisningsmedel: 45 * M, Aktiekapital: 45 * M }

  it('is read from the comparison figures the person states', async () => {
    expect((await reportOf({ 2023: LARGE, 2024: 'empty', statedColumn: column })).size).toBe('larger')
    // One limit in the column, and personnel costs: the medelantal of 2024 decides, and is asked for.
    const oneLimit = { 2023: LARGE, 2024: 'empty', statedColumn: { ...column, KassaBankExklRedovisningsmedel: 9 * M, Personalkostnader: -30 * M } } as const
    const { size, texts } = await reportOf(oneLimit)
    expect(size).toBe('unknown')
    expect(texts[0]).toContain('Medelantalet anställda för räkenskapsåret 2024 är inte känt')
    // Books without an ingående balans because they are empty do not make 2024 the first year.
    expect((await reportOf({ 2023: 'absent', 2024: 'empty', statedColumn: column })).texts[0]).toContain('Räkenskapsåret före 2024 finns inte i Accounted')
  })

  it('gives no medelantal for it: the cell is empty in the digital document, and the report says so', async () => {
    const { model } = await reportOf({ 2024: 'empty' })
    expect(model.ixbrl?.medelantalAnstallda.previous).toBeNull()
    const said = model.report.warnings.filter((warning) => warning.startsWith('Medelantal anställda för räkenskapsåret 2024 lämnas tomt'))
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('inga affärshändelser är bokförda på året i Accounted')
    expect(said[0]).not.toContain('personalkostnader')
  })
})

describe('where an open size class is shown and settled', () => {
  it.each(['k2', 'k3'] as const)('is a deviation on Företaget that holds the lock, not the step: %s', async (framework) => {
    const { model, open } = await reportOf({ framework, 2023: 'absent', 2024: LARGE })
    const step = issuesByFlowStep(model.validation.issues, model.report).company
    expect(step.deviations.map((issue) => issue.code)).toContain(open[0].code)
    expect(requiredQuestions(step).map((issue) => issue.code)).not.toContain(open[0].code)
    // The one-page view and the agent's status: no answer in the scope step gives a figure of an earlier year.
    expect(stepForIssue(open[0])).toBe('lock')
    const workflow = deriveAnnualReportWorkflow({
      yearClosed: true, issues: open, signerRosterConfirmed: true, unsavedContent: false, unsavedAgm: false,
      signers: [{ status: 'pending', annual_report_version_id: null }], versions: [], agmRecorded: false,
    })
    expect(workflow.next).toEqual({ step: 'lock', action: 'fix_blockers' })
  })
})
