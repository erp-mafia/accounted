import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { makeFiscalPeriod } from '@/tests/helpers'

// ============================================================
// Mock: separate client (no .then) from query builder (thenable)
// ============================================================

let resultIdx: number
let results: Array<{ data?: unknown; error?: unknown; count?: number | null }>

function makeBuilder() {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'insert', 'update', 'delete', 'lte', 'gte', 'in', 'neq', 'not', 'or', 'order', 'limit', 'is', 'range']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  b.single = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.maybeSingle = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.then = (resolve: (v: unknown) => void) => resolve(results[resultIdx++] ?? { data: null, error: null })
  return b
}

// ============================================================
// Filter-aware mock, used by the balansdagen FX readiness tests
// ============================================================

type Row = Record<string, unknown>

interface SeededTables {
  fiscal_periods?: Row[]
  journal_entries?: Row[]
  voucher_sequences?: Row[]
  invoices?: Row[]
  supplier_invoices?: Row[]
  invoice_payments?: Row[]
  supplier_invoice_payments?: Row[]
  company_settings?: Row[]
  kontantmetod_cutoff_entries?: Row[]
}

/**
 * Resolves each query by actually applying its filters to a seeded table,
 * unlike the positional queue above which hands back a fixed row set no matter
 * what was asked for.
 *
 * The FX readiness check is entirely a question about WHICH rows a query
 * selects: status at balansdagen vs status now, `entry_date` on the
 * revaluation verifikat, presence of `exchange_rate`. A queue mock answers all
 * of those identically and so cannot tell the old behaviour from the new one.
 */
function makeFilteringClient(
  tables: SeededTables,
  failTable?: string,
  /** A read of the verifikat of this source_type answers with an error, as PostgREST does. */
  failSourceType?: string,
) {
  return {
    from: vi.fn((table: string) => {
      const eqs: Array<[string, unknown]> = []
      const neqs: Array<[string, unknown]> = []
      const ins: Array<[string, unknown[]]> = []
      const likes: Array<[string, string]> = []
      const ltes: Array<[string, string]> = []
      const gtes: Array<[string, string]> = []
      const gts: Array<[string, string]> = []
      const notNull: string[] = []
      const notIns: Array<[string, string[]]> = []
      let head = false
      let orderColumn: string | null = null
      let orderAscending = true
      let limitN: number | null = null
      let rangeFrom: number | null = null
      let rangeTo: number | null = null

      function matching(): Row[] {
        if (failTable === table) throw new Error(`simulated query failure on ${table}`)
        const out = (tables[table as keyof SeededTables] ?? []).filter(
          (r) =>
            eqs.every(([c, v]) => r[c] === v) &&
            neqs.every(([c, v]) => r[c] !== v) &&
            ins.every(([c, vs]) => vs.includes(r[c])) &&
            likes.every(([c, prefix]) => String(r[c] ?? '').startsWith(prefix)) &&
            ltes.every(([c, v]) => String(r[c] ?? '') <= v) &&
            gtes.every(([c, v]) => String(r[c] ?? '') >= v) &&
            gts.every(([c, v]) => String(r[c] ?? '') > v) &&
            notNull.every((c) => r[c] != null) &&
            notIns.every(([c, vs]) => !vs.includes(String(r[c])))
        )
        if (orderColumn) {
          const col = orderColumn
          out.sort((a, b2) => {
            const av = a[col] as string | number
            const bv = b2[col] as string | number
            if (av === bv) return 0
            return (av < bv ? -1 : 1) * (orderAscending ? 1 : -1)
          })
        }
        return limitN == null ? out : out.slice(0, limitN)
      }

      function resolve() {
        if (failSourceType && eqs.some(([c, v]) => c === 'source_type' && v === failSourceType)) {
          return { data: null, error: { message: 'canceling statement due to statement timeout' }, count: null }
        }
        const all = matching()
        const paged = rangeFrom == null ? all : all.slice(rangeFrom, (rangeTo ?? 0) + 1)
        return { data: head ? null : paged, error: null, count: all.length }
      }

      const b: Record<string, unknown> = {}
      b.select = vi.fn((_cols?: string, opts?: { head?: boolean }) => {
        head = opts?.head === true
        return b
      })
      b.eq = vi.fn((c: string, v: unknown) => { eqs.push([c, v]); return b })
      b.neq = vi.fn((c: string, v: unknown) => { neqs.push([c, v]); return b })
      b.in = vi.fn((c: string, v: unknown[]) => { ins.push([c, v]); return b })
      b.like = vi.fn((c: string, v: string) => { likes.push([c, v.replace(/%$/, '')]); return b })
      b.lte = vi.fn((c: string, v: string) => { ltes.push([c, v]); return b })
      b.gte = vi.fn((c: string, v: string) => { gtes.push([c, v]); return b })
      b.gt = vi.fn((c: string, v: string) => { gts.push([c, v]); return b })
      b.not = vi.fn((c: string, op: string, v: unknown) => {
        if (op === 'is' && v === null) notNull.push(c)
        if (op === 'in') notIns.push([c, String(v).replace(/[()]/g, '').split(',')])
        return b
      })
      b.order = vi.fn((c: string, opts?: { ascending?: boolean }) => {
        orderColumn = c
        orderAscending = opts?.ascending !== false
        return b
      })
      b.limit = vi.fn((n: number) => { limitN = n; return b })
      b.range = vi.fn((from: number, to: number) => { rangeFrom = from; rangeTo = to; return b })
      for (const m of ['is', 'or', 'insert', 'update', 'delete']) {
        b[m] = vi.fn().mockReturnValue(b)
      }
      b.single = vi.fn(async () => ({ data: matching()[0] ?? null, error: null }))
      b.maybeSingle = vi.fn(async () => ({ data: matching()[0] ?? null, error: null }))
      b.then = (done: (v: unknown) => void) => done(resolve())
      return b
    }),
    rpc: vi.fn(async () => ({ data: [], error: null })),
  }
}

const FX_PERIOD_END = '2024-12-31'

/**
 * Baseline books that pass every non-FX readiness gate: one posted verifikat,
 * no drafts, no voucher gaps, sequence counter reconciled.
 */
function fxBaseTables(extra: SeededTables = {}): SeededTables {
  return {
    fiscal_periods: [
      makeFiscalPeriod({
        id: 'fp-1',
        company_id: 'company-1',
        is_closed: false,
        closing_entry_id: null,
        period_end: FX_PERIOD_END,
      }) as unknown as Row,
    ],
    voucher_sequences: [
      { company_id: 'company-1', fiscal_period_id: 'fp-1', voucher_series: 'A', last_number: 10 },
    ],
    journal_entries: [
      {
        company_id: 'company-1',
        fiscal_period_id: 'fp-1',
        voucher_series: 'A',
        voucher_number: 10,
        status: 'posted',
        source_type: 'manual',
        entry_date: '2024-06-01',
      },
      ...(extra.journal_entries ?? []),
    ],
    invoices: extra.invoices ?? [],
    supplier_invoices: extra.supplier_invoices ?? [],
    invoice_payments: extra.invoice_payments ?? [],
    supplier_invoice_payments: extra.supplier_invoice_payments ?? [],
    kontantmetod_cutoff_entries: extra.kontantmetod_cutoff_entries ?? [],
  }
}

/** A posted currency_revaluation verifikat dated `entryDate`; an återföring names the one it turns back in source_id. */
function revaluationEntry(entryDate: string, overrides: Row = {}): Row {
  return {
    id: `fx-${entryDate}`,
    company_id: 'company-1',
    fiscal_period_id: 'fp-1',
    voucher_series: 'A',
    voucher_number: 5,
    status: 'posted',
    source_type: 'currency_revaluation',
    source_id: null,
    entry_date: entryDate,
    ...overrides,
  }
}

/** An open EUR customer invoice. `exchange_rate: null` = never converted. */
function fxInvoice(overrides: Row = {}): Row {
  return {
    id: `inv-${Math.random().toString(36).slice(2, 10)}`,
    company_id: 'company-1',
    document_type: 'invoice',
    status: 'sent',
    currency: 'EUR',
    exchange_rate: 11.2,
    invoice_date: '2024-11-15',
    total: 1000,
    paid_amount: 0,
    remaining_amount: 1000,
    paid_at: null,
    ...overrides,
  }
}

function makeClient() {
  return {
    from: vi.fn().mockImplementation(() => makeBuilder()),
    rpc: vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null }),
  }
}

vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: vi.fn(),
}))

vi.mock('@/lib/reports/income-statement', () => ({
  generateIncomeStatement: vi.fn(),
}))

vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: vi.fn(),
  reverseEntry: vi.fn(),
}))

// Whether a revaluation is booked in the year is read and judged for real, off
// the seeded verifikat; the positional queue answers that read with no rows.
vi.mock('@/lib/bookkeeping/currency-revaluation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/currency-revaluation')>()),
  previewCurrencyRevaluation: vi.fn().mockResolvedValue({
    items: [],
    lines: [],
    closingRates: {},
    totalGain: 0,
    totalLoss: 0,
    netEffect: 0,
    missingClosingRates: [],
  }),
  executeCurrencyRevaluation: vi.fn().mockResolvedValue(null),
  syncCurrencyRevaluationReversals: vi.fn().mockResolvedValue({ posted: [], stornoed: [] }),
}))

// The valutakonton read the ledger and the bank reconciliation (their own
// tests: cash-account-revaluation.test.ts); here a test sets what they answer.
vi.mock('@/lib/bookkeeping/cash-account-revaluation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/cash-account-revaluation')>()),
  assessForeignCashAccounts: vi.fn().mockResolvedValue({ revaluable: [], excluded: [] }),
}))

vi.mock('../period-service', () => ({
  lockPeriod: vi.fn(),
  closePeriod: vi.fn(),
  // Default: clean books. Individual tests override to simulate unbooked
  // transactions or a failed check (fail-closed).
  countUnbookedInPeriod: vi.fn().mockResolvedValue({ untriaged: 0, businessUnbooked: 0 }),
  createNextPeriod: vi.fn(),
  findNextPeriod: vi.fn().mockResolvedValue(null),
  fiscalYearInTheWay: vi.fn().mockResolvedValue(null),
  // Default: a first year, without a read. The previous-year tests run the
  // real lookup against seeded tables.
  resolvePreviousFiscalPeriod: vi.fn().mockResolvedValue(null),
}))

// Default: no lock on the year's last day, without a read (the positional
// queue below hands results out in call order). The company lock date tests
// run the real verdict against seeded tables.
const NO_LOCK = { status: { period_id: 'fp-1', status: 'open' as const, lock_date: null }, layer: null }
vi.mock('../period-status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../period-status')>()),
  resolvePeriodLockForDate: vi.fn().mockResolvedValue({
    status: { period_id: 'fp-1', status: 'open', lock_date: null },
    layer: null,
  }),
}))

// Default: the next year has no IB. The one-IB-per-year tests override; the
// read itself is covered in lib/import/opening-balance/__tests__/existing.test.ts.
vi.mock('@/lib/import/opening-balance/existing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/opening-balance/existing')>()),
  findExistingOpeningBalance: vi.fn().mockResolvedValue(null),
  assertNoOpeningBalance: vi.fn().mockResolvedValue(undefined),
}))

// Default: no underlag on their way from a previous program, without a read.
vi.mock('@/lib/bookkeeping/underlag-fetch-hold', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/underlag-fetch-hold')>()),
  underlagFetchHolding: vi.fn().mockResolvedValue(null),
}))

// Default: nothing carried. Guard tests override (PostHog PH 120 / PH 108).
// carryAfterDispositions stays real: the preview's omföring runs through it.
vi.mock('../prior-result-carry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../prior-result-carry')>()),
  priorResultCarry: vi.fn().mockResolvedValue(null),
}))

import {
  kontantmetodCutoffBlockers,
  validateYearEndReadiness,
  previewYearEndClosing,
  executeYearEndClosing,
  generateOpeningBalances,
} from '../year-end-service'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import {
  assertNoOpeningBalance,
  findExistingOpeningBalance,
  OpeningBalanceExistsError,
} from '@/lib/import/opening-balance/existing'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { executeCurrencyRevaluation, previewCurrencyRevaluation } from '@/lib/bookkeeping/currency-revaluation'
import { assessForeignCashAccounts } from '@/lib/bookkeeping/cash-account-revaluation'
import { priorResultCarry } from '../prior-result-carry'
import { generateIncomeStatement } from '@/lib/reports/income-statement'
import { closePeriod, countUnbookedInPeriod, findNextPeriod, lockPeriod, resolvePreviousFiscalPeriod } from '../period-service'
import { resolvePeriodLockForDate } from '../period-status'
import { underlagFetchHolding } from '@/lib/bookkeeping/underlag-fetch-hold'
import {
  buildCutoffLines,
  KONTANTMETOD_CUTOFF_DESCRIPTIONS,
  reverseLines,
  type CutoffCollection,
  type KontantmetodCarryPlan,
  type KontantmetodCutoffAssessment,
} from '../kontantmetod-cutoff'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { errorResponse, getStructuredError } from '@/lib/errors/get-structured-error'
import { userFacingCode } from '@/lib/errors/user-facing'

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  resultIdx = 0
  results = []
})

