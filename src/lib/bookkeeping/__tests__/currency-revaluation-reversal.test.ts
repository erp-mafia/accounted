/**
 * accounted#58: each krona of exchange difference reaches 3960/7960 once.
 *
 * The revaluation is measured from the original booking rate, and so is every
 * payment that clears 1510. The balansdag revaluation is therefore turned back
 * on the next year's first day (syncCurrencyRevaluationReversals). These tests
 * run the real revaluation and the real återföring against an in-memory
 * ledger: the engine is replaced by a store that records what would be posted,
 * so the sums below are sums over every verifikat of both years.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CreateJournalEntryInput, Currency } from '@/types'

type Row = Record<string, unknown>

interface Line {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description?: string | null
}

interface Entry extends Row {
  id: string
  company_id: string
  fiscal_period_id: string
  entry_date: string
  source_type: string
  source_id: string | null
  status: 'posted' | 'reversed'
  reverses_id?: string | null
  lines: Line[]
}

const store: { tables: Record<string, Row[]>; seq: number } = { tables: {}, seq: 0 }
const entries = () => store.tables.journal_entries as Entry[]

vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: vi.fn(
    async (_sb: unknown, companyId: string, _userId: string, input: CreateJournalEntryInput) => {
      const entry: Entry = {
        id: `je-${++store.seq}`,
        company_id: companyId,
        fiscal_period_id: input.fiscal_period_id,
        entry_date: input.entry_date,
        description: input.description,
        source_type: input.source_type,
        source_id: input.source_id ?? null,
        status: 'posted',
        lines: input.lines.map((l) => ({ ...l })),
      }
      entries().push(entry)
      return entry
    },
  ),
  reverseEntry: vi.fn(async (_sb: unknown, companyId: string, _userId: string, entryId: string, reversalDate?: string) => {
    const original = entries().find((e) => e.id === entryId)!
    original.status = 'reversed'
    const storno: Entry = {
      id: `je-${++store.seq}`,
      company_id: companyId,
      fiscal_period_id: original.fiscal_period_id,
      entry_date: reversalDate ?? original.entry_date,
      source_type: 'storno',
      source_id: original.source_id,
      reverses_id: original.id,
      status: 'posted',
      lines: original.lines.map((l) => ({ ...l, debit_amount: l.credit_amount, credit_amount: l.debit_amount })),
    }
    entries().push(storno)
    return storno
  }),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

vi.mock('@/lib/currency/riksbanken', () => ({ fetchExchangeRate: vi.fn() }))

const { fetchExchangeRate } = await import('@/lib/currency/riksbanken')
const { createJournalEntry, reverseEntry } = await import('@/lib/bookkeeping/engine')
const {
  executeCurrencyRevaluation,
  bookedRevaluationRefusal,
  monthEndHalvesLeftStanding,
  monthEndRevaluationStands,
  pendingBalansdagRevaluation,
  readYearRevaluations,
  revaluationReversalLines,
  revaluationsTurnedBackInYear,
  stornoMonthEndHalvesLeftStanding,
  syncCurrencyRevaluationReversals,
} = await import('../currency-revaluation')
const {
  CannotReverseNonPostedError,
  CurrencyRevaluationAlreadyExistsError,
  EntryAlreadyReversedError,
  MonthlyRevaluationHalfStandsError,
} = await import('@/lib/bookkeeping/errors')

/**
 * The PostgREST surface the revaluation and the återföring read, evaluated
 * against the in-memory tables: filters, a head count, paging and the
 * thenable terminal. journal_entries rows carry their lines inline. With
 * `cap`, a request answers at most that many rows, as PostgREST's max-rows
 * does; `inColumns` collects the columns of every in() filter sent.
 */
function fakeSupabase(options: { cap?: number; inColumns?: string[] } = {}) {
  return {
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = []
      let countOnly = false
      let page: [number, number] | null = null
      const matching = () => (store.tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      const resolve = () => {
        const all = matching()
        if (countOnly) return { data: null, count: all.length, error: null }
        const [from, to] = page ?? [0, all.length - 1]
        const last = options.cap === undefined ? to : Math.min(to, from + options.cap - 1)
        return { data: all.slice(from, last + 1), error: null }
      }
      const builder: Record<string, unknown> = {
        select: (_cols?: string, opts?: { head?: boolean }) => {
          if (opts?.head) countOnly = true
          return builder
        },
        eq: (col: string, val: unknown) => (filters.push((r) => r[col] === val), builder),
        neq: (col: string, val: unknown) => (filters.push((r) => r[col] !== val), builder),
        in: (col: string, vals: unknown[]) => (options.inColumns?.push(col), filters.push((r) => vals.includes(r[col])), builder),
        is: (col: string, val: unknown) => (filters.push((r) => (r[col] ?? null) === val), builder),
        not: (col: string, op: string, val: unknown) => {
          if (op !== 'is') throw new Error(`fakeSupabase: not.${op} is not modelled`)
          return (filters.push((r) => (r[col] ?? null) !== val), builder)
        },
        lte: (col: string, val: string) => (filters.push((r) => r[col] != null && String(r[col]) <= val), builder),
        like: (col: string, val: string) => (filters.push((r) => String(r[col] ?? '').startsWith(val.replace(/%$/, ''))), builder),
        order: () => builder,
        limit: (n: number) => ((page = [0, n - 1]), builder),
        range: (from: number, to: number) => ((page = [from, to]), builder),
        maybeSingle: async () => ({ data: matching()[0] ?? null, error: null }),
        then: (done: (v: unknown) => void, fail?: (e: unknown) => void) => Promise.resolve(resolve()).then(done, fail),
      }
      return builder
    },
  }
}

