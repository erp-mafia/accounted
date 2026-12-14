/**
 * How long an approval waits for its booking: categorizeTransaction behind the
 * approval door (categorizeMatchedTransaction) against a database that takes
 * TRIP_MS for every statement, which is what prod's ~27 ms per round trip
 * makes of a booking (1.6 to 2.8 s on 2026-12-14, before the reads ran side
 * by side).
 *
 * The clock is virtual, so the answer does not depend on the machine: every
 * statement is one TRIP_MS timer, and the booking's critical path is the
 * virtual time it took, in trips. The service's own statements run on a table
 * mock; each helper it awaits with its own tests is a stand-in that costs the
 * sequential round trips it makes in prod (TRIPS, as counted in the code).
 *
 * Besides the time, the judge holds the order that matters: no verifikat is
 * written before every check that can refuse it has answered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResolver, type TableMockResult } from '@/tests/helpers'

const TRIP_MS = 25

/**
 * Sequential round trips each stand-in costs, as its code makes them when
 * nothing is found (the common booking). Before 2026-12-14 the duplicate probe
 * cost 5 (sibling row, settlement account, the twin's account and lines, the
 * covering lines, one after another) and the snapshot 4 (the rows, the
 * proposals' batch, the memory read, the document hashes).
 */
const TRIPS = {
  // The sibling row beside the settlement account; then the ledger twin (its account, its lines) beside the covering lines.
  detectBookingDuplicate: 3,
  // Chart read, BAS seed read.
  findUnresolvableAccounts: 1,
  // Period status and the company's lock date.
  checkPeriodLock: 2,
  // The proposals' batch, then the memory read; the entity type and document hashes beside them. The booking hands it the row.
  snapshotSuggestions: 2,
  // Fiscal period, voucher series, account ids, draft, lines, commit RPC, read back, its events.
  createTransactionJournalEntry: 8,
  recordDecisions: 1,
  // The row, its pinned document's anchor, matched inbox items.
  propagateUnderlagForBookedTransaction: 3,
  // The matcher's cash accounts and candidate rows.
  linkOtherAccountRows: 2,
  // The rule's read and its upsert.
  saveUserMappingRule: 2,
  // Template by key, the booked-on template, its upsert.
  upsertCounterpartyTemplate: 3,
  // event_log and the webhook fan-out, side by side, then the outbox.
  emit: 2,
} as const

type Trip = { label: string; start: number; end: number }
const trace: Trip[] = []

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** One round trip, recorded. */
async function trip(label: string): Promise<void> {
  const entry = { label, start: Date.now(), end: Number.NaN }
  trace.push(entry)
  await sleep(TRIP_MS)
  entry.end = Date.now()
}

/** A stand-in's sequential round trips, then its answer. */
async function costs<T>(label: keyof typeof TRIPS, answer: T): Promise<T> {
  for (let i = 0; i < TRIPS[label]; i++) await trip(label)
  return answer
}

const { createTxJE, request } = vi.hoisted(() => ({
  createTxJE: vi.fn(),
  // next/server after(): inside a request it keeps the work past the answer; outside one it throws, as Next's does.
  request: { open: false, after: [] as Array<Promise<unknown>> },
}))

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: Promise<unknown>) => {
    if (!request.open) throw new Error('`after` was called outside a request scope.')
    request.after.push(task)
  },
}))

vi.mock('@/lib/bookkeeping/transaction-entries', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/transaction-entries')>()),
  createTransactionJournalEntry: createTxJE,
}))
vi.mock('@/lib/transactions/booking-duplicate-detection', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/booking-duplicate-detection')>()),
  detectBookingDuplicate: () => costs('detectBookingDuplicate', null),
}))
vi.mock('@/lib/suggestion-log/record', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: (_s: unknown, companyId: string) => costs('snapshotSuggestions', { companyId, byTransaction: new Map() }),
  recordDecisions: () => costs('recordDecisions', undefined),
}))
vi.mock('@/lib/bookkeeping/account-validation', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: () => costs('findUnresolvableAccounts', []),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: () => costs('checkPeriodLock', { locked: false }),
}))
vi.mock('@/lib/transactions/inbox-underlag', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/inbox-underlag')>()),
  propagateUnderlagForBookedTransaction: () => costs('propagateUnderlagForBookedTransaction', undefined),
}))
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOtherAccountRows: () => costs('linkOtherAccountRows', { linked: 0, suggested: 0 }),
}))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  upsertCounterpartyTemplate: () => costs('upsertCounterpartyTemplate', undefined),
}))
vi.mock('@/lib/bookkeeping/mapping-engine', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/mapping-engine')>()),
  saveUserMappingRule: () => costs('saveUserMappingRule', undefined),
}))

import { categorizeMatchedTransaction } from '../categorize-core'
import { eventBus } from '@/lib/events'

const COMPANY_ID = 'company-1'
const TX_ID = 'tx-1'

const row = {
  id: TX_ID,
  company_id: COMPANY_ID,
  date: '2026-05-12',
  amount: -1250,
  currency: 'SEK',
  amount_sek: -1250,
  exchange_rate: 1,
  description: 'KONTORSBOLAGET',
  merchant_name: 'Kontorsbolaget',
  cash_account_id: null,
  document_id: null,
  journal_entry_id: null,
  transaction_voucher_links: [],
}