describe('validateYearEndReadiness', () => {
  // Helper: standard results for no-gap, single-series validation
  function noGapResults(period: ReturnType<typeof makeFiscalPeriod>, overrides: {
    draftCount?: number
    postedCount?: number
  } = {}) {
    return [
      { data: period, error: null },                                          // fetch period (.single)
      { data: null, error: null, count: overrides.draftCount ?? 0 },          // count drafts (thenable)
      { data: [{ voucher_series: 'A' }], error: null },                       // voucher_sequences (thenable)
      { data: [], error: null },                                              // detect_voucher_gaps RPC
      // no gaps → gap_explanations query skipped
      { data: { last_number: 10 }, error: null },                             // reconciliation: voucher_sequences.last_number (.single)
      { data: { voucher_number: 10 }, error: null },                          // reconciliation: journal_entries max (.maybeSingle)
      // trial balance mocked separately
      { data: null, error: null, count: overrides.postedCount ?? 5 },         // count posted (thenable)
      { data: null, error: null },                                            // the year's revaluations: none (fetchAllRows)
      { data: null, error: null },                                            // open FX receivables: no rows (fetchAllRows)
      { data: null, error: null },                                            // open FX payables: no rows (fetchAllRows)
    ]
  }

  it('returns errors when drafts exist', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = noGapResults(period, { draftCount: 3, postedCount: 10 })

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    expect(result.errors.some((e: string) => e.includes('utkast'))).toBe(true)
    expect(result.blockers.some((b) => b.code === 'DRAFT_ENTRIES')).toBe(true)
    // errors is the message mirror of blockers: same order, same strings.
    expect(result.errors).toEqual(result.blockers.map((b) => b.message))
  })

  it('says that the posted verifikat could not be counted, not that there are none', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [], isBalanced: true, totalDebit: 0, totalCredit: 0 } as never)
    const NONE = 'Inga bokförda verifikationer i perioden'
    const NOT_CHECKED = 'Kontrollen av om perioden har bokförda verifikationer kunde inte genomföras'
    const warningsWith = async (posted: unknown) => {
      resultIdx = 0
      results = noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null }))
      results[6] = posted as (typeof results)[number]
      const { warnings } = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')
      return warnings.filter((warning) => warning === NONE || warning === NOT_CHECKED)
    }

    expect(await warningsWith({ data: null, error: null, count: 0 })).toEqual([NONE])
    expect(await warningsWith({ data: null, error: { code: '57014', message: 'timeout' }, count: null })).toEqual([NOT_CHECKED])
  })

  it('returns a coded PERIOD_NOT_FOUND blocker when the period is missing', async () => {
    results = [{ data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }]

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-x')
    expect(result.ready).toBe(false)
    expect(result.blockers).toEqual([
      { code: 'PERIOD_NOT_FOUND', message: 'Räkenskapsperioden hittades inte' },
    ])
    expect(result.errors).toEqual(['Räkenskapsperioden hittades inte'])
  })

  it('codes closed-period, existing closing entry, and continuity blockers', async () => {
    const period = {
      ...makeFiscalPeriod({ id: 'fp-1', is_closed: true, closing_entry_id: 'ce-1' }),
      continuity_verified: false,
    }
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    const codes = result.blockers.map((b) => b.code)
    expect(codes).toContain('PERIOD_ALREADY_CLOSED')
    expect(codes).toContain('CLOSING_ENTRY_EXISTS')
    expect(codes).toContain('CONTINUITY_MISMATCH')
  })

  it('answers a second close of a closed year with 409 and the reason, not an internal error', async () => {
    results = noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: true, closing_entry_id: 'ce-1' }))
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const thrown = await executeYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1').catch((e: unknown) => e)
    const response = errorResponse(thrown, { error: vi.fn(), warn: vi.fn() })
    const body = (await response.json()) as { error: { code: string; message: string } }

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('PERIOD_ALREADY_CLOSED')
    expect(body.error.message).toContain('Perioden är redan stängd')
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('answers any other readiness refusal with a 4xx that names it', async () => {
    results = noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: 'ce-1' }))
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const thrown = await executeYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1').catch((e: unknown) => e)
    const response = errorResponse(thrown, { error: vi.fn(), warn: vi.fn() })
    const body = (await response.json()) as { error: { code: string; message: string } }

    expect(response.status).toBe(400)
    expect(body.error.code).toBe('YEAR_END_FAILED')
    expect(body.error.message).toMatch(/^Bokslutet kan inte verkställas: /)
  })

  it('keeps a readiness check that could not read its data a server error, not a 4xx', async () => {
    results = noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null }))
    results[1] = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' }, count: null }
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const thrown = await executeYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1').catch((e: unknown) => e)
    const response = errorResponse(thrown, { error: vi.fn(), warn: vi.fn() })

    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  // executeYearEndClosing posts the closing entry INTO the period before it
  // locks it (steps 4 and 7): a period locked beforehand used to pass
  // readiness and then hit the period-lock trigger at commit. The MCP skill
  // prescribed exactly that order (feedback seq 392722).
  it('blocks a locked (not closed) period with PERIOD_LOCKED and says to unlock it', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      is_closed: false,
      closing_entry_id: null,
      locked_at: '2026-01-15T10:00:00Z',
    })
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    const locked = result.blockers.find((b) => b.code === 'PERIOD_LOCKED')
    expect(locked).toBeDefined()
    expect(locked!.message).toMatch(/lås upp/)
    expect(locked!.message).toMatch(/låser den sedan självt/)
    expect(result.errors).toContain(locked!.message)
  })

  // crm#1029: the closing entry and the lock are refused while an SIE import
  // holds the year, but only after the currency revaluation has posted.
  it('blocks a year an SIE import still holds with SIE_IMPORT_UNFINISHED', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      name: 'Räkenskapsår 2024',
      is_closed: false,
      closing_entry_id: null,
      import_hold: 'imp-1',
    })
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    const held = result.blockers.find((b) => b.code === 'SIE_IMPORT_UNFINISHED')
    expect(held).toBeDefined()
    expect(held!.message).toContain('Räkenskapsår 2024 kan inte stängas med bokslut')
    expect(held!.message).toContain('Ångra import')
    expect(result.errors).toContain(held!.message)
  })

  // The close locks the year after it has posted the closing entry, and a
  // locked year takes no underlag: asked here, before anything is posted.
  describe('underlag still being fetched from the previous program', () => {
    const year = { id: 'fp-1', name: 'Räkenskapsår 2024', is_closed: false, closing_entry_id: null }
    const ready = (overrides: Partial<ReturnType<typeof makeFiscalPeriod>> = {}) => {
      results = noGapResults(makeFiscalPeriod({ ...year, ...overrides }))
      vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [], isBalanced: true, totalDebit: 0, totalCredit: 0 } as never)
      return makeClient() as never
    }

    it('blocks the year with UNDERLAG_FETCH_UNFINISHED, and the close posts nothing', async () => {
      const fetch = { state: 'running', provider: 'fortnox', providerName: 'Fortnox', scanned: 4120, total: 6916 } as const
      vi.mocked(underlagFetchHolding).mockResolvedValueOnce(fetch).mockResolvedValueOnce(fetch)

      const result = await validateYearEndReadiness(ready(), 'company-1', 'user-1', 'fp-1')
      expect(result.ready).toBe(false)
      expect(result.blockers).toMatchObject([{ code: 'UNDERLAG_FETCH_UNFINISHED', provider: 'fortnox' }])
      expect(result.errors[0]).toContain('Räkenskapsår 2024 kan inte stängas med bokslut än. Underlagen från Fortnox hämtas just nu')

      resultIdx = 0
      await expect(executeYearEndClosing(ready(), 'company-1', 'user-1', 'fp-1')).rejects.toThrow('kan inte stängas med bokslut än')
      expect(createJournalEntry).not.toHaveBeenCalled()
      expect(lockPeriod).not.toHaveBeenCalled()
    })

    it('fails closed when it cannot be read', async () => {
      vi.mocked(underlagFetchHolding).mockRejectedValueOnce(new Error('timeout'))
      const result = await validateYearEndReadiness(ready(), 'company-1', 'user-1', 'fp-1')
      expect(result.ready).toBe(false)
      expect(result.blockers.map((b) => b.code)).toEqual(['UNDERLAG_FETCH_CHECK_FAILED'])
    })

    it('is not asked about a year that is locked or closed already', async () => {
      await validateYearEndReadiness(ready({ locked_at: '2026-01-15T10:00:00Z' }), 'company-1', 'user-1', 'fp-1')
      resultIdx = 0
      await validateYearEndReadiness(ready({ is_closed: true, closing_entry_id: 'ce-1' }), 'company-1', 'user-1', 'fp-1')
      expect(underlagFetchHolding).not.toHaveBeenCalled()
    })
  })

  it('does not add PERIOD_LOCKED on a closed period (closed periods are locked too, but cannot be unlocked)', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      is_closed: true,
      closing_entry_id: 'ce-1',
      locked_at: '2026-01-15T10:00:00Z',
    })
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    const codes = result.blockers.map((b) => b.code)
    expect(codes).toContain('PERIOD_ALREADY_CLOSED')
    expect(codes).not.toContain('PERIOD_LOCKED')
  })

  it('returns errors when trial balance is unbalanced', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: false,
      totalDebit: 10000,
      totalCredit: 9500,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    expect(result.trialBalanceBalanced).toBe(false)
    expect(result.errors.some((e: string) => e.includes('Råbalansen balanserar inte'))).toBe(true)
    expect(result.blockers.some((b) => b.code === 'TRIAL_BALANCE_UNBALANCED')).toBe(true)
  })

  // The close moves classes 3-8 and opens the next year on classes 1-2, so an
  // amount left in class 9 made the IB unbalanced after the year was closed.
  describe('class 9 (internredovisning)', () => {
    const tbRow = ([account, balance]: [account: string, balance: number]) => ({
      account_number: account,
      account_name: account,
      account_class: Number(account[0]),
      period_debit: Math.max(balance, 0),
      period_credit: Math.max(-balance, 0),
      closing_debit: Math.max(balance, 0),
      closing_credit: Math.max(-balance, 0),
    })
    function books(balances: Array<[string, number]>, period: Parameters<typeof makeFiscalPeriod>[0] = {}) {
      vi.mocked(generateTrialBalance).mockResolvedValue({
        rows: balances.map(tbRow), isBalanced: true, totalDebit: 1000, totalCredit: 1000,
      } as never)
      results = noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null, ...period }))
      return makeClient() as never
    }
    const OFF_ZERO: Array<[string, number]> = [['1930', 750], ['3001', -1000], ['9110', 650], ['9190', -400]]

    afterEach(() => {
      vi.mocked(generateTrialBalance).mockReset()
    })

    it('blocks a year whose class 9 is not zero, naming the accounts and the amount', async () => {
      const result = await validateYearEndReadiness(books(OFF_ZERO), 'company-1', 'user-1', 'fp-1')

      expect(result.ready).toBe(false)
      expect(result.trialBalanceBalanced).toBe(true)
      expect(result.blockers.map((b) => b.code)).toEqual(['CLASS_9_NOT_ZERO'])
      expect(result.errors[0]).toMatch(/9110 .*9190 .*tillsammans 250,00\skr.*Bokför om 250,00\skr/)
    })

    it('lets a year close whose class 9 nets to zero', async () => {
      const supabase = books([['1930', 1000], ['3001', -1000], ['9110', 400], ['9190', -400]])

      const result = await validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1')

      expect(result.blockers).toEqual([])
      expect(result.ready).toBe(true)
    })

    it('leaves a year that already has its closing entry to the code for that', async () => {
      const supabase = books(OFF_ZERO, { closing_entry_id: 'ce-1' })

      const result = await validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1')

      expect(result.blockers.map((b) => b.code)).toEqual(['CLOSING_ENTRY_EXISTS'])
    })

    it('stops the close before anything is posted, locked or closed', async () => {
      await expect(executeYearEndClosing(books(OFF_ZERO), 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
        /Bokslutet kan inte verkställas: .*ligger utanför klass 1-8/,
      )

      expect(createJournalEntry).not.toHaveBeenCalled()
      expect(executeCurrencyRevaluation).not.toHaveBeenCalled()
      expect(lockPeriod).not.toHaveBeenCalled()
      expect(closePeriod).not.toHaveBeenCalled()
    })
  })

  // PostHog PH 120: a prior year's result still on the result account.
  // The form lookup only runs when the trial balance shows a leftover, and it
  // takes one queued result right after the trial balance.
  function withFormLookup(items: Array<Record<string, unknown>>, entityType: string) {
    return [...items.slice(0, 6), { data: { entity_type: entityType }, error: null }, ...items.slice(6)]
  }

  it('blocks with PRIOR_RESULT_NOT_DISPOSED when 2099 still carries a prior result (AB)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = withFormLookup(noGapResults(period), 'aktiebolag')
    vi.mocked(priorResultCarry).mockResolvedValueOnce({
      resultAccount: '2099', resultAccountName: 'Årets resultat', priorResultAccount: '2098',
      retainedAccount: '2091', ibNet: 20000, remaining: 20000, overMoved: 0, movedBy: [],
    })
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '2099', closing_debit: 0, closing_credit: 20000 },
        { account_number: '1930', closing_debit: 20000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 20000,
      totalCredit: 20000,
    } as never)

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(result.ready).toBe(false)
    const blocker = result.blockers.find((b) => b.code === 'PRIOR_RESULT_NOT_DISPOSED')
    expect(blocker).toBeDefined()
    expect(blocker?.message).toContain('2099')
    expect(blocker?.message).toContain('2098')
    expect(blocker?.message).toContain('2091')
    expect(result.priorResultByHand).toBe(false)
  })

  // Opening 2099 credit 1000, then a dividend Dr 2099 400 / Cr 2898 400.
  it('says the rest is booked by hand, with both amounts, when part of the result left 2099 directly', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = withFormLookup(noGapResults(period), 'aktiebolag')
    vi.mocked(priorResultCarry).mockResolvedValueOnce({
      resultAccount: '2099', resultAccountName: 'Årets resultat', priorResultAccount: '2098',
      retainedAccount: '2091', ibNet: 1000, remaining: 1000, overMoved: 0, movedBy: [],
    })
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [{ account_number: '2099', closing_debit: 400, closing_credit: 1000 }],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    const message = result.blockers.find((b) => b.code === 'PRIOR_RESULT_NOT_DISPOSED')?.message
    expect(message).toMatch(/resultat, 400\skr, är redan bokförd direkt från konto 2099/)
    expect(message).toMatch(/Resten, 600\skr, bokför du för hand till 2098 eller 2091/)
    expect(result.priorResultByHand).toBe(true)
    expect(result.ready).toBe(false)
  })

  it('names 2069, 2068 and 2067 for an ideell förening', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = withFormLookup(noGapResults(period), 'ideell_forening')
    vi.mocked(priorResultCarry).mockResolvedValueOnce({
      resultAccount: '2069', resultAccountName: 'Årets resultat', priorResultAccount: '2068',
      retainedAccount: '2067', ibNet: 30000, remaining: 30000, overMoved: 0, movedBy: [],
    })
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [{ account_number: '2069', closing_debit: 0, closing_credit: 30000 }],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    const blocker = result.blockers.find((b) => b.code === 'PRIOR_RESULT_NOT_DISPOSED')
    expect(blocker?.message).toContain('2069')
    expect(blocker?.message).toContain('2068')
    expect(blocker?.message).toContain('2067')
  })

  it('does not block, or look up the form, when the result account is empty', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = noGapResults(period)
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [{ account_number: '2099', closing_debit: 20000, closing_credit: 20000 }],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(result.blockers.some((b) => b.code === 'PRIOR_RESULT_NOT_DISPOSED')).toBe(false)
    expect(priorResultCarry).not.toHaveBeenCalled()
  })

  it('does not block when the balance is this year\'s result booked by hand (PostHog PH 108 re-run)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = withFormLookup(noGapResults(period), 'ideell_forening')
    // 2069 holds 12 000: this year's result re-homed by hand; the carried
    // 30 000 was moved off by the owner's own disposition.
    vi.mocked(priorResultCarry).mockResolvedValueOnce({
      resultAccount: '2069', resultAccountName: 'Årets resultat', priorResultAccount: '2068',
      retainedAccount: '2067', ibNet: 30000, remaining: 0, overMoved: 0, movedBy: ['A12'],
    })
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [{ account_number: '2069', closing_debit: 0, closing_credit: 12000 }],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(result.blockers.some((b) => b.code === 'PRIOR_RESULT_NOT_DISPOSED')).toBe(false)
  })

  // A migrated aktiebolag's FY2022 (seen 2026-09-29): 2021's result (IB 2099 C 151 986,05) moved off
  // by the omföring A181 AND the previous system's imported disposition A176
  // (+2 kr in A178). 2099 shows D 149 217,18, but 1 962,87 of that account is
  // 2022's result closed by hand through 8999 (A177/A178): the excess is
  // 151 180,05. #3153's carry alone says 151 274,05 (A178 mixes a 94 kr
  // closing line into its disposition).
  const OVER_DISPOSED_CARRY = {
    resultAccount: '2099', resultAccountName: 'Årets resultat', priorResultAccount: '2098',
    retainedAccount: '2091', ibNet: 151986.05, remaining: 0, overMoved: -151274.05,
    movedBy: ['A181', 'A176', 'A178'],
  }
  function trialBalanceWith(rows: Array<{ account_number: string; closing_debit: number; closing_credit: number }>) {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows,
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)
  }

  describe('a prior-result check that could not be read', () => {
    const LEFT_ON_2099 = {
      rows: [
        { account_number: '2099', closing_debit: 0, closing_credit: 20000 },
        { account_number: '1930', closing_debit: 20000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 20000,
      totalCredit: 20000,
    }
    const unread = () => vi.mocked(priorResultCarry).mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))

    it('stops the year when 2099 holds something it cannot explain: the close would add it to this year', async () => {
      results = withFormLookup(noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })), 'aktiebolag')
      vi.mocked(generateTrialBalance).mockResolvedValue(LEFT_ON_2099 as never)
      unread()

      const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

      expect(result.ready).toBe(false)
      expect(result.blockers).toEqual([{
        code: 'PRIOR_RESULT_CHECK_FAILED',
        message: 'Kontrollen av om föregående års resultat ligger kvar på kontot för årets resultat kunde inte genomföras: försök igen',
      }])
    })

    it('posts nothing, and is a server error rather than a refusal of the books', async () => {
      results = withFormLookup(noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })), 'aktiebolag')
      vi.mocked(generateTrialBalance).mockResolvedValue(LEFT_ON_2099 as never)
      unread()

      const thrown = await executeYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1').catch((e: unknown) => e)

      expect(errorResponse(thrown, { error: vi.fn(), warn: vi.fn() }).status).toBeGreaterThanOrEqual(500)
      expect(createJournalEntry).not.toHaveBeenCalled()
    })

    it('reads nothing, so stops nothing, while the account is empty', async () => {
      results = noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null }))
      vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [], isBalanced: true, totalDebit: 0, totalCredit: 0 } as never)

      const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

      expect(priorResultCarry).not.toHaveBeenCalled()
      expect(result.ready).toBe(true)
    })
  })

  it('blocks with PRIOR_RESULT_OVER_DISPOSED, the excess and the correction (migrated aktiebolag)', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1', is_closed: false, closing_entry_id: null, period_end: '2022-12-31',
    })
    results = withFormLookup(noGapResults(period), 'aktiebolag')
    vi.mocked(priorResultCarry).mockResolvedValueOnce(OVER_DISPOSED_CARRY)
    trialBalanceWith([
      { account_number: '2099', closing_debit: 149217.18, closing_credit: 0 },
      { account_number: '8999', closing_debit: 2056.87, closing_credit: 94 },
    ])

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(result.ready).toBe(false)
    expect(result.blockers.some((b) => b.code === 'PRIOR_RESULT_NOT_DISPOSED')).toBe(false)
    const blocker = result.blockers.find((b) => b.code === 'PRIOR_RESULT_OVER_DISPOSED')
    expect(blocker).toBeDefined()
    // The amount a correction must move back, not the raw 2099 balance.
    expect(blocker?.message).toMatch(/151\s180,05/)
    expect(blocker?.message).not.toMatch(/149\s217,18/)
    expect(blocker?.message).toContain('A181, A176, A178')
    expect(blocker?.message).toContain('senast 2022-12-31')
    // A profit moved off too often is credited back to 2099.
    expect(blocker?.message).toContain('debet 2098 eller 2091, kredit 2099')
    expect(result.errors).toContain(blocker?.message)
  })

  it('names the reverse correction for a loss moved off too often (ideell förening)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = withFormLookup(noGapResults(period), 'ideell_forening')
    vi.mocked(priorResultCarry).mockResolvedValueOnce({
      resultAccount: '2069', resultAccountName: 'Årets resultat', priorResultAccount: '2068',
      retainedAccount: '2067', ibNet: -4000, remaining: 0, overMoved: 4000, movedBy: ['A2', 'A9'],
    })
    trialBalanceWith([{ account_number: '2069', closing_debit: 0, closing_credit: 4000 }])

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    const blocker = result.blockers.find((b) => b.code === 'PRIOR_RESULT_OVER_DISPOSED')
    expect(blocker?.message).toContain('debet 2069, kredit 2068 eller 2067')
  })

  it('does not block once a correction entry moved the excess back', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = withFormLookup(noGapResults(period), 'aktiebolag')
    // The carry still counts both transfers (a correction is not a
    // disposition), but 2099 now holds only 2022's hand-closed result.
    vi.mocked(priorResultCarry).mockResolvedValueOnce(OVER_DISPOSED_CARRY)
    trialBalanceWith([
      { account_number: '2099', closing_debit: 149217.18, closing_credit: 151180.05 },
      { account_number: '8999', closing_debit: 2056.87, closing_credit: 94 },
    ])

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(result.blockers.some((b) => b.code.startsWith('PRIOR_RESULT_'))).toBe(false)
  })

  it('does not block a prior result disposed exactly once (omföring or by hand)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = withFormLookup(noGapResults(period), 'aktiebolag')
    vi.mocked(priorResultCarry).mockResolvedValueOnce({
      ...OVER_DISPOSED_CARRY, remaining: 0, overMoved: 0, movedBy: ['A181'],
    })
    // 2099 holds only this year's result, closed by hand through 8999.
    trialBalanceWith([
      { account_number: '2099', closing_debit: 0, closing_credit: 1962.87 },
      { account_number: '8999', closing_debit: 1962.87, closing_credit: 0 },
    ])

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(result.blockers.some((b) => b.code.startsWith('PRIOR_RESULT_'))).toBe(false)
  })

  it('does not block this year\'s loss re-homed in the disposition verifikat (PostHog PH 108 shape)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = withFormLookup(noGapResults(period), 'ideell_forening')
    // The carry counts the re-homed loss as moved (-12 000 over), but 2069's
    // D 12 000 is exactly this year's loss closed by hand through 8999.
    vi.mocked(priorResultCarry).mockResolvedValueOnce({
      resultAccount: '2069', resultAccountName: 'Årets resultat', priorResultAccount: '2068',
      retainedAccount: '2067', ibNet: 30000, remaining: 0, overMoved: -12000, movedBy: ['A12'],
    })
    trialBalanceWith([
      { account_number: '2069', closing_debit: 12000, closing_credit: 0 },
      { account_number: '8999', closing_debit: 0, closing_credit: 12000 },
    ])

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(result.blockers.some((b) => b.code.startsWith('PRIOR_RESULT_'))).toBe(false)
  })

  it('looks at the carry when only the hand-closed result makes the account look empty', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = withFormLookup(noGapResults(period), 'aktiebolag')
    // Moved off 20 000 too much, and this year's 20 000 closed by hand makes
    // the raw balance 0: the residual still shows the excess.
    vi.mocked(priorResultCarry).mockResolvedValueOnce({
      ...OVER_DISPOSED_CARRY, ibNet: 20000, overMoved: -20000, movedBy: ['A1', 'A5'],
    })
    trialBalanceWith([
      { account_number: '2099', closing_debit: 20000, closing_credit: 20000 },
      { account_number: '8999', closing_debit: 20000, closing_credit: 0 },
    ])

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(priorResultCarry).toHaveBeenCalled()
    expect(result.blockers.find((b) => b.code === 'PRIOR_RESULT_OVER_DISPOSED')?.message).toMatch(/20\s000/)
  })

  it('returns error when period has not yet ended', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      is_closed: false,
      closing_entry_id: null,
      period_end: '2099-12-31',
    })
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    expect(result.errors.some((e: string) => e.includes('slutdatumet har inte passerat'))).toBe(true)
    expect(result.errors.some((e: string) => e.includes('från och med 2100-01-01'))).toBe(true)
    expect(result.blockers.some((b) => b.code === 'PERIOD_NOT_ENDED')).toBe(true)
  })

  it('blocks when the period contains unbooked bank transactions', async () => {
    // Previously only lockPeriod caught this, at step 7 of the execute flow,
    // AFTER the closing entry had posted: readiness said ready: true and the
    // run aborted mid-flow. The count must block up front.
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)
    vi.mocked(countUnbookedInPeriod).mockResolvedValueOnce({ untriaged: 2, businessUnbooked: 1 })

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    expect(result.unbookedTransactionCount).toBe(3)
    expect(result.errors.some((e: string) => e.includes('3 transaktioner i perioden saknar bokföring'))).toBe(true)
    // The code is what the wizard and the MCP tool route on: losing it would
    // silently drop the remediation link and the 'unbooked_transactions' kind.
    expect(result.blockers.some((b) => b.code === 'UNBOOKED_TRANSACTIONS')).toBe(true)
    expect(result.errors).toEqual(result.blockers.map((b) => b.message))
  })

  it('fails closed when the unbooked-transaction check cannot run', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 0,
    } as never)
    vi.mocked(countUnbookedInPeriod).mockRejectedValueOnce(new Error('query failed'))

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    expect(
      result.errors.some((e: string) =>
        e.includes('Kontrollen av obokförda transaktioner kunde inte genomföras'),
      ),
    ).toBe(true)
    expect(result.blockers.some((b) => b.code === 'UNBOOKED_CHECK_FAILED')).toBe(true)
    expect(result.errors).toEqual(result.blockers.map((b) => b.message))
  })

  it('warns on explained voucher gaps', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })

    const builder = makeBuilder()
    const supabase = {
      from: vi.fn().mockImplementation(() => builder),
      rpc: vi.fn().mockResolvedValue({
        data: [{ gap_start: 5, gap_end: 7 }],
        error: null,
      }),
    }

    resultIdx = 0
    results = [
      { data: period, error: null },                                                                          // fetch period
      { data: null, error: null, count: 0 },                                                                  // count drafts
      { data: [{ voucher_series: 'A' }], error: null },                                                       // voucher_sequences
      // rpc for detect_voucher_gaps handled by custom mock
      { data: [{ voucher_series: 'A', gap_start: 5, gap_end: 7 }], error: null },                            // gap_explanations
      { data: { last_number: 10 }, error: null },                                                              // reconciliation: last_number
      { data: { voucher_number: 10 }, error: null },                                                           // reconciliation: max voucher
      { data: null, error: null, count: 5 },                                                                  // count posted
      { data: null, error: null, count: 0 },                                                                  // count revaluation
      { data: null, error: null, count: 0 },                                                                  // fx receivables
      { data: null, error: null, count: 0 },                                                                  // fx payables
    ]

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.warnings.some((w: string) => w.includes('dokumenterat'))).toBe(true)
    expect(result.voucherGaps).toHaveLength(1)
    expect(result.voucherGaps[0].series).toBe('A')
    expect(result.unexplainedGaps).toHaveLength(0)
    expect(result.ready).toBe(true)
  })

  it('blocks on unexplained voucher gaps', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })

    const builder = makeBuilder()
    const supabase = {
      from: vi.fn().mockImplementation(() => builder),
      rpc: vi.fn().mockResolvedValue({
        data: [{ gap_start: 5, gap_end: 7 }],
        error: null,
      }),
    }

    resultIdx = 0
    results = [
      { data: period, error: null },                                           // fetch period
      { data: null, error: null, count: 0 },                                   // count drafts
      { data: [{ voucher_series: 'A' }], error: null },                        // voucher_sequences
      // rpc for detect_voucher_gaps handled by custom mock
      { data: [], error: null },                                               // gap_explanations: empty
      { data: { last_number: 10 }, error: null },                              // reconciliation: last_number
      { data: { voucher_number: 10 }, error: null },                           // reconciliation: max voucher
      { data: null, error: null, count: 5 },                                   // count posted
      { data: null, error: null, count: 0 },                                   // count revaluation
      { data: null, error: null, count: 0 },                                   // fx receivables
      { data: null, error: null, count: 0 },                                   // fx payables
    ]

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    expect(result.errors.some((e: string) => e.includes('Oförklarat verifikationsnummerglapp'))).toBe(true)
    expect(result.blockers.some((b) => b.code === 'UNEXPLAINED_VOUCHER_GAP')).toBe(true)
    expect(result.unexplainedGaps).toHaveLength(1)
    expect(result.unexplainedGaps[0]).toEqual({ gap_start: 5, gap_end: 7, series: 'A' })
  })

  // BFNAR 2013:2: the gate must not pass on a series it could not check. A
  // failed detection used to skip the series, so year-end ran past a gap.
  it('blocks with VOUCHER_GAP_CHECK_FAILED when gap detection fails', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    const builder = makeBuilder()
    const supabase = {
      from: vi.fn().mockImplementation(() => builder),
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'statement timeout' } }),
    }
    resultIdx = 0
    results = [
      { data: period, error: null },                                           // fetch period
      { data: null, error: null, count: 0 },                                   // count drafts
      { data: [{ voucher_series: 'A' }], error: null },                        // voucher_sequences
      // detect_voucher_gaps fails (custom rpc mock)
      { data: { last_number: 10 }, error: null },                              // reconciliation: last_number
      { data: { voucher_number: 10 }, error: null },                           // reconciliation: max voucher
      { data: null, error: null, count: 5 },                                   // count posted
      { data: null, error: null, count: 0 },                                   // count revaluation
      { data: null, error: null, count: 0 },                                   // fx receivables
      { data: null, error: null, count: 0 },                                   // fx payables
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.ready).toBe(false)
    expect(result.blockers.some((b) => b.code === 'VOUCHER_GAP_CHECK_FAILED')).toBe(true)
  })

  it('blocks with VOUCHER_GAP_CHECK_FAILED when the explanations cannot be read', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    const builder = makeBuilder()
    const supabase = {
      from: vi.fn().mockImplementation(() => builder),
      rpc: vi.fn().mockResolvedValue({ data: [{ gap_start: 5, gap_end: 7 }], error: null }),
    }
    resultIdx = 0
    results = [
      { data: period, error: null },                                           // fetch period
      { data: null, error: null, count: 0 },                                   // count drafts
      { data: [{ voucher_series: 'A' }], error: null },                        // voucher_sequences
      { data: null, error: { message: 'connection reset' } },                  // gap_explanations fail
      { data: { last_number: 10 }, error: null },                              // reconciliation: last_number
      { data: { voucher_number: 10 }, error: null },                           // reconciliation: max voucher
      { data: null, error: null, count: 5 },                                   // count posted
      { data: null, error: null, count: 0 },                                   // count revaluation
      { data: null, error: null, count: 0 },                                   // fx receivables
      { data: null, error: null, count: 0 },                                   // fx payables
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.ready).toBe(false)
    expect(result.blockers.some((b) => b.code === 'VOUCHER_GAP_CHECK_FAILED')).toBe(true)
    expect(result.blockers.some((b) => b.code === 'UNEXPLAINED_VOUCHER_GAP')).toBe(false)
  })

  // accounted#58 F7: these reads ignored their error, so a failed read counted
  // as 0 drafts or a reconciled counter and the year could close past it.
  describe('fails closed on a failed read', () => {
    const balanced = { rows: [], isBalanced: true, totalDebit: 0, totalCredit: 0 }

    it('passes clean books with no check-failed blocker (normal path)', async () => {
      const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
      results = noGapResults(period)
      vi.mocked(generateTrialBalance).mockResolvedValue(balanced as never)

      const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

      expect(result.blockers).toEqual([])
      expect(result.ready).toBe(true)
    })

    it('blocks with DRAFT_CHECK_FAILED when the draft count fails', async () => {
      const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
      results = noGapResults(period)
      results[1] = { data: null, error: { message: 'statement timeout' }, count: null } // count drafts fails
      vi.mocked(generateTrialBalance).mockResolvedValue(balanced as never)

      const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

      expect(result.ready).toBe(false)
      expect(result.blockers).toEqual([
        { code: 'DRAFT_CHECK_FAILED', message: 'Kontrollen av utkast i perioden kunde inte genomföras: försök igen' },
      ])
      expect(result.errors).toEqual(result.blockers.map((b) => b.message))
    })

    it('blocks with VOUCHER_GAP_CHECK_FAILED when the sequence counter read fails', async () => {
      const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
      results = noGapResults(period)
      results[4] = { data: null, error: { message: 'connection reset' } } // voucher_sequences.last_number fails
      vi.mocked(generateTrialBalance).mockResolvedValue(balanced as never)

      const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

      expect(result.ready).toBe(false)
      expect(result.blockers).toEqual([
        { code: 'VOUCHER_GAP_CHECK_FAILED', message: 'Kontrollen av nummerräknaren i serie A kunde inte genomföras: försök igen' },
      ])
      expect(result.sequenceMismatches).toEqual([])
    })

    it('blocks with VOUCHER_GAP_CHECK_FAILED when the highest voucher number read fails', async () => {
      const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
      results = noGapResults(period)
      results[5] = { data: null, error: { message: 'connection reset' } } // journal_entries max fails
      vi.mocked(generateTrialBalance).mockResolvedValue(balanced as never)

      const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

      expect(result.ready).toBe(false)
      expect(result.blockers.map((b) => b.code)).toEqual(['VOUCHER_GAP_CHECK_FAILED'])
      expect(result.blockers.some((b) => b.code === 'SEQUENCE_COUNTER_BEHIND')).toBe(false)
    })
  })

  it('detects gaps across multiple voucher series', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })

    const builder = makeBuilder()
    let rpcCallCount = 0
    const supabase = {
      from: vi.fn().mockImplementation(() => builder),
      rpc: vi.fn().mockImplementation(() => {
        rpcCallCount++
        if (rpcCallCount === 1) {
          return Promise.resolve({ data: [{ gap_start: 3, gap_end: 3 }], error: null })
        }
        return Promise.resolve({ data: [{ gap_start: 1, gap_end: 2 }], error: null })
      }),
    }

    resultIdx = 0
    results = [
      { data: period, error: null },                                                    // fetch period
      { data: null, error: null, count: 0 },                                            // count drafts
      { data: [{ voucher_series: 'A' }, { voucher_series: 'B' }], error: null },        // voucher_sequences
      // rpc calls handled by custom mock
      { data: [], error: null },                                                         // gap_explanations: empty
      { data: { last_number: 5 }, error: null },                                         // reconciliation A: last_number
      { data: { voucher_number: 5 }, error: null },                                      // reconciliation A: max voucher
      { data: { last_number: 3 }, error: null },                                         // reconciliation B: last_number
      { data: { voucher_number: 3 }, error: null },                                      // reconciliation B: max voucher
      { data: null, error: null, count: 5 },                                            // count posted
      { data: null, error: null, count: 0 },                                            // count revaluation
      { data: null, error: null, count: 0 },                                            // fx receivables
      { data: null, error: null, count: 0 },                                            // fx payables
    ]

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.voucherGaps).toHaveLength(2)
    expect(result.voucherGaps[0]).toEqual({ gap_start: 3, gap_end: 3, series: 'A' })
    expect(result.voucherGaps[1]).toEqual({ gap_start: 1, gap_end: 2, series: 'B' })
    expect(result.unexplainedGaps).toHaveLength(2)
    expect(result.errors.some((e: string) => e.includes('serie A'))).toBe(true)
    expect(result.errors.some((e: string) => e.includes('serie B'))).toBe(true)
  })

  it('detects sequence counter mismatch (counter < actual)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })

    results = [
      { data: period, error: null },                                           // fetch period
      { data: null, error: null, count: 0 },                                   // count drafts
      { data: [{ voucher_series: 'A' }], error: null },                        // voucher_sequences
      { data: [], error: null },                                               // detect_voucher_gaps RPC
      // no gaps → gap_explanations skipped
      { data: { last_number: 5 }, error: null },                               // reconciliation: last_number (counter behind!)
      { data: { voucher_number: 10 }, error: null },                           // reconciliation: max voucher
      { data: null, error: null, count: 5 },                                   // count posted
      { data: null, error: null, count: 0 },                                   // count revaluation
      { data: null, error: null, count: 0 },                                   // fx receivables
      { data: null, error: null, count: 0 },                                   // fx payables
    ]

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    expect(result.errors.some((e: string) => e.includes('Nummerserien i serie'))).toBe(true)
    expect(result.blockers.some((b) => b.code === 'SEQUENCE_COUNTER_BEHIND')).toBe(true)
    expect(result.sequenceMismatches).toHaveLength(1)
    expect(result.sequenceMismatches[0]).toEqual({ series: 'A', sequenceCounter: 5, actualMax: 10 })
  })

  it('warns when sequence counter is ahead of actual (burned numbers)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })

    results = [
      { data: period, error: null },                                           // fetch period
      { data: null, error: null, count: 0 },                                   // count drafts
      { data: [{ voucher_series: 'A' }], error: null },                        // voucher_sequences
      { data: [], error: null },                                               // detect_voucher_gaps RPC
      // no gaps → gap_explanations skipped
      { data: { last_number: 12 }, error: null },                              // reconciliation: last_number (counter ahead)
      { data: { voucher_number: 10 }, error: null },                           // reconciliation: max voucher
      { data: null, error: null, count: 5 },                                   // count posted
      { data: null, error: null, count: 0 },                                   // count revaluation
      { data: null, error: null, count: 0 },                                   // fx receivables
      { data: null, error: null, count: 0 },                                   // fx payables
    ]

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(true) // warning, not blocking
    expect(result.warnings.some((w: string) => w.includes('Nummerräknaren ligger före'))).toBe(true)
    expect(result.sequenceMismatches).toHaveLength(1)
  })

  it('warns (not errors) when next period already exists without IB', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)

    vi.mocked(findNextPeriod).mockResolvedValueOnce({
      id: 'fp-2',
      name: 'FY 2025',
      opening_balance_entry_id: null,
    } as never)

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(true)
    // Period name intentionally not interpolated into the warning: see
    // year-end-service for rationale. We assert on the stable English
    // substring instead.
    expect(result.warnings.some((w: string) => w.includes('Nästa räkenskapsperiod finns redan'))).toBe(true)
  })

  // This year's result booked straight off the result account in the next year
  // (a dividend Dr 2099 / Cr 2898): step 11's omföring would move the whole
  // result all the same and leave the account wrong by that amount.
  describe('the next year\'s result account', () => {
    const NEXT = makeFiscalPeriod({ id: 'fp-2', period_start: '2025-01-01', period_end: '2025-12-31' })
    type Activity = [account: string, debit: number, credit: number]
    const tbRow = ([account, debit, credit]: Activity) => ({
      account_number: account,
      account_name: account,
      account_class: Number(account[0]),
      period_debit: debit,
      period_credit: credit,
      closing_debit: debit,
      closing_credit: credit,
    })

    /** The year fp-1 and the next year fp-2 with what each has booked per account. */
    function books(opts: { year: Activity[]; next: Activity[]; entityType?: string; period?: Parameters<typeof makeFiscalPeriod>[0] }) {
      vi.mocked(findNextPeriod).mockResolvedValue(NEXT as never)
      vi.mocked(generateTrialBalance).mockImplementation(async (_supabase, _company, periodId) =>
        ({ rows: (periodId === 'fp-2' ? opts.next : opts.year).map(tbRow), isBalanced: true, totalDebit: 0, totalCredit: 0 }) as never,
      )
      results = [
        ...noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null, ...opts.period })),
        { data: { entity_type: opts.entityType ?? 'aktiebolag' }, error: null }, // the preview: company_settings
        { data: { period_end: '2024-12-31' }, error: null },                     // the preview: the period's last day
      ]
      return makeClient() as never
    }
    const codes = (result: { blockers: Array<{ code: string }> }) => result.blockers.map((b) => b.code)

    afterEach(() => {
      vi.mocked(findNextPeriod).mockResolvedValue(null as never)
      vi.mocked(generateTrialBalance).mockReset()
    })

    it('blocks and names both amounts when a dividend was booked straight off 2099', async () => {
      const supabase = books({ year: [['1930', 1000, 0], ['3001', 0, 1000]], next: [['2099', 400, 0], ['2898', 0, 400]] })

      const result = await validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1')

      expect(result.ready).toBe(false)
      expect(codes(result)).toEqual(['NEXT_PERIOD_RESULT_MOVED'])
      expect(result.errors[0]).toMatch(/flyttar 1\s000\skr från konto 2099 Årets resultat till 2098 .* visar då 600\skr/)
      expect(result.errors[0]).toMatch(/400\skr är redan bokfört direkt mot 2099/)
      expect(result.errors[0]).toMatch(/går mot 2098 i stället för 2099/)
      // The next year's own resultatavslut is left out: that is not this year's result.
      const nextReads = vi.mocked(generateTrialBalance).mock.calls.filter((call) => call[2] === 'fp-2')
      expect(nextReads.map((call) => call[3])).toEqual([{ closingEntry: 'exclude-final' }, { closingEntry: 'exclude-final' }])
    })

    it('blocks on a loss the same way, and on 2069 for an ideell förening', async () => {
      const loss = books({ year: [['1930', 0, 1000], ['5010', 1000, 0]], next: [['2099', 200, 0], ['1930', 0, 200]] })
      const lossResult = await validateYearEndReadiness(loss, 'company-1', 'user-1', 'fp-1')
      expect(lossResult.errors).toEqual([expect.stringMatching(/flyttar 1\s000\skr .* visar då 1\s200\skr/)])

      resultIdx = 0
      const forening = books({
        year: [['1930', 1000, 0], ['3001', 0, 1000]],
        next: [['2069', 400, 0], ['1930', 0, 400]],
        entityType: 'ideell_forening',
      })
      const foreningResult = await validateYearEndReadiness(forening, 'company-1', 'user-1', 'fp-1')
      expect(foreningResult.errors).toEqual([expect.stringMatching(/från konto 2069 .* mot 2068 i stället för 2069/)])
    })

    it('stops the close before anything is posted', async () => {
      const supabase = books({ year: [['1930', 1000, 0], ['3001', 0, 1000]], next: [['2099', 400, 0], ['2898', 0, 400]] })

      await expect(executeYearEndClosing(supabase, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
        /Bokslutet kan inte verkställas: .*redan bokfört direkt mot 2099/,
      )

      expect(createJournalEntry).not.toHaveBeenCalled()
      expect(executeCurrencyRevaluation).not.toHaveBeenCalled()
      expect(lockPeriod).not.toHaveBeenCalled()
      expect(closePeriod).not.toHaveBeenCalled()
    })

    it('says nothing, and previews nothing, when the next year has booked nothing on the account', async () => {
      const supabase = books({ year: [['1930', 1000, 0], ['3001', 0, 1000]], next: [['1930', 0, 50], ['5010', 50, 0]] })

      const result = await validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1')

      expect(result.ready).toBe(true)
      expect(previewCurrencyRevaluation).not.toHaveBeenCalled()
    })

    it('says nothing for an enskild firma, whatever its books hold on 2099', async () => {
      const supabase = books({
        year: [['1930', 1000, 0], ['3001', 0, 1000]],
        next: [['2099', 400, 0], ['1930', 0, 400]],
        entityType: 'enskild_firma',
      })

      expect((await validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1')).ready).toBe(true)
    })

    it('says nothing about a year whose result is already closed: the close books no omföring for it', async () => {
      const supabase = books({
        year: [['1930', 1000, 0], ['3001', 0, 1000], ['8999', 1000, 0], ['2099', 0, 1000]],
        next: [['2099', 400, 0], ['2898', 0, 400]],
      })
      // The balance on 2099 makes the prior-result check read the form, right after the trial balance.
      results.splice(6, 0, { data: { entity_type: 'aktiebolag' }, error: null })

      expect(codes(await validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1'))).toEqual([])
    })

    it('does not look when the year is closed already', async () => {
      const supabase = books({
        year: [['3001', 0, 1000]],
        next: [['2099', 400, 0]],
        period: { is_closed: true, closing_entry_id: 'ce-1' },
      })

      expect(codes(await validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1'))).not.toContain('NEXT_PERIOD_RESULT_MOVED')
      expect(vi.mocked(generateTrialBalance).mock.calls.map((call) => call[2])).not.toContain('fp-2')
    })

    it('blocks when the next year cannot be read', async () => {
      const supabase = books({ year: [['1930', 1000, 0], ['3001', 0, 1000]], next: [] })
      vi.mocked(generateTrialBalance).mockImplementation(async (_supabase, _company, periodId) => {
        if (periodId === 'fp-2') throw new Error('timeout')
        return { rows: [], isBalanced: true, totalDebit: 0, totalCredit: 0 } as never
      })

      const result = await validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1')

      expect(codes(result)).toEqual(['NEXT_PERIOD_RESULT_CHECK_FAILED'])
      expect(result.errors[0]).toMatch(/försök igen/)
    })
  })

  // The close books the next year's ingående balans after it has locked and
  // closed this year, and the period-lock trigger refuses it in a closed or
  // locked year: this year stood closed with nothing carried over.
  describe('a next year that takes no verifikat', () => {
    const LOCKED = { locked_at: '2026-02-01T00:00:00Z' }
    const CLOSED = { locked_at: '2026-02-01T00:00:00Z', is_closed: true }
    const HELD = { import_hold: 'imp-1' }

    function books(next: Parameters<typeof makeFiscalPeriod>[0], period: Parameters<typeof makeFiscalPeriod>[0] = {}) {
      vi.mocked(findNextPeriod).mockResolvedValue(
        makeFiscalPeriod({ id: 'fp-2', period_start: '2025-01-01', period_end: '2025-12-31', ...next }) as never,
      )
      vi.mocked(generateTrialBalance).mockImplementation(async (_supabase, _company, periodId) => ({
        rows: periodId === 'fp-2' ? [] : [
          { account_number: '1930', account_name: '1930', account_class: 1, period_debit: 1000, period_credit: 0, closing_debit: 1000, closing_credit: 0 },
          { account_number: '3001', account_name: '3001', account_class: 3, period_debit: 0, period_credit: 1000, closing_debit: 0, closing_credit: 1000 },
        ],
        isBalanced: true,
        totalDebit: 1000,
        totalCredit: 1000,
      }) as never)
      results = noGapResults(makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null, ...period }))
      return makeClient() as never
    }
    const readiness = (...args: Parameters<typeof books>) => validateYearEndReadiness(books(...args), 'company-1', 'user-1', 'fp-1')
    const codes = (result: { blockers: Array<{ code: string }> }) => result.blockers.map((b) => b.code)
    const willBook = (result: { warnings: string[] }) => result.warnings.some((w) => w.includes('ingående balanser bokförs i den'))

    afterEach(() => {
      vi.mocked(findNextPeriod).mockResolvedValue(null as never)
      vi.mocked(generateTrialBalance).mockReset()
    })

    it('blocks on a locked next year, naming it and the way out', async () => {
      const result = await readiness(LOCKED)

      expect(result.ready).toBe(false)
      expect(codes(result)).toEqual(['NEXT_PERIOD_LOCKED'])
      expect(result.errors[0]).toMatch(/\(2025-01-01 till 2025-12-31\) är låst.*Lås upp det året.*Klarmarkera/)
      // It no longer says that the opening balances will be booked there.
      expect(willBook(result)).toBe(false)
    })

    it.each([
      ['with a bokslut here', { closing_entry_id: 'ce-2' }],
      ['in an earlier program', { closed_externally: true }],
    ])('blocks on a next year closed %s', async (_how, how) => {
      const result = await readiness({ ...CLOSED, ...how })

      expect(codes(result)).toEqual(['NEXT_PERIOD_LOCKED'])
      expect(result.errors[0]).toMatch(/är stängt.*Öppna det året igen.*Klarmarkera/)
    })

    // guard_sie_held_entry refuses an ingående balans while the import runs.
    it('blocks on a next year an SIE import still holds, and leaves its half-read figures alone', async () => {
      const result = await readiness(HELD)

      expect(codes(result)).toEqual(['NEXT_PERIOD_IMPORT_UNFINISHED'])
      expect(result.errors[0]).toMatch(/SIE-import för nästa räkenskapsår \(2025-01-01 till 2025-12-31\) är inte klar.*Vänta tills importen är klar/)
      expect(willBook(result)).toBe(false)
      expect(vi.mocked(generateTrialBalance).mock.calls.map((call) => call[2])).not.toContain('fp-2')
    })

    it.each([['locked', LOCKED], ['closed', CLOSED], ['held by an SIE import', HELD]])('stops the close before anything is posted (%s)', async (_state, next) => {
      const supabase = books(next)

      await expect(executeYearEndClosing(supabase, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
        /Bokslutet kan inte verkställas: .*ästa räkenskapsår \(2025-01-01 till 2025-12-31\)/,
      )

      expect(createJournalEntry).not.toHaveBeenCalled()
      expect(executeCurrencyRevaluation).not.toHaveBeenCalled()
      expect(lockPeriod).not.toHaveBeenCalled()
      expect(closePeriod).not.toHaveBeenCalled()
    })

    it('leaves an open next year ready, as before', async () => {
      const result = await readiness({})

      expect(result.ready).toBe(true)
      expect(willBook(result)).toBe(true)
    })

    it('names the posted opening balances, not the lock, when the year has both', async () => {
      const supabase = books(CLOSED)
      vi.mocked(findExistingOpeningBalance).mockResolvedValueOnce({ journal_entry_id: 'ib-1', voucher_label: 'A1', linked: true })

      expect(codes(await validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1'))).toEqual(['NEXT_PERIOD_HAS_IB'])
    })

    it('does not add it to a year that is closed already', async () => {
      const result = await readiness(LOCKED, { is_closed: true, closing_entry_id: 'ce-1' })

      expect(codes(result)).toContain('PERIOD_ALREADY_CLOSED')
      expect(codes(result)).not.toContain('NEXT_PERIOD_LOCKED')
    })
  })

  it('blocks when next period already has opening balances posted', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = noGapResults(period)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)

    vi.mocked(findNextPeriod).mockResolvedValueOnce({
      id: 'fp-2',
      name: 'FY 2025',
      opening_balance_entry_id: 'ib-1',
    } as never)
    vi.mocked(findExistingOpeningBalance).mockResolvedValueOnce({
      journal_entry_id: 'ib-1',
      voucher_label: 'A1',
      linked: true,
    })

    const supabase = makeClient()
    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.ready).toBe(false)
    expect(result.errors.some((e: string) => e.includes('redan ingående balanser bokförda'))).toBe(true)
    expect(result.blockers.some((b) => b.code === 'NEXT_PERIOD_HAS_IB')).toBe(true)
    expect(findExistingOpeningBalance).toHaveBeenCalledWith(supabase, 'company-1', 'fp-2')
  })

  // An IB booked as a voucher (gnubok_create_voucher with is_opening_balance)
  // carries no pointer. Reading the pointer alone let the close run and post
  // a second IB on top, after the irreversible close (ÅRL 2:4: one IB = UB).
  it('blocks on a posted IB the next period has no pointer to', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = noGapResults(period)
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)
    vi.mocked(findNextPeriod).mockResolvedValueOnce({
      id: 'fp-2',
      name: 'FY 2025',
      opening_balance_entry_id: null,
    } as never)
    vi.mocked(findExistingOpeningBalance).mockResolvedValueOnce({
      journal_entry_id: 'ib-voucher',
      voucher_label: 'A4',
      linked: false,
    })

    const result = await validateYearEndReadiness(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(result.ready).toBe(false)
    expect(result.blockers.some((b) => b.code === 'NEXT_PERIOD_HAS_IB')).toBe(true)
  })

  it('executeYearEndClosing posts nothing when the next period has a pointer-less IB', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    results = noGapResults(period)
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)
    vi.mocked(findNextPeriod).mockResolvedValueOnce({
      id: 'fp-2',
      name: 'FY 2025',
      opening_balance_entry_id: null,
    } as never)
    vi.mocked(findExistingOpeningBalance).mockResolvedValueOnce({
      journal_entry_id: 'ib-voucher',
      voucher_label: 'A4',
      linked: false,
    })

    await expect(
      executeYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1'),
    ).rejects.toThrow(/Bokslutet kan inte verkställas/)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })
})