const COMPANY = 'company-1'
const USER = 'user-1'
const FY_2025 = { id: 'fy-2025', period_start: '2025-01-01' }
const FY_2026 = { id: 'fy-2026', period_start: '2026-01-01' }
const FY_2027 = { id: 'fy-2027', period_start: '2027-01-01' }

const AMOUNT_EUR = 1000
const ORIGINAL_RATE = 11.0
const RATES: Record<string, number> = { '2025-12-31': 11.5, '2026-12-31': 11.8 }

const sek = (x: number) => Math.round(x * 100) / 100

function seed() {
  store.seq = 0
  store.tables = {
    company_settings: [{ company_id: COMPANY, accounting_method: 'accrual', defer_invoice_booking: false }],
    invoices: [
      {
        id: 'inv-1',
        company_id: COMPANY,
        document_type: 'invoice',
        invoice_number: 'F-1',
        invoice_date: '2025-11-15',
        currency: 'EUR',
        exchange_rate: ORIGINAL_RATE,
        total: AMOUNT_EUR,
        paid_amount: 0,
        paid_at: null,
        status: 'sent',
        journal_entry_id: 'je-invoice',
      },
    ],
    supplier_invoices: [],
    invoice_payments: [],
    supplier_invoice_payments: [],
    // Each year's balansdag: a half standing alone is stornoed off its own date only there.
    fiscal_periods: [FY_2025, FY_2026, FY_2027].map((fy) => ({
      ...fy,
      company_id: COMPANY,
      period_end: `${fy.period_start.slice(0, 4)}-12-31`,
    })),
    // The invoice as issue booked it: 1510 at the original rate.
    journal_entries: [
      {
        id: 'je-invoice',
        company_id: COMPANY,
        fiscal_period_id: FY_2025.id,
        entry_date: '2025-11-15',
        source_type: 'invoice_created',
        source_id: 'inv-1',
        status: 'posted',
        lines: [
          { account_number: '1510', debit_amount: sek(AMOUNT_EUR * ORIGINAL_RATE), credit_amount: 0 },
          { account_number: '3308', debit_amount: 0, credit_amount: sek(AMOUNT_EUR * ORIGINAL_RATE) },
        ],
      } satisfies Entry,
    ],
  }
}

/** Debit less credit on `account` over the posted ledger, optionally one year only. */
function balance(account: string, fiscalPeriodId?: string): number {
  let net = 0
  for (const e of entries()) {
    if (fiscalPeriodId && e.fiscal_period_id !== fiscalPeriodId) continue
    for (const l of e.lines) if (l.account_number === account) net += l.debit_amount - l.credit_amount
  }
  return sek(net)
}

/** The exchange result booked (3960 credit less 7960 debit), optionally one year only. */
function fxResult(fiscalPeriodId?: string): number {
  return sek(-balance('3960', fiscalPeriodId) - balance('7960', fiscalPeriodId))
}

