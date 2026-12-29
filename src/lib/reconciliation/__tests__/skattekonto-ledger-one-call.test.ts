import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { roundOre } from '@/lib/money'

/**
 * The skattekonto status reads the verifikat on the account in one
 * get_entries_with_account_lines call instead of paging every verifikat in
 * the window and then their lines. Each test runs the status twice over the
 * same books, once through the call and once through the paged read it
 * replaces, and compares the whole answer: the buckets, their order, the
 * bridge and every total.
 */

vi.mock('@/lib/company/skattekonto-in-books', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/skattekonto-in-books')>()),
  readSkattekontoInBooksOrDefault: async () => true,
}))
vi.mock('@/lib/skatteverket/connection-state', () => ({
  readSkatteverketConnection: async () => 'connected',
}))

const fetchEntryLinesMock = vi.fn()
const fetchEntriesWithAccountLinesMock = vi.fn()
vi.mock('@/lib/bookkeeping/entry-lines', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/entry-lines')>()),
  fetchEntryLines: (...args: unknown[]) => fetchEntryLinesMock(...args),
  fetchEntriesWithAccountLines: (...args: unknown[]) => fetchEntriesWithAccountLinesMock(...args),
}))

const sumAccountBalanceMock = vi.fn()
const findOpeningBalanceFloorMock = vi.fn()
vi.mock('../gl-balance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gl-balance')>()),
  sumAccountBalance: (...args: unknown[]) => sumAccountBalanceMock(...args),
  findOpeningBalanceFloor: (...args: unknown[]) => findOpeningBalanceFloorMock(...args),
}))

// The balance sheet opens on what the floor finds: the same figure as the
// lines from the floor to the snapshot.
const balanceSheetAgrees = async () => {
  await Promise.resolve()
  const { calls, results } = sumAccountBalanceMock.mock
  return results[calls.findLastIndex((c) => (c[3] as { cutoffDate?: string }).cutoffDate !== undefined)].value
}
vi.mock('@/lib/bookkeeping/account-balance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/account-balance')>()),
  balanceSheetBalanceAt: () => balanceSheetAgrees(),
}))

const loadImportedStornoPairsMock = vi.fn()
vi.mock('@/lib/skatteverket/skattekonto-cancelled-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-cancelled-entries')>()),
  loadImportedStornoPairs: (...args: unknown[]) => loadImportedStornoPairsMock(...args),
}))

import { getSkattekontoReconciliationStatus } from '../skattekonto-reconciliation'
import { findImportedStornoPairs } from '@/lib/skatteverket/skattekonto-cancelled-entries'

const COMPANY = 'company-1'
const TODAY = '2026-08-20'
const FETCHED_AT = Date.UTC(2026, 7, 20, 4, 0, 0)
const CUTOFF = '2026-08-20'
const ACCOUNT = '1630'

type Status = 'draft' | 'posted' | 'reversed' | 'cancelled'

interface Line {
  id: string
  account_number: string
  debit_amount: number
  credit_amount: number
  sort_order: number
}

interface Entry {
  id: string
  status: Status
  voucher_number: number
  voucher_series: string
  entry_date: string
  description: string
  source_type: string
  reverses_id: string | null
  reversed_by_id: string | null
  lines: Line[]
}

let ledger: Entry[] = []

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

let voucher = 0
/** A verifikat; `lines` are [line id, account, signed amount] with debit positive. */
function entry(
  id: string,
  entry_date: string,
  lines: Array<[string, string, number]>,
  overrides: Partial<Omit<Entry, 'lines'>> = {},
): Entry {
  voucher += 1
  return {
    id,
    status: 'posted',
    voucher_number: voucher,
    voucher_series: 'A',
    entry_date,
    description: `Verifikat ${id}`,
    source_type: 'manual',
    reverses_id: null,
    reversed_by_id: null,
    ...overrides,
    lines: lines.map(([lineId, account_number, amount], i) => ({
      id: lineId,
      account_number,
      debit_amount: amount > 0 ? amount : 0,
      credit_amount: amount < 0 ? -amount : 0,
      sort_order: i,
    })),
  }
}