describe('executeYearEndClosing: a year with nothing to close', () => {
  const RESULT = { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 500 }
  const CLOSED_ELSEWHERE = { account_number: '8999', account_name: 'Årets resultat', account_class: 8, closing_debit: 500, closing_credit: 0 }
  const BANK = { account_number: '1930', account_name: 'Bank', account_class: 1, closing_debit: 500, closing_credit: 0 }

  it.each([
    ['YEAR_END_RESULT_ZERO', [BANK, RESULT, CLOSED_ELSEWHERE]],
    ['YEAR_END_NO_ACTIVITY', [BANK]],
  ])('answers %s and posts nothing', async (code, rows) => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows, isBalanced: true, totalDebit: 1000, totalCredit: 1000 } as never)
    const client = makeFilteringClient({
      fiscal_periods: [{ ...period, company_id: 'company-1', period_end: '2024-12-31' }],
      journal_entries: [{ id: 'je-1', company_id: 'company-1', fiscal_period_id: 'fp-1', status: 'posted', voucher_series: 'A', voucher_number: 1, entry_date: '2024-01-01' }],
      company_settings: [{ company_id: 'company-1', entity_type: 'aktiebolag' }],
    })

    const refusal = await executeYearEndClosing(client as never, 'company-1', 'user-1', 'fp-1').catch((err: unknown) => err)

    expect((refusal as { code?: string }).code).toBe(code)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })
})