const nextOf = (period: { id: string; period_start: string }) => vi.fn(async () => period)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('POSTING_EVENTS', '')
  // Both balansdagar lie in the past: the as-of reconstruction is the path taken.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-03-01T12:00:00Z'))
  vi.mocked(fetchExchangeRate).mockImplementation(async (currency, date) => {
    const iso = (date as Date).toISOString().slice(0, 10)
    const rate = RATES[iso]
    return rate === undefined ? null : { currency: currency as Currency, rate, date: iso }
  })
  seed()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('two balansdagar on one open receivable (accounted#58)', () => {
  it('books (closing rate 2 - original rate) x amount once, and each year only its own part', async () => {
    const sb = fakeSupabase() as never

    // Year 1: the close values the receivable at 11.5 and turns it back on 1 January.
    await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)
    const first = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))
    expect(first.posted).toHaveLength(1)
    expect(first.posted[0]).toMatchObject({
      fiscal_period_id: FY_2026.id,
      entry_date: '2026-01-01',
      source_type: 'currency_revaluation',
    })

    // Year 2: still open, valued at 11.8. Not refused as a second revaluation
    // of the year: the återföring that sits in it is not one.
    const second = await executeCurrencyRevaluation(sb, COMPANY, '2026-12-31', FY_2026.id, USER)
    expect(second).not.toBeNull()
    // Measured from the original rate again, which the återföring made right.
    expect(second!.preview.items[0]).toMatchObject({ original_rate: ORIGINAL_RATE, closing_rate: 11.8, difference_sek: 800 })

    const once = sek((RATES['2026-12-31'] - ORIGINAL_RATE) * AMOUNT_EUR)
    expect(fxResult()).toBe(once)
    // Each year books the difference that arose in it: 500 and then 300.
    expect(fxResult(FY_2025.id)).toBe(sek((RATES['2025-12-31'] - ORIGINAL_RATE) * AMOUNT_EUR))
    expect(fxResult(FY_2026.id)).toBe(sek((RATES['2026-12-31'] - RATES['2025-12-31']) * AMOUNT_EUR))
    // The receivable stands at the second closing rate, not above it.
    expect(balance('1510')).toBe(sek(AMOUNT_EUR * RATES['2026-12-31']))

    // Year 2's close turns back year 2's revaluation only: the återföring of
    // year 1 that sits in year 2 is never turned back again.
    const third = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2026.id, nextOf(FY_2027))
    expect(third.posted).toHaveLength(1)
    expect(third.posted[0]).toMatchObject({ fiscal_period_id: FY_2027.id, source_id: second!.entry.id })
    expect(fxResult(FY_2027.id)).toBe(-800)
  })

  it('a payment after the balansdag realises the whole difference once, from the original rate', async () => {
    const sb = fakeSupabase() as never
    await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)
    await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))

    // What the payment doors book: 1510 cleared at the original rate, the
    // realised difference against it on 3960.
    const paidRate = 11.6
    entries().push({
      id: 'je-payment',
      company_id: COMPANY,
      fiscal_period_id: FY_2026.id,
      entry_date: '2026-03-10',
      source_type: 'invoice_paid',
      source_id: 'inv-1',
      status: 'posted',
      lines: [
        { account_number: '1930', debit_amount: sek(AMOUNT_EUR * paidRate), credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: sek(AMOUNT_EUR * ORIGINAL_RATE) },
        { account_number: '3960', debit_amount: 0, credit_amount: sek(AMOUNT_EUR * (paidRate - ORIGINAL_RATE)) },
      ],
    })
    Object.assign(store.tables.invoices[0], { status: 'paid', paid_amount: AMOUNT_EUR, paid_at: '2026-03-10' })
    store.tables.invoice_payments.push({ id: 'pay-1', company_id: COMPANY, invoice_id: 'inv-1', amount: AMOUNT_EUR, payment_date: '2026-03-10' })

    // Nothing open on the second balansdag: nothing to value.
    expect(await executeCurrencyRevaluation(sb, COMPANY, '2026-12-31', FY_2026.id, USER)).toBeNull()

    expect(fxResult()).toBe(sek((paidRate - ORIGINAL_RATE) * AMOUNT_EUR))
    expect(fxResult(FY_2026.id)).toBe(sek((paidRate - RATES['2025-12-31']) * AMOUNT_EUR))
    // No unrealised gain left behind on a paid receivable.
    expect(balance('1510')).toBe(0)
  })
})

/**
 * A month end's revaluation of `gain` on 1510/3960 and its återföring of the
 * next day, both posted in FY_2025, as commit_monthly_currency_revaluation
 * posts them (currency-revaluation-monthly.ts).
 */
function monthEndPair(id: string, monthEnd: string, gain: number): { revaluation: Entry; reversal: Entry } {
  const nextDay = new Date(`${monthEnd}T00:00:00Z`)
  nextDay.setUTCDate(nextDay.getUTCDate() + 1)
  const revaluation: Entry = {
    id,
    company_id: COMPANY,
    fiscal_period_id: FY_2025.id,
    entry_date: monthEnd,
    source_type: 'currency_revaluation',
    source_id: null,
    status: 'posted',
    lines: [
      { account_number: '1510', debit_amount: gain, credit_amount: 0 },
      { account_number: '3960', debit_amount: 0, credit_amount: gain },
    ],
  }
  const reversal: Entry = {
    id: `${id}-reversal`,
    company_id: COMPANY,
    fiscal_period_id: FY_2025.id,
    entry_date: nextDay.toISOString().slice(0, 10),
    source_type: 'currency_revaluation',
    source_id: id,
    status: 'posted',
    lines: [
      { account_number: '1510', debit_amount: 0, credit_amount: gain },
      { account_number: '3960', debit_amount: gain, credit_amount: 0 },
    ],
  }
  entries().push(revaluation, reversal)
  return { revaluation, reversal }
}

