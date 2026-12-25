/**
 * Medelantal anställda (ÅRL 5 kap. 20 §) in the årsredovisning, over three
 * years of books in the in-memory ledger: 2025 is reported, 2024 is the year
 * before. The note gives both years side by side in the iXBRL document.
 * Accounted has a year's figure from what was typed on that year's
 * årsredovisning or filed with it, or from the employees in Löner when salary
 * runs booked the year's salaries. Who was paid in another way, as in a year imported from a
 * SIE file, may be missing in Löner: last year's cell is then empty, and this
 * year's figure, which the note owes, is asked for before the report can be
 * locked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks, type BooksForm } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { runPreflightChecks } from '@/lib/bokslut/ixbrl/validate/rules'
import { MEDELANTAL_MISSING_NOTE } from '@/lib/salary/medelantal'
import { loadBalanceFileYears } from '../balance-file-year'
import { buildCanonicalAnnualReport } from '../model'

vi.mock('../balance-file-year', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../balance-file-year')>()
  return { ...actual, loadBalanceFileYears: vi.fn(actual.loadBalanceFileYears) }
})

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }

interface Voucher {
  id: string
  /** 2024-06-25 unless said. */
  date?: string
  lines: Array<[account: string, debit: number, credit: number]>
  status?: 'posted' | 'reversed'
  reverses_id?: string
}

const REVERSED_SALARY: Voucher[] = [
  { id: 'salary', status: 'reversed', lines: [['7210', 2000, 0], ['1930', 0, 2000]] },
  { id: 'storno', reverses_id: 'salary', lines: [['1930', 2000, 0], ['7210', 0, 2000]] },
]
/** Personnel costs of a company without employees: a pension, a course, coffee, and a refund of fees. */
const NO_SALARY_COSTS: Voucher[] = [
  { id: 'pension', lines: [['7410', 1500, 0], ['1930', 0, 1500]] },
  { id: 'course', lines: [['7610', 800, 0], ['1930', 0, 800]] },
  { id: 'coffee', lines: [['7690', 500, 0], ['1930', 0, 500]] },
  { id: 'fee-refund', lines: [['1930', 120, 0], ['7570', 0, 120]] },
]

/** A cost paid from the bank account. */
const paid = (id: string, account: string, amount: number, date?: string): Voucher => ({
  id,
  date,
  lines: [[account, amount, 0], ['1930', 0, amount]],
})

/** A car benefit: pay for work, which its counter account takes out of the result. */
const CAR_BENEFIT: Voucher[] = [{ id: 'car-benefit', lines: [['7385', 3000, 0], ['7399', 0, 3000]] }]
const in2025 = (vouchers: Voucher[]) => vouchers.map((voucher) => ({ ...voucher, date: '2025-06-25' }))

interface Case {
  form?: BooksForm
  framework?: 'k2' | 'k3'
  /** The years that book a salary, on 25 June. */
  salaryYears?: string[]
  /** Salary runs in Löner booked those salaries; by hand unless said. */
  byRuns?: boolean
  /** What the years book beside the fixture's own vouchers. */
  booked?: Voucher[]
  /** 2024 was kept, and closed, in another system: Accounted has nothing of it, or only its opening balance. */
  elsewhere2024?: 'empty' | 'opening_balance'
  /** The figure typed on 2024's årsredovisning. */
  typed2024?: number
  /** The locked version of 2024's årsredovisning, and the figure and the note it states. */
  version2024?: { status: string; current: number | null; note?: string }
  /** The figure typed on 2025's årsredovisning: 2 unless said, null for none. */
  typed2025?: number | null
  /** The comparison column's posts, typed on 2025's årsredovisning (K2). */
  statedColumn?: Record<string, number>
  employees?: Array<{ employment_start: string; employment_end: string | null; employment_degree: number; employment_type?: string }>
}