describe('executeYearEndClosing: class 9 booked on while the close runs', () => {
  it('takes the closing entry back and leaves the year open', async () => {
    const row = (account: string, balance: number) => ({
      account_number: account, account_name: account, account_class: Number(account[0]),
      closing_debit: Math.max(balance, 0), closing_credit: Math.max(-balance, 0),
    })
    // Readiness reads clean books; the verifikat on 9110 lands before the closing entry.
    vi.mocked(generateTrialBalance).mockImplementation(async () => ({
      rows: vi.mocked(createJournalEntry).mock.calls.length === 0
        ? [row('1930', 1000), row('3001', -1000)]
        : [row('1930', 750), row('2099', -1000), row('3001', -1000), row('8999', 1000), row('9110', 250)],
      isBalanced: true, totalDebit: 1000, totalCredit: 1000,
    }) as never)
    vi.mocked(createJournalEntry).mockResolvedValue({ id: 'closing-1' } as never)
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closing_entry_id: null })
    const client = makeFilteringClient({
      fiscal_periods: [{ ...period, company_id: 'company-1', period_end: '2024-12-31' }],
      journal_entries: [{ id: 'je-1', company_id: 'company-1', fiscal_period_id: 'fp-1', status: 'posted', voucher_series: 'A', voucher_number: 1, entry_date: '2024-01-01' }],
      company_settings: [{ company_id: 'company-1', entity_type: 'aktiebolag' }],
    })

    const thrown = await executeYearEndClosing(client as never, 'company-1', 'user-1', 'fp-1').catch((err: unknown) => err)
    const response = errorResponse(thrown, { error: vi.fn(), warn: vi.fn() })
    const body = (await response.json()) as { error: { code: string; message: string } }

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('YEAR_END_CLASS_9_NOT_ZERO')
    expect(body.error.message).toMatch(/9110 .*250,00\skr/)
    expect(vi.mocked(reverseEntry).mock.calls.map((call) => call[3])).toEqual(['closing-1'])
    expect(lockPeriod).not.toHaveBeenCalled()
    expect(closePeriod).not.toHaveBeenCalled()
  })
})