describe('a month end\'s revaluation and its återföring in the same year', () => {
  it('leave the balansdag to the year-end close, which values it from the original rate', async () => {
    const sb = fakeSupabase() as never
    monthEndPair('june', '2025-06-30', 200)

    const balansdag = await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)

    expect(balansdag).not.toBeNull()
    expect(balansdag!.preview.items[0]).toMatchObject({ original_rate: ORIGINAL_RATE, closing_rate: 11.5, difference_sek: 500 })
    // The month's pair nets to nothing: the year books the balansdag's difference once.
    expect(fxResult(FY_2025.id)).toBe(500)
    expect(balance('1510', FY_2025.id)).toBe(sek(AMOUNT_EUR * RATES['2025-12-31']))
  })

  it('a revaluation stornoed by hand: the close stornoes its återföring on the balansdag and values the balansdag once', async () => {
    const sb = fakeSupabase() as never
    const june = monthEndPair('june', '2025-06-30', 200)
    // The person stornoes June's revaluation; its återföring of 1 July stays.
    await reverseEntry(sb, COMPANY, USER, june.revaluation.id)
    expect(balance('1510', FY_2025.id)).toBe(sek(AMOUNT_EUR * ORIGINAL_RATE) - 200)

    // The close's steps 2 and 2a.
    const balansdag = await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)
    const reversals = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))

    expect(balansdag!.preview.netEffect).toBe(500)
    expect(june.reversal.status).toBe('reversed')
    const storno = entries().find((e) => e.reverses_id === june.reversal.id)!
    expect(storno).toMatchObject({ fiscal_period_id: FY_2025.id, entry_date: '2025-12-31', source_type: 'storno' })
    // The balansdag value is the valuation's alone: 1000 EUR at 11.5.
    expect(balance('1510', FY_2025.id)).toBe(sek(AMOUNT_EUR * RATES['2025-12-31']))
    expect(fxResult(FY_2025.id)).toBe(500)
    // Only the balansdag revaluation is turned back in the next year.
    expect(reversals.posted).toHaveLength(1)
    expect(reversals.posted[0]).toMatchObject({ source_id: balansdag!.entry.id, entry_date: '2026-01-01' })
    expect(balance('1510')).toBe(sek(AMOUNT_EUR * ORIGINAL_RATE))
  })

  it('an återföring stornoed by hand: the revaluation is not the year\'s own; the close stornoes it on the balansdag', async () => {
    const sb = fakeSupabase() as never
    const june = monthEndPair('june', '2025-06-30', 200)
    await reverseEntry(sb, COMPANY, USER, june.reversal.id)
    expect(balance('1510', FY_2025.id)).toBe(sek(AMOUNT_EUR * ORIGINAL_RATE) + 200)

    const balansdag = await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)
    const reversals = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))

    expect(balansdag!.preview.netEffect).toBe(500)
    expect(june.revaluation.status).toBe('reversed')
    expect(entries().find((e) => e.reverses_id === june.revaluation.id)).toMatchObject({ entry_date: '2025-12-31' })
    expect(balance('1510', FY_2025.id)).toBe(sek(AMOUNT_EUR * RATES['2025-12-31']))
    expect(fxResult(FY_2025.id)).toBe(500)
    // June's revaluation is the month's, never turned back in the next year.
    expect(reversals.posted.map((e) => e.source_id)).toEqual([balansdag!.entry.id])
  })

  it('a second valuation of the year stornoes nothing more: the month\'s pair is stornoed whole', async () => {
    const sb = fakeSupabase() as never
    const june = monthEndPair('june', '2025-06-30', 200)
    await reverseEntry(sb, COMPANY, USER, june.revaluation.id)
    const first = await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)
    // The year reopened: its balansdag revaluation stornoed.
    await reverseEntry(sb, COMPANY, USER, first!.entry.id)
    vi.mocked(reverseEntry).mockClear()

    await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)

    expect(vi.mocked(reverseEntry)).not.toHaveBeenCalled()
    expect(fxResult(FY_2025.id)).toBe(500)
    expect(balance('1510', FY_2025.id)).toBe(sek(AMOUNT_EUR * RATES['2025-12-31']))
  })

  it('a repair storno answered as already reversed while the half still stands: nothing is valued', async () => {
    const sb = fakeSupabase() as never
    const june = monthEndPair('june', '2025-06-30', 200)
    await reverseEntry(sb, COMPANY, USER, june.revaluation.id)
    vi.mocked(createJournalEntry).mockClear()
    // The engine cancelled its storno after a write it could not confirm and
    // answers as for a storno another request made first.
    vi.mocked(reverseEntry).mockRejectedValueOnce(new EntryAlreadyReversedError())

    await expect(executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)).rejects.toBeInstanceOf(
      EntryAlreadyReversedError,
    )

    // The återföring still stands alone, so the balansdag is not valued beside it.
    expect(june.reversal.status).toBe('posted')
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
  })

  it("pendingBalansdagRevaluation counts the result of the close's storno of a half left alone, apart from the valuation", async () => {
    const sb = fakeSupabase() as never
    const fy2025 = { id: FY_2025.id, period_end: '2025-12-31' }
    const june = monthEndPair('june', '2025-06-30', 200)
    // A pair standing whole is stornoed by nobody: nothing to count.
    expect(await pendingBalansdagRevaluation(sb, COMPANY, fy2025)).toMatchObject({ netEffect: 500, monthEndRepairResultEffect: 0 })

    // June's revaluation stornoed by hand: its återföring alone takes 200 kr off the result,
    // and the close's storno of it on the balansdag puts them back.
    await reverseEntry(sb, COMPANY, USER, june.revaluation.id)
    const pending = await pendingBalansdagRevaluation(sb, COMPANY, fy2025)
    expect(pending).toMatchObject({ netEffect: 500, monthEndRepairResultEffect: 200 })

    // What the close then books on the result: the valuation and the storno.
    const before = fxResult(FY_2025.id)
    await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)
    expect(sek(fxResult(FY_2025.id) - before)).toBe(sek(pending!.netEffect + pending!.monthEndRepairResultEffect))
  })

  it('revaluationsTurnedBackInYear names the revaluations an återföring of the same rows turns back', () => {
    expect(
      revaluationsTurnedBackInYear([
        { id: 'reversal-of-last-year', source_id: 'last-year' },
        { id: 'june', source_id: null },
        { id: 'june-reversal', source_id: 'june' },
        { id: 'balansdag', source_id: null },
      ]),
    ).toEqual(new Set(['june']))
    expect(revaluationsTurnedBackInYear([])).toEqual(new Set())
  })

  const row = (id: string, source_id: string | null, status: string, entry_date: string) => ({ id, source_id, status, entry_date })

  it('monthEndHalvesLeftStanding names the half of a pair whose other half is stornoed, and nothing else', () => {
    const rows = [
      // The previous year's balansdag revaluation turned back on this year's first day.
      row('reversal-of-last-year', 'last-year', 'posted', '2025-01-01'),
      // A pair in step, and a pair stornoed whole.
      row('may', null, 'posted', '2025-05-31'),
      row('may-reversal', 'may', 'posted', '2025-06-01'),
      row('april', null, 'reversed', '2025-04-30'),
      row('april-reversal', 'april', 'reversed', '2025-05-01'),
      // June's revaluation stornoed; July's återföring stornoed.
      row('june', null, 'reversed', '2025-06-30'),
      row('june-reversal', 'june', 'posted', '2025-07-01'),
      row('july', null, 'posted', '2025-07-31'),
      row('july-reversal', 'july', 'reversed', '2025-08-01'),
      // The shape from before the återföring was its own verifikat, and the balansdag's own.
      row('march', null, 'reversed', '2025-03-31'),
      row('balansdag', null, 'posted', '2025-12-31'),
    ]

    expect(monthEndHalvesLeftStanding(rows)).toEqual([
      { monthEnd: '2025-06-30', entry: rows[6] },
      { monthEnd: '2025-07-31', entry: rows[7] },
    ])
    expect(monthEndHalvesLeftStanding([])).toEqual([])
  })

  /** A half as readYearRevaluations reads it: stornoed on a date, or null while it stands. */
  const half = (id: string, source_id: string | null, entry_date: string, stornoed_on: string | null) => ({
    ...row(id, source_id, stornoed_on ? 'reversed' : 'posted', entry_date),
    stornoed_on,
  })

  it('monthEndRevaluationStands: a month end is booked until its pair is stornoed whole, each half on its own date', () => {
    const pair = (stornoedOn: string | null, reversalStornoedOn?: string | null) => [
      half('june', null, '2025-06-30', stornoedOn),
      ...(reversalStornoedOn === undefined ? [] : [half('june-reversal', 'june', '2025-07-01', reversalStornoedOn)]),
    ]
    expect(monthEndRevaluationStands(pair(null, null), '2025-06-30')).toBe(true)
    expect(monthEndRevaluationStands(pair('2025-06-30', null), '2025-06-30')).toBe(true)
    expect(monthEndRevaluationStands(pair(null, '2025-07-01'), '2025-06-30')).toBe(true)
    // The storno that was the återföring before it was its own verifikat.
    expect(monthEndRevaluationStands(pair('2025-07-01'), '2025-06-30')).toBe(true)
    // A half stornoed on the balansdag, as the year's revaluation stornoes a
    // half left alone, kept its effect until then: the month end stays booked.
    expect(monthEndRevaluationStands(pair('2025-06-30', '2025-12-31'), '2025-06-30')).toBe(true)
    expect(monthEndRevaluationStands(pair('2025-12-31', '2025-07-01'), '2025-06-30')).toBe(true)
    // Stornoed whole on its own dates: the month end can be booked again.
    expect(monthEndRevaluationStands(pair('2025-06-30', '2025-07-01'), '2025-06-30')).toBe(false)
    expect(monthEndRevaluationStands(pair(null, null), '2025-07-31')).toBe(false)
    expect(monthEndRevaluationStands([], '2025-06-30')).toBe(false)
  })

  it('monthEndHalvesLeftStanding counts a storno from its commit, before its half is marked reversed', () => {
    const rows = [
      { ...row('june', null, 'posted', '2025-06-30'), stornoed_on: '2025-06-30' },
      half('june-reversal', 'june', '2025-07-01', null),
    ]
    expect(monthEndHalvesLeftStanding(rows)).toEqual([{ monthEnd: '2025-06-30', entry: rows[1] }])
  })

  it("the year valued on a month end whose pair stands there: that day's valuation is booked already", async () => {
    const sb = fakeSupabase() as never
    monthEndPair('june', '2025-06-30', 200)

    // v1 as_of_date, MCP closing_date: refused before anything is read or written.
    await expect(executeCurrencyRevaluation(sb, COMPANY, '2025-06-30', FY_2025.id, USER)).rejects.toBeInstanceOf(
      CurrencyRevaluationAlreadyExistsError,
    )
    // From the återföring on, the month is turned back: the day is the
    // valuation's own (the invoice here is booked in November, so nothing is
    // open to value on it).
    await expect(executeCurrencyRevaluation(sb, COMPANY, '2025-07-15', FY_2025.id, USER)).resolves.toBeNull()
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
  })

  it('the year valued on a month end whose återföring was stornoed by hand: the revaluation left alone is named, nothing is written', async () => {
    const sb = fakeSupabase() as never
    const june = monthEndPair('june', '2025-06-30', 200)
    await reverseEntry(sb, COMPANY, USER, june.reversal.id)
    vi.mocked(reverseEntry).mockClear()

    const refused = await executeCurrencyRevaluation(sb, COMPANY, '2025-06-30', FY_2025.id, USER).catch((e: unknown) => e)

    // The pair does not stand on the month end, so that day is not valued
    // already: its revaluation stands alone, and the way out is its storno
    // on its own date.
    expect(refused).toBeInstanceOf(MonthlyRevaluationHalfStandsError)
    expect(refused).toMatchObject({
      code: 'FX_MONTHLY_REVALUATION_HALF_STANDS',
      journalEntryId: 'june',
      entryDate: '2025-06-30',
      monthEnd: '2025-06-30',
      closingDate: '2025-06-30',
    })
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
    expect(vi.mocked(reverseEntry)).not.toHaveBeenCalled()
  })

  it('stornoMonthEndHalvesLeftStanding: its own date without `on`, one month end with `monthEnd`, a half after `on` left', async () => {
    const sb = fakeSupabase() as never
    const june = monthEndPair('june', '2025-06-30', 200)
    const july = monthEndPair('july', '2025-07-31', 300)
    await reverseEntry(sb, COMPANY, USER, june.revaluation.id)
    await reverseEntry(sb, COMPANY, USER, july.revaluation.id)
    vi.mocked(reverseEntry).mockClear()

    // Valued on 2025-07-15: July's återföring of 1 August lies after it and is left.
    const onJuly15 = await stornoMonthEndHalvesLeftStanding(
      sb, COMPANY, USER, await readYearRevaluations(sb, COMPANY, FY_2025.id), { on: '2025-07-15' },
    )
    expect(onJuly15).toEqual([june.reversal.id])
    // The one storno of a half off its own date: the engine's monthEndPairRepair.
    expect(vi.mocked(reverseEntry)).toHaveBeenCalledWith(sb, COMPANY, USER, june.reversal.id, '2025-07-15', {
      monthEndPairRepair: true,
    })

    // A month end booked again: July's pair only, its storno on its own date.
    vi.mocked(reverseEntry).mockClear()
    const july31 = await stornoMonthEndHalvesLeftStanding(
      sb, COMPANY, USER, await readYearRevaluations(sb, COMPANY, FY_2025.id), { monthEnd: '2025-07-31' },
    )
    expect(july31).toEqual([july.reversal.id])
    expect(vi.mocked(reverseEntry)).toHaveBeenCalledWith(sb, COMPANY, USER, july.reversal.id)
    expect(entries().find((e) => e.reverses_id === july.reversal.id)).toMatchObject({ entry_date: '2025-08-01' })
  })

  it('stornoMonthEndHalvesLeftStanding takes a storno another request made first as done', async () => {
    const sb = fakeSupabase() as never
    const june = monthEndPair('june', '2025-06-30', 200)
    await reverseEntry(sb, COMPANY, USER, june.revaluation.id)
    const rows = await readYearRevaluations(sb, COMPANY, FY_2025.id)
    // Another request stornoes the återföring on its own date first.
    const stornoFirst = vi.mocked(reverseEntry).getMockImplementation()!
    vi.mocked(reverseEntry).mockImplementationOnce(async (...args) => {
      await stornoFirst(...args)
      throw new CannotReverseNonPostedError('reversed')
    })

    expect(await stornoMonthEndHalvesLeftStanding(sb, COMPANY, USER, rows)).toEqual([])
    expect(june.reversal.status).toBe('reversed')
  })

  it('stornoMonthEndHalvesLeftStanding does not take a storno dated after the day it needs as done', async () => {
    const sb = fakeSupabase() as never
    const june = monthEndPair('june', '2025-06-30', 200)
    await reverseEntry(sb, COMPANY, USER, june.revaluation.id)
    const rows = await readYearRevaluations(sb, COMPANY, FY_2025.id)
    // Another request stornoed the återföring on the balansdag; the month end
    // booked again needs it gone from its own date on.
    const stornoFirst = vi.mocked(reverseEntry).getMockImplementation()!
    vi.mocked(reverseEntry).mockImplementationOnce(async (supabase, companyId, userId, entryId) => {
      await stornoFirst(supabase, companyId, userId, entryId, '2025-12-31')
      throw new EntryAlreadyReversedError()
    })

    await expect(stornoMonthEndHalvesLeftStanding(sb, COMPANY, USER, rows)).rejects.toBeInstanceOf(EntryAlreadyReversedError)
  })
})