/** The head columns both reads select (fetchEntryHeads and the paged read's entry columns). */
function headOf(e: Entry) {
  return {
    id: e.id,
    status: e.status,
    voucher_number: e.voucher_number,
    voucher_series: e.voucher_series,
    entry_date: e.entry_date,
    description: e.description,
    source_type: e.source_type,
    reverses_id: e.reverses_id,
    reversed_by_id: e.reversed_by_id,
  }
}

type Filter = { op: string; column: string; value: unknown }

function recordFilters(build: ((q: unknown) => unknown) | undefined): Filter[] {
  const filters: Filter[] = []
  if (!build) return filters
  const q: Record<string, (column: string, value: unknown) => unknown> = {}
  for (const op of ['eq', 'in', 'lt', 'lte', 'gte']) {
    q[op] = (column, value) => {
      filters.push({ op, column, value })
      return q
    }
  }
  build(q)
  return filters
}

function passes(row: Record<string, unknown>, f: Filter): boolean {
  if (f.column === 'company_id') return true
  const v = row[f.column]
  if (f.op === 'eq') return v === f.value
  if (f.op === 'in') return (f.value as unknown[]).includes(v)
  if (f.op === 'lt') return String(v) < String(f.value)
  if (f.op === 'lte') return String(v) <= String(f.value)
  return String(v) >= String(f.value)
}

/**
 * fetchEntryLines as it reads: the entries its entry filters select, ordered
 * by id, then their lines under the line filters, ordered by line id, each
 * with its entry's head attached.
 */
function pagedRead(opts: { filterEntries: (q: unknown) => unknown; filterLines?: (q: unknown) => unknown }) {
  const entryFilters = recordFilters(opts.filterEntries)
  const lineFilters = recordFilters(opts.filterLines)
  return ledger
    .filter((e) => entryFilters.every((f) => passes(e as unknown as Record<string, unknown>, f)))
    .flatMap((e) =>
      e.lines
        .filter((l) => lineFilters.every((f) => passes(l as unknown as Record<string, unknown>, f)))
        .map((l) => ({
          id: l.id,
          journal_entry_id: e.id,
          debit_amount: l.debit_amount,
          credit_amount: l.credit_amount,
          journal_entries: headOf(e),
        })),
    )
    .sort((a, b) => cmp(a.id, b.id))
}

/**
 * public.get_entries_with_account_lines (20261023094040) over the same
 * books: the entries of the statuses (posted and/or reversed only) dated in
 * [start, end] with a line on the accounts, ordered by id, each with its lines
 * on the accounts (or all of them) ordered by account, sort_order and id. No
 * reversed_by_id: the function does not answer it.
 */
function entriesWithAccountLines(
  _supabase: unknown,
  _companyId: string,
  o: { start: string; end: string; accounts: readonly string[]; statuses: readonly string[]; allLines: boolean },
) {
  return ledger
    .filter(
      (e) =>
        (e.status === 'posted' || e.status === 'reversed') &&
        o.statuses.includes(e.status) &&
        e.entry_date >= o.start &&
        e.entry_date <= o.end &&
        e.lines.some((l) => o.accounts.includes(l.account_number)),
    )
    .sort((a, b) => cmp(a.id, b.id))
    .map((e) => ({
      id: e.id,
      voucher_series: e.voucher_series,
      voucher_number: e.voucher_number,
      entry_date: e.entry_date,
      description: e.description,
      status: e.status,
      source_type: e.source_type,
      source_id: null,
      reverses_id: e.reverses_id,
      correction_of_id: null,
      lines: e.lines
        .filter((l) => o.allLines || o.accounts.includes(l.account_number))
        .sort((a, b) => cmp(a.account_number, b.account_number) || a.sort_order - b.sort_order || cmp(a.id, b.id))
        .map((l) => ({ id: l.id, account_number: l.account_number, debit_amount: l.debit_amount, credit_amount: l.credit_amount })),
    }))
}