describe('generateOpeningBalances: one IB per year', () => {
  it('refuses before reading or posting anything when the next year has an IB', async () => {
    vi.mocked(assertNoOpeningBalance).mockRejectedValueOnce(
      new OpeningBalanceExistsError({ journal_entry_id: 'ib-voucher', voucher_label: 'A4', linked: false }),
    )
    const supabase = makeClient()

    await expect(
      generateOpeningBalances(supabase as never, 'company-1', 'user-1', 'fp-1', 'fp-2'),
    ).rejects.toBeInstanceOf(OpeningBalanceExistsError)
    expect(assertNoOpeningBalance).toHaveBeenCalledWith(supabase, 'company-1', 'fp-2')
    expect(supabase.from).not.toHaveBeenCalled()
    expect(generateTrialBalance).not.toHaveBeenCalled()
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('throws the read error, posting nothing, when the next year cannot be read', async () => {
    results = [{ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }]

    await expect(
      generateOpeningBalances(makeClient() as never, 'company-1', 'user-1', 'fp-1', 'fp-2'),
    ).rejects.toMatchObject({ code: '57014' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })
})

describe('validateYearEndReadiness: kontantmetoden cut-off gate', () => {
  const nextPeriod = {
    id: 'fp-2', period_start: '2025-01-01', period_end: '2025-12-31',
    is_closed: false, locked_at: null, opening_balance_entry_id: null,
  }
  // A complete row: the per-invoice carry (#3440) builds this invoice's own
  // registration verifikat from it (header amounts, no items).
  const openInvoice = {
    id: 'inv-1', company_id: 'company-1', invoice_number: 'F-1',
    invoice_date: '2024-12-15', status: 'sent', currency: 'SEK', exchange_rate: null,
    subtotal: 1000, total: 1250, total_sek: 1250,
    vat_amount: 250, vat_amount_sek: 250, vat_treatment: 'standard_25',
    credited_invoice_id: null, document_type: 'invoice', journal_entry_id: null,
  }

  beforeEach(() => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [], isBalanced: true, totalDebit: 10000, totalCredit: 10000,
    } as never)
    vi.mocked(findNextPeriod).mockResolvedValue(nextPeriod as never)
  })

  function cashTables(cutoffMarkers: Row[] = []): SeededTables {
    return {
      ...fxBaseTables({ kontantmetod_cutoff_entries: cutoffMarkers }),
      company_settings: [{
        company_id: 'company-1', accounting_method: 'cash', entity_type: 'aktiebolag',
      }],
      invoices: [openInvoice],
    }
  }

  it('blocks year-end when an outstanding invoice has no matching cut-off pair', async () => {
    const result = await validateYearEndReadiness(
      makeFilteringClient(cashTables()) as never,
      'company-1', 'user-1', 'fp-1',
    )

    expect(result.ready).toBe(false)
    expect(result.blockers).toContainEqual(expect.objectContaining({
      code: 'KONTANTMETOD_CUTOFF_REQUIRED',
    }))
  })

  it('clears only after the exact cut-off and next-period reversal are posted', async () => {
    const expected = buildCutoffLines([{
      id: 'inv-1', reference: 'F-1', vatTreatment: 'standard_25',
      outstanding: 1250, vat: 250,
    }], [], 'aktiebolag')
    // Marker rows (kontantmetod_cutoff_entries), both anchored to the CLOSED
    // period, each carrying its journal entry. The descriptions below are
    // grundbok text the gate no longer reads.
    const markers = [
      {
        company_id: 'company-1', fiscal_period_id: 'fp-1', kind: 'receivable',
        entry: {
          id: 'cutoff', fiscal_period_id: 'fp-1', status: 'posted',
          entry_date: '2024-12-31',
          description: KONTANTMETOD_CUTOFF_DESCRIPTIONS.receivable,
          lines: expected.receivableLines,
        },
      },
      {
        company_id: 'company-1', fiscal_period_id: 'fp-1', kind: 'receivable_reversal',
        entry: {
          id: 'reversal', fiscal_period_id: 'fp-2', status: 'posted',
          entry_date: '2025-01-01',
          description: KONTANTMETOD_CUTOFF_DESCRIPTIONS.receivableReversal,
          lines: reverseLines(expected.receivableLines),
        },
      },
    ]

    const result = await validateYearEndReadiness(
      makeFilteringClient(cashTables(markers)) as never,
      'company-1', 'user-1', 'fp-1',
    )
    expect(result.blockers.some((blocker) =>
      blocker.code === 'KONTANTMETOD_CUTOFF_REQUIRED' ||
      blocker.code === 'KONTANTMETOD_CUTOFF_CHECK_FAILED',
    )).toBe(false)
    expect(result.ready).toBe(true)
    // A legacy cut-off (self-hosted): its figures stand, its vändningar must
    // never be stornoed (LEGACY_KONTANTMETOD_VANDNING).
    expect(result.warnings).toContainEqual(expect.stringContaining('Makulera inte vändningarna'))
  })

  // #3440: the interim block is lifted, so the blocker sends the user to
  // preview and post the per-invoice cut-off.
  it('blocks and sends the user to preview and post the cut-off', async () => {
    const result = await validateYearEndReadiness(
      makeFilteringClient(cashTables()) as never,
      'company-1', 'user-1', 'fp-1',
    )
    const blocker = result.blockers.find((b) => b.code === 'KONTANTMETOD_CUTOFF_REQUIRED')
    expect(result.ready).toBe(false)
    expect(blocker?.message).toMatch(/^1 fakturor var obetalda vid periodens slut och ska årsomföras/)
    expect(blocker?.message).toMatch(/Förhandsgranska och bokför avgränsningen innan bokslut\.$/)
    expect(blocker?.message).not.toMatch(/tillfälligt|vändning/)
  })

  // Per invoice (#3440) there is no vändning, so the cut-off no longer waits
  // for the next fiscal year.
  it('needs no next fiscal year: the blocker names the invoices to carry', async () => {
    vi.mocked(findNextPeriod).mockResolvedValue(null as never)
    const result = await validateYearEndReadiness(
      makeFilteringClient(cashTables()) as never,
      'company-1', 'user-1', 'fp-1',
    )
    const blocker = result.blockers.find((b) => b.code === 'KONTANTMETOD_CUTOFF_REQUIRED')
    expect(blocker?.message).toMatch(/^1 fakturor var obetalda vid periodens slut/)
    expect(blocker?.message).not.toMatch(/nästa räkenskapsår/)
  })

  it('fails closed when the cut-off query cannot run', async () => {
    const result = await validateYearEndReadiness(
      makeFilteringClient(cashTables(), 'company_settings') as never,
      'company-1', 'user-1', 'fp-1',
    )
    expect(result.blockers).toContainEqual(expect.objectContaining({
      code: 'KONTANTMETOD_CUTOFF_CHECK_FAILED',
    }))
  })

  // Feedback seq 798354: the year was closed outside the year-end
  // (close_fiscal_period_external) and readiness kept reporting a cut-off
  // blocker for a period nothing can be posted into any more.
  it('does not run the cut-off check on a closed period', async () => {
    const tables = cashTables()
    tables.fiscal_periods = tables.fiscal_periods!.map((row) => ({ ...row, is_closed: true }))
    // Also when the check could not even start: a skipped check must not
    // resurface as KONTANTMETOD_CUTOFF_CHECK_FAILED.
    for (const failTable of [undefined, 'company_settings']) {
      const client = makeFilteringClient(tables, failTable)
      const result = await validateYearEndReadiness(client as never, 'company-1', 'user-1', 'fp-1')
      const codes = result.blockers.map((blocker) => blocker.code)
      expect(codes).toContain('PERIOD_ALREADY_CLOSED')
      expect(codes).not.toContain('KONTANTMETOD_CUTOFF_REQUIRED')
      expect(codes).not.toContain('KONTANTMETOD_CUTOFF_CHECK_FAILED')
      expect(client.from).not.toHaveBeenCalledWith('kontantmetod_cutoff_entries')
    }
  })

  it('warns, without blocking, about invoices settled with neither a payment row nor a date', async () => {
    // What a Fortnox migration imports: paid, paid_amount = total, no row,
    // no paid_at. Nothing is outstanding, so there is no cut-off to post,
    // but the answer rests on an assumption the user can check.
    const migratedPaid = {
      ...openInvoice, status: 'paid', currency: 'SEK',
      paid_amount: 1250, remaining_amount: 0, paid_at: null,
    }
    const result = await validateYearEndReadiness(
      makeFilteringClient({ ...cashTables(), invoices: [migratedPaid] }) as never,
      'company-1', 'user-1', 'fp-1',
    )
    expect(result.blockers.some((blocker) =>
      blocker.code === 'KONTANTMETOD_CUTOFF_REQUIRED' ||
      blocker.code === 'KONTANTMETOD_CUTOFF_CHECK_FAILED',
    )).toBe(false)
    expect(result.ready).toBe(true)
    expect(result.warnings).toContainEqual(
      expect.stringMatching(/^1 faktura saknar betalningsdatum: .* per 2024-12-31 som i dag\./),
    )
  })

  // 400 + 100 moms, on kontantmetoden and open on the year's last day.
  const supplierInvoice = {
    id: 'si-1', company_id: 'company-1', supplier_invoice_number: 'L-1', arrival_number: 7,
    invoice_date: '2024-11-20', status: 'registered', currency: 'SEK', exchange_rate: null,
    subtotal: 400, vat_amount: 100, total: 500, paid_amount: 0, remaining_amount: 500, paid_at: null,
    reverse_charge: false, is_credit_note: false, vat_treatment: 'standard_25',
    registration_journal_entry_id: null, supplier: { supplier_type: 'swedish_business' },
    items: [{ id: 'row-1', sort_order: 0, description: 'Rad', account_number: '6110', line_total: 400, vat_rate: 0.25, vat_amount: 100 }],
  }
  const supplierTables = (invoice: Row, payments: Row[] = []): SeededTables => ({
    ...cashTables(), invoices: [], supplier_invoices: [invoice], supplier_invoice_payments: payments,
  })
  const cutoffCodes = (codes: string[]) => codes.filter((code) => code.startsWith('KONTANTMETOD_CUTOFF'))

  it('warns, without blocking, about a supplier invoice paid beyond its total, and carries nothing for it', async () => {
    const payment = (id: string, paymentDate: string, entryId: string | null): Row => ({
      id, company_id: 'company-1', supplier_invoice_id: 'si-1', amount: 500, payment_date: paymentDate, journal_entry_id: entryId,
    })
    const result = await validateYearEndReadiness(
      makeFilteringClient(supplierTables(
        { ...supplierInvoice, status: 'paid', paid_amount: 500, remaining_amount: 0 },
        [payment('sp-left', '2024-11-28', null), payment('sp-1', '2024-12-02', 'je-paid')],
      )) as never,
      'company-1', 'user-1', 'fp-1',
    )
    expect(cutoffCodes(result.blockers.map((b) => b.code))).toEqual([])
    expect(result.ready).toBe(true)
    expect(result.warnings).toContainEqual(
      '1 faktura var betald med mer än sitt belopp vid periodens slut och årsomförs därför inte: L-1. Kontrollera betalningarna på fakturan.',
    )
  })

  it('names a supplier invoice with a row on 2440 instead of saying only that the check could not run', async () => {
    const result = await validateYearEndReadiness(
      makeFilteringClient(supplierTables({
        ...supplierInvoice, subtotal: 500, vat_amount: 0,
        items: [{ ...supplierInvoice.items[0], account_number: '2440', line_total: 500, vat_rate: 0, vat_amount: 0 }],
      })) as never,
      'company-1', 'user-1', 'fp-1',
    )
    expect(cutoffCodes(result.blockers.map((b) => b.code))).toEqual(['KONTANTMETOD_CUTOFF_REQUIRED'])
    expect(result.blockers.find((b) => b.code === 'KONTANTMETOD_CUTOFF_REQUIRED')!.message)
      .toMatch(/^1 faktura som var obetald vid periodens slut kan inte årsomföras: L-1 \(.*2440.*\)\. Rätta fakturan och kör avgränsningen igen\./)
  })
})

describe('validateYearEndReadiness: open FX items at balansdagen (ÅRL 4 kap. 13 §)', () => {
  beforeEach(() => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)
    vi.mocked(findNextPeriod).mockResolvedValue(null as never)
  })

  const revaluationWarning = (w: string) => w.includes('har inte omvärderats till balansdagskurs')
  const missingRateWarning = (w: string) => w.includes('saknar valutakurs')

  it('does not let one interim revaluation hide items still open on balansdagen', async () => {
    // A single month-end revaluation in June, turned back the next day. Twelve
    // invoices were still outstanding on 31 December and none of them were
    // valued at the balansdagen rate.
    const june = revaluationEntry('2024-06-30')
    const supabase = makeFilteringClient(
      fxBaseTables({
        journal_entries: [june, revaluationEntry('2024-07-01', { source_id: june.id })],
        invoices: Array.from({ length: 12 }, (_, i) => fxInvoice({ id: `inv-${i}` })),
      })
    )

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings.filter(revaluationWarning)).toHaveLength(1)
    expect(result.warnings.find(revaluationWarning)).toContain('12 poster i utländsk valuta')
    expect(result.warnings.find(revaluationWarning)).toContain(FX_PERIOD_END)
    // The close values the booked ones itself. Nothing on booking the others: a
    // sale moved in from another program has no verifikat here, and is booked.
    expect(result.warnings.find(revaluationWarning)).toMatch(/\. Bokslutet omvärderar de poster som är bokförda$/)
    // Advisory, not a blocker: executeYearEndClosing revalues in its step 2.
    expect(result.ready).toBe(true)
  })

  it('promises no valuation once the year has its closing entry', async () => {
    const tables = fxBaseTables({ invoices: [fxInvoice({ id: 'inv-1' })] })
    Object.assign(tables.fiscal_periods![0]!, { closing_entry_id: 'closing-1' })

    const result = await validateYearEndReadiness(makeFilteringClient(tables) as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings.find(revaluationWarning)).toMatch(/\(ÅRL 4 kap\. 13 §\)$/)
  })

  it('counts items with no exchange rate at all and states the different remedy', async () => {
    const supabase = makeFilteringClient(
      fxBaseTables({
        invoices: [
          fxInvoice({ id: 'inv-a', exchange_rate: null }),
          fxInvoice({ id: 'inv-b', exchange_rate: null }),
          fxInvoice({ id: 'inv-c', exchange_rate: 0 }),
        ],
      })
    )

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    // These are invisible to the revaluation, so they get their own warning
    // with its own remedy, and they are never folded into the other count.
    const missing = result.warnings.find(missingRateWarning)
    expect(missing).toBeDefined()
    expect(missing).toContain('3 poster i utländsk valuta')
    expect(missing).toContain('Registrera kursen på fakturan')
    expect(result.warnings.filter(revaluationWarning)).toHaveLength(0)
    expect(result.ready).toBe(true)
  })

  it('separates the two states when both are present', async () => {
    const supabase = makeFilteringClient(
      fxBaseTables({
        invoices: [
          fxInvoice({ id: 'inv-rate-1' }),
          fxInvoice({ id: 'inv-rate-2' }),
          fxInvoice({ id: 'inv-norate', exchange_rate: null }),
        ],
      })
    )

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings.find(missingRateWarning)).toContain('1 post i utländsk valuta')
    expect(result.warnings.find(revaluationWarning)).toContain('2 poster i utländsk valuta')
  })

  it('names a valutakonto the valuation leaves out, with its remedy, and stays ready', async () => {
    vi.mocked(assessForeignCashAccounts).mockResolvedValueOnce({
      revaluable: [{ cash_account_id: 'ca-eur', name: 'Bankkonto EUR', ledger_account: '1932', currency: 'EUR', balance_in_currency: 100, balance_sek: 1100 }],
      excluded: [
        { cash_account_id: 'ca-usd', name: 'Bankkonto USD', ledger_account: '1933', currency: 'USD', reason: 'not_reconciled', balance_sek: 48250 },
      ],
    })

    const result = await validateYearEndReadiness(makeFilteringClient(fxBaseTables()) as never, 'company-1', 'user-1', 'fp-1')

    const named = result.warnings.filter((w: string) => w.startsWith('Valutakontot'))
    expect(named).toHaveLength(1)
    expect(named[0]).toContain('1933 Bankkonto USD (USD)')
    expect(named[0]).toContain('inte avstämt')
    expect(named[0]).toContain(FX_PERIOD_END)
    expect(vi.mocked(assessForeignCashAccounts)).toHaveBeenCalledWith(expect.anything(), 'company-1', FX_PERIOD_END)
    expect(result.ready).toBe(true)
  })

  it('says the valutakonto check did not run rather than read a failure as clean', async () => {
    vi.mocked(assessForeignCashAccounts).mockRejectedValueOnce(new Error('rpc down'))

    const result = await validateYearEndReadiness(makeFilteringClient(fxBaseTables()) as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings).toContain(
      'Kontrollen av valutakonton (ÅRL 4 kap. 13 §) kunde inte genomföras: stäm av dem manuellt innan bokslut',
    )
    expect(result.ready).toBe(true)
  })

  it('still reports a clean company as ready with no FX warning', async () => {
    const supabase = makeFilteringClient(fxBaseTables())

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.ready).toBe(true)
    expect(result.warnings.filter((w: string) => w.includes('valuta'))).toHaveLength(0)
  })

  it('counts an invoice paid after balansdagen: it was open on the balance sheet date', async () => {
    // Status today is 'paid', status on 31 December was open. ÅRL 4 kap. 13 §
    // values the item at balansdagen, so it must still be counted.
    const supabase = makeFilteringClient(
      fxBaseTables({
        invoices: [
          fxInvoice({
            id: 'inv-late-paid',
            status: 'paid',
            invoice_date: '2024-10-01',
            total: 5000,
            paid_amount: 5000,
            remaining_amount: 0,
            paid_at: '2025-03-10',
          }),
        ],
        invoice_payments: [
          {
            id: 'pay-1',
            company_id: 'company-1',
            invoice_id: 'inv-late-paid',
            amount: 5000,
            payment_date: '2025-03-10',
          },
        ],
      })
    )

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings.find(revaluationWarning)).toContain('1 post i utländsk valuta')
  })

  it('counts a partially paid FX invoice: its unpaid remainder was open on balansdagen', async () => {
    // payment-sync sets 'partially_paid' on partial settlements. The old
    // status list ('sent'/'overdue'/'paid') never matched it, so the readiness
    // check reported no exposure for a receivable whose 600 EUR remainder
    // still had to be valued at balansdagskurs (ÅRL 4 kap. 13 §).
    const supabase = makeFilteringClient(
      fxBaseTables({
        invoices: [
          fxInvoice({
            id: 'inv-partial',
            status: 'partially_paid',
            total: 1000,
            paid_amount: 400,
            remaining_amount: 600,
          }),
        ],
        invoice_payments: [
          {
            id: 'pay-partial',
            company_id: 'company-1',
            invoice_id: 'inv-partial',
            amount: 400,
            payment_date: '2024-12-01',
          },
        ],
      })
    )

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings.find(revaluationWarning)).toContain('1 post i utländsk valuta')
  })

  it('ignores an invoice issued after balansdagen even though it is open today', async () => {
    // The mirror image: open now, did not exist on the balance sheet date.
    const supabase = makeFilteringClient(
      fxBaseTables({
        invoices: [fxInvoice({ id: 'inv-next-year', invoice_date: '2025-02-01' })],
      })
    )

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings.filter((w: string) => w.includes('valuta'))).toHaveLength(0)
  })

  it('ignores sent EUR quotes and proformas: they are not receivables and sit on no 1510 balance', async () => {
    const supabase = makeFilteringClient(
      fxBaseTables({
        invoices: [
          fxInvoice({ id: 'quote-1', document_type: 'quote' }),
          fxInvoice({ id: 'proforma-1', document_type: 'proforma', exchange_rate: null }),
        ],
      })
    )

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings.filter((w: string) => w.includes('valuta'))).toHaveLength(0)
  })

  it('counts open FX payables as well as receivables', async () => {
    const supabase = makeFilteringClient(
      fxBaseTables({
        supplier_invoices: [
          {
            id: 'si-1',
            company_id: 'company-1',
            status: 'approved',
            currency: 'USD',
            exchange_rate: 10.4,
            invoice_date: '2024-09-01',
            total: 2000,
            paid_amount: 0,
            remaining_amount: 2000,
            paid_at: null,
          },
          {
            id: 'si-2',
            company_id: 'company-1',
            status: 'registered',
            currency: 'USD',
            exchange_rate: null,
            invoice_date: '2024-09-02',
            total: 800,
            paid_amount: 0,
            remaining_amount: 800,
            paid_at: null,
          },
        ],
      })
    )

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings.find(revaluationWarning)).toContain('1 post i utländsk valuta')
    expect(result.warnings.find(missingRateWarning)).toContain('1 post i utländsk valuta')
  })

  it('suppresses only the revaluation warning when a balansdagen revaluation exists', async () => {
    const supabase = makeFilteringClient(
      fxBaseTables({
        journal_entries: [revaluationEntry(FX_PERIOD_END)],
        invoices: [
          fxInvoice({ id: 'inv-rate-1' }),
          fxInvoice({ id: 'inv-rate-2' }),
          fxInvoice({ id: 'inv-norate', exchange_rate: null }),
        ],
      })
    )

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.warnings.filter(revaluationWarning)).toHaveLength(0)
    // The posted revaluation provably did not include the unconverted row:
    // previewCurrencyRevaluation partitions it out. So it stays warned about.
    expect(result.warnings.find(missingRateWarning)).toContain('1 post i utländsk valuta')
  })

  it('says the check did not run rather than reporting no exposure when it fails', async () => {
    const supabase = makeFilteringClient(fxBaseTables(), 'invoices')

    const result = await validateYearEndReadiness(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(
      result.warnings.some((w: string) => w.includes('kunde inte genomföras'))
    ).toBe(true)
    expect(result.ready).toBe(true)
  })
})