describe('readYearRevaluations', () => {
  /**
   * A client that answers at most 1 000 rows a request, as PostgREST does,
   * from `rows` in the range asked for; `orders` keeps the order columns.
   */
  function capped(rows: Array<Record<string, unknown>>, error: { message: string; code: string } | null = null) {
    const orders: string[] = []
    const client = {
      from: () => {
        let page: [number, number] = [0, 999]
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          in: () => builder,
          order: (column: string) => (orders.push(column), builder),
          range: (from: number, to: number) => ((page = [from, Math.min(to, from + 999)]), builder),
          then: (done: (v: unknown) => void, fail?: (e: unknown) => void) =>
            Promise.resolve(error ? { data: null, error } : { data: rows.slice(page[0], page[1] + 1), error: null }).then(done, fail),
        }
        return builder
      },
    }
    return { client, orders }
  }

  it("reads every page past PostgREST's row cap, in date and then id order", async () => {
    const rows = Array.from({ length: 1205 }, (_, i) => ({
      id: `entry-${String(i).padStart(4, '0')}`,
      source_id: null,
      status: 'posted',
      entry_date: '2025-06-30',
    }))
    const { client, orders } = capped(rows)

    const read = await readYearRevaluations(client as never, COMPANY, FY_2025.id)
    expect(read).toHaveLength(1205)
    expect(new Set(read.map((row) => row.id)).size).toBe(1205)
    expect(orders.slice(0, 2)).toEqual(['entry_date', 'id'])
  })

  it('throws BookkeepingDatabaseError with the SQLSTATE when a page cannot be read', async () => {
    const { client } = capped([], { message: 'canceling statement due to statement timeout', code: '57014' })
    await expect(readYearRevaluations(client as never, COMPANY, FY_2025.id)).rejects.toMatchObject({
      name: 'BookkeepingDatabaseError',
      operation: 'check_existing_revaluation',
      pgCode: '57014',
    })
  })
})

