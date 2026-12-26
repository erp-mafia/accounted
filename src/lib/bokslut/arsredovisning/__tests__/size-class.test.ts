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
// The years, by id, whose books cannot be read.
const unreadable = vi.hoisted(() => new Set<string>())
vi.mock('@/lib/reports/trial-balance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reports/trial-balance')>()
  const generateTrialBalance: typeof actual.generateTrialBalance = async (...args) => {
    if (unreadable.has(args[2])) throw new Error('timeout')
    return actual.generateTrialBalance(...args)
  }
  return { ...actual, generateTrialBalance }
})

const M = 1_000_000
const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }

/** Medelantal anställda typed on the year's årsredovisning (null: not typed, and Löner has nobody), and in MSEK its assets and sales. */
type Year = readonly [employees: number | null, assets: number, sales: number]
const SMALL: Year = [2, 1, 1]
const LARGE: Year = [60, 45, 90]

type Line = [account: string, debit: number, credit: number]

interface Case {
  framework?: 'k2' | 'k3'
  2023?: Year | 'absent' | 'empty' | 'opening_balance'
  2024?: Year | 'absent' | 'empty' | 'opening_balance'
  2025?: Year
  /** The medelantal typed on the årsredovisning of a year whose bookkeeping is not in Accounted. */
  typed?: { 2023?: number; 2024?: number }
  /** 2023 is not in Accounted, and 2024 has this ingående balans, or none, and this ordinary verifikat on its first day. */
  opening2024?: { balance?: Line[]; verifikat?: Line[] }
  /** The ingående balans of 2025. */
  opening2025?: Line[]
  /** The year has none of its own: it opens on what the books of the year before give. */
  carriedOn?: '2024' | '2025'
  name2024?: string
  /** The answer on 2024's own årsredovisning: what the one before it was prepared under. */
  reportBefore2024?: 'k3' | 'none'
  /** 2024 is not closed, neither here nor in another system. */
  open2024?: true
  /** The company has a 2022 in Accounted. */
  holds2022?: true
  /** The status of a version of the year's own årsredovisning. */
  version?: { 2023?: string; 2024?: string }
  /** The medelantal those versions state. */
  filed?: number
  /** The first day of a year, when it is not 1 January. The year before it ends the day before. */
  starts?: { 2023?: string; 2024?: string }
  /** The comparison column, typed on 2025's årsredovisning (K2). */
  statedColumn?: Record<string, number>
  /** Salary runs in Löner paid the salaries, to the one employee it has. */
  byRuns?: true
}