// The close books the year's revaluation itself and refuses beside another one,
// which readiness did not say: the year was ready, and the close was refused.
describe("a currency revaluation of the year's own, booked alone (the v1 and the MCP door)", () => {
  const A7 = revaluationEntry(FX_PERIOD_END, { voucher_number: 7 })
  /** The year before's revaluation, turned back on this year's first day: it stays. */
  const TURNS_BACK_2023 = revaluationEntry('2024-01-01', { voucher_number: 2, source_id: 'fx-2023-12-31' })
  const TAKE_A7_BACK =
    'Årets valutaomvärdering är redan bokförd (verifikat A7, 2024-12-31), och bokslutet bokför sin egen på räkenskapsårets sista dag. ' +
    'Återför verifikat A7 med storno och kör sedan bokslutet. Är verifikatets datum låst flyttar du först tillbaka låsdatumet under Inställningar → Bokföring.'

  function books(entries: Row[], period: Row = {}, failSourceType?: string) {
    const tables = fxBaseTables({ journal_entries: entries, invoices: [fxInvoice({ id: 'inv-1' })] })
    Object.assign(tables.fiscal_periods![0]!, period)
    return makeFilteringClient(tables, undefined, failSourceType) as never
  }
  const readiness = (supabase: never) => validateYearEndReadiness(supabase, 'company-1', 'user-1', 'fp-1')

  beforeEach(() => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [], isBalanced: true, totalDebit: 0, totalCredit: 0 } as never)
    vi.mocked(findNextPeriod).mockResolvedValue(null as never)
  })

  it('blocks the year before the close is started, and names the verifikat to take back by number and date', async () => {
    const result = await readiness(books([TURNS_BACK_2023, A7]))

    expect(result.ready).toBe(false)
    expect(result.blockers).toEqual([{ code: 'CURRENCY_REVALUATION_ALREADY_EXISTS', message: TAKE_A7_BACK }])
  })

  // The closing entry moved the result with the revaluation in it: reversed
  // alone, the revaluation leaves the result accounts off zero.
  it('names the closing entry first when a close stopped before it linked it to the year', async () => {
    const closing = (overrides: Row) => ({ ...A7, id: 'closing-1', voucher_series: 'I', voucher_number: 1, source_type: 'year_end', description: 'Årsbokslut 2024', ...overrides })

    const halfway = await readiness(books([A7, closing({})]))
    expect(halfway.blockers).toEqual([
      {
        code: 'CURRENCY_REVALUATION_ALREADY_EXISTS',
        message:
          'Ett bokslut pågår eller har stannat halvvägs: årets valutaomvärdering (verifikat A7, 2024-12-31) och bokslutsverifikatet (verifikat I1) är bokförda, men året är inte stängt. ' +
          'Är det likadant om några minuter återför du först verifikat I1 med storno, sedan verifikat A7, och kör bokslutet igen.',
      },
    ])

    // A stornoed one, or another verifikat of the bokslut, is no closing entry.
    for (const other of [closing({ status: 'reversed' }), closing({ description: 'Bolagsskatt 2024' })]) {
      const result = await readiness(books([A7, other]))
      expect(result.blockers.map((b) => b.message)).toEqual([TAKE_A7_BACK])
    }
  })

  it('does not block on one that is stornoed, nor on what turns the year before back', async () => {
    const result = await readiness(books([TURNS_BACK_2023, { ...A7, status: 'reversed' }]))

    expect(result.blockers).toEqual([])
  })

  it.each([
    ['CLOSING_ENTRY_EXISTS', { closing_entry_id: 'ce-1' }],
    ['PERIOD_ALREADY_CLOSED', { is_closed: true }],
  ])("is the close's own in a year it has run in: %s is all that is said", async (code, period) => {
    const result = await readiness(books([A7], period))

    expect(result.blockers.map((b) => b.code)).toEqual([code])
  })

  // The failed count read as 0, so the open items were said not to be valued.
  it('says so when it could not be checked, claims nothing about the open items, and stops nothing: the close asks again before it posts', async () => {
    const result = await readiness(books([A7], {}, 'currency_revaluation'))

    expect(result.warnings.filter((w) => w.includes('valuta'))).toEqual([
      'Kontrollen av om årets valutaomvärdering redan är bokförd kunde inte genomföras: kontrollera det manuellt innan bokslut',
    ])
    expect(result.blockers).toEqual([])
    expect(result.ready).toBe(true)
  })

  it('answers a close as it always has, in both languages, before anything is posted', async () => {
    const refused = await executeYearEndClosing(books([A7]), 'company-1', 'user-1', 'fp-1').catch((err: unknown) => err)

    expect(getStructuredError(refused)).toMatchObject({
      code: 'CURRENCY_REVALUATION_ALREADY_EXISTS',
      message_sv: 'En valutaomvärdering finns redan för den här perioden.',
      message_en: 'Currency revaluation already exists for this period',
      remediation: { tool: 'gnubok_reverse_journal_entry' },
    })
    expect(executeCurrencyRevaluation).not.toHaveBeenCalled()
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('answers YEAR_END_FAILED when something else stops the close too', async () => {
    const draft = { ...A7, id: 'draft-1', source_type: 'manual', status: 'draft', voucher_number: 0 }

    const refused = await executeYearEndClosing(books([A7, draft]), 'company-1', 'user-1', 'fp-1').catch((err: unknown) => err)

    expect(userFacingCode(refused)).toBe('YEAR_END_FAILED')
    expect((refused as Error).message).toMatch(/1 utkast .*Återför verifikat A7 med storno/)
  })
})

