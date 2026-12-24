/**
 * Medelantal anställda (ÅRL 5 kap. 20 §) in the årsredovisning, over three
 * years of books in the in-memory ledger: 2025 is reported, 2024 is the year
 * before. The note gives both years side by side in the iXBRL document.
 * Accounted has a year's figure from the employees in Löner or from what was
 * typed on that year's årsredovisning. A year that paid salaries and has
 * neither of them, as one imported from a SIE file, is not a year without
 * employees: last year's cell is then empty, and this year's figure, which
 * the note owes, is asked for before the report can be locked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks, type BooksForm } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { runPreflightChecks } from '@/lib/bokslut/ixbrl/validate/rules'
import { buildCanonicalAnnualReport } from '../model'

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

/** A car benefit: pay for work, which its counter account takes out of the result. */
const CAR_BENEFIT: Voucher[] = [{ id: 'car-benefit', lines: [['7385', 3000, 0], ['7399', 0, 3000]] }]
const in2025 = (vouchers: Voucher[]) => vouchers.map((voucher) => ({ ...voucher, date: '2025-06-25' }))

interface Case {
  form?: BooksForm
  framework?: 'k2' | 'k3'
  /** The years that book a salary. */
  salaryYears?: string[]
  /** What the years book beside the fixture's own vouchers. */
  booked?: Voucher[]
  /** The figure typed on 2024's årsredovisning. */
  typed2024?: number
  /** The figure typed on 2025's årsredovisning: 2 unless said, null for none. */
  typed2025?: number | null
  /** The comparison column's posts, typed on 2025's årsredovisning (K2). */
  statedColumn?: Record<string, number>
  employees?: Array<{ employment_start: string; employment_end: string | null; employment_degree: number }>
}

function tables(options: Case): Record<string, LedgerRow[]> {
  const books = reportBooks(options.form ?? 'aktiebolag', { salaryYears: options.salaryYears ?? ['2024', '2025'] })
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
    employees: (options.employees ?? []).map((row) => ({ company_id: BOOKS_COMPANY_ID, ...row })),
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
    size: model.eligibility.size_classification,
    ixbrl: model.ixbrl,
  }
}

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

  it('is the average of the employees in Löner, also one that rounds to 0', async () => {
    const employed = (employment_degree: number) => [{ employment_start: '2023-05-01', employment_end: null, employment_degree }]
    expect((await report({ framework, employees: employed(100) })).tagged).toEqual({ period0: '2', period1: '1' })
    const partTime = await report({ framework, employees: employed(20) })
    expect(partTime.tagged).toEqual({ period0: '2', period1: '0' })
    expect(partTime.told).toEqual([])
  })

  it.each([
    ['everyone in Löner was employed after 2024', { employees: [{ employment_start: '2025-01-01', employment_end: null, employment_degree: 100 }] }],
    ['the only pay of 2024 was a benefit', { salaryYears: ['2025'], booked: CAR_BENEFIT }],
  ])('is left out when %s', async (_what, year) => {
    const { tagged, told } = await report({ framework, ...year })
    expect(tagged).toEqual({ period0: '2' })
    expect(told).toHaveLength(1)
  })

  it.each([
    ['paid no salaries', { salaryYears: ['2025'] }],
    ['reversed the only salary it booked', { salaryYears: ['2025'], booked: REVERSED_SALARY }],
    ['had only personnel costs that are no salary', { salaryYears: ['2025'], booked: NO_SALARY_COSTS }],
  ])('is 0 when 2024 %s', async (_what, year) => {
    const { tagged, told } = await report({ framework, ...year })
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
  const employed = (employment_start: string, employment_degree = 100) => [{ employment_start, employment_end: null, employment_degree }]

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
    const { tagged, note, asked } = await report({ framework, typed2025: null, typed2024: 1, employees: employed('2025-01-01', degree) })
    expect(note).toBe(states(figure))
    expect(tagged).toEqual({ period0: String(figure), period1: '1' })
    expect(asked).toEqual([])
  })

  it.each([
    ['paid no salaries', []],
    ['reversed the only salary it booked', in2025(REVERSED_SALARY)],
  ])('is 0, and the note says nobody was employed, when 2025 %s', async (_what, booked) => {
    const { tagged, note, asked } = await report({ framework, typed2025: null, typed2024: 1, salaryYears: ['2024'], booked })
    expect(note).toBe(NOBODY)
    expect(tagged).toEqual({ period0: '0', period1: '1' })
    expect(asked).toEqual([])
  })
})

it('gives the size limits (ÅRL 1 kap. 3 §) the figures of the two years', async () => {
  // Sales over the limit in both years: the medelantal of each decides the class.
  const sold = ['2024', '2025'].map((year): Voucher => ({
    id: `sold-${year}`,
    date: `${year}-06-15`,
    lines: [['1930', 90_000_000, 0], ['3001', 0, 90_000_000], ['4010', 90_000_000, 0], ['1930', 0, 90_000_000]],
  }))
  const sizeWith = async (typed2024: number, typed2025: number) => (await report({ booked: sold, typed2024, typed2025 })).size
  expect(await sizeWith(60, 60)).toBe('larger')
  expect(await sizeWith(3, 60)).toBe('smaller')
  expect(await sizeWith(60, 3)).toBe('smaller')
})

describe("this year's medelantal anställda in a form without an iXBRL document", () => {
  it('is asked for too: its årsredovisning has the note', async () => {
    const { note, asked } = await report({ form: 'ekonomisk_forening', typed2025: null })
    expect(note).toContain('saknas')
    expect(asked).toEqual(['error'])
  })
})