/** Tables and RPCs the booking reached that have no round trip modelled below: the judge refuses them. */
const unmodelled: string[] = []

/** The table mock with every statement one round trip on the virtual clock. */
function slowLedger() {
  const transactions: TableMockResult[] = [{ data: row }, { data: [{ ...row, journal_entry_id: 'je-1' }] }]
  const answers: Record<string, () => TableMockResult> = {
    // The row, then the compare-and-set that books it.
    transactions: () => (transactions.length > 1 ? transactions.shift()! : transactions[0]),
    // The booked-row gate: no posted verifikat booked from the row.
    journal_entries: () => ({ data: null }),
    company_settings: () => ({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1, vat_registered: true } }),
    cash_accounts: () => ({ data: [] }),
    fiscal_periods: () => ({ data: [{ id: 'fp-1' }] }),
  }
  const slow = (table: string, answer: () => TableMockResult): TableMockResolver => async () => {
    await trip(table)
    return answer()
  }
  const { supabase } = createTableMockSupabase(
    Object.fromEntries(Object.entries(answers).map(([table, answer]) => [table, slow(table, answer)])),
  )
  return {
    ...supabase,
    from: (table: string) => {
      if (!(table in answers)) unmodelled.push(table)
      return supabase.from(table)
    },
    rpc: (name: string, args?: unknown) => {
      unmodelled.push(`rpc:${name}`)
      return supabase.rpc(name, args)
    },
  }
}

/**
 * Runs the approval's booking to its answer on the virtual clock: its critical
 * path in trips, and when it answered.
 */
async function approve(): Promise<{ path: number; answeredAt: number; outcome: unknown }> {
  const start = Date.now()
  let end: number | null = null
  const booking = categorizeMatchedTransaction(slowLedger() as never, 'user-1', COMPANY_ID, TX_ID, {
    category: 'expense_office',
  }).finally(() => {
    end = Date.now()
  })
  for (let step = 0; end === null; step++) {
    if (step > 1000) throw new Error('the booking never answered')
    await vi.advanceTimersByTimeAsync(TRIP_MS)
  }
  const outcome = await booking
  // What runs after the answer (afterResponse) finishes too, before the next test.
  while (request.after.length > 0) {
    const pending = Promise.all(request.after.splice(0))
    let settled = false
    void pending.then(() => (settled = true))
    while (!settled) await vi.advanceTimersByTimeAsync(TRIP_MS)
  }
  // Every statement the booking made cost its round trip: none went unmodelled.
  expect(unmodelled).toEqual([])
  return { path: (end! - start) / TRIP_MS, answeredAt: end!, outcome }
}

/** When the learning's last round trip ended, once both learned. */
function learnedAt(): number {
  const learning = trace.filter((t) => t.label === 'saveUserMappingRule' || t.label === 'upsertCounterpartyTemplate')
  expect(new Set(learning.map((t) => t.label))).toEqual(new Set(['saveUserMappingRule', 'upsertCounterpartyTemplate']))
  return Math.max(...learning.map((t) => t.end))
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  trace.length = 0
  unmodelled.length = 0
  request.open = false
  request.after.length = 0
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  createTxJE.mockImplementation(() =>
    costs('createTransactionJournalEntry', { id: 'je-1', entry_date: row.date, lines: [] }),
  )
  vi.spyOn(eventBus, 'emit').mockImplementation(() => costs('emit', undefined))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('categorizeTransaction: the approval waits for the reads, not for one after another', () => {
  // 39 trips one after another before the reads ran side by side: 975 ms at 25 ms a trip.
  it('answers an approval in a request in at most 20 round trips, and learns after the answer', async () => {
    request.open = true
    const { path, answeredAt, outcome } = await approve()

    expect(outcome).toMatchObject({ data: { journal_entry_id: 'je-1' } })
    expect(path, `critical path ${path} trips (${trace.length} in all)`).toBeLessThanOrEqual(20)
    // What the booking teaches is learned all the same, after it answered.
    expect(learnedAt()).toBeGreaterThan(answeredAt)
  })

  it('awaits the learning where there is no request (a script, a test), in at most 25 round trips', async () => {
    const { path, answeredAt, outcome } = await approve()

    expect(outcome).toMatchObject({ data: { journal_entry_id: 'je-1' } })
    expect(path, `critical path ${path} trips (${trace.length} in all)`).toBeLessThanOrEqual(25)
    expect(learnedAt()).toBeLessThanOrEqual(answeredAt)
  })

  it('writes the verifikat only after every check that can refuse it has answered', async () => {
    await approve()

    const booked = trace.find((t) => t.label === 'createTransactionJournalEntry')
    expect(booked).toBeDefined()
    const checks = trace.filter((t) =>
      ['detectBookingDuplicate', 'findUnresolvableAccounts', 'checkPeriodLock', 'snapshotSuggestions', 'journal_entries', 'company_settings', 'fiscal_periods', 'cash_accounts'].includes(t.label),
    )
    expect(checks.length).toBeGreaterThan(0)
    for (const check of checks.filter((c) => c.start < booked!.start)) {
      expect(check.end, `${check.label} answered before the verifikat`).toBeLessThanOrEqual(booked!.start)
    }
    // No check starts once the verifikat is on its way.
    expect(checks.filter((c) => c.start >= booked!.start).map((c) => c.label)).toEqual([])
  })
})