describe('validateYearEndReadiness: the company lock date over the year\'s last day', () => {
  // The closing entry is dated period_end. A lock date on or after it (where
  // the automatic lock puts it 30 to 90 days after the year ends) refused the
  // closing at its first posting, after readiness had said ready.
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../period-status')>('../period-status')
    vi.mocked(resolvePeriodLockForDate).mockImplementation(actual.resolvePeriodLockForDate)
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)
    vi.mocked(findNextPeriod).mockResolvedValue(null as never)
  })
  afterEach(() => {
    vi.mocked(resolvePeriodLockForDate).mockResolvedValue(NO_LOCK)
  })

  /** Books that pass every other gate, with this lock date and automatic lock setting. */
  const readiness = (lockedThrough: string | null, autoLockDays: number | null, period: Row = {}) => {
    const tables = fxBaseTables()
    tables.fiscal_periods = [{ ...tables.fiscal_periods![0], ...period }]
    tables.company_settings = [
      { company_id: 'company-1', bookkeeping_locked_through: lockedThrough, auto_lock_period_days: autoLockDays },
    ]
    return validateYearEndReadiness(makeFilteringClient(tables) as never, 'company-1', 'user-1', 'fp-1')
  }
  const lockBlocker = (result: Awaited<ReturnType<typeof validateYearEndReadiness>>) =>
    result.blockers.find((b) => b.code === 'COMPANY_LOCK_DATE')

  it('blocks when the lock date is the year\'s last day, naming the date and the way out', async () => {
    const result = await readiness(FX_PERIOD_END, 30)

    expect(result.ready).toBe(false)
    expect(result.blockers.map((b) => b.code)).toEqual(['COMPANY_LOCK_DATE'])
    const message = lockBlocker(result)!.message
    expect(message).toContain(`låst till och med ${FX_PERIOD_END}`)
    expect(message).toContain('Flytta först tillbaka låsdatumet under Inställningar → Bokföring')
    expect(message).toMatch(/automatisk låsning är på: stäng av den medan bokslutet görs, annars kan datumet låsas igen nästa natt/)
    expect(result.errors).toEqual([message])
  })

  it('blocks a later lock date too, and names that date', async () => {
    const result = await readiness('2025-03-31', 90)
    expect(lockBlocker(result)!.message).toContain('låst till och med 2025-03-31')
  })

  // The ingående balans is dated the next year's first day. A lock date over
  // it is always over this year's last day as well, so this one block covers both.
  it('covers a lock date over the next year\'s first day with the same block', async () => {
    vi.mocked(findNextPeriod).mockResolvedValue(
      makeFiscalPeriod({ id: 'fp-2', period_start: '2025-01-01', period_end: '2025-12-31' }) as never,
    )
    const result = await readiness('2025-01-01', null)
    expect(result.blockers.map((b) => b.code)).toEqual(['COMPANY_LOCK_DATE'])
  })

  it('is the same block with automatic locking off: the lock date is what refuses the closing', async () => {
    const off = await readiness(FX_PERIOD_END, null)
    const on = await readiness(FX_PERIOD_END, 30)
    expect(off.ready).toBe(false)
    expect(lockBlocker(off)).toEqual(lockBlocker(on))
  })

  it('does not block a lock date the day before the year\'s last day', async () => {
    const result = await readiness('2024-12-30', 30)
    expect(lockBlocker(result)).toBeUndefined()
    expect(result.ready).toBe(true)
  })

  it('leaves a company without a lock date ready, as before', async () => {
    const result = await readiness(null, 30)
    expect(result.blockers).toEqual([])
    expect(result.ready).toBe(true)
  })

  it('leaves a closed year to PERIOD_ALREADY_CLOSED: its lock date is meant to cover it', async () => {
    const result = await readiness('2025-12-31', null, { is_closed: true })
    const codes = result.blockers.map((b) => b.code)
    expect(codes).toContain('PERIOD_ALREADY_CLOSED')
    expect(codes).not.toContain('COMPANY_LOCK_DATE')
  })

  it('fails closed when the lock cannot be read', async () => {
    vi.mocked(resolvePeriodLockForDate).mockResolvedValue({
      status: { period_id: null, status: 'locked', lock_date: null, lookup_failed: true },
      layer: null,
    })
    const result = await readiness(null, null)
    expect(result.ready).toBe(false)
    expect(result.blockers.map((b) => b.code)).toEqual(['COMPANY_LOCK_DATE_CHECK_FAILED'])
  })
})

describe('validateYearEndReadiness: the year before still takes verifikat', () => {
  // This year's opening balances are the previous year's closing balances, so
  // a verifikat posted in that year after this close changes them. Readiness
  // warns while that year's last day still takes one, by the write verdict
  // (closed, locked, or behind the company lock date all refuse it).
  const PREVIOUS_START = '2023-01-01'
  const PREVIOUS_END = '2023-12-31'
  const LOCKED_AT = '2024-02-01T00:00:00Z'

  beforeEach(async () => {
    const status = await vi.importActual<typeof import('../period-status')>('../period-status')
    const periods = await vi.importActual<typeof import('../period-service')>('../period-service')
    vi.mocked(resolvePeriodLockForDate).mockImplementation(status.resolvePeriodLockForDate)
    vi.mocked(resolvePreviousFiscalPeriod).mockImplementation(periods.resolvePreviousFiscalPeriod)
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [],
      isBalanced: true,
      totalDebit: 10000,
      totalCredit: 10000,
    } as never)
    vi.mocked(findNextPeriod).mockResolvedValue(null as never)
  })
  afterEach(() => {
    vi.mocked(resolvePeriodLockForDate).mockResolvedValue(NO_LOCK)
    vi.mocked(resolvePreviousFiscalPeriod).mockResolvedValue(null)
  })

  /**
   * Books that pass every other gate for 2024 (fp-1), with an earlier year in
   * the given state (null: no earlier year) and this company lock date.
   */
  const readiness = (earlier: Row | null, lockedThrough: string | null = null) => {
    const tables = fxBaseTables()
    if (earlier) {
      tables.fiscal_periods = [
        {
          ...(makeFiscalPeriod({
            id: 'fp-0',
            company_id: 'company-1',
            period_start: PREVIOUS_START,
            period_end: PREVIOUS_END,
          }) as unknown as Row),
          ...earlier,
        },
        ...tables.fiscal_periods!,
      ]
    }
    tables.company_settings = [{ company_id: 'company-1', bookkeeping_locked_through: lockedThrough }]
    return validateYearEndReadiness(makeFilteringClient(tables) as never, 'company-1', 'user-1', 'fp-1')
  }
  type Readiness = Awaited<ReturnType<typeof validateYearEndReadiness>>
  const openYearWarning = (result: Readiness) =>
    result.warnings.find((w) => w.includes('Föregående räkenskapsår') && w.includes('varken stängt eller låst'))
  const checkFailedWarning = (result: Readiness) =>
    result.warnings.find((w) => w.includes('föregående räkenskapsår') && w.includes('kunde inte genomföras'))

  it('warns, without blocking, when the year before is open', async () => {
    const result = await readiness({})

    const warning = openYearWarning(result)
    expect(warning).toContain(`${PREVIOUS_START} till ${PREVIOUS_END}`)
    expect(warning).toContain('ändrar det här årets ingående balanser efter bokslutet')
    expect(warning).toContain('Stäng eller lås det året först, eller klarmarkera det')
    expect(checkFailedWarning(result)).toBeUndefined()
    expect(result.blockers).toEqual([])
    expect(result.ready).toBe(true)
    // For the prior-result row, which points there instead of preparing the omföring.
    expect(result.openPreviousYear).toMatchObject({ id: 'fp-0', period_start: PREVIOUS_START, period_end: PREVIOUS_END })
  })

  it('does not warn when the year before is closed', async () => {
    const result = await readiness({ is_closed: true, closed_at: LOCKED_AT, locked_at: LOCKED_AT })
    expect(openYearWarning(result)).toBeUndefined()
    expect(result.openPreviousYear).toBeNull()
    expect(checkFailedWarning(result)).toBeUndefined()
    expect(result.ready).toBe(true)
  })

  it('does not warn when the year before was marked closed in an earlier system', async () => {
    const result = await readiness({
      is_closed: true,
      closed_externally: true,
      closed_at: LOCKED_AT,
      locked_at: LOCKED_AT,
    })
    expect(openYearWarning(result)).toBeUndefined()
  })

  it('does not warn when the year before is locked', async () => {
    const result = await readiness({ locked_at: LOCKED_AT })
    expect(openYearWarning(result)).toBeUndefined()
    expect(checkFailedWarning(result)).toBeUndefined()
  })

  it('does not warn when the company lock date covers the last day of the year before', async () => {
    const result = await readiness({}, PREVIOUS_END)
    expect(openYearWarning(result)).toBeUndefined()
    expect(checkFailedWarning(result)).toBeUndefined()
    expect(result.ready).toBe(true)
  })

  it('still warns when the company lock date stops the day before that last day', async () => {
    const result = await readiness({}, '2023-12-30')
    expect(openYearWarning(result)).toBeDefined()
  })

  it('does not warn for a first year', async () => {
    const result = await readiness(null)
    expect(openYearWarning(result)).toBeUndefined()
    expect(checkFailedWarning(result)).toBeUndefined()
  })

  it('does not warn about an open earlier year across a gap: it is not the year before', async () => {
    const result = await readiness({ period_start: '2022-01-01', period_end: '2022-12-31' })
    expect(openYearWarning(result)).toBeUndefined()
    expect(checkFailedWarning(result)).toBeUndefined()
  })

  it('says the check could not be made, without blocking, when the year before cannot be read', async () => {
    vi.mocked(resolvePreviousFiscalPeriod).mockRejectedValueOnce(
      new Error('Failed to read the previous fiscal year: simulated'),
    )

    const result = await readiness({})

    expect(checkFailedWarning(result)).toContain('kontrollera det manuellt innan bokslut')
    expect(openYearWarning(result)).toBeUndefined()
    expect(result.blockers).toEqual([])
    expect(result.ready).toBe(true)
  })

  it('says the same when the verdict for its last day cannot be read', async () => {
    // The verdict fails closed (reported as locked): that must not read as
    // "the year before is locked".
    vi.mocked(resolvePeriodLockForDate).mockImplementation(async (_supabase, _companyId, date) =>
      date === PREVIOUS_END
        ? { status: { period_id: null, status: 'locked' as const, lock_date: null, lookup_failed: true }, layer: null }
        : NO_LOCK,
    )

    const result = await readiness({})

    expect(checkFailedWarning(result)).toBeDefined()
    expect(openYearWarning(result)).toBeUndefined()
    expect(result.blockers).toEqual([])
    expect(result.ready).toBe(true)
  })
})

describe('previewYearEndClosing', () => {
  it('calculates net result from class 3-8 accounts', async () => {
    results = [
      // 0: fetch company_settings (.single)
      { data: { entity_type: 'aktiebolag' }, error: null },
      // 1: fetch fiscal period for closing date (.single)
      { data: { period_end: '2024-12-31' }, error: null },
    ]

    // Deliberately different from the trial-balance-derived result: netResult
    // must NOT come from the income statement anymore (issue #766).
    vi.mocked(generateIncomeStatement).mockResolvedValue({
      net_result: 999,
    } as never)

    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 500000 },
        { account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 200000, closing_credit: 0 },
        { account_number: '6570', account_name: 'Bankavgifter', account_class: 6, closing_debit: 150000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 350000,
      totalCredit: 500000,
    } as never)

    const supabase = makeClient()
    const preview = await previewYearEndClosing(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.netResult).toBe(150000)
    expect(generateIncomeStatement).not.toHaveBeenCalled()
    expect(preview.closingAccount).toBe('2099')
    expect(preview.closingAccountName).toBe('Årets resultat')
    expect(preview.resultAccountSummary).toHaveLength(3)

    // Profit: one resultatavslut, Dr 8999 / Cr 2099 for netResult. The result
    // accounts themselves are not closed, so the huvudbok keeps their
    // balances and agrees with the resultaträkning.
    expect(preview.closingLines).toEqual([
      { account_number: '8999', debit_amount: 150000, credit_amount: 0, line_description: 'Årets resultat' },
      { account_number: '2099', debit_amount: 0, credit_amount: 150000, line_description: 'Årets resultat → Årets resultat' },
    ])
    expect(preview.closingLines.some((l) => ['3001', '5010', '6570'].includes(l.account_number))).toBe(false)
  })

  it('books a loss as Cr 8999 / Dr the closing account', async () => {
    results = [
      { data: { entity_type: 'enskild_firma' }, error: null },
      { data: { period_end: '2024-12-31' }, error: null },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 40000.1 },
        { account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 52000.35, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 52000.35,
      totalCredit: 40000.1,
    } as never)

    const preview = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.netResult).toBe(-12000.25)
    expect(preview.closingAccount).toBe('2010')
    expect(preview.closingLines).toEqual([
      { account_number: '8999', debit_amount: 0, credit_amount: 12000.25, line_description: 'Årets resultat' },
      expect.objectContaining({ account_number: '2010', debit_amount: 12000.25, credit_amount: 0 }),
    ])
  })

  it('keeps a revaluation whose closing rate is not out yet, so the year is not taken for an empty one', async () => {
    results = [
      { data: { entity_type: 'aktiebolag' }, error: null },
      { data: { period_end: '2024-12-31' }, error: null },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [], isBalanced: true, totalDebit: 0, totalCredit: 0 } as never)
    const missingClosingRates = [{ currency: 'EUR', date: '2024-12-31' }]
    vi.mocked(previewCurrencyRevaluation).mockResolvedValueOnce({ items: [], netEffect: 0, missingClosingRates } as never)

    const preview = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.closingLines).toEqual([])
    expect(preview.currencyRevaluation).toMatchObject({ items: [], missingClosingRates })
  })

  it('books nothing when the result was already moved to equity by hand through 8999', async () => {
    results = [
      { data: { entity_type: 'aktiebolag' }, error: null },
      { data: { period_end: '2024-12-31' }, error: null },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 500000 },
        { account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 350000, closing_credit: 0 },
        { account_number: '8999', account_name: 'Årets resultat', account_class: 8, closing_debit: 150000, closing_credit: 0 },
        { account_number: '2099', account_name: 'Årets resultat', account_class: 2, closing_debit: 0, closing_credit: 150000 },
      ],
      isBalanced: true,
      totalDebit: 500000,
      totalCredit: 650000,
    } as never)

    const preview = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.netResult).toBe(0)
    expect(preview.closingLines).toEqual([])
    expect(preview.resultAccountSummary).toHaveLength(3)
  })

  it('includes year_end-tagged depreciation in netResult and matches the 2099 line (issue #766)', async () => {
    results = [
      // 0: fetch company_settings (.single)
      { data: { entity_type: 'aktiebolag' }, error: null },
      // 1: fetch fiscal period for closing date (.single)
      { data: { period_end: '2024-12-31' }, error: null },
    ]

    // Old behavior took netResult from the income statement, which excludes
    // source_type='year_end' entries: it would have reported the
    // pre-depreciation loss of 10 000. The mock returns that stale value to
    // prove the service no longer uses it.
    vi.mocked(generateIncomeStatement).mockResolvedValue({
      net_result: -10000,
    } as never)

    // Trial balance WITHOUT excludeYearEndClosing sees the bokslut-flow
    // depreciation verifikat (78xx, source_type='year_end').
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 90000 },
        { account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 100000, closing_credit: 0 },
        { account_number: '7832', account_name: 'Avskrivningar inventarier', account_class: 7, closing_debit: 2000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 102000,
      totalCredit: 90000,
    } as never)

    const supabase = makeClient()
    const preview = await previewYearEndClosing(supabase as never, 'company-1', 'user-1', 'fp-1')

    // Loss including depreciation: 90 000 - 100 000 - 2 000 = -12 000,
    // not the pre-depreciation -10 000.
    expect(preview.netResult).toBe(-12000)

    // The summary figure equals the signed amount on the 2099 balancing line:
    // a loss is a debit to 2099.
    const closingLine2099 = preview.closingLines.find((l) => l.account_number === '2099')
    expect(closingLine2099).toBeDefined()
    expect(closingLine2099?.debit_amount).toBe(12000)
    expect(closingLine2099?.credit_amount).toBe(0)
    expect(preview.netResult).toBe(-(closingLine2099?.debit_amount ?? NaN))
  })

  it('uses 2010 for EF entity type', async () => {
    results = [
      { data: { entity_type: 'enskild_firma' }, error: null },
      // fetch fiscal period for closing date (.single)
      { data: { period_end: '2024-12-31' }, error: null },
    ]

    vi.mocked(generateIncomeStatement).mockResolvedValue({ net_result: 50000 } as never)
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Intäkter', account_class: 3, closing_debit: 0, closing_credit: 100000 },
        { account_number: '5010', account_name: 'Kostnader', account_class: 5, closing_debit: 50000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 50000,
      totalCredit: 100000,
    } as never)

    const supabase = makeClient()
    const preview = await previewYearEndClosing(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.closingAccount).toBe('2010')
    expect(preview.closingAccountName).toBe('Eget kapital')
  })

  it('flags bolagsskattMissing for AB profit year without any 89xx tax account', async () => {
    results = [
      { data: { entity_type: 'aktiebolag' }, error: null },
      { data: { period_end: '2024-12-31' }, error: null },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 500000 },
        { account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 200000, closing_credit: 0 },
        { account_number: '8811', account_name: 'Avsättning till periodiseringsfond', account_class: 8, closing_debit: 75000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 275000,
      totalCredit: 500000,
    } as never)

    const supabase = makeClient()
    const preview = await previewYearEndClosing(supabase as never, 'company-1', 'user-1', 'fp-1')

    // 8811 is a disposition, not a tax account: the warning must still fire.
    expect(preview.netResult).toBe(225000)
    expect(preview.bolagsskattMissing).toBe(true)
  })

  it('does not flag bolagsskattMissing when 8910 is booked', async () => {
    results = [
      { data: { entity_type: 'aktiebolag' }, error: null },
      { data: { period_end: '2024-12-31' }, error: null },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 500000 },
        { account_number: '8910', account_name: 'Skatt på årets resultat', account_class: 8, closing_debit: 103000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 103000,
      totalCredit: 500000,
    } as never)

    const supabase = makeClient()
    const preview = await previewYearEndClosing(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.bolagsskattMissing).toBe(false)
  })

  it('flags bolagsskattMissing when only an earlier year\'s tax is booked (8920)', async () => {
    results = [
      { data: { entity_type: 'aktiebolag' }, error: null },
      { data: { period_end: '2024-12-31' }, error: null },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 500000 },
        { account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 100000, closing_credit: 0 },
        { account_number: '8920', account_name: 'Skatt på grund av ändrad beskattning', account_class: 8, closing_debit: 5000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 105000,
      totalCredit: 500000,
    } as never)

    const supabase = makeClient()
    const preview = await previewYearEndClosing(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.netResult).toBe(395000)
    expect(preview.bolagsskattMissing).toBe(true)
  })

  it.each(['8900', '8911'])('does not flag bolagsskattMissing when the year\'s tax is booked on %s', async (account) => {
    results = [
      { data: { entity_type: 'aktiebolag' }, error: null },
      { data: { period_end: '2024-12-31' }, error: null },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 500000 },
        { account_number: account, account_name: 'Skatt', account_class: 8, closing_debit: 103000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 103000,
      totalCredit: 500000,
    } as never)

    const supabase = makeClient()
    const preview = await previewYearEndClosing(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.bolagsskattMissing).toBe(false)
  })

  it('does not flag bolagsskattMissing for a loss year or for EF', async () => {
    // Loss year, AB
    results = [
      { data: { entity_type: 'aktiebolag' }, error: null },
      { data: { period_end: '2024-12-31' }, error: null },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 100000 },
        { account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 150000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 150000,
      totalCredit: 100000,
    } as never)

    const supabase = makeClient()
    const lossPreview = await previewYearEndClosing(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(lossPreview.netResult).toBe(-50000)
    expect(lossPreview.bolagsskattMissing).toBe(false)

    // Profit year, EF (tax is never booked for enskild firma)
    resultIdx = 0
    results = [
      { data: { entity_type: 'enskild_firma' }, error: null },
      { data: { period_end: '2024-12-31' }, error: null },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3001', account_name: 'Intäkter', account_class: 3, closing_debit: 0, closing_credit: 100000 },
      ],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 100000,
    } as never)

    const efPreview = await previewYearEndClosing(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(efPreview.netResult).toBe(100000)
    expect(efPreview.bolagsskattMissing).toBe(false)
  })
})