function tables(options: Case): Record<string, LedgerRow[]> {
  const years = { '2023': options[2023] ?? SMALL, '2024': options[2024] ?? SMALL, '2025': options[2025] ?? SMALL } as const
  // Every year paid a salary, so a medelantal nobody typed is not known.
  const books = reportBooks('aktiebolag', { salaryYears: ['2023', '2024', '2025'] })
  const addLines = (entryId: unknown, lines: readonly Line[]) => {
    for (const [account_number, debit_amount, credit_amount] of lines) {
      books.journal_entry_lines.push({
        id: `size-line-${books.journal_entry_lines.length}`, company_id: BOOKS_COMPANY_ID, journal_entry_id: entryId, account_number, debit_amount, credit_amount,
        line_description: null, dimensions: {},
      })
    }
  }
  const book = (year: string, lines: readonly Line[], entry_date = `${year}-06-15`) => {
    const id = `size-${books.journal_entries.length}`
    books.journal_entries.push({
      id, company_id: BOOKS_COMPANY_ID, fiscal_period_id: `fp-${year}`, entry_date, description: 'Size', voucher_series: 'A',
      voucher_number: 900, status: 'posted', source_type: 'manual', reverses_id: null, correction_of_id: null, created_at: `${entry_date}T12:00:00Z`,
    })
    addLines(id, lines)
  }
  const reopen = (period: LedgerRow, lines: readonly Line[]) => {
    books.journal_entry_lines = books.journal_entry_lines.filter((line) => line.journal_entry_id !== period.opening_balance_entry_id)
    addLines(period.opening_balance_entry_id, lines)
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
      Object.assign(period, { closing_entry_id: null, closed_externally: true, is_closed: true, ...(holds === 'empty' ? { opening_balance_entry_id: null } : {}) })
      if (holds === 'absent') books.fiscal_periods = books.fiscal_periods.filter((row) => row !== period)
    } else {
      // Share capital paid in, and sales that cost as much as they gave.
      book(year, [['1930', holds[1] * M, 0], ['2081', 0, holds[1] * M]])
      book(year, [['1930', holds[2] * M, 0], ['3001', 0, holds[2] * M], ['4010', holds[2] * M, 0], ['1930', 0, holds[2] * M]])
    }
  }
  const period = (year: string) => books.fiscal_periods.find((row) => row.name === year)!
  if (options.opening2024) {
    const { balance, verifikat } = options.opening2024
    without((entry) => entry.fiscal_period_id === 'fp-2023' || (!balance && entry.id === period('2024').opening_balance_entry_id))
    books.fiscal_periods = books.fiscal_periods.filter((row) => row.name !== '2023')
    Object.assign(period('2024'), { previous_period_id: null, ...(balance ? {} : { opening_balance_entry_id: null }) })
    if (balance) reopen(period('2024'), balance)
    if (verifikat) book('2024', verifikat, '2024-01-01')
  }
  if (options.opening2025) reopen(period('2025'), options.opening2025)
  if (options.carriedOn) {
    const year = period(options.carriedOn)
    without((entry) => entry.id === year.opening_balance_entry_id)
    year.opening_balance_entry_id = null
  }
  if (options.open2024) Object.assign(period('2024'), { closed_externally: false, is_closed: false, closing_entry_id: null })
  if (options.holds2022) {
    books.fiscal_periods.push({ ...period('2024'), id: 'fp-2022', name: '2022', period_start: '2022-01-01', period_end: '2022-12-31', opening_balance_entry_id: null, previous_period_id: null })
  }
  for (const [year, period_start] of Object.entries(options.starts ?? {})) {
    Object.assign(period(year), { period_start })
    for (const entry of books.journal_entries) {
      if (entry.fiscal_period_id === period(year).id && String(entry.entry_date) < period_start) entry.entry_date = period_start
    }
    const before = books.fiscal_periods.find((row) => row.name === String(Number(year) - 1))
    if (before) Object.assign(before, { period_end: new Date(Date.parse(period_start) - 86_400_000).toISOString().slice(0, 10) })
  }
  if (options.name2024) Object.assign(period('2024'), { name: options.name2024 })
  const paidByRuns = options.byRuns ? books.journal_entries.filter(({ description }) => description === 'Lön') : []
  for (const entry of paidByRuns) Object.assign(entry, { source_type: 'salary_payment', source_id: `run-${entry.id}` })
  return {
    ...books,
    salary_runs: paidByRuns.map(({ source_id }) => ({ id: source_id, company_id: BOOKS_COMPANY_ID })),
    employees: options.byRuns
      ? [{ company_id: BOOKS_COMPANY_ID, employment_start: '2020-01-01', employment_end: null, employment_degree: 100, employment_type: 'employee' }]
      : [],
    arsredovisning_narratives: Object.entries(years).map(([year, holds]) => ({
      company_id: BOOKS_COMPANY_ID, fiscal_period_id: `fp-${year}`,
      medelantal_anstallda_override: typeof holds === 'string' ? options.typed?.[year as '2023' | '2024'] ?? null : holds[0],
      ...(year === '2025' && options.statedColumn ? { comparison_figures: options.statedColumn } : {}),
    })),
    ...(options.reportBefore2024
      ? { annual_report_profiles: [{ company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2024', previous_year_framework: options.reportBefore2024 }] }
      : {}),
    fiscal_period_frameworks: [
      { company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2025', framework: options.framework ?? 'k2', source: 'election' },
    ],
    annual_report_versions: Object.entries(options.version ?? {}).map(([year, status]) => ({
      company_id: BOOKS_COMPANY_ID, fiscal_period_id: `fp-${year}`, status, version_number: 1,
      ...(options.filed === undefined ? {} : { ixbrl_data: { medelantalAnstallda: { current: options.filed, previous: null }, noter: [] } }),
    })),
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
  unreadable.clear()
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

  const shareCapital: Line[] = [['1930', 45 * M, 0], ['2081', 0, 45 * M]]
  const FIRST = 'Första räkenskapsåret 2024'

  it.each<[string, Case]>([
    ['the company was created with it as its first', { opening2024: {}, name2024: FIRST }],
    ['its share capital was entered as an ingående balans', { opening2024: { balance: shareCapital }, name2024: FIRST }],
    ...(['2082', '2083', '2093', '2097'] as const).map((account): [string, Case] => [
      `more capital was entered with it, on ${account}`,
      { opening2024: { balance: [...shareCapital, ['1930', 5 * M, 0], [account, 0, 5 * M]] }, name2024: FIRST },
    ]),
    ['an aktieägartillskott was booked on 2091 the first day', { opening2024: { verifikat: [['1930', 5 * M, 0], ['2091', 0, 5 * M]] }, name2024: FIRST }],
    ['its own årsredovisning says that there was none before it', { opening2024: {}, reportBefore2024: 'none' }],
    ['it starts on another day than the first of a month', { opening2024: {}, starts: { 2024: '2024-03-14' } }],
    ['its bookkeeping is in another system', { opening2024: {}, name2024: FIRST, 2024: 'empty' }],
  ])('is a mindre företag its two first räkenskapsår, whatever its figures: 2024 is the first, and %s', async (_when, books) => {
    const { size, open } = await reportOf({ framework, 2024: LARGE, 2025: LARGE, ...books })
    expect(size).toBe('smaller')
    expect(open).toEqual([])
  })

  it.each<[string, Case]>([
    ['the company has not said that 2024 is its first', { opening2024: {} }],
    ['its årsredovisning for 2024 says that there was one before it', { opening2024: {}, reportBefore2024: 'k3' }],
    ['2024 starts on the first of another month', { opening2024: {}, starts: { 2024: '2024-07-01' } }],
    ...([['a result on 2090', '2090', -5], ['a result on 2099', '2099', -5], ['a result on 2098', '2098', -5], ['a loss on 2091', '2091', 5], ['a loan', '2350', -5]] as const).flatMap(([what, account, amount]): [string, Case][] => {
      const against = (debit: number): Line => [debit > 0 ? account : '1930', 5 * M, 0]
      const opening2024 = { balance: [...shareCapital, against(amount), [amount > 0 ? '1930' : account, 0, 5 * M]] as Line[] }
      return [
        [`2024 is named as the first but opens on ${what}`, { opening2024, name2024: FIRST }],
        [`2024 starts within a month but opens on ${what}`, { opening2024, starts: { 2024: '2024-03-14' } }],
        [`no årsredovisning came before 2024's, but it opens on ${what}`, { opening2024, reportBefore2024: 'none' }],
      ]
    }),
    ['2024 is named as the first, and 2022 is in Accounted', { opening2024: {}, name2024: FIRST, holds2022: true }],
  ])('is open when 2023 is not in Accounted and decides it: %s', async (_when, books) => {
    const { size, texts } = await reportOf({ framework, 2024: LARGE, ...books })
    expect(size).toBe('unknown')
    expect(texts[0]).toMatch(/Räkenskapsåret före .*2024 finns inte i Accounted/)
    expect(texts[0]).toMatch(/Var .*2024 företagets första räkenskapsår\? Rätta då dess startdatum till dagen då företaget registrerades, .* Är det redan rätt, eller går det inte att ändra, kontakta supporten/)
  })

  it('reads 2023 when Accounted holds it, also when 2024 is named as the first', async () => {
    expect((await reportOf({ framework, 2023: LARGE, 2024: LARGE, name2024: FIRST })).size).toBe('larger')
  })

  // "12 månader/räkenskapsårets längd i antal månader x nettoomsättning" (BFNAR 2006:11, comment to punkt 5 c). The books sell for some 100 000 kr besides.
  it.each([
    ['eighteen months, 2024', { 2023: '2022-07-01', 2024: '2023-07-01' }, 2024, [119, 120]],
    ['eighteen months, 2023', { 2023: '2022-07-01' }, 2023, [119, 120]],
    ['six months, 2024', { 2023: '2023-07-01', 2024: '2024-07-01' }, 2024, [39, 40]],
    ['six months, 2023', { 2023: '2023-07-01' }, 2023, [39, 40]],
  ] as const)('holds the sales of a year of %s, against the limit for twelve months', async (_length, starts, year, [under, over]) => {
    const sizeAt = async (sales: number) => (await reportOf({ framework, starts, 2023: LARGE, 2024: LARGE, [year]: [10, 45, sales] })).size
    expect(await sizeAt(under)).toBe('smaller')
    expect(await sizeAt(over)).toBe('larger')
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
    // So does the figure the year's registered årsredovisning was filed with.
    expect((await reportOf({ framework, ...years, version: { [year]: 'registered' }, filed: 51 })).size).toBe('larger')
    // Löner answers for a year whose salaries came from its salary runs.
    expect((await reportOf({ framework, ...years, byRuns: true })).size).toBe('smaller')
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
    ['2023', 'fp-2023'],
    ['2024', 'fp-2024'],
  ])('is open when the books of %s cannot be read, also with a medelantal of 0', async (year, id) => {
    unreadable.add(id)
    for (const employees of [60, 0]) {
      const { size, texts } = await reportOf({ framework, 2023: LARGE, 2024: LARGE, [year]: [employees, 45, 90] })
      expect(size).toBe('unknown')
      expect(texts[0]).toContain(`Siffrorna för räkenskapsåret ${year} kunde inte läsas`)
    }
  })

  const opens = (total: number): Line[] => [['1930', total * M, 0], ['2081', 0, total * M]]

  it('is open when the bookkeeping of 2024 is in another system: empty', async () => {
    // Neither the medelantal nor what 2025 opens on gives the comparison figures it lacks.
    for (const year2023 of ['absent', 'empty'] as const) {
      const { size, texts } = await reportOf({ framework, 2023: year2023, 2024: 'empty', typed: { 2024: 0 }, opening2025: opens(1) })
      expect(size).toBe('unknown')
      expect(texts[0]).toContain('Räkenskapsåret 2024 saknar bokföring i Accounted')
      // Or it is none of the company's: older onboarding could begin with one.
      expect(texts[0]).toMatch(/ Fanns inte företaget då\? Ta bort räkenskapsåret under Inställningar > Bokföring och skatt > Räkenskapsår\.$/)
      expect(texts[0]).not.toContain('Medelantal anställda')
    }
    // A 2023 under the limits settles it.
    expect((await reportOf({ framework, 2024: 'empty' })).size).toBe('smaller')
  })

  const ASKS = (year: string) => `Ange antalet under Medelantal anställda i årsredovisningen för ${year}, också om det är 0. Finns årets bokföring någon annanstans: bokför räkenskapsåret ${year} eller importera det med verifikationer i Accounted`

  /** Klarmarkerat or still open. What 2025 opens on is what 2024 closed on, so something happened in it. */
  it.each([['klarmarkerat', {}], ['open', { open2024: true }]] as const)('is open when 2024 has only its ingående balans and 2025 another one, %s', async (_state, state) => {
    const only = { framework, 2023: 'absent', 2024: 'opening_balance', ...state } as const
    const { size, texts } = await reportOf({ ...only, opening2025: opens(40) })
    expect(size).toBe('unknown')
    expect(texts[0]).toContain('Räkenskapsåret 2024 har bara ingående balanser i Accounted')
    expect(texts[0]).toContain(ASKS('2024'))
    // Under two of the limits, it is a mindre företag whatever it sold for.
    for (const typed of [0, 50]) expect((await reportOf({ ...only, opening2025: opens(40), typed: { 2024: typed } })).size).toBe('smaller')

    // Over one of the limits, its sales are needed as well.
    for (const books of [
      { opening2025: opens(41), typed: { 2024: 0 } },
      { opening2025: opens(40), typed: { 2024: 51 } },
    ]) {
      const open = await reportOf({ ...only, ...books })
      expect(open.size).toBe('unknown')
      expect(open.texts[0]).toContain('Bokför räkenskapsåret 2024 eller importera det med verifikationer i Accounted')
      expect(open.texts[0]).not.toContain('Medelantal anställda')
    }
    // A 2023 under them settles it, alone or with what 2024 closed on, and one over them does when 2024 is too.
    expect((await reportOf({ framework, 2024: 'opening_balance', ...state })).size).toBe('smaller')
    expect((await reportOf({ ...only, 2023: [10, 45, 90], opening2025: opens(40) })).size).toBe('smaller')
    expect((await reportOf({ ...only, 2023: LARGE, opening2025: opens(41), typed: { 2024: 51 } })).size).toBe('larger')
  })

  it.each<[string, Line[], string]>([
    ['shares', [['1350', 45 * M, 0], ['2081', 0, 45 * M]], 'unknown'],
    ['a machine partly written off, with öre', [['1210', 60 * M + 0.5, 0], ['1219', 0, 25 * M], ['2091', 0, 35 * M + 0.5]], 'smaller'],
    ['nothing left but its equity', [['2091', 25_000, 0], ['2081', 0, 25_000]], 'smaller'],
  ])('is one in which nothing happened when nobody was employed in 2024 and 2025 opens as it did: %s', async (_holds, balance, employed) => {
    // On an ingående balans of its own, which is what 2024 closed on, or on what the books of 2024 carry on, which says nothing of it.
    for (const [next, withSomebody] of [[{ opening2025: balance }, employed], [{ carriedOn: '2025' }, 'unknown']] as const) {
      const only = { framework, 2024: 'opening_balance', opening2024: { balance }, ...next } as const
      const asked = await reportOf(only)
      expect(asked.size).toBe('unknown')
      expect(asked.texts[0]).toContain(ASKS('2024'))
      expect(await reportOf({ ...only, typed: { 2024: 0 } })).toMatchObject({ size: 'smaller', open: [] })
      // Its bookkeeping is somewhere else.
      const { size, texts } = await reportOf({ ...only, typed: { 2024: 1 } })
      expect(size).toBe(withSomebody)
      if (size === 'unknown') expect(texts[0]).toContain('Bokför räkenskapsåret 2024 eller importera det med verifikationer i Accounted')
    }
  })

  // Its save is refused once Bolagsverket has registered it: nothing could be typed there.
  it.each(['ready_for_signature', 'registered'])('is not asked of a year whose own årsredovisning is locked on its ingående balans: %s', async (status) => {
    for (const year of ['2023', '2024'] as const) {
      const dormant = { framework, 2023: LARGE, 2024: LARGE, [year]: 'opening_balance' } as const
      expect((await reportOf(dormant)).size).toBe('unknown')
      for (const other of ['draft', 'superseded']) expect((await reportOf({ ...dormant, version: { [year]: other } })).size).toBe('unknown')
      const { size, open, model } = await reportOf({ ...dormant, version: { [year]: status } })
      expect(size).toBe('smaller')
      expect(open).toEqual([])
      if (year === '2024') expect(model.ixbrl?.medelantalAnstallda.previous ?? 0).toBe(0)
    }
  })

  it('reads a 2024 without anything booked in the same way, from what 2023 closed on', async () => {
    const only = { framework, 2023: LARGE, 2024: 'empty', carriedOn: '2025' } as const
    expect((await reportOf(only)).texts[0]).toContain(ASKS('2024'))
    expect((await reportOf({ ...only, typed: { 2024: 0 } })).size).toBe('smaller')
    expect((await reportOf({ ...only, typed: { 2024: 10 } })).size).toBe('unknown')
  })

  it('reads a 2023 with only its ingående balans in the same way, from what 2024 opens on', async () => {
    const only = { framework, 2023: 'opening_balance', 2024: LARGE, opening2025: opens(45) } as const
    const { size, texts } = await reportOf(only)
    expect(size).toBe('unknown')
    expect(texts[0]).toContain('Räkenskapsåret 2023 har bara ingående balanser i Accounted')
    expect(texts[0]).toContain(ASKS('2023'))
    // Comparison figures are stated for the year before the report's only.
    expect(texts[0]).not.toContain('jämförelsetal')
    expect((await reportOf({ ...only, typed: { 2023: 10 } })).size).toBe('smaller')

    // 2024 carries on what 2023 opened on: that says nothing of what a 2023 with people employed closed on.
    expect((await reportOf({ ...only, carriedOn: '2024', typed: { 2023: 0 } })).size).toBe('smaller')
    const employed = await reportOf({ ...only, carriedOn: '2024', typed: { 2023: 45 } })
    expect(employed.size).toBe('unknown')
    expect(employed.texts[0]).toContain('Bokför räkenskapsåret 2023 eller importera det med verifikationer i Accounted')
  })

  it('names the ways a year of its state has', async () => {
    const klarmarkerat = (await reportOf({ framework, 2023: 'absent', 2024: 'opening_balance' })).texts[0]
    expect(klarmarkerat).toContain('ett klarmarkerat år öppnas igen under')
    expect(klarmarkerat.includes('ange dess jämförelsetal')).toBe(framework === 'k2')
    const stillOpen = (await reportOf({ framework, 2023: 'absent', 2024: 'opening_balance', open2024: true })).texts[0]
    expect(stillOpen).not.toMatch(/klarmarkerat|jämförelsetal/)
  })

  it.each([
    [{ kind: 'failed', filename: 'saldo-2024.se' }, 'Siffrorna för räkenskapsåret 2024 kunde inte läsas'],
    [{ kind: 'not_used', filename: 'saldo-2024.se', reason: 'filen saknar #UB' }, 'Räkenskapsåret 2024 har bara ingående balanser i Accounted'],
  ])('is open when the balance file of 2024 gives no figures: $kind', async (balanceFile, reason) => {
    mockBalanceFiles.mockResolvedValue(new Map([['fp-2024', balanceFile]]))
    const { size, texts } = await reportOf({ framework, 2023: LARGE, 2024: 'opening_balance' })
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
    expect(said[0]).not.toMatch(/personalkostnader|Ta bort/)
  })

  // A figure typed for a year keeps the year from being removed.
  it('asks first whether the company was there, of a 2024 with nothing before it', async () => {
    const { model } = await reportOf({ 2023: 'absent', 2024: 'empty' })
    const said = model.report.warnings.filter((warning) => warning.startsWith('Medelantal anställda för räkenskapsåret 2024 lämnas tomt'))
    expect(said).toEqual([expect.stringMatching(/ Fanns inte företaget då\? Ta bort räkenskapsåret under .*Räkenskapsår\. Ange annars antalet under Medelantal anställda i årsredovisningen för 2024,/)])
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