function row(
  id: string,
  transaktionsdatum: string,
  belopp: number,
  overrides: Partial<{
    status: 'booked' | 'upcoming'
    journal_entry_id: string | null
    suggested_journal_entry_id: string | null
    is_ignored: boolean
  }> = {},
) {
  return {
    id,
    transaktionsdatum,
    forfallodatum: null,
    transaktionstext: `Händelse ${id}`,
    belopp_skatteverket: belopp,
    status: 'booked',
    journal_entry_id: null,
    suggested_journal_entry_id: null,
    is_ignored: false,
    ...overrides,
  }
}

function supabaseFor(rows: ReturnType<typeof row>[], saldo: number) {
  return createTableMockSupabase({
    extension_data: { data: { value: { saldo: { saldoSkatteverket: saldo }, fetchedAt: FETCHED_AT } } },
    skattekonto_transactions: { data: rows },
    // fetchEntryHeads: the heads of the ids asked for.
    journal_entries: (chain) => {
      const ids = chain.find((c) => c.method === 'in' && c.args[0] === 'id')?.args[1] as string[] | undefined
      return { data: ledger.filter((e) => ids?.includes(e.id)).map(headOf) }
    },
  })
}

function wireBooks(floor: { date: string; amount: number; entryIds: string[] } | null = null) {
  fetchEntryLinesMock.mockImplementation(async (opts: Parameters<typeof pagedRead>[0]) => pagedRead(opts))
  sumAccountBalanceMock.mockImplementation(
    async (_s: unknown, _c: unknown, account: string, o: { cutoffDate?: string; fromDate?: string; beforeDate?: string }) =>
      ledger
        .filter((e) => e.status === 'posted' || e.status === 'reversed')
        .filter(
          (e) =>
            (!o.cutoffDate || e.entry_date <= o.cutoffDate) &&
            (!o.fromDate || e.entry_date >= o.fromDate) &&
            (!o.beforeDate || e.entry_date < o.beforeDate),
        )
        .flatMap((e) => e.lines.filter((l) => l.account_number === account))
        .reduce((sum, l) => roundOre(sum + l.debit_amount - l.credit_amount), 0),
  )
  findOpeningBalanceFloorMock.mockResolvedValue(floor)
  // The real detector over the live (posted or draft) verifikat on the account.
  loadImportedStornoPairsMock.mockImplementation(async () =>
    findImportedStornoPairs(
      ledger
        .filter((e) => (e.status === 'posted' || e.status === 'draft') && e.lines.some((l) => l.account_number === ACCOUNT))
        .map((e) => ({ ...headOf(e), lines: e.lines })),
    ),
  )
}

/** The status read through the paged read (the call answers null: no such function) and through the call. */
async function bothWays(rows: ReturnType<typeof row>[], saldo: number) {
  fetchEntriesWithAccountLinesMock.mockResolvedValue(null)
  const paged = await getSkattekontoReconciliationStatus(supabaseFor(rows, saldo).supabase as never, COMPANY, {
    today: TODAY,
    account: ACCOUNT,
  })
  const pagedWindowReads = windowReads()

  fetchEntryLinesMock.mockClear()
  fetchEntriesWithAccountLinesMock.mockReset()
  fetchEntriesWithAccountLinesMock.mockImplementation(async (...args: Parameters<typeof entriesWithAccountLines>) =>
    entriesWithAccountLines(...args),
  )
  const oneCall = await getSkattekontoReconciliationStatus(supabaseFor(rows, saldo).supabase as never, COMPANY, {
    today: TODAY,
    account: ACCOUNT,
  })
  return { paged, oneCall, pagedWindowReads, oneCallWindowReads: windowReads() }
}

/** fetchEntryLines calls that paged the window (an entry_date filter), not the by-id reads. */
function windowReads(): number {
  return fetchEntryLinesMock.mock.calls.filter(([opts]) =>
    recordFilters((opts as { filterEntries: (q: unknown) => unknown }).filterEntries).some((f) => f.column === 'entry_date'),
  ).length
}

