/**
 * Last year's medelantal anställda in the iXBRL document, over three years of
 * books in the in-memory ledger: 2025 is reported, 2024 is the year before.
 * The note gives both years side by side. Accounted has last year's figure
 * from the employees in Löner or from what was typed on that year's
 * årsredovisning. A year that paid salaries and has neither of them, as one
 * imported from a SIE file, is not a year without employees.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks, type BooksForm } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { buildCanonicalAnnualReport } from '../model'

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }

interface Voucher {
  id: string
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

interface Case {
  form?: BooksForm
  framework?: 'k2' | 'k3'
  /** The years that book a salary. */
  salaryYears?: string[]
  /** What 2024 books beside the fixture's own vouchers. */
  booked2024?: Voucher[]
  /** The figure typed on 2024's årsredovisning. */
  typed2024?: number
  /** The comparison column's posts, typed on 2025's årsredovisning (K2). */
  statedColumn?: Record<string, number>
  employees?: Array<{ employment_start: string; employment_end: string | null; employment_degree: number }>
}

function tables(options: Case): Record<string, LedgerRow[]> {
  const books = reportBooks(options.form ?? 'aktiebolag', { salaryYears: options.salaryYears ?? ['2024', '2025'] })
  for (const { id, lines, status = 'posted', reverses_id = null } of options.booked2024 ?? []) {
    const company = { company_id: BOOKS_COMPANY_ID }
    books.journal_entries.push({
      ...company, id, status, reverses_id, correction_of_id: null, fiscal_period_id: 'fp-2024', entry_date: '2024-06-25',
      description: id, voucher_series: 'A', voucher_number: 900, source_type: 'manual', created_at: '2024-06-25T12:00:00Z',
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
        medelantal_anstallda_override: 2,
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

/** The figures the document tags, by context, and what the report says about last year's. */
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

  it('is left out when everyone in Löner was employed after 2024', async () => {
    const { tagged, told } = await report({ framework, employees: [{ employment_start: '2025-01-01', employment_end: null, employment_degree: 100 }] })
    expect(tagged).toEqual({ period0: '2' })
    expect(told).toHaveLength(1)
  })

  it.each([
    ['paid no salaries', { salaryYears: ['2025'] }],
    ['reversed the only salary it booked', { salaryYears: ['2025'], booked2024: REVERSED_SALARY }],
    ['had only personnel costs that are no salary', { salaryYears: ['2025'], booked2024: NO_SALARY_COSTS }],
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