describe('bookedRevaluationRefusal', () => {
  it("takes no month end's revaluation for the year's own, so the close's revaluation stays pending until it is posted", async () => {
    const sb = fakeSupabase() as never
    const fy2025 = { id: FY_2025.id, period_end: '2025-12-31' }
    monthEndPair('june', '2025-06-30', 200)

    const refusal = async () => bookedRevaluationRefusal(sb, COMPANY, FY_2025.id, await readYearRevaluations(sb, COMPANY, FY_2025.id))
    expect(await refusal()).toBeNull()
    const pending = await pendingBalansdagRevaluation(sb, COMPANY, fy2025)
    expect(pending?.items[0]).toMatchObject({ original_rate: ORIGINAL_RATE, closing_rate: 11.5, difference_sek: 500 })

    await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)

    expect(await refusal()).toMatchObject({ sv: expect.stringContaining('2025-12-31') })
    expect(await pendingBalansdagRevaluation(sb, COMPANY, fy2025)).toBeNull()
  })
})

describe('syncCurrencyRevaluationReversals', () => {
  it('posts nothing a second time', async () => {
    const sb = fakeSupabase() as never
    await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)
    await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))

    const again = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))

    expect(again).toEqual({ posted: [], stornoed: [] })
    expect(entries().filter((e) => e.fiscal_period_id === FY_2026.id)).toHaveLength(1)
  })

  it("reads every page past PostgREST's row cap: the balansdag revaluation is turned back once, and no month end", async () => {
    // A thousand month ends booked before the close: more revaluations, and
    // more återföringar, than one request answers.
    for (let i = 0; i < 1000; i++) monthEndPair(`month-${String(i).padStart(4, '0')}`, '2025-06-30', 1)
    await executeCurrencyRevaluation(fakeSupabase() as never, COMPANY, '2025-12-31', FY_2025.id, USER)
    const inColumns: string[] = []
    const sb = fakeSupabase({ cap: 1000, inColumns }) as never

    const first = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))
    const again = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))

    expect(first.stornoed).toEqual([])
    expect(first.posted).toHaveLength(1)
    expect(first.posted[0]).toMatchObject({ fiscal_period_id: FY_2026.id, entry_date: '2026-01-01' })
    expect(again).toEqual({ posted: [], stornoed: [] })
    expect(entries().filter((e) => e.fiscal_period_id === FY_2026.id)).toHaveLength(1)
    // The återföringar are read by year and kept in code: no list of ids
    // goes in the request, however many revaluations the year holds.
    expect(inColumns).not.toContain('source_id')
  })

  it('reads one query and resolves no next year when the year holds no revaluation', async () => {
    const next = nextOf(FY_2026)

    const result = await syncCurrencyRevaluationReversals(fakeSupabase() as never, COMPANY, USER, FY_2025.id, next)

    expect(result).toEqual({ posted: [], stornoed: [] })
    expect(next).not.toHaveBeenCalled()
  })

  it('stornoes the återföring of a revaluation stornoed since, and posts no new one for it', async () => {
    const sb = fakeSupabase() as never
    const revaluation = await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)
    const { posted } = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))
    // The year is reopened, or the revaluation stornoed by hand after a failed close.
    entries().find((e) => e.id === revaluation!.entry.id)!.status = 'reversed'

    const result = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))

    expect(result).toEqual({ posted: [], stornoed: [posted[0]!.id] })
    expect(vi.mocked(reverseEntry)).toHaveBeenCalledWith(sb, COMPANY, USER, posted[0]!.id)
    expect(balance('1510', FY_2026.id)).toBe(0)
  })

  it('turns back no month end\'s revaluation in the next year: the year\'s revaluation kept the months in step', async () => {
    const sb = fakeSupabase() as never
    const june = monthEndPair('june', '2025-06-30', 200)
    const july = monthEndPair('july', '2025-07-31', 300)
    // July's revaluation stornoed by hand since, and August's återföring.
    await reverseEntry(sb, COMPANY, USER, july.revaluation.id)
    const august = monthEndPair('august', '2025-08-31', 400)
    await reverseEntry(sb, COMPANY, USER, august.reversal.id)
    vi.mocked(reverseEntry).mockClear()

    // Step 2 stornoes July's återföring and August's revaluation on the balansdag.
    await executeCurrencyRevaluation(sb, COMPANY, '2025-12-31', FY_2025.id, USER)
    expect(vi.mocked(reverseEntry).mock.calls.map((call) => [call[3], call[4]])).toEqual([
      [july.reversal.id, '2025-12-31'],
      [august.revaluation.id, '2025-12-31'],
    ])
    vi.mocked(reverseEntry).mockClear()

    const result = await syncCurrencyRevaluationReversals(sb, COMPANY, USER, FY_2025.id, nextOf(FY_2026))

    // The balansdag revaluation's återföring, and nothing for the months.
    expect(result.stornoed).toEqual([])
    expect(result.posted).toHaveLength(1)
    expect(result.posted[0]).toMatchObject({ fiscal_period_id: FY_2026.id, entry_date: '2026-01-01' })
    expect([june, july, august].map((m) => m.revaluation.id)).not.toContain(result.posted[0]!.source_id)
    expect(vi.mocked(reverseEntry)).not.toHaveBeenCalled()
    expect(entries().filter((e) => e.fiscal_period_id === FY_2026.id)).toHaveLength(1)
    expect(balance('1510', FY_2025.id)).toBe(sek(AMOUNT_EUR * RATES['2025-12-31']))
  })

  it('every line of the återföring stands on the opposite side and the verifikat balances', () => {
    const lines = revaluationReversalLines([
      { account_number: '1510', debit_amount: 500, credit_amount: 0, line_description: 'Omvärdering kundfordringar' },
      { account_number: '2440', debit_amount: '0', credit_amount: '120.4', line_description: null },
      { account_number: '3960', debit_amount: 0, credit_amount: 500 },
      { account_number: '7960', debit_amount: 120.4, credit_amount: 0 },
    ])

    expect(lines).toEqual([
      { account_number: '1510', debit_amount: 0, credit_amount: 500, line_description: 'Återföring: Omvärdering kundfordringar' },
      { account_number: '2440', debit_amount: 120.4, credit_amount: 0, line_description: 'Återföring:' },
      { account_number: '3960', debit_amount: 500, credit_amount: 0, line_description: 'Återföring:' },
      { account_number: '7960', debit_amount: 0, credit_amount: 120.4, line_description: 'Återföring:' },
    ])
    const debit = sek(lines.reduce((s, l) => s + l.debit_amount, 0))
    const credit = sek(lines.reduce((s, l) => s + l.credit_amount, 0))
    expect(debit).toBe(credit)
    expect(debit).toBeGreaterThan(0)
  })

  it("keeps a valutakonto line's currency and its 0 in it, so the account keeps its balance in the currency", () => {
    const lines = revaluationReversalLines([
      { account_number: '1932', debit_amount: '600', credit_amount: '0', line_description: 'Omvärdering valutakonto EUR', currency: 'EUR', amount_in_currency: '0' },
      { account_number: '8331', debit_amount: 0, credit_amount: 600, currency: 'SEK', amount_in_currency: null },
      { account_number: '1510', debit_amount: 0, credit_amount: 120, currency: null },
    ])

    expect(lines).toEqual([
      { account_number: '1932', debit_amount: 0, credit_amount: 600, line_description: 'Återföring: Omvärdering valutakonto EUR', currency: 'EUR', amount_in_currency: 0 },
      { account_number: '8331', debit_amount: 600, credit_amount: 0, line_description: 'Återföring:' },
      { account_number: '1510', debit_amount: 120, credit_amount: 0, line_description: 'Återföring:' },
    ])
  })
})