function tables(options: Case): Record<string, LedgerRow[]> {
  const books = reportBooks(options.form ?? 'aktiebolag', { salaryYears: options.salaryYears ?? ['2024', '2025'] })
  if (options.elsewhere2024) {
    const opening = options.elsewhere2024 === 'opening_balance'
    const kept = new Set(
      books.journal_entries
        .filter((entry) => entry.fiscal_period_id === 'fp-2025' || (opening && entry.fiscal_period_id === 'fp-2024' && entry.source_type === 'opening_balance'))
        .map((entry) => entry.id),
    )
    books.journal_entries = books.journal_entries.filter((entry) => kept.has(entry.id))
    books.journal_entry_lines = books.journal_entry_lines.filter((line) => kept.has(line.journal_entry_id))
    books.fiscal_periods = books.fiscal_periods
      .filter((period) => period.id !== 'fp-2023')
      .map((period) =>
        period.id === 'fp-2024'
          ? {
              ...period,
              previous_period_id: null,
              opening_balance_entry_id: opening ? period.opening_balance_entry_id : null,
              closing_entry_id: null,
              closed_externally: true,
            }
          : period,
      )
  }
  const salary_runs: LedgerRow[] = []
  if (options.byRuns) {
    for (const entry of books.journal_entries.filter(({ description }) => description === 'Lön')) {
      Object.assign(entry, { source_type: 'salary_payment', source_id: `run-${entry.entry_date}` })
      salary_runs.push({ id: entry.source_id, company_id: BOOKS_COMPANY_ID })
    }
  }
  for (const { id, lines, date = '2024-06-25', status = 'posted', reverses_id = null } of options.booked ?? []) {
    const company = { company_id: BOOKS_COMPANY_ID }
    books.journal_entries.push({
      ...company, id, status, reverses_id, correction_of_id: null, fiscal_period_id: `fp-${date.slice(0, 4)}`, entry_date: date,
      description: id, voucher_series: 'A', voucher_number: 900, source_type: 'manual', created_at: `${date}T12:00:00Z`,
    })
    lines.forEach(([account_number, debit_amount, credit_amount], index) =>
      books.journal_entry_lines.push({
        ...company, id: `${id}-${index}`, journal_entry_id: id, account_number, debit_amount, credit_amount, line_description: null, dimensions: {},
      }),
    )
  }
  return {
    ...books,
    salary_runs,
    arsredovisning_narratives: [
      ...books.arsredovisning_narratives.map((row) => ({
        ...row,
        medelantal_anstallda_override: options.typed2025 === undefined ? 2 : options.typed2025,
        ...(options.statedColumn ? { comparison_figures: options.statedColumn } : {}),
      })),
      ...(options.typed2024 === undefined
        ? []
        : [{ company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2024', medelantal_anstallda_override: options.typed2024 }]),
    ],
    employees: (options.employees ?? []).map((row) => ({ company_id: BOOKS_COMPANY_ID, employment_type: 'employee', ...row })),
    annual_report_versions: [options.version2024 ?? []].flat().map(({ status, current, note = `Medeltalet uppgick till ${current}.` }) => ({
      company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2024', version_number: 1, status,
      ixbrl_data: { medelantalAnstallda: { current, previous: null }, noter: [{ title: 'Medelantal anställda', body: note }] },
    })),
    ...(options.framework === 'k3'
      ? {
          fiscal_period_frameworks: [
            { company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2025', framework: 'k3', source: 'election' },
          ],
        }
      : {}),
  }
}

/** The figures the document tags, by context, and what the report says about each year's. */
async function report(options: Case) {
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables: tables(options) })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
  const facts = model.ixbrl
    ? [...generateIxbrlDocument(model.ixbrl).xhtml.matchAll(/contextRef="(period\d)" name="se-gen-base:MedelantaletAnstallda"[^>]*>([^<]*)</g)]
    : []
  return {
    input: model.ixbrl?.medelantalAnstallda,
    tagged: Object.fromEntries(facts.map(([, period, figure]) => [period, figure])),
    told: model.validation.issues.filter((issue) => /medelantal anställda för räkenskapsåret 2024/i.test(issue.message)),
    note: model.report.noter.find((note) => note.title === 'Medelantal anställda')?.body,
    /** What asks for this year's figure: its severity is what keeps the report from being locked. */
    asked: model.validation.issues.filter((issue) => issue.code === 'AR-NOTE-EMPLOYEES-UNKNOWN').map((issue) => issue.severity),
    issues: model.validation.issues,
    ixbrl: model.ixbrl,
  }
}

const employed = (employment_start: string, employment_degree = 100) => [{ employment_start, employment_end: null, employment_degree }]
const boardMember = [{ employment_start: '2023-05-01', employment_end: null, employment_degree: 100, employment_type: 'board_member' }]
const BOARD_FEE = paid('board-fee', '7240', 50000)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe.each(['k2', 'k3'] as const)("last year's medelantal anställda in the iXBRL document, %s", (framework) => {
  beforeEach(() => {
    if (framework === 'k3') vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', BOOKS_COMPANY_ID)
  })

  it('is left out, and said, when 2024 paid salaries and nobody is known to have been employed', async () => {
    const { tagged, told } = await report({ framework })
    expect(tagged).toEqual({ period0: '2' })
    expect(told).toHaveLength(1)
    expect(told[0].severity).toBe('warning')
  })

  it.each([3, 0])("is the figure typed on 2024's årsredovisning: %i", async (typed2024) => {
    const { tagged, told } = await report({ framework, typed2024 })
    expect(tagged).toEqual({ period0: '2', period1: String(typed2024) })
    expect(told).toEqual([])
  })

  it("is the figure 2024's registered årsredovisning was filed with: a figure can no longer be typed there", async () => {
    const { tagged, told } = await report({ framework, version2024: { status: 'registered', current: 3 } })
    expect(tagged).toEqual({ period0: '2', period1: '3' })
    expect(told).toEqual([])
    const signed = await report({ framework, version2024: { status: 'signed', current: 3 } })
    expect(signed.tagged).toEqual({ period0: '2' })
    // Filed as 0 beside a note that says the figure is missing.
    const missing = await report({ framework, version2024: { status: 'registered', current: 0, note: MEDELANTAL_MISSING_NOTE } })
    expect(missing.tagged).toEqual({ period0: '2' })
    expect((await report({ framework, typed2024: 1, version2024: { status: 'registered', current: 3 } })).tagged).toEqual({ period0: '2', period1: '1' })
  })

  it('is the average of the employees in Löner, also one that rounds to 0', async () => {
    expect((await report({ framework, byRuns: true, employees: employed('2023-05-01') })).tagged).toEqual({ period0: '2', period1: '1' })
    const partTime = await report({ framework, byRuns: true, employees: employed('2023-05-01', 20) })
    expect(partTime.tagged).toEqual({ period0: '2', period1: '0' })
    expect(partTime.told).toEqual([])
  })

  it.each([
    ['its salaries came from no salary run, though Löner has an employee', { employees: employed('2023-05-01') }],
    ['a salary was booked beside the salary runs', { byRuns: true, booked: [paid('salary', '7210', 500)], employees: employed('2023-05-01') }],
    ['everyone in Löner was employed after 2024', { byRuns: true, employees: employed('2025-01-01') }],
    ['the only pay of 2024 was a benefit', { salaryYears: ['2025'], booked: CAR_BENEFIT }],
    ['2024 paid a board fee to a board member in Löner, who may work in the company', { salaryYears: ['2025'], booked: [BOARD_FEE], employees: boardMember }],
  ])('is left out when %s', async (_what, year: Case) => {
    const { tagged, told } = await report({ framework, ...year })
    expect(tagged).toEqual({ period0: '2' })
    expect(told).toHaveLength(1)
  })

  it.each([
    ['a car', paid('mileage', '7331', 1850)],
    ['days away', paid('per-diem', '7321', 600)],
  ])('is left out when 2024 paid nobody but for %s: whoever travelled worked for the company', async (_what, voucher) => {
    const { tagged, told } = await report({ framework, salaryYears: ['2025'], booked: [voucher] })
    expect(tagged).toEqual({ period0: '2' })
    expect(told).toHaveLength(1)
    expect(told[0].message).toContain('lön eller annan ersättning som inte kommer från lönekörningar för anställda i Löner')
  })

  it.each(['empty', 'opening_balance'] as const)('is left out, and said, when 2024 was kept in another system: %s', async (elsewhere2024) => {
    const { tagged, told } = await report({ framework, elsewhere2024 })
    expect(tagged).toEqual({ period0: '2' })
    expect(told).toHaveLength(1)
    // Nothing is known of its costs, so nothing is claimed about them.
    expect(told[0].message).toContain('inga affärshändelser är bokförda på året')
    expect(told[0].message).not.toContain('personalkostnader')
  })

  it("is 0 when 2024's SIE balance file has a year without activity", async () => {
    vi.mocked(loadBalanceFileYears).mockImplementationOnce(async (_supabase, _companyId, [year]) =>
      new Map([[year.periodId, {
        kind: 'read', filename: '2024.se', results: { current: 0, previous: null }, pair: { full: year.booksRows, preClosing: [] },
      } as never]]))
    const { tagged, told } = await report({ framework, elsewhere2024: 'opening_balance' })
    expect(tagged).toEqual({ period0: '2', period1: '0' })
    expect(told).toEqual([])
  })

  it('is known for a year kept in another system only when it is typed: Löner may lack who left before the move', async () => {
    expect((await report({ framework, elsewhere2024: 'empty', typed2024: 0 })).tagged).toEqual({ period0: '2', period1: '0' })
    expect((await report({ framework, elsewhere2024: 'empty', employees: employed('2023-05-01') })).tagged).toEqual({ period0: '2' })
  })

  it.each([
    ['paid no salaries', {}],
    ['reversed the only salary it booked', { booked: REVERSED_SALARY }],
    ['had only personnel costs that are no salary', { booked: NO_SALARY_COSTS }],
    ['paid a board fee and nothing else', { booked: [BOARD_FEE] }],
    ['only used up the holiday pay it owed', { booked: [{ id: 'holiday-debt', lines: [['2920', 4000, 0], ['7290', 0, 4000]] as Voucher['lines'] }] }],
  ])('is 0 when 2024 %s', async (_what, year: Case) => {
    const { tagged, told } = await report({ framework, salaryYears: ['2025'], ...year })
    expect(tagged).toEqual({ period0: '2', period1: '0' })
    expect(told).toEqual([])
  })
})

describe("last year's medelantal anställda beside a typed comparison column", () => {
  it('is left out when the column states personnel costs the books of 2024 do not hold', async () => {
    const { tagged, told } = await report({ salaryYears: ['2025'], statedColumn: { Personalkostnader: -2000 } })
    expect(tagged).toEqual({ period0: '2' })
    expect(told).toHaveLength(1)
  })

  it('is read from the books of 2024 where the column states the personnel costs they hold', async () => {
    // A course is no salary; the column states the same 800 kr.
    const stated = { salaryYears: ['2025'], statedColumn: { Personalkostnader: -800 } }
    expect((await report({ ...stated, booked: [paid('course', '7610', 800)] })).tagged).toEqual({ period0: '2', period1: '0' })
    expect((await report({ ...stated, booked: [paid('salary', '7210', 800)] })).tagged).toEqual({ period0: '2' })
  })

  it('is 0 when the column is stated without personnel costs for a year kept in another system', async () => {
    const { tagged, told } = await report({ elsewhere2024: 'empty', statedColumn: { Nettoomsattning: 90000 } })
    expect(tagged).toEqual({ period0: '2', period1: '0' })
    expect(told).toEqual([])
  })

  it('is 0 when the column states no personnel costs where the books of 2024 hold a salary', async () => {
    const { tagged, told } = await report({ statedColumn: { Personalkostnader: 0 } })
    expect(tagged).toEqual({ period0: '2', period1: '0' })
    expect(told).toEqual([])
  })
})

describe("last year's medelantal anställda outside the iXBRL document", () => {
  it('is not asked for when the year has no iXBRL document', async () => {
    expect((await report({ framework: 'k3' })).told).toEqual([])
    const { told, input } = await report({ form: 'ekonomisk_forening' })
    expect(told).toEqual([])
    // Not shown anywhere: kept as it was, so a signed version's content hash stands.
    expect(input).toEqual({ current: 2, previous: 0 })
  })
})

describe.each(['k2', 'k3'] as const)("this year's medelantal anställda, %s", (framework) => {
  const MISSING = 'Uppgift om medelantal anställda saknas: ange antalet under Årsredovisning (not Medelantal anställda).'
  const NOBODY = 'Bolaget har inte haft några anställda under räkenskapsåret.'
  const states = (figure: number) => `Under räkenskapsåret har medeltalet anställda uppgått till ${figure}.`

  beforeEach(() => {
    if (framework === 'k3') vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', BOOKS_COMPANY_ID)
  })

  it('is asked for, and not tagged as 0, when 2025 paid salaries and nobody is known to have been employed', async () => {
    const { tagged, note, asked, issues } = await report({ framework, typed2025: null, typed2024: 1 })
    expect(note).toBe(MISSING)
    expect(tagged).toEqual({ period1: '1' })
    expect(asked).toEqual(['error'])
    // Said once, as the question, not beside it as a warning too.
    expect(issues.filter((issue) => /medelantal/i.test(issue.message))).toHaveLength(1)
  })

  it('is asked for when the only pay of 2025 was a benefit', async () => {
    const benefit = { framework, salaryYears: ['2024'], booked: in2025(CAR_BENEFIT) }
    const { tagged, note, asked } = await report({ ...benefit, typed2025: null, typed2024: 1 })
    expect(note).toBe(MISSING)
    expect(tagged).toEqual({ period1: '1' })
    expect(asked).toEqual(['error'])
    expect((await report({ ...benefit, typed2025: 0 })).note).toBe(states(0))
  })

  it('is refused in a document that would be filed without it', async () => {
    const { ixbrl } = await report({ framework, typed2025: null })
    const refusals = (input: NonNullable<typeof ixbrl>) =>
      runPreflightChecks(input, OPTIONS.todayIso).errors.filter((issue) => issue.code === 'ACC-MEDELANTAL')
    expect(refusals(ixbrl!)).toHaveLength(1)
    // A version locked before the figure was asked for holds a 0 beside the note that says it is missing.
    expect(refusals({ ...ixbrl!, medelantalAnstallda: { current: 0, previous: null } })).toHaveLength(1)
    expect(refusals((await report({ framework, typed2025: 0 })).ixbrl!)).toEqual([])
  })

  it.each([2, 0])('is the figure typed: %i', async (typed2025) => {
    const { tagged, note, asked } = await report({ framework, typed2025, typed2024: 1 })
    expect(note).toBe(states(typed2025))
    expect(tagged).toEqual({ period0: String(typed2025), period1: '1' })
    expect(asked).toEqual([])
  })

  it.each([
    ['1 for an employee of the whole year', 100, 1],
    ['0 for an employee of a day a week, who was employed all the same', 20, 0],
  ])('is the average of the employees in Löner: %s', async (_what, degree, figure) => {
    const { tagged, note, asked } = await report({ framework, typed2025: null, typed2024: 1, byRuns: true, employees: employed('2025-01-01', degree) })
    expect(note).toBe(states(figure))
    expect(tagged).toEqual({ period0: String(figure), period1: '1' })
    expect(asked).toEqual([])
  })

  it.each<[string, Case]>([
    ['the salaries came from no salary run, though Löner has an employee', {}],
    ['a salary was booked beside the salary runs', { byRuns: true, booked: [paid('salary', '7210', 500, '2025-06-25')] }],
    ['a board member in Löner may work in the company', { byRuns: true, employees: [...employed('2025-01-01'), ...boardMember] }],
  ])('is asked for when %s', async (_what, year) => {
    const { tagged, note, asked } = await report({ framework, typed2025: null, typed2024: 1, employees: employed('2025-01-01'), ...year })
    expect(note).toBe(MISSING)
    expect(tagged).toEqual({ period1: '1' })
    expect(asked).toEqual(['error'])
  })

  it('is counted from Löner beside what pays no employee: semesterlöneskulden, upplupna löner and a styrelsearvode', async () => {
    const booked: Voucher[] = [
      { id: 'holiday-debt', date: '2025-12-31', lines: [['7290', 6000, 0], ['2920', 0, 6000]] },
      { id: 'accrued', date: '2025-12-31', lines: [['7210', 15000, 0], ['2910', 0, 15000]] },
      paid('board-fee', '7240', 50000, '2025-06-25'),
    ]
    const year = { framework, typed2025: null, typed2024: 1, byRuns: true, employees: employed('2025-01-01'), booked }
    expect(await report(year)).toMatchObject({ note: states(1), asked: [] })
  })

  it('is asked for when nobody was paid but for a car', async () => {
    const { note, asked } = await report({
      framework, typed2025: null, typed2024: 1, salaryYears: ['2024'], booked: [paid('mileage', '7331', 1850, '2025-06-25')],
    })
    expect(note).toBe(MISSING)
    expect(asked).toEqual(['error'])
  })

  it.each([
    ['paid no salaries', {}],
    ['reversed the only salary it booked', { booked: in2025(REVERSED_SALARY) }],
    ['paid a board fee, and holiday pay it owed', { booked: in2025([BOARD_FEE, { id: 'holiday-debt', lines: [['2920', 4000, 0], ['7290', 0, 4000]] }]) }],
  ])('is 0, and the note says nobody was employed, when 2025 %s', async (_what, year: Case) => {
    const { tagged, note, asked } = await report({ framework, typed2025: null, typed2024: 1, salaryYears: ['2024'], ...year })
    expect(note).toBe(NOBODY)
    expect(tagged).toEqual({ period0: '0', period1: '1' })
    expect(asked).toEqual([])
  })
})

it('asks Löner who is a board member', async () => {
  const { supabase } = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables: tables({}) })
  const from = supabase.from.getMockImplementation()!
  const columns = vi.fn()
  supabase.from.mockImplementation((table) => {
    const read = from(table)
    return table === 'employees' ? { ...read, select: (list: string) => (columns(list), read) } : read
  })
  await buildCanonicalAnnualReport(supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
  expect(columns).toHaveBeenCalledWith(expect.stringContaining('employment_type'))
})

describe("this year's medelantal anställda in a form without an iXBRL document", () => {
  it('is asked for too: its årsredovisning has the note', async () => {
    const { note, asked } = await report({ form: 'ekonomisk_forening', typed2025: null })
    expect(note).toContain('saknas')
    expect(asked).toEqual(['error'])
  })
})