// Feedback seq 707985: run_year_end booked an omföring in the next period that
// no preview had shown. previewYearEndClosing now discloses it, estimated by
// the close's own rule from the ingående balans the close will write.
describe('previewYearEndClosing: the omföring it discloses', () => {
  const settings = (entityType: string) => ({ data: { entity_type: entityType }, error: null })
  const PERIOD_END = { data: { period_end: '2024-12-31' }, error: null }
  const profitRows = (amount: number) => ({
    rows: [
      { account_number: '3001', account_name: 'Intäkter', account_class: 3, closing_debit: 0, closing_credit: amount },
    ],
    isBalanced: true,
    totalDebit: 0,
    totalCredit: amount,
  })

  it('discloses Dr 2099 / Cr 2098 of this year\'s result for an aktiebolag', async () => {
    results = [settings('aktiebolag'), PERIOD_END]
    vi.mocked(generateTrialBalance).mockResolvedValue(profitRows(150000) as never)

    const preview = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.resultAppropriation).toEqual({
      from_account: '2099',
      to_account: '2098',
      amount: 150000,
      direction: 'profit',
      entry_date: '2025-01-01',
      skipped_reason: null,
      disposed_by: [],
      mismatch: null,
    })
  })

  it('discloses 2069 -> 2068 for an ideell förening', async () => {
    results = [settings('ideell_forening'), PERIOD_END]
    vi.mocked(generateTrialBalance).mockResolvedValue(profitRows(25000) as never)

    const preview = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.closingAccount).toBe('2069')
    expect(preview.resultAppropriation).toMatchObject({
      from_account: '2069',
      to_account: '2068',
      amount: 25000,
      skipped_reason: null,
    })
  })

  it('counts a result already closed by hand and the balansdagen revaluation', async () => {
    // Imported books: the old system closed 20 000 of the year onto 2099
    // through 8999; the close adds the remaining 10 000 and step 2's FX gain.
    results = [settings('aktiebolag'), PERIOD_END]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '2099', account_name: 'Årets resultat', account_class: 2, closing_debit: 0, closing_credit: 20000 },
        { account_number: '3001', account_name: 'Intäkter', account_class: 3, closing_debit: 0, closing_credit: 100000 },
        { account_number: '5010', account_name: 'Lokalhyra', account_class: 5, closing_debit: 70000, closing_credit: 0 },
        { account_number: '8999', account_name: 'Årets resultat', account_class: 8, closing_debit: 20000, closing_credit: 0 },
      ],
      isBalanced: true,
      totalDebit: 90000,
      totalCredit: 120000,
    } as never)
    vi.mocked(previewCurrencyRevaluation).mockResolvedValueOnce({
      items: [{ id: 'inv-1' }],
      lines: [],
      closingRates: {},
      totalGain: 1500,
      totalLoss: 0,
      netEffect: 1500,
    } as never)

    const preview = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.netResult).toBe(10000)
    expect(preview.resultAppropriation?.amount).toBe(31500)
  })

  it('discloses the skip when the next period already disposes the result (feedback seq 707985)', async () => {
    vi.mocked(findNextPeriod).mockResolvedValueOnce(
      makeFiscalPeriod({ id: 'fp-2', period_start: '2025-01-01', period_end: '2025-12-31' }) as never,
    )
    results = [
      settings('ideell_forening'),
      PERIOD_END,
      { data: null, error: null }, // no live omföring in the next period
      // The migrated disposition in the next period (entries, then lines).
      { data: [{ id: 'a1172', source_type: 'manual', voucher_series: 'A', voucher_number: 1172 }], error: null },
      {
        data: [
          { id: 'l1', journal_entry_id: 'a1172', account_number: '2067', debit_amount: 0, credit_amount: 35059.47 },
          { id: 'l2', journal_entry_id: 'a1172', account_number: '2069', debit_amount: 35059.47, credit_amount: 0 },
        ],
        error: null,
      },
    ]
    vi.mocked(generateTrialBalance).mockResolvedValue(profitRows(35059.47) as never)

    const preview = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1')

    expect(preview.resultAppropriation).toEqual({
      from_account: '2069',
      to_account: '2068',
      amount: 0,
      direction: 'profit',
      entry_date: '2025-01-01',
      skipped_reason: 'already_disposed',
      disposed_by: ['A1172'],
      mismatch: null,
    })
  })

  it('is null for an enskild firma and when the caller (the close itself) opts out', async () => {
    results = [settings('enskild_firma'), PERIOD_END]
    vi.mocked(generateTrialBalance).mockResolvedValue(profitRows(50000) as never)
    const ef = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1')
    expect(ef.resultAppropriation).toBeNull()

    resultIdx = 0
    results = [settings('aktiebolag'), PERIOD_END]
    const inClose = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1', {
      resultAppropriation: false,
    })
    expect(inClose.resultAppropriation).toBeNull()
    expect(findNextPeriod).not.toHaveBeenCalled()
  })
})

describe('previewYearEndClosing: a failed read of the year', () => {
  const TIMEOUT = { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }

  it('throws instead of disclosing no revaluation and no omföring', async () => {
    results = [{ data: { entity_type: 'aktiebolag' }, error: null }, TIMEOUT]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [{ account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 50000 }],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 50000,
    } as never)

    await expect(previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1')).rejects.toMatchObject({
      code: '57014',
    })
  })

  it('goes on inside the close itself, which reads neither figure and has already posted its revaluation', async () => {
    results = [{ data: { entity_type: 'aktiebolag' }, error: null }, TIMEOUT]
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [{ account_number: '3001', account_name: 'Tjänsteintäkter', account_class: 3, closing_debit: 0, closing_credit: 50000 }],
      isBalanced: true,
      totalDebit: 0,
      totalCredit: 50000,
    } as never)

    const preview = await previewYearEndClosing(makeClient() as never, 'company-1', 'user-1', 'fp-1', {
      resultAppropriation: false,
    })
    expect(preview.closingLines).toHaveLength(2)
  })
})

describe('kontantmetodCutoffBlockers (year-end readiness texts, #3440)', () => {
  const EMPTY: CutoffCollection = {
    receivables: [], payables: [], unknownVatTreatment: [], strayVatOnZeroRate: [],
    undatedSettlements: [], rowlessSupplierInvoices: [], uncarriable: [], overpaid: [], carries: [], rotPartialManual: [], rotPartialManualInvoices: [], paidBeforePosting: [],
    paidBeforePostingManual: [], legacyCovered: [],
  }
  const plan = { side: 'customer', invoiceId: 'inv-1' } as KontantmetodCarryPlan
  const assessment = (
    over: Partial<Pick<KontantmetodCutoffAssessment, 'mode' | 'complete' | 'plans'>> & { collection?: Partial<CutoffCollection> } = {},
  ) => ({
    mode: 'per_invoice' as const,
    complete: false,
    plans: [] as KontantmetodCarryPlan[],
    ...over,
    collection: { ...EMPTY, ...over.collection },
  })
  const open = { hasNextPeriod: false }

  it('has nothing to say about a complete cut-off', () => {
    expect(kontantmetodCutoffBlockers(assessment({ complete: true }), open)).toEqual([])
  })

  it('asks to post the carries, with no vändning and no next-period requirement', () => {
    const [blocker, ...rest] = kontantmetodCutoffBlockers(assessment({ plans: [plan, plan] }), open)
    expect(rest).toEqual([])
    expect(blocker).toEqual({
      code: 'KONTANTMETOD_CUTOFF_REQUIRED',
      message: expect.stringMatching(/^2 fakturor var obetalda vid periodens slut och ska årsomföras: .*BFL 5 kap 2 §.*Förhandsgranska och bokför avgränsningen innan bokslut\.$/),
    })
    expect(blocker!.message).not.toMatch(/vändning|nästa räkenskapsår/)
  })

  it('names the payments it will correct, and every list a person must handle', () => {
    const blockers = kontantmetodCutoffBlockers(assessment({
      collection: {
        paidBeforePosting: [{
          side: 'customer', invoiceId: 'inv-2', reference: 'F-2', entryId: 'je-cash', entryDate: '2027-01-14',
          paymentRowId: 'p', paymentAmount: 1250, carryEntryId: 'je-carry',
        }],
        paidBeforePostingManual: [{
          side: 'supplier', invoiceId: 'si-9', reference: 'L-9', entryId: 'je-batch', entryDate: '2027-01-10',
          paymentRowId: 'sp', reason: 'shared_verifikat',
        }],
        rotPartialManual: ['F-ROT'],
        legacyCovered: [{ side: 'customer', invoiceId: 'inv-old', reference: 'F-OLD', legacyPeriodEnd: '2025-12-31' }],
      },
    }), open)
    expect(blockers.map((b) => b.code)).toEqual(Array(4).fill('KONTANTMETOD_CUTOFF_REQUIRED'))
    expect(blockers[0]!.message).toMatch(/^1 fakturor .*betalats efter det .*F-2.*storno och rättelse.*Kör avgränsningen igen\.$/)
    expect(blockers[1]!.message).toBe(`${getErrorEntry('KONTANTMETOD_CUTOFF_PAID_BEFORE_POSTING_MANUAL')!.message_sv} Fakturor: L-9.`)
    expect(blockers[2]!.message).toBe(`${getErrorEntry('KONTANTMETOD_CUTOFF_ROT_PARTIAL_MANUAL')!.message_sv} Fakturor: F-ROT.`)
    expect(blockers[3]!.message).toBe(`${getErrorEntry('KONTANTMETOD_LEGACY_COVERED')!.message_sv} Fakturor: F-OLD.`)
  })

  // crm#1712: a header-only supplier invoice (a provider migration's) is
  // named with what clears it, beside the carries that can be posted.
  it('names a supplier invoice with no rows and what clears it', () => {
    const blockers = kontantmetodCutoffBlockers(assessment({
      plans: [plan], collection: { rowlessSupplierInvoices: ['ankomstnr 12'] },
    }), open)
    expect(blockers).toHaveLength(2)
    expect(blockers[1]).toEqual({
      code: 'KONTANTMETOD_CUTOFF_REQUIRED',
      message: expect.stringMatching(/^1 leverantörsfaktura som var obetald vid periodens slut saknar fakturarader.*ankomstnr 12\. Lägg till raderna.*befintliga verifikation/),
    })
    const many = kontantmetodCutoffBlockers(assessment({
      collection: { rowlessSupplierInvoices: Array.from({ length: 12 }, (_, i) => `ankomstnr ${i + 1}`) },
    }), open)
    expect(many[0]!.message).toMatch(/^12 leverantörsfakturor .*ankomstnr 10 och 2 till\./)
  })

  it('names every invoice whose carry cannot be built, with why, beside the carries that can be posted', () => {
    const refused = (reference: string, reason: string) =>
      ({ side: 'supplier' as const, invoiceId: `id-${reference}`, reference, reason })
    const blockers = kontantmetodCutoffBlockers(assessment({
      plans: [plan],
      collection: { uncarriable: [refused('L-7', 'växelkurs till kronor saknas'), refused('L-8', 'raderna stämmer inte')] },
    }), open)
    expect(blockers).toHaveLength(2)
    expect(blockers[1]).toEqual({
      code: 'KONTANTMETOD_CUTOFF_REQUIRED',
      message: expect.stringMatching(
        /^2 fakturor som var obetalda vid periodens slut kan inte årsomföras: L-7 \(växelkurs till kronor saknas\), L-8 \(raderna stämmer inte\)\. Rätta fakturorna och kör avgränsningen igen\./,
      ),
    })
    const many = kontantmetodCutoffBlockers(assessment({
      collection: { uncarriable: Array.from({ length: 12 }, (_, i) => refused(`L-${i + 1}`, 'x')) },
    }), open)
    expect(many[0]!.message).toMatch(/L-10 \(x\) och 2 till\./)
  })

  it('names at most ten invoices', () => {
    const refs = Array.from({ length: 12 }, (_, i) => `F-${i + 1}`)
    const [blocker] = kontantmetodCutoffBlockers(assessment({ collection: { rotPartialManual: refs } }), open)
    expect(blocker!.message).toMatch(/F-10 och 2 till\.$/)
  })

  it('says only what to fix when an invoice has an unusable moms setting', () => {
    const blockers = kontantmetodCutoffBlockers(assessment({
      plans: [plan], collection: { unknownVatTreatment: ['F-9'], rotPartialManual: ['F-ROT'] },
    }), open)
    expect(blockers).toEqual([{
      code: 'KONTANTMETOD_CUTOFF_REQUIRED',
      message: expect.stringMatching(/^1 fakturor kan inte tas med .*momsinställning/),
    }])
  })

  it('keeps the legacy messages for a legacy period', () => {
    const [noNext] = kontantmetodCutoffBlockers(assessment({ mode: 'legacy' }), open)
    expect(noNext!.message).toMatch(/äldre kontantmetodavgränsning med vändning.*nästa räkenskapsår/)
    const [stale] = kontantmetodCutoffBlockers(assessment({ mode: 'legacy' }), { ...open, hasNextPeriod: true })
    expect(stale!.message).toMatch(/^En tidigare kontantmetodavgränsning stämmer inte längre med reskontran/)
  })
})