beforeEach(() => {
  vi.clearAllMocks()
  fetchEntryLinesMock.mockReset()
  fetchEntriesWithAccountLinesMock.mockReset()
  sumAccountBalanceMock.mockReset()
  findOpeningBalanceFloorMock.mockReset()
  loadImportedStornoPairsMock.mockReset()
  voucher = 0
  ledger = []
})

describe('the skattekonto ledger read in one call', () => {
  it('answers exactly what the paged read answers on mixed books, in the same order', async () => {
    ledger = [
      // Linked to a row: matched in full.
      entry('j-01', '2026-07-03', [['l-40', ACCOUNT, -9142], ['l-41', '2731', 9142]]),
      // Two lines on the account netted per verifikat, and a line elsewhere.
      entry('j-02', '2026-07-10', [['l-50', ACCOUNT, 500], ['l-51', ACCOUNT, -200], ['l-52', '1930', -300]]),
      // Same day, the later id with the earlier line id: the paged read meets j-04 first.
      entry('j-03', '2026-07-15', [['l-90', ACCOUNT, 1200], ['l-91', '1930', -1200]]),
      entry('j-04', '2026-07-15', [['l-05', ACCOUNT, -700], ['l-06', '1930', 700]]),
      // A storno pair: settles itself.
      entry('j-05', '2026-07-20', [['l-60', ACCOUNT, 4000], ['l-61', '1930', -4000]], {
        status: 'reversed',
        reversed_by_id: 'j-06',
      }),
      entry('j-06', '2026-07-21', [['l-30', ACCOUNT, -4000], ['l-31', '1930', 4000]], {
        source_type: 'storno',
        reverses_id: 'j-05',
      }),
      // An imported annulment pair: settled by content.
      entry('j-07', '2026-07-22', [['l-70', ACCOUNT, 333], ['l-71', '1930', -333]], { source_type: 'import' }),
      entry('j-08', '2026-07-22', [['l-20', ACCOUNT, -333], ['l-21', '1930', 333]], { source_type: 'import' }),
      // Suggested for a row.
      entry('j-09', '2026-08-12', [['l-80', ACCOUNT, 30000], ['l-81', '1930', -30000]]),
      // On the window's first and last day.
      entry('j-10', '2026-07-01', [['l-10', ACCOUNT, 18], ['l-11', '8314', -18]]),
      entry('j-11', CUTOFF, [['l-99', ACCOUNT, -55], ['l-98', '8423', 55]]),
      // A line on the account that moves nothing.
      entry('j-12', '2026-08-01', [['l-15', ACCOUNT, 0], ['l-16', '1930', 0]]),
      // Outside: a draft, a cancelled one, before the window, after the cutoff, not on the account.
      entry('j-13', '2026-08-02', [['l-25', ACCOUNT, 100], ['l-26', '1930', -100]], { status: 'draft' }),
      entry('j-14', '2026-08-03', [['l-35', ACCOUNT, 100], ['l-36', '1930', -100]], { status: 'cancelled' }),
      entry('j-15', '2026-06-30', [['l-45', ACCOUNT, 100], ['l-46', '1930', -100]]),
      entry('j-16', '2026-08-21', [['l-55', ACCOUNT, 100], ['l-56', '1930', -100]]),
      entry('j-17', '2026-08-05', [['l-65', '1930', 100], ['l-66', '3001', -100]]),
    ]
    wireBooks()
    const rows = [
      row('r-01', '2026-07-01', -9142, { journal_entry_id: 'j-01' }),
      row('r-02', '2026-08-12', 30000, { suggested_journal_entry_id: 'j-09' }),
      row('r-03', '2026-07-20', 4000, { journal_entry_id: 'j-05' }),
      row('r-04', '2026-08-14', 71106),
      row('r-05', '2026-07-12', -100, { is_ignored: true }),
      row('r-06', '2026-09-12', -5447, { status: 'upcoming' }),
    ]

    const { paged, oneCall, pagedWindowReads, oneCallWindowReads } = await bothWays(rows, 53395)

    expect(paged).not.toBeNull()
    expect(oneCall).toEqual(paged)
    // The books are really read: by date, and the same-day pair in the paged
    // read's order (j-04's line id comes first); the storno and annulment
    // pairs, the linked verifikat and the zero one are not listed.
    expect(paged!.items.unmatched_ledger.map((i) => i.item_id)).toEqual(['j-10', 'j-02', 'j-04', 'j-03', 'j-09', 'j-11'])
    expect(paged!.counts.matched).toBe(1)
    // The call replaced the paged window read, from the history start to the cutoff.
    expect(pagedWindowReads).toBe(1)
    expect(oneCallWindowReads).toBe(0)
    expect(fetchEntriesWithAccountLinesMock).toHaveBeenCalledTimes(1)
    expect(fetchEntriesWithAccountLinesMock.mock.calls[0][2]).toEqual({
      start: '2026-07-01',
      end: CUTOFF,
      accounts: [ACCOUNT],
      statuses: ['posted', 'reversed'],
      allLines: false,
    })
  })

  it('answers the same with an ingående balans as the history start', async () => {
    ledger = [
      entry('j-ib', '2026-01-01', [['l-01', ACCOUNT, 2500], ['l-02', '2099', -2500]], { source_type: 'opening_balance' }),
      entry('j-01', '2025-12-30', [['l-90', ACCOUNT, -800], ['l-91', '1930', 800]]),
      entry('j-02', '2026-02-12', [['l-30', ACCOUNT, -1200], ['l-31', '2731', 1200]]),
      entry('j-03', '2026-03-12', [['l-20', ACCOUNT, -1300], ['l-21', '2731', 1300]]),
      entry('j-04', '2026-03-12', [['l-80', ACCOUNT, 1300], ['l-81', '1930', -1300]]),
    ]
    wireBooks({ date: '2026-01-01', amount: 2500, entryIds: ['j-ib'] })
    const rows = [
      // Dated before the IB: the history starts at the IB.
      row('r-00', '2025-12-31', -800, { journal_entry_id: 'j-01' }),
      row('r-01', '2026-02-12', -1200, { journal_entry_id: 'j-02' }),
      row('r-02', '2026-03-12', -1300),
    ]

    const { paged, oneCall } = await bothWays(rows, 0)

    expect(paged).not.toBeNull()
    expect(oneCall).toEqual(paged)
    expect(fetchEntriesWithAccountLinesMock.mock.calls[0][2]).toMatchObject({ start: '2026-01-01', end: CUTOFF })
  })

  it('pages as before when there is no history start (no rows, no IB): the call is not made', async () => {
    ledger = [entry('j-01', '2026-05-02', [['l-01', ACCOUNT, 700], ['l-02', '1930', -700]])]
    wireBooks()

    const { paged, oneCall, oneCallWindowReads } = await bothWays([], 700)

    expect(oneCall).toEqual(paged)
    expect(fetchEntriesWithAccountLinesMock).not.toHaveBeenCalled()
    expect(oneCallWindowReads).toBe(1)
  })

  it('pages as before when the call fails, and answers the same', async () => {
    ledger = [
      entry('j-01', '2026-07-03', [['l-40', ACCOUNT, -9142], ['l-41', '2731', 9142]]),
      entry('j-02', '2026-07-10', [['l-50', ACCOUNT, 500], ['l-52', '1930', -500]]),
    ]
    wireBooks()
    const rows = [row('r-01', '2026-07-03', -9142, { journal_entry_id: 'j-01' })]

    fetchEntriesWithAccountLinesMock.mockResolvedValue(null)
    const paged = await getSkattekontoReconciliationStatus(supabaseFor(rows, -8642).supabase as never, COMPANY, {
      today: TODAY,
      account: ACCOUNT,
    })
    fetchEntriesWithAccountLinesMock.mockRejectedValue(new Error('get_entries_with_account_lines failed: timeout'))
    const failed = await getSkattekontoReconciliationStatus(supabaseFor(rows, -8642).supabase as never, COMPANY, {
      today: TODAY,
      account: ACCOUNT,
    })

    expect(failed).toEqual(paged)
    expect(failed?.items.unmatched_ledger.map((i) => i.item_id)).toEqual(['j-02'])
  })
})
