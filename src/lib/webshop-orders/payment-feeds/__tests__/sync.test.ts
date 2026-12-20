import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { PaymentFeedPayout, PaymentFeedTransaction } from '@accounted/connect-contract'
import type { IngestResult, RawTransaction } from '@/types'
import {
  MAX_RESUMED_RUNS,
  PENDING_MEMORY_DAYS,
  cursorAfterWindow,
  PAYMENT_FEED_PAYOUT_OVERLAP_DAYS,
  feedStartDay,
  feedWindows,
  resolvePaymentFeedCursors,
  syncPaymentFeedConnection,
  unitsInTurn,
  type PaymentFeedSyncOptions,
} from '../sync'
import { createFakeDb, type FakeDb } from './fake-db'
import { CONNECT_CONFIG, SERVER_TIME, feedInvoice, feedPayout, feedTransaction } from './fixtures'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never
const COMPANY = 'company-1'
const CASH_SEK = '11111111-1111-4111-8111-111111111111'
const CASH_EUR = '22222222-2222-4222-8222-222222222222'
// 11:00 Swedish time on 2026-12-14.
const NOW = new Date('2026-12-14T10:00:00Z')
const TODAY = '2026-12-14'
const HANDLE = 'pf_handle_abcdefghijklmnop'

function connectionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conn-1',
    company_id: COMPANY,
    provider: 'examplepay',
    provider_name: 'Examplepay',
    route: 'connect',
    merchant_ref: 'M100',
    merchant_name: 'Exempelbutiken AB',
    feeds: ['transactions'],
    accounts: [{ ref: 'acc-sek', currency: 'SEK', name: 'SEK' }],
    connection_handle: HANDLE,
    status: 'active',
    health: 'ok',
    health_code: null,
    next_run_at: NOW.toISOString(),
    lease_until: new Date(0).toISOString(),
    last_success_at: null,
    last_error_code: null,
    last_error_at: null,
    failures_in_row: 0,
    settings: { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-12-01' }] },
    cursors: {},
    created_by: 'user-1',
    created_at: '2026-12-10T08:00:00.000Z',
    ended_by: null,
    ended_at: null,
    ...overrides,
  }
}

type Call = { path: string; body: Record<string, unknown> }

/** A Connect stand-in: `answer` is asked per call, in order, and every call is kept. */
function connect(answer: (call: Call, index: number) => Response) {
  const calls: Call[] = []
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const call = { path: new URL(url).pathname.replace('/api/connect/payment-feeds', ''), body: JSON.parse(init.body as string) as Record<string, unknown> }
    calls.push(call)
    expect((init.headers as Record<string, string>)['X-Connector-Connection']).toBe(HANDLE)
    return answer(call, calls.length - 1)
  })
  return { calls, deps: { config: CONNECT_CONFIG, fetch: fetchImpl as unknown as typeof fetch } }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers })

function transactionsAnswer(rows: PaymentFeedTransaction[], over: Record<string, unknown> = {}) {
  return json({ accountRef: 'acc-sek', transactions: rows, rawPages: ['{"page":1}'], skippedPending: 0, more: false, nextCursor: null, fetchedAt: SERVER_TIME, ...over })
}

function payoutsAnswer(payouts: PaymentFeedPayout[], over: Record<string, unknown> = {}) {
  return json({ payouts, more: false, nextCursor: null, fetchedAt: SERVER_TIME, ...over })
}

const refusal = (code: string, status: number, retryable: boolean, headers: Record<string, string> = {}) =>
  json({ error: 'refused', code, retryable }, status, headers)

let db: FakeDb
let ingested: Array<{ rows: RawTransaction[]; options: unknown; userId: string }>
let ingestErrors = 0
const ingest: NonNullable<PaymentFeedSyncOptions['ingest']> = async (_client, _companyId, userId, rows, options) => {
  ingested.push({ rows, options, userId })
  return { imported: rows.length - ingestErrors, duplicates: 0, reconciled: 0, auto_categorized: 0, auto_matched_invoices: 0, errors: ingestErrors, transaction_ids: [] } as IngestResult
}
const archive = vi.fn(async ({ pages }: { pages: readonly string[] }) => pages.map((_page, i) => `doc-${i}`))
const storePayouts = vi.fn(async (..._args: unknown[]) => {})
const importReport = vi.fn()

function run(deps: ReturnType<typeof connect>['deps'], over: Partial<PaymentFeedSyncOptions> = {}) {
  return syncPaymentFeedConnection(db.client as unknown as SupabaseClient, 'conn-1', {
    now: NOW,
    log,
    connect: deps,
    ingest,
    archive: archive as never,
    storePayouts: storePayouts as never,
    importReport: importReport as never,
    ...over,
  })
}

const stored = () => db.tables.payment_feed_connections[0]

beforeEach(() => {
  vi.clearAllMocks()
  ingested = []
  ingestErrors = 0
  db = createFakeDb({
    payment_feed_connections: [connectionRow()],
    company_members: [{ company_id: COMPANY, user_id: 'user-1', role: 'member', created_at: '2026-01-02' }],
    cash_accounts: [
      { id: CASH_SEK, company_id: COMPANY, currency: 'SEK', ledger_account: '1941', bank_connection_id: null, kind: 'bank', payment_provider: null },
      { id: CASH_EUR, company_id: COMPANY, currency: 'EUR', ledger_account: '1942', bank_connection_id: null, kind: 'bank', payment_provider: null },
    ],
  })
})

describe('where a run starts and how it windows', () => {
  it('starts at the first day when nothing is read, or when the first day moved earlier than where the reading began', () => {
    expect(feedStartDay('2026-12-01', null)).toBe('2026-12-01')
    expect(feedStartDay('2026-11-01', { from: '2026-12-01', through: '2026-12-10' })).toBe('2026-11-01')
  })

  it('reads the last three days again, never from before the first day', () => {
    expect(feedStartDay('2026-12-01', { from: '2026-12-01', through: '2026-12-10' })).toBe('2026-12-08')
    expect(feedStartDay('2026-12-10', { from: '2026-12-10', through: '2026-12-10' })).toBe('2026-12-10')
    // A first day moved later than what is read skips the days between.
    expect(feedStartDay('2026-12-12', { from: '2026-12-01', through: '2026-12-05' })).toBe('2026-12-12')
  })

  it('reads the last fourteen days of payouts again', () => {
    expect(feedStartDay('2026-11-01', { from: '2026-11-01', through: '2026-12-14' }, PAYMENT_FEED_PAYOUT_OVERLAP_DAYS)).toBe('2026-12-01')
    expect(feedStartDay('2026-12-05', { from: '2026-12-05', through: '2026-12-14' }, PAYMENT_FEED_PAYOUT_OVERLAP_DAYS)).toBe('2026-12-05')
  })

  it('cuts the days through today into windows of at most 31 days', () => {
    expect(feedWindows('2026-12-08', '2026-12-14')).toEqual([{ dateFrom: '2026-12-08', dateTo: '2026-12-14' }])
    expect(feedWindows('2026-10-01', '2026-12-14')).toEqual([
      { dateFrom: '2026-10-01', dateTo: '2026-10-31' },
      { dateFrom: '2026-11-01', dateTo: '2026-12-01' },
      { dateFrom: '2026-12-02', dateTo: '2026-12-14' },
    ])
    expect(feedWindows('2026-12-14', '2026-12-14')).toEqual([{ dateFrom: '2026-12-14', dateTo: '2026-12-14' }])
    expect(feedWindows('2026-12-15', '2026-12-14')).toEqual([])
  })

  it('reads stored cursors, and anything else as nothing read', () => {
    expect(resolvePaymentFeedCursors(null)).toEqual({
      transactions: [],
      payouts: null,
      reports: [],
      open: [],
      stopped_in: null,
      pending: [],
      refused_reports: [],
      booked: null,
    })
    expect(
      resolvePaymentFeedCursors({
        transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: '2026-12-10' }, { ref: 'bad', from: 'x', through: 'y' }, 7],
        payouts: { from: '2026-12-01', through: '2026-12-09' },
        reports: [
          { reference: 'PAY1', sha256: 'a'.repeat(64), payout_date: '2026-12-09' },
          { reference: 'PAY2' },
          { reference: 'PAY3', sha256: 'b'.repeat(64), payout_date: '2026-12-10', no_consumer_vat: true },
          // Only the mark a run writes is one.
          { reference: 'PAY4', sha256: 'c'.repeat(64), payout_date: '2026-12-10', no_consumer_vat: 'yes' },
        ],
        open: [
          { feed: 'transactions', ref: 'acc-sek', from: '2026-10-01', dateFrom: '2026-10-01', dateTo: '2026-10-31', cursor: 'page-3', resumed: 2 },
          // A second entry for one balance, an entry without a cursor and one of no feed are not states a run writes.
          { feed: 'transactions', ref: 'acc-sek', from: '2026-10-01', dateFrom: '2026-11-01', dateTo: '2026-12-01', cursor: 'page-9', resumed: 0 },
          { feed: 'payouts', ref: null, from: '2026-10-01', dateFrom: '2026-10-01', dateTo: '2026-10-31', cursor: '', resumed: 0 },
          { feed: 'orders', ref: null, from: '2026-10-01', dateFrom: '2026-10-01', dateTo: '2026-10-31', cursor: 'x', resumed: 0 },
        ],
        stopped_in: { feed: 'payouts', ref: null },
        pending: [{ ref: 'acc-sek', day: '2026-12-08' }, { ref: 'acc-sek', day: '2026-12-01' }, { ref: 'acc-eur', day: 'soon' }, 'x'],
        refused_reports: [
          { reference: 'PAY9', sha256: 'd'.repeat(64), payout_date: '2026-12-09', code: 'KUSTOM_SETTLEMENT_TOTALS_MISMATCH', retry_at: '2026-12-15T10:00:00.000Z' },
          { reference: 'PAY9', sha256: 'e'.repeat(64), payout_date: '2026-12-09', code: 'X', retry_at: '2026-12-15T10:00:00.000Z' },
          { reference: 'PAY8', sha256: 'e'.repeat(64), payout_date: '2026-12-09', code: 'X', retry_at: 'tomorrow' },
        ],
        booked: { at: '2026-12-14T09:30:00.123456+00:00', id: '44444444-4444-4444-8444-444444444444', waiting: ['tx-2', 7, ''] },
      }),
    ).toEqual({
      transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: '2026-12-10' }],
      payouts: { from: '2026-12-01', through: '2026-12-09' },
      reports: [
        { reference: 'PAY1', sha256: 'a'.repeat(64), payout_date: '2026-12-09' },
        { reference: 'PAY3', sha256: 'b'.repeat(64), payout_date: '2026-12-10', no_consumer_vat: true },
        { reference: 'PAY4', sha256: 'c'.repeat(64), payout_date: '2026-12-10' },
      ],
      open: [{ feed: 'transactions', ref: 'acc-sek', from: '2026-10-01', dateFrom: '2026-10-01', dateTo: '2026-10-31', cursor: 'page-3', resumed: 2, pending: 0 }],
      stopped_in: { feed: 'payouts', ref: null },
      pending: [{ ref: 'acc-sek', day: '2026-12-08' }],
      refused_reports: [
        { reference: 'PAY9', sha256: 'd'.repeat(64), payout_date: '2026-12-09', code: 'KUSTOM_SETTLEMENT_TOTALS_MISMATCH', retry_at: '2026-12-15T10:00:00.000Z' },
      ],
      booked: { at: '2026-12-14T09:30:00.123456+00:00', id: '44444444-4444-4444-8444-444444444444', waiting: ['tx-2'] },
    })
    // It goes into a filter as it stands: what is not a timestamp and an id is nothing.
    expect(resolvePaymentFeedCursors({ booked: { at: '2026-12-14),id.gt.0', id: '44444444-4444-4444-8444-444444444444' } }).booked).toBeNull()
    expect(resolvePaymentFeedCursors({ booked: { at: '2026-12-14T09:30:00Z', id: 'x,or(1)' } }).booked).toBeNull()
  })

  it('reads the units in turn: after a run that stopped on its budget, the others first and the one it stopped in last', () => {
    const units = [
      { feed: 'transactions' as const, ref: 'a' },
      { feed: 'transactions' as const, ref: 'b' },
      { feed: 'payouts' as const, ref: null },
    ]
    const refs = (order: typeof units) => order.map((unit) => unit.ref ?? 'payouts')
    expect(refs(unitsInTurn(units, null))).toEqual(['a', 'b', 'payouts'])
    expect(refs(unitsInTurn(units, { feed: 'transactions', ref: 'a' }))).toEqual(['b', 'payouts', 'a'])
    expect(refs(unitsInTurn(units, { feed: 'transactions', ref: 'b' }))).toEqual(['payouts', 'a', 'b'])
    expect(refs(unitsInTurn(units, { feed: 'payouts', ref: null }))).toEqual(['a', 'b', 'payouts'])
    // A unit the connection no longer has changes nothing.
    expect(refs(unitsInTurn(units, { feed: 'transactions', ref: 'gone' }))).toEqual(['a', 'b', 'payouts'])
  })
})

describe('the lease', () => {
  it('leaves a connection another run holds, and one that is not active', async () => {
    const { calls, deps } = connect(() => transactionsAnswer([]))
    stored().lease_until = new Date(NOW.getTime() + 60_000).toISOString()
    expect(await run(deps)).toMatchObject({ status: 'locked' })
    stored().lease_until = new Date(0).toISOString()
    stored().status = 'reconnect_required'
    expect(await run(deps)).toMatchObject({ status: 'inactive' })
    expect(calls).toEqual([])
  })

  it('is released when the run ends, with the next run six hours on', async () => {
    const { deps } = connect(() => transactionsAnswer([]))
    expect(await run(deps)).toMatchObject({ status: 'synced' })
    expect(stored()).toMatchObject({
      lease_until: new Date(0).toISOString(),
      health: 'ok',
      health_code: null,
      failures_in_row: 0,
      last_success_at: NOW.toISOString(),
      next_run_at: new Date(NOW.getTime() + 6 * 60 * 60 * 1000).toISOString(),
    })
  })
})

describe('a connection written while a run reads it', () => {
  const DUE_NOW = '2026-12-14T10:00:30.000Z'

  it('stays due at once after a settings save: the release does not push its next run hours ahead', async () => {
    const { deps } = connect(() => {
      // What the settings write does, while this run is reading.
      stored().settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-11-01' }] }
      stored().next_run_at = DUE_NOW
      return transactionsAnswer([feedTransaction()])
    })
    expect(await run(deps)).toMatchObject({ status: 'synced', transactions: { imported: 1 } })
    expect(stored()).toMatchObject({
      next_run_at: DUE_NOW,
      lease_until: new Date(0).toISOString(),
      status: 'active',
      health: 'ok',
      last_success_at: NOW.toISOString(),
    })
    // What the run read is kept all the same.
    expect(stored().cursors).toMatchObject({ transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: TODAY }] })

    // The next run reads by the new choice, and then takes its usual pace.
    stored().lease_until = new Date(0).toISOString()
    const next = connect(() => transactionsAnswer([]))
    await run(next.deps)
    expect(next.calls.map((call) => call.body.dateFrom)).toEqual(['2026-11-01', '2026-12-02'])
    expect(stored().next_run_at).toBe(new Date(NOW.getTime() + 6 * 60 * 60 * 1000).toISOString())
  })

  it('stays due at once after a save also when the run failed and would have backed off', async () => {
    const { deps } = connect(() => {
      stored().next_run_at = DUE_NOW
      return refusal('CONNECTOR_PAYMENT_FEEDS_PROVIDER_ERROR', 502, true)
    })
    expect(await run(deps)).toMatchObject({ status: 'failed' })
    expect(stored()).toMatchObject({ next_run_at: DUE_NOW, health: 'degraded', failures_in_row: 1, lease_until: new Date(0).toISOString() })
  })

  it('keeps the status a reconnect gave it when the run it interrupted was refused on the old handle', async () => {
    const { deps } = connect(() => {
      // A person connects again while the run reads: a new handle, active, due at once.
      stored().connection_handle = 'pf_new_handle_abcdefghijklmnop'
      stored().status = 'active'
      stored().next_run_at = DUE_NOW
      return refusal('CONNECTOR_PAYMENT_FEEDS_RECONNECT_REQUIRED', 409, false)
    })
    expect(await run(deps)).toMatchObject({ status: 'failed', errorCode: 'CONNECTOR_PAYMENT_FEEDS_RECONNECT_REQUIRED' })
    // Not parked as waiting for a reconnect that has just been made: the next run reads with the new handle.
    expect(stored()).toMatchObject({ status: 'active', next_run_at: DUE_NOW, connection_handle: 'pf_new_handle_abcdefghijklmnop' })
  })
})

describe('transactions', () => {
  it('reads from the first day through today and binds the rows to the chosen cash account, as the Stripe feed does', async () => {
    const { calls, deps } = connect(() => transactionsAnswer([feedTransaction(), feedTransaction({ id: 'tx-2', kind: 'fee', amount: -12.5, relatedId: 'tx-1' })]))
    const result = await run(deps)
    expect(calls).toEqual([{ path: '/transactions', body: { accountRef: 'acc-sek', dateFrom: '2026-12-01', dateTo: TODAY } }])
    expect(result).toMatchObject({ status: 'synced', transactions: { accounts: 1, imported: 2, errors: 0, otherCurrency: 0 } })
    expect(ingested).toHaveLength(1)
    expect(ingested[0].userId).toBe('user-1')
    expect(ingested[0].options).toEqual({
      settlementAccount: '1941',
      settlementCashAccountId: CASH_SEK,
      skipAutoCategorization: true,
      stableExternalIds: true,
    })
    expect(ingested[0].rows.map((row) => [row.external_id, row.amount, row.import_source, row.raw_document_id])).toEqual([
      ['pf_examplepay_M100_acc-sek_tx-1', 1250, 'payment_feed', 'doc-0'],
      ['pf_examplepay_M100_acc-sek_tx-2', -12.5, 'payment_feed', 'doc-0'],
    ])
    expect(stored().cursors).toEqual({
      transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: TODAY }],
      payouts: null,
      reports: [],
      open: [],
      stopped_in: null,
      pending: [],
      refused_reports: [],
      booked: null,
    })
  })

  it('archives the raw pages before the rows are stored', async () => {
    const { deps } = connect(() => transactionsAnswer([feedTransaction()], { rawPages: ['{"page":1}', '{"page":2}'] }))
    await run(deps)
    expect(archive).toHaveBeenCalledTimes(1)
    expect(archive.mock.calls[0][0]).toMatchObject({
      companyId: COMPANY,
      userId: 'user-1',
      connectionId: 'conn-1',
      provider: 'examplepay',
      accountRef: 'acc-sek',
      pages: ['{"page":1}', '{"page":2}'],
    })
  })

  it('starts three days back on the next run, and reads a long gap window by window', async () => {
    stored().cursors = { transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: '2026-12-10' }] }
    const next = connect(() => transactionsAnswer([]))
    await run(next.deps)
    expect(next.calls.map((call) => call.body)).toEqual([{ accountRef: 'acc-sek', dateFrom: '2026-12-08', dateTo: TODAY }])

    stored().cursors = {}
    stored().settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-10-01' }] }
    const long = connect(() => transactionsAnswer([]))
    await run(long.deps)
    expect(long.calls.map((call) => [call.body.dateFrom, call.body.dateTo])).toEqual([
      ['2026-10-01', '2026-10-31'],
      ['2026-11-01', '2026-12-01'],
      ['2026-12-02', TODAY],
    ])
    expect(stored().cursors).toMatchObject({ transactions: [{ ref: 'acc-sek', from: '2026-10-01', through: TODAY }] })
  })

  it('starts over from a first day moved earlier than where the reading began', async () => {
    stored().cursors = { transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: '2026-12-13' }] }
    stored().settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-11-20' }] }
    const { calls, deps } = connect(() => transactionsAnswer([]))
    await run(deps)
    expect(calls.map((call) => call.body.dateFrom)).toEqual(['2026-11-20'])
    expect(stored().cursors).toMatchObject({ transactions: [{ ref: 'acc-sek', from: '2026-11-20', through: TODAY }] })
  })

  it('reads from the day the connection was made when no first day is chosen', async () => {
    stored().settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: null }] }
    const { calls, deps } = connect(() => transactionsAnswer([]))
    await run(deps)
    expect(calls.map((call) => call.body.dateFrom)).toEqual(['2026-12-10'])
  })

  it('follows more and nextCursor to the end of a window before the window counts as read', async () => {
    const { calls, deps } = connect((_call, index) =>
      index === 0
        ? transactionsAnswer([feedTransaction()], { more: true, nextCursor: 'page-2' })
        : transactionsAnswer([feedTransaction({ id: 'tx-2' })]),
    )
    const result = await run(deps)
    expect(calls.map((call) => call.body.cursor ?? null)).toEqual([null, 'page-2'])
    expect(result.transactions.imported).toBe(2)
    expect(stored().cursors).toMatchObject({ transactions: [{ through: TODAY }] })
  })

  it('does not count a window as read when Connect says more rows wait but names no cursor', async () => {
    const { deps } = connect(() => transactionsAnswer([feedTransaction()], { more: true, nextCursor: null }))
    expect(await run(deps)).toMatchObject({ status: 'failed', errorCode: 'PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR', retryable: false })
    expect(stored().cursors).toMatchObject({ transactions: [] })
    expect(stored()).toMatchObject({ health: 'action_required', lease_until: new Date(0).toISOString() })
  })

  it('reads no balance without a cash account, and none whose cash account is in another currency or gone', async () => {
    stored().accounts = [
      { ref: 'acc-sek', currency: 'SEK', name: null },
      { ref: 'acc-eur', currency: 'EUR', name: null },
      { ref: 'acc-usd', currency: 'USD', name: null },
    ]
    stored().settings = {
      accounts: [
        { ref: 'acc-sek', cash_account_id: null, sync_from: '2026-12-01' },
        { ref: 'acc-eur', cash_account_id: CASH_SEK, sync_from: '2026-12-01' },
        { ref: 'acc-usd', cash_account_id: '44444444-4444-4444-8444-444444444444', sync_from: '2026-12-01' },
      ],
    }
    const { calls, deps } = connect(() => transactionsAnswer([]))
    const result = await run(deps)
    expect(calls).toEqual([])
    expect(result).toMatchObject({ status: 'synced', transactions: { accounts: 0, unmapped: 1, unreadable: 2 } })
  })

  it('needs a person when a chosen account can no longer take the rows, reads everything else, and is healthy again once another is chosen', async () => {
    stored().provider = 'kustom'
    stored().feeds = ['transactions', 'payouts']
    stored().accounts = [
      { ref: 'acc-sek', currency: 'SEK', name: null },
      { ref: 'acc-eur', currency: 'EUR', name: null },
    ]
    stored().settings = {
      accounts: [
        { ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-12-01' },
        { ref: 'acc-eur', cash_account_id: CASH_EUR, sync_from: '2026-12-01' },
      ],
      payouts_from: '2026-12-01',
    }
    // A bank connection has come to feed the account chosen for the SEK balance.
    db.tables.cash_accounts[0].bank_connection_id = 'bank-connection-1'
    const answer = (call: Call) =>
      call.path === '/payouts'
        ? payoutsAnswer([feedPayout()])
        : json({ accountRef: 'acc-eur', transactions: [], rawPages: [], skippedPending: 0, more: false, nextCursor: null, fetchedAt: SERVER_TIME })
    const first = connect(answer)
    const result = await run(first.deps)
    expect(first.calls.map((call) => call.body.accountRef ?? call.path)).toEqual(['acc-eur', '/payouts'])
    expect(result).toMatchObject({
      status: 'synced',
      attention: { health: 'action_required', code: 'PAYMENT_FEED_CASH_ACCOUNT_UNUSABLE' },
      transactions: { accounts: 1, unreadable: 1 },
      payouts: { stored: 1 },
    })
    expect(stored()).toMatchObject({
      status: 'active',
      health: 'action_required',
      health_code: 'PAYMENT_FEED_CASH_ACCOUNT_UNUSABLE',
      failures_in_row: 0,
      // Read at its usual pace meanwhile: nothing failed.
      next_run_at: new Date(NOW.getTime() + 6 * 60 * 60 * 1000).toISOString(),
    })
    const errors = (log as unknown as { error: { mock: { calls: unknown[][] } } }).error.mock.calls
    expect(errors).toEqual([[expect.stringContaining('needs action'), expect.objectContaining({ code: 'PAYMENT_FEED_CASH_ACCOUNT_UNUSABLE' })]])

    // Said once, not by every run after it.
    stored().lease_until = new Date(0).toISOString()
    await run(connect(answer).deps)
    expect(errors).toHaveLength(1)

    stored().lease_until = new Date(0).toISOString()
    db.tables.cash_accounts[0].bank_connection_id = null
    const healed = await run(connect((call) => (call.path === '/payouts' ? payoutsAnswer([]) : transactionsAnswer([]))).deps)
    expect(healed.attention).toBeUndefined()
    expect(stored()).toMatchObject({ health: 'ok', health_code: null })
  })

  it.each([
    ['a bank connection has come to feed', { bank_connection_id: 'bank-connection-1' }],
    ['has become a company card', { kind: 'card' }],
    ["is marked as another provider's balance", { payment_provider: 'stripe' }],
    ['was switched off', { enabled: false }],
  ])('reads no balance onto an account that %s since it was chosen', async (_what, change) => {
    Object.assign(db.tables.cash_accounts[0], change)
    const { calls, deps } = connect(() => transactionsAnswer([feedTransaction()]))
    const result = await run(deps)
    expect(calls).toEqual([])
    expect(ingested).toEqual([])
    expect(result).toMatchObject({
      status: 'synced',
      attention: { health: 'action_required', code: 'PAYMENT_FEED_CASH_ACCOUNT_UNUSABLE' },
      transactions: { accounts: 0, unreadable: 1 },
    })
    expect(stored()).toMatchObject({ health: 'action_required', health_code: 'PAYMENT_FEED_CASH_ACCOUNT_UNUSABLE' })
  })

  it('never inserts a row in another currency than the cash account', async () => {
    const { deps } = connect(() => transactionsAnswer([feedTransaction(), feedTransaction({ id: 'tx-eur', currency: 'EUR', amount: 100 })]))
    const result = await run(deps)
    expect(result.transactions).toMatchObject({ imported: 1, otherCurrency: 1 })
    expect(ingested[0].rows.map((row) => row.external_id)).toEqual(['pf_examplepay_M100_acc-sek_tx-1'])

    stored().lease_until = new Date(0).toISOString()
    stored().cursors = {}
    ingested = []
    const onlyOther = connect(() => transactionsAnswer([feedTransaction({ id: 'tx-eur', currency: 'EUR', amount: 100 })]))
    expect((await run(onlyOther.deps)).transactions).toMatchObject({ imported: 0, otherCurrency: 1 })
    expect(ingested).toEqual([])
  })

  it('keeps the window unread when a row could not be stored, and tries again after a backoff', async () => {
    ingestErrors = 1
    const { deps } = connect(() => transactionsAnswer([feedTransaction(), feedTransaction({ id: 'tx-2' })]))
    const result = await run(deps)
    expect(result).toMatchObject({ status: 'failed', errorCode: 'PAYMENT_FEED_STORE_FAILED', retryable: true, transactions: { errors: 1 } })
    expect(stored().cursors).toMatchObject({ transactions: [] })
    expect(stored()).toMatchObject({
      health: 'degraded',
      health_code: 'PAYMENT_FEED_STORE_FAILED',
      failures_in_row: 1,
      next_run_at: new Date(NOW.getTime() + 15 * 60 * 1000).toISOString(),
    })
  })

  it('stops on its call budget with what it has read, and is due again at the next tick', async () => {
    stored().settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-10-01' }] }
    const { calls, deps } = connect(() => transactionsAnswer([]))
    const result = await run(deps, { maxCalls: 2 })
    expect(calls).toHaveLength(2)
    expect(result).toMatchObject({ status: 'synced', stoppedEarly: true })
    expect(stored().cursors).toMatchObject({ transactions: [{ ref: 'acc-sek', from: '2026-10-01', through: '2026-12-01' }] })
    expect(stored().next_run_at).toBe(new Date(NOW.getTime() + 10 * 60 * 1000).toISOString())
  })

  it('stores the rows as the member who connected, or as the first owner once that member has left', async () => {
    db.tables.company_members = [
      { company_id: COMPANY, user_id: 'owner-2', role: 'owner', created_at: '2026-02-01' },
      { company_id: 'company-2', user_id: 'user-1', role: 'owner', created_at: '2026-01-01' },
    ]
    const { deps } = connect(() => transactionsAnswer([feedTransaction()]))
    await run(deps)
    expect(ingested[0].userId).toBe('owner-2')

    db.tables.company_members = []
    stored().lease_until = new Date(0).toISOString()
    expect(await run(deps)).toMatchObject({ status: 'failed', errorCode: 'PAYMENT_FEED_NO_OWNER' })
  })
})

describe('a window one run cannot finish', () => {
  /** A page of the balance that says more waits after it, under the cursor `next`. */
  const pageWithMore = (id: string, next: string) => transactionsAnswer([feedTransaction({ id })], { more: true, nextCursor: next })
  const withPayouts = () => {
    stored().provider = 'kustom'
    stored().feeds = ['transactions', 'payouts']
    stored().accounts = [
      { ref: 'acc-sek', currency: 'SEK', name: null },
      { ref: 'acc-eur', currency: 'EUR', name: null },
    ]
    stored().settings = {
      accounts: [
        { ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-12-01' },
        { ref: 'acc-eur', cash_account_id: CASH_EUR, sync_from: '2026-12-01' },
      ],
      payouts_from: '2026-12-01',
    }
  }
  const nextRun = () => {
    stored().lease_until = new Date(0).toISOString()
  }

  it('is gone on with from the page it stopped before, never from page one', async () => {
    const first = connect((_call, index) => pageWithMore(`tx-${index + 1}`, `page-${index + 2}`))
    const stopped = await run(first.deps, { maxCalls: 2 })
    expect(first.calls.map((call) => call.body.cursor ?? null)).toEqual([null, 'page-2'])
    expect(stopped).toMatchObject({ status: 'synced', stoppedEarly: true, transactions: { imported: 2 } })
    expect(stored().cursors).toMatchObject({
      transactions: [],
      open: [{ feed: 'transactions', ref: 'acc-sek', from: '2026-12-01', dateFrom: '2026-12-01', dateTo: TODAY, cursor: 'page-3', resumed: 0 }],
      stopped_in: { feed: 'transactions', ref: 'acc-sek' },
    })
    expect(stored().next_run_at).toBe(new Date(NOW.getTime() + 10 * 60 * 1000).toISOString())

    nextRun()
    const second = connect(() => transactionsAnswer([feedTransaction({ id: 'tx-3' })]))
    const finished = await run(second.deps, { maxCalls: 2 })
    expect(second.calls.map((call) => call.body)).toEqual([{ accountRef: 'acc-sek', dateFrom: '2026-12-01', dateTo: TODAY, cursor: 'page-3' }])
    expect(finished).toMatchObject({ status: 'synced', transactions: { imported: 1 } })
    expect(finished.stoppedEarly).toBeUndefined()
    expect(stored().cursors).toMatchObject({
      transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: TODAY }],
      open: [],
      stopped_in: null,
    })
    expect(ingested.flatMap((batch) => batch.rows.map((row) => row.external_id))).toEqual([
      'pf_examplepay_M100_acc-sek_tx-1',
      'pf_examplepay_M100_acc-sek_tx-2',
      'pf_examplepay_M100_acc-sek_tx-3',
    ])
  })

  it('keeps the page it stands at through a run that is killed: each stored page is saved before the next is read', async () => {
    const { deps } = connect((_call, index) => {
      if (index === 1) return refusal('CONNECTOR_PAYMENT_FEEDS_PROVIDER_ERROR', 502, true)
      return pageWithMore('tx-1', 'page-2')
    })
    expect(await run(deps)).toMatchObject({ status: 'failed', retryable: true })
    expect(stored().cursors).toMatchObject({ open: [{ ref: 'acc-sek', cursor: 'page-2', resumed: 0 }] })
  })

  it('lets the other balances and the payouts go first in the run after one that stopped on its budget', async () => {
    withPayouts()
    const answer = (call: Call) => {
      if (call.path === '/payouts') return payoutsAnswer([feedPayout()])
      if (call.body.accountRef === 'acc-eur') return json({ accountRef: 'acc-eur', transactions: [], rawPages: [], skippedPending: 0, more: false, nextCursor: null, fetchedAt: SERVER_TIME })
      return pageWithMore(`tx-${String(call.body.cursor ?? 'first')}`, `after-${String(call.body.cursor ?? 'first')}`)
    }
    const first = connect(answer)
    await run(first.deps, { maxCalls: 2 })
    // The whole budget went on the first balance: the other one and the payouts were not reached.
    expect(first.calls.map((call) => call.body.accountRef ?? call.path)).toEqual(['acc-sek', 'acc-sek'])
    expect(stored().cursors).toMatchObject({ stopped_in: { feed: 'transactions', ref: 'acc-sek' } })

    nextRun()
    const second = connect(answer)
    const result = await run(second.deps, { maxCalls: 3 })
    expect(second.calls.map((call) => call.body.accountRef ?? call.path)).toEqual(['acc-eur', '/payouts', 'acc-sek'])
    // The first balance goes on from where it stood.
    expect(second.calls[2].body.cursor).toBe('after-after-first')
    expect(result).toMatchObject({ stoppedEarly: true, payouts: { stored: 1 } })
    expect(stored().cursors).toMatchObject({
      transactions: [{ ref: 'acc-eur', through: TODAY }],
      payouts: { through: TODAY },
      open: [{ ref: 'acc-sek', resumed: 1 }],
      stopped_in: { feed: 'transactions', ref: 'acc-sek' },
    })
  })

  it(`shows on the connection once ${MAX_RESUMED_RUNS} runs have gone on with it and it is still unfinished`, async () => {
    // A service that answers "more" for ever, each time under a new cursor.
    let page = 0
    const endless = () => connect(() => pageWithMore(`tx-${++page}`, `page-${page + 1}`))
    await run(endless().deps, { maxCalls: 1 })
    for (let resumed = 1; resumed < MAX_RESUMED_RUNS; resumed += 1) {
      nextRun()
      const result = await run(endless().deps, { maxCalls: 1 })
      expect(result.attention).toBeUndefined()
      expect(stored()).toMatchObject({ health: 'ok', health_code: null })
    }
    nextRun()
    const result = await run(endless().deps, { maxCalls: 1 })
    expect(result).toMatchObject({ status: 'synced', attention: { health: 'degraded', code: 'PAYMENT_FEED_WINDOW_UNFINISHED' } })
    expect(stored()).toMatchObject({ health: 'degraded', health_code: 'PAYMENT_FEED_WINDOW_UNFINISHED', failures_in_row: 0 })
    expect(stored().cursors).toMatchObject({ open: [{ resumed: MAX_RESUMED_RUNS }] })

    // It is still read, and is healthy again the run it finishes.
    nextRun()
    const last = connect(() => transactionsAnswer([]))
    await run(last.deps, { maxCalls: 1 })
    expect(stored()).toMatchObject({ health: 'ok', health_code: null })
    expect(stored().cursors).toMatchObject({ open: [], transactions: [{ through: TODAY }] })
  })

  it('refuses a service that names the cursor it was just sent, instead of reading the same page for ever', async () => {
    stored().cursors = {
      open: [{ feed: 'transactions', ref: 'acc-sek', from: '2026-12-01', dateFrom: '2026-12-01', dateTo: '2026-12-10', cursor: 'page-2', resumed: 0 }],
    }
    const { calls, deps } = connect(() => pageWithMore('tx-2', 'page-2'))
    expect(await run(deps)).toMatchObject({ status: 'failed', errorCode: 'PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR' })
    expect(calls).toHaveLength(1)
  })

  it('reads on from the day after a window it finished late, through today', async () => {
    stored().cursors = {
      open: [{ feed: 'transactions', ref: 'acc-sek', from: '2026-12-01', dateFrom: '2026-12-01', dateTo: '2026-12-10', cursor: 'page-2', resumed: 3 }],
    }
    const { calls, deps } = connect(() => transactionsAnswer([]))
    await run(deps)
    expect(calls.map((call) => [call.body.dateFrom, call.body.dateTo, call.body.cursor ?? null])).toEqual([
      ['2026-12-01', '2026-12-10', 'page-2'],
      ['2026-12-11', TODAY, null],
    ])
    expect(stored().cursors).toMatchObject({ transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: TODAY }], open: [] })
  })

  it('starts over instead when the first day has moved: earlier than where it began, or past the window', async () => {
    const left = { feed: 'transactions', ref: 'acc-sek', from: '2026-12-01', dateFrom: '2026-12-01', dateTo: '2026-12-10', cursor: 'page-2', resumed: 1 }
    stored().cursors = { open: [left] }
    stored().settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-11-25' }] }
    const earlier = connect(() => transactionsAnswer([]))
    await run(earlier.deps)
    expect(earlier.calls.map((call) => [call.body.dateFrom, call.body.cursor ?? null])).toEqual([['2026-11-25', null]])

    nextRun()
    stored().cursors = { open: [left] }
    stored().settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-12-12' }] }
    const later = connect(() => transactionsAnswer([]))
    await run(later.deps)
    expect(later.calls.map((call) => [call.body.dateFrom, call.body.cursor ?? null])).toEqual([['2026-12-12', null]])
    expect(stored().cursors).toMatchObject({ open: [] })
  })

  it('reads the window from page one again when Connect refuses to go on with it', async () => {
    stored().cursors = {
      open: [{ feed: 'transactions', ref: 'acc-sek', from: '2026-12-01', dateFrom: '2026-12-01', dateTo: '2026-12-10', cursor: 'expired', resumed: 1 }],
    }
    const refused = connect(() => refusal('CONNECTOR_PAYMENT_FEEDS_WINDOW_INVALID', 400, false))
    expect(await run(refused.deps)).toMatchObject({ status: 'failed', errorCode: 'CONNECTOR_PAYMENT_FEEDS_WINDOW_INVALID' })
    expect(stored().cursors).toMatchObject({ open: [] })

    nextRun()
    const again = connect(() => transactionsAnswer([]))
    await run(again.deps)
    expect(again.calls.map((call) => [call.body.dateFrom, call.body.cursor ?? null])).toEqual([['2026-12-01', null]])
  })

  it('goes on with an unfinished window of the payouts in the same way', async () => {
    stored().provider = 'kustom'
    stored().feeds = ['payouts']
    stored().accounts = []
    stored().settings = { payouts_from: '2026-12-01' }
    const first = connect(() => payoutsAnswer([feedPayout()], { more: true, nextCursor: 'payouts-2' }))
    await run(first.deps, { maxCalls: 1 })
    expect(stored().cursors).toMatchObject({
      payouts: null,
      open: [{ feed: 'payouts', ref: null, dateFrom: '2026-12-01', dateTo: TODAY, cursor: 'payouts-2', resumed: 0 }],
      stopped_in: { feed: 'payouts', ref: null },
    })

    nextRun()
    const second = connect(() => payoutsAnswer([feedPayout({ reference: 'PAY124' })]))
    await run(second.deps)
    expect(second.calls.map((call) => call.body)).toEqual([{ dateFrom: '2026-12-01', dateTo: TODAY, cursor: 'payouts-2' }])
    expect(stored().cursors).toMatchObject({ payouts: { from: '2026-12-01', through: TODAY }, open: [] })
    expect(storePayouts).toHaveBeenCalledTimes(2)
  })
})

describe('rows the provider had not booked when their days were read', () => {
  const READ = { ref: 'acc-sek', from: '2026-12-01', through: '2026-12-13' }
  /** A read of the balance whose answer leaves `pending` rows out as not booked yet. */
  const answerWith = (pendingOf: (call: Call) => number) =>
    connect((call) => transactionsAnswer([], { skippedPending: pendingOf(call) }))
  const windowsOf = (calls: Call[]) => calls.map((call) => [call.body.dateFrom, call.body.dateTo])
  const nextRun = () => {
    stored().lease_until = new Date(0).toISOString()
  }
  const warnedAboutGivingUp = () =>
    (log as unknown as { warn: { mock: { calls: unknown[][] } } }).warn.mock.calls.filter((call) => String(call[0]).includes('never booked'))

  it('never moves the cursor back for a window of days already read', () => {
    const cursor = { from: '2026-12-01', through: '2026-12-13' }
    expect(cursorAfterWindow(cursor, '2026-12-01', { dateFrom: '2026-12-05', dateTo: '2026-12-10' })).toEqual(cursor)
    expect(cursorAfterWindow(cursor, '2026-12-01', { dateFrom: '2026-12-11', dateTo: TODAY })).toEqual({ from: '2026-12-01', through: TODAY })
    // A reading that starts over from another first day begins its own count.
    expect(cursorAfterWindow(cursor, '2026-11-01', { dateFrom: '2026-11-01', dateTo: '2026-12-01' })).toEqual({ from: '2026-11-01', through: '2026-12-01' })
    expect(cursorAfterWindow(null, '2026-12-01', { dateFrom: '2026-12-01', dateTo: '2026-12-05' })).toEqual({ from: '2026-12-01', through: '2026-12-05' })
  })

  it("remembers the first day of a window that left rows out, and reads the balance from that day again in a read of its own", async () => {
    stored().cursors = { transactions: [{ ...READ, through: '2026-12-10' }] }
    const first = answerWith(() => 2)
    const result = await run(first.deps)
    expect(windowsOf(first.calls)).toEqual([['2026-12-08', TODAY]])
    expect(result.transactions.skippedPending).toBe(2)
    expect(stored().cursors).toMatchObject({ transactions: [{ ...READ, through: TODAY }], pending: [{ ref: 'acc-sek', day: '2026-12-08' }] })

    // Four days on, the usual read starts three days back: the days before it are read on their own.
    nextRun()
    const later = new Date('2026-12-18T10:00:00Z')
    const second = answerWith((call) => (call.body.dateFrom === '2026-12-08' ? 1 : 0))
    await run(second.deps, { now: later })
    expect(windowsOf(second.calls)).toEqual([
      ['2026-12-08', '2026-12-11'],
      ['2026-12-12', '2026-12-18'],
    ])
    // The older days still hold a row that waits: the day stands, and the cursor did not move back for them.
    expect(stored().cursors).toMatchObject({
      transactions: [{ ...READ, through: '2026-12-18' }],
      pending: [{ ref: 'acc-sek', day: '2026-12-08' }],
    })
  })

  it('stops reading from that day once a read of it comes back with nothing waiting', async () => {
    stored().cursors = { transactions: [READ], pending: [{ ref: 'acc-sek', day: '2026-12-03' }] }
    const first = answerWith(() => 0)
    await run(first.deps)
    expect(windowsOf(first.calls)).toEqual([
      ['2026-12-03', '2026-12-10'],
      ['2026-12-11', TODAY],
    ])
    expect(stored().cursors).toMatchObject({ pending: [] })

    nextRun()
    const second = answerWith(() => 0)
    await run(second.deps)
    expect(windowsOf(second.calls)).toEqual([['2026-12-12', TODAY]])
  })

  it('moves the day forward when only the later days still hold rows that wait', async () => {
    stored().cursors = { transactions: [READ], pending: [{ ref: 'acc-sek', day: '2026-12-03' }] }
    const { deps } = answerWith((call) => (call.body.dateFrom === '2026-12-11' ? 3 : 0))
    await run(deps)
    expect(stored().cursors).toMatchObject({ pending: [{ ref: 'acc-sek', day: '2026-12-11' }] })
  })

  it(`gives the wait up after ${PENDING_MEMORY_DAYS} days, and says so once`, async () => {
    stored().settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-10-01' }] }
    stored().cursors = { transactions: [{ ref: 'acc-sek', from: '2026-10-01', through: '2026-12-13' }], pending: [{ ref: 'acc-sek', day: '2026-10-30' }] }
    // 45 days back from 2026-12-14 is 2026-10-30: still waited for on that day.
    const lastDay = answerWith((call) => (call.body.dateFrom === '2026-10-30' ? 1 : 0))
    await run(lastDay.deps)
    expect(windowsOf(lastDay.calls)).toEqual([
      ['2026-10-30', '2026-11-29'],
      ['2026-11-30', '2026-12-10'],
      ['2026-12-11', TODAY],
    ])
    expect(stored().cursors).toMatchObject({ pending: [{ ref: 'acc-sek', day: '2026-10-30' }] })
    expect(warnedAboutGivingUp()).toEqual([])

    nextRun()
    const dayAfter = answerWith(() => 0)
    await run(dayAfter.deps, { now: new Date('2026-12-15T10:00:00Z') })
    expect(windowsOf(dayAfter.calls)).toEqual([['2026-12-12', '2026-12-15']])
    expect(stored().cursors).toMatchObject({ pending: [] })
    expect(warnedAboutGivingUp()).toEqual([
      [expect.any(String), { connectionId: 'conn-1', companyId: COMPANY, accountRef: 'acc-sek', day: '2026-10-30' }],
    ])

    nextRun()
    await run(answerWith(() => 0).deps, { now: new Date('2026-12-15T16:00:00Z') })
    expect(warnedAboutGivingUp()).toHaveLength(1)
  })

  it('holds the day to the first day the lock date leaves open', async () => {
    db.tables.company_settings = [{ company_id: COMPANY, bookkeeping_locked_through: '2026-12-05' }]
    stored().cursors = { transactions: [{ ref: 'acc-sek', from: '2026-12-06', through: '2026-12-13' }], pending: [{ ref: 'acc-sek', day: '2026-12-02' }] }
    const { calls, deps } = answerWith(() => 0)
    await run(deps)
    expect(windowsOf(calls)).toEqual([
      ['2026-12-06', '2026-12-10'],
      ['2026-12-11', TODAY],
    ])
  })

  it('goes on with an unfinished window first, and keeps what its earlier pages left out', async () => {
    stored().cursors = {
      transactions: [READ],
      pending: [{ ref: 'acc-sek', day: '2026-12-03' }],
      open: [{ feed: 'transactions', ref: 'acc-sek', from: '2026-12-01', dateFrom: '2026-12-11', dateTo: '2026-12-13', cursor: 'page-2', resumed: 0, pending: 4 }],
    }
    const { calls, deps } = answerWith(() => 0)
    await run(deps)
    expect(calls.map((call) => [call.body.dateFrom, call.body.dateTo, call.body.cursor ?? null])).toEqual([
      ['2026-12-11', '2026-12-13', 'page-2'],
      [TODAY, TODAY, null],
    ])
    // The day stands: this run did not read from it. The window it finished had left rows out on an earlier page, and its own first day is later.
    expect(stored().cursors).toMatchObject({ pending: [{ ref: 'acc-sek', day: '2026-12-03' }], open: [] })

    // The next run reads from the remembered day.
    nextRun()
    const next = answerWith(() => 0)
    await run(next.deps)
    expect(windowsOf(next.calls)).toEqual([
      ['2026-12-03', '2026-12-11'],
      ['2026-12-12', TODAY],
    ])
    expect(stored().cursors).toMatchObject({ pending: [] })
  })

  it('remembers what a window that was finished over two runs left out on its first pages', async () => {
    stored().cursors = { transactions: [{ ...READ, through: '2026-12-10' }] }
    const first = connect(() => transactionsAnswer([feedTransaction()], { skippedPending: 1, more: true, nextCursor: 'page-2' }))
    await run(first.deps, { maxCalls: 1 })
    expect(stored().cursors).toMatchObject({ open: [{ ref: 'acc-sek', dateFrom: '2026-12-08', cursor: 'page-2', pending: 1 }], pending: [] })

    nextRun()
    await run(answerWith(() => 0).deps)
    expect(stored().cursors).toMatchObject({ open: [], pending: [{ ref: 'acc-sek', day: '2026-12-08' }] })
  })
})

describe('the company lock date', () => {
  const lockThrough = (day: string | null) => {
    db.tables.company_settings = [{ company_id: COMPANY, bookkeeping_locked_through: day }]
  }
  const withPayouts = () => {
    stored().provider = 'kustom'
    stored().feeds = ['transactions', 'payouts']
    stored().settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-12-01' }], payouts_from: '2026-11-20' }
  }
  const answer = (call: Call) => (call.path === '/payouts' ? payoutsAnswer([]) : transactionsAnswer([]))

  it('reads neither feed on or before it: the first day is the day after the lock date', async () => {
    withPayouts()
    lockThrough('2026-12-05')
    const { calls, deps } = connect(answer)
    await run(deps)
    expect(calls.map((call) => [call.path, call.body.dateFrom, call.body.dateTo])).toEqual([
      ['/transactions', '2026-12-06', TODAY],
      ['/payouts', '2026-12-06', TODAY],
    ])
    expect(stored().cursors).toMatchObject({
      transactions: [{ ref: 'acc-sek', from: '2026-12-06', through: TODAY }],
      payouts: { from: '2026-12-06', through: TODAY },
    })
  })

  it('leaves a first day after the lock date as chosen, and reads as before without a lock date', async () => {
    withPayouts()
    lockThrough('2026-11-25')
    const locked = connect(answer)
    await run(locked.deps)
    expect(locked.calls.map((call) => call.body.dateFrom)).toEqual(['2026-12-01', '2026-11-26'])

    stored().cursors = {}
    stored().lease_until = new Date(0).toISOString()
    lockThrough(null)
    const open = connect(answer)
    await run(open.deps)
    expect(open.calls.map((call) => call.body.dateFrom)).toEqual(['2026-12-01', '2026-11-20'])
  })

  it('reads nothing while the lock date covers today, and keeps what it had read', async () => {
    withPayouts()
    stored().cursors = { transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: '2026-12-10' }], payouts: { from: '2026-11-20', through: '2026-12-10' } }
    lockThrough(TODAY)
    const { calls, deps } = connect(answer)
    expect(await run(deps)).toMatchObject({ status: 'synced' })
    expect(calls).toEqual([])
    expect(stored().cursors).toMatchObject({
      transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: '2026-12-10' }],
      payouts: { from: '2026-11-20', through: '2026-12-10' },
    })
  })

  it('reads the days a lock date moved back has opened again', async () => {
    lockThrough('2026-12-05')
    const first = connect(() => transactionsAnswer([]))
    await run(first.deps)
    expect(first.calls.map((call) => call.body.dateFrom)).toEqual(['2026-12-06'])

    stored().lease_until = new Date(0).toISOString()
    lockThrough('2026-12-02')
    const reopened = connect(() => transactionsAnswer([]))
    await run(reopened.deps)
    expect(reopened.calls.map((call) => call.body.dateFrom)).toEqual(['2026-12-03'])
    expect(stored().cursors).toMatchObject({ transactions: [{ ref: 'acc-sek', from: '2026-12-03', through: TODAY }] })
  })
})

describe('failures', () => {
  it('waits for a person to connect again when the provider refuses the stored credentials', async () => {
    const { deps } = connect(() => refusal('CONNECTOR_PAYMENT_FEEDS_RECONNECT_REQUIRED', 409, false))
    expect(await run(deps)).toMatchObject({ status: 'failed', errorCode: 'CONNECTOR_PAYMENT_FEEDS_RECONNECT_REQUIRED', retryable: false })
    expect(stored()).toMatchObject({
      status: 'reconnect_required',
      health: 'action_required',
      health_code: 'CONNECTOR_PAYMENT_FEEDS_RECONNECT_REQUIRED',
      connection_handle: HANDLE,
      lease_until: new Date(0).toISOString(),
    })
    // Not read again until then.
    const again = connect(() => transactionsAnswer([]))
    expect(await run(again.deps)).toMatchObject({ status: 'inactive' })
    expect(again.calls).toEqual([])
  })

  it('backs off after a failure that may pass, and waits what a rate limit names', async () => {
    const down = connect(() => refusal('CONNECTOR_PAYMENT_FEEDS_PROVIDER_ERROR', 502, true))
    expect(await run(down.deps)).toMatchObject({ status: 'failed', errorCode: 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_ERROR', retryable: true })
    expect(stored()).toMatchObject({
      status: 'active',
      health: 'degraded',
      failures_in_row: 1,
      next_run_at: new Date(NOW.getTime() + 15 * 60 * 1000).toISOString(),
    })

    const limited = connect(() => refusal('CONNECTOR_PAYMENT_FEEDS_PROVIDER_RATE_LIMITED', 429, true, { 'retry-after': '3600' }))
    await run(limited.deps)
    expect(stored()).toMatchObject({ health: 'degraded', failures_in_row: 2, next_run_at: new Date(NOW.getTime() + 3600 * 1000).toISOString() })
  })

  it('needs a person when the provider denies the feed, and keeps the connection active', async () => {
    const { deps } = connect(() => refusal('CONNECTOR_PAYMENT_FEEDS_PROVIDER_ACCESS_DENIED', 403, false))
    await run(deps)
    expect(stored()).toMatchObject({ status: 'active', health: 'action_required', health_code: 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_ACCESS_DENIED' })
  })

  it('goes on with the other balances and the payouts when Connect refuses one balance', async () => {
    stored().provider = 'klarna'
    stored().feeds = ['transactions', 'payouts']
    stored().accounts = [
      { ref: 'acc-gone', currency: 'SEK', name: null },
      { ref: 'acc-sek', currency: 'SEK', name: null },
    ]
    stored().settings = {
      accounts: [
        { ref: 'acc-gone', cash_account_id: CASH_SEK, sync_from: '2026-12-01' },
        { ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-12-01' },
      ],
      payouts_from: '2026-12-01',
    }
    const { calls, deps } = connect((call) => {
      if (call.path === '/payouts') return payoutsAnswer([feedPayout()])
      return call.body.accountRef === 'acc-gone' ? refusal('CONNECTOR_PAYMENT_FEEDS_ACCOUNT_UNKNOWN', 404, false) : transactionsAnswer([feedTransaction()])
    })
    const result = await run(deps)
    expect(calls.map((call) => call.body.accountRef ?? call.path)).toEqual(['acc-gone', 'acc-sek', '/payouts'])
    expect(result).toMatchObject({
      status: 'failed',
      errorCode: 'CONNECTOR_PAYMENT_FEEDS_ACCOUNT_UNKNOWN',
      transactions: { imported: 1 },
      payouts: { stored: 1 },
    })
    expect(stored().cursors).toMatchObject({
      transactions: [{ ref: 'acc-sek', through: TODAY }],
      payouts: { from: '2026-12-01', through: TODAY },
    })
    expect(stored()).toMatchObject({ status: 'active', health: 'action_required', health_code: 'CONNECTOR_PAYMENT_FEEDS_ACCOUNT_UNKNOWN' })
  })
})

describe('payouts', () => {
  const REPORT = { filename: 'Settlement_Report_PAY123.csv', contentType: 'text/csv; charset=utf-8', body: 'total_sale_amount;...', sha256: 'a'.repeat(64) }

  beforeEach(() => {
    db.tables.payment_feed_connections = [connectionRow({ provider: 'kustom', provider_name: 'Kustom', feeds: ['payouts'], accounts: [], settings: { payouts_from: '2026-12-01' } })]
    importReport.mockResolvedValue({ ok: true, data: {} })
  })

  it('stores each payout a feed may store, under the store\'s own key, and books nothing', async () => {
    const { calls, deps } = connect(() => payoutsAnswer([feedPayout(), feedPayout({ reference: 'PAY124', payoutDate: '2026-12-12' })]))
    const result = await run(deps)
    expect(calls).toEqual([{ path: '/payouts', body: { dateFrom: '2026-12-01', dateTo: TODAY } }])
    expect(result).toMatchObject({ status: 'synced', payouts: { stored: 2, skipped: {} } })
    expect(storePayouts.mock.calls.map((call) => [call[1], call[2], (call[3] as Array<{ external_id: string }>)[0].external_id])).toEqual([
      [COMPANY, 'user-1', 'kustom_M100_payout_PAY123'],
      [COMPANY, 'user-1', 'kustom_M100_payout_PAY124'],
    ])
    expect((storePayouts.mock.calls[0][3] as unknown[])[0]).toMatchObject({ platform: 'kustom', store_scope: 'M100', amount: 934.37, payout_date: '2026-12-11' })
    expect(stored().cursors).toMatchObject({ payouts: { from: '2026-12-01', through: TODAY } })
    expect(ingested).toEqual([])
  })

  it('stores a payout the provider lists a week after the day it is dated', async () => {
    // Read through yesterday with no payout on 2026-12-07; today the provider lists one with that date.
    stored().cursors = { payouts: { from: '2026-12-01', through: '2026-12-13' } }
    const { calls, deps } = connect((call) =>
      payoutsAnswer((call.body.dateFrom as string) <= '2026-12-07' ? [feedPayout({ reference: 'LATE', payoutDate: '2026-12-07' })] : []),
    )
    const result = await run(deps)
    expect(calls.map((call) => call.body.dateFrom)).toEqual(['2026-12-01'])
    expect(result.payouts.stored).toBe(1)
  })

  it('counts the payouts it does not store, each with its reason', async () => {
    const { deps } = connect(() =>
      payoutsAnswer([
        feedPayout({ reference: 'A', amount: 0 }),
        feedPayout({ reference: 'B', lines: [] }),
        feedPayout({ reference: 'C', amount: 1000 }),
        feedPayout({ reference: 'D' }),
      ]),
    )
    const result = await run(deps)
    expect(result.payouts).toMatchObject({ stored: 1, skipped: { amount_not_positive: 1, no_lines: 1, lines_do_not_add_up: 1 } })
    expect(storePayouts).toHaveBeenCalledTimes(1)
  })

  it('stores no payout of a provider outside the list', async () => {
    stored().provider = 'examplepay'
    const { deps } = connect(() => payoutsAnswer([feedPayout()]))
    expect((await run(deps)).payouts).toMatchObject({ stored: 0, skipped: { platform_not_listed: 1 } })
    expect(storePayouts).not.toHaveBeenCalled()
  })

  it('names the issue codes Connect put on the payouts it stored', async () => {
    const { deps } = connect(() =>
      payoutsAnswer([
        feedPayout({ issues: [{ code: 'FEE_VAT_ASSUMED', message: 'x' }] }),
        feedPayout({ reference: 'PAY124', issues: [{ code: 'FEE_VAT_ASSUMED', message: 'x' }, { code: 'DATE_ASSUMED', message: 'y' }] }),
      ]),
    )
    expect((await run(deps)).payouts.issues).toEqual(['DATE_ASSUMED', 'FEE_VAT_ASSUMED'])
  })

  it("reads a Kustom payout's settlement report onto the Orders page with the upload's own import, once per report", async () => {
    const { deps } = connect(() => payoutsAnswer([feedPayout({ report: REPORT })]))
    const result = await run(deps)
    expect(result.payouts).toMatchObject({ stored: 1, reports: { imported: 1, refused: [] } })
    expect(importReport).toHaveBeenCalledTimes(1)
    const [context, content] = importReport.mock.calls[0] as [Record<string, unknown>, string]
    expect(content).toBe(REPORT.body)
    expect(context).toMatchObject({ companyId: COMPANY, userId: 'user-1', expectedMerchantId: 'M100' })
    // The payout itself is stored before its report is read.
    expect(storePayouts.mock.invocationCallOrder[0]).toBeLessThan(importReport.mock.invocationCallOrder[0])
    expect(stored().cursors).toMatchObject({ reports: [{ reference: 'PAY123', sha256: REPORT.sha256, payout_date: '2026-12-11' }] })

    // The next run reads the same days again: the same report is not imported twice, a changed one is.
    stored().lease_until = new Date(0).toISOString()
    await run(deps)
    expect(importReport).toHaveBeenCalledTimes(1)
    stored().lease_until = new Date(0).toISOString()
    const corrected = connect(() => payoutsAnswer([feedPayout({ report: { ...REPORT, sha256: 'b'.repeat(64) } })]))
    await run(corrected.deps)
    expect(importReport).toHaveBeenCalledTimes(2)
  })

  describe('a report the reader refuses', () => {
    const REFUSAL = 'KUSTOM_SETTLEMENT_AMOUNT_FORMAT'
    const DAY_MS = 24 * 60 * 60 * 1000
    const nextRun = () => {
      stored().lease_until = new Date(0).toISOString()
    }
    const refusedPayout = () => connect(() => payoutsAnswer([feedPayout({ report: REPORT })]))

    it('stores the payout all the same, shows on the connection, and is not remembered as read', async () => {
      importReport.mockResolvedValue({ ok: false, code: REFUSAL })
      const result = await run(refusedPayout().deps)
      expect(result).toMatchObject({
        status: 'synced',
        attention: { health: 'degraded', code: 'PAYMENT_FEED_REPORT_REFUSED' },
        payouts: { stored: 1, reports: { imported: 0, refused: [{ reference: 'PAY123', code: REFUSAL }] } },
      })
      expect(storePayouts).toHaveBeenCalledTimes(1)
      expect(stored()).toMatchObject({ health: 'degraded', health_code: 'PAYMENT_FEED_REPORT_REFUSED', failures_in_row: 0 })
      expect(stored().cursors).toMatchObject({
        payouts: { through: TODAY },
        reports: [],
        refused_reports: [
          { reference: 'PAY123', sha256: REPORT.sha256, payout_date: '2026-12-11', code: REFUSAL, retry_at: new Date(NOW.getTime() + DAY_MS).toISOString() },
        ],
      })
    })

    it('is not tried by every run: within a day the same file is left alone, and the connection still shows it', async () => {
      importReport.mockResolvedValue({ ok: false, code: REFUSAL })
      await run(refusedPayout().deps)
      nextRun()
      const sixHoursOn = await run(refusedPayout().deps, { now: new Date(NOW.getTime() + 6 * 60 * 60 * 1000) })
      expect(importReport).toHaveBeenCalledTimes(1)
      expect(sixHoursOn.payouts.reports.refused).toEqual([])
      expect(sixHoursOn.attention).toEqual({ health: 'degraded', code: 'PAYMENT_FEED_REPORT_REFUSED' })
      expect(stored()).toMatchObject({ health: 'degraded', health_code: 'PAYMENT_FEED_REPORT_REFUSED' })
    })

    it('is tried again at once when the provider issues another file for the payout', async () => {
      importReport.mockResolvedValueOnce({ ok: false, code: REFUSAL }).mockResolvedValueOnce({ ok: true, data: {} })
      await run(refusedPayout().deps)
      nextRun()
      const corrected = connect(() => payoutsAnswer([feedPayout({ report: { ...REPORT, sha256: 'b'.repeat(64) } })]))
      const result = await run(corrected.deps, { now: new Date(NOW.getTime() + 60 * 60 * 1000) })
      expect(importReport).toHaveBeenCalledTimes(2)
      expect(result.attention).toBeUndefined()
      expect(stored()).toMatchObject({ health: 'ok', health_code: null })
      expect(stored().cursors).toMatchObject({ reports: [{ reference: 'PAY123', sha256: 'b'.repeat(64) }], refused_reports: [] })
    })

    it('is tried again once a day by reading the payouts from its day, also once that day is behind the days every run reads', async () => {
      // Refused earlier, its payout dated 2026-11-20; the payouts are read through yesterday.
      stored().settings = { payouts_from: '2026-11-01' }
      stored().cursors = {
        payouts: { from: '2026-11-01', through: '2026-12-13' },
        refused_reports: [{ reference: 'PAY100', sha256: REPORT.sha256, payout_date: '2026-11-20', code: REFUSAL, retry_at: '2026-12-14T09:00:00.000Z' }],
      }
      importReport.mockResolvedValue({ ok: true, data: {} })
      const { calls, deps } = connect((call) =>
        payoutsAnswer(call.body.dateFrom === '2026-11-20' ? [feedPayout({ reference: 'PAY100', payoutDate: '2026-11-20', report: REPORT })] : []),
      )
      const result = await run(deps)
      expect(calls.map((call) => [call.body.dateFrom, call.body.dateTo])).toEqual([
        ['2026-11-20', '2026-11-29'],
        ['2026-11-30', TODAY],
      ])
      expect(importReport).toHaveBeenCalledTimes(1)
      expect(result.payouts.reports).toEqual({ imported: 1, withoutConsumerVat: 0, refused: [] })
      expect(result.attention).toBeUndefined()
      expect(stored()).toMatchObject({ health: 'ok', health_code: null })
      expect(stored().cursors).toMatchObject({
        payouts: { from: '2026-11-01', through: TODAY },
        reports: [{ reference: 'PAY100', sha256: REPORT.sha256 }],
        refused_reports: [],
      })
    })

    it('waits another day when it is refused again, and does not read from its day meanwhile', async () => {
      stored().settings = { payouts_from: '2026-11-01' }
      stored().cursors = {
        payouts: { from: '2026-11-01', through: '2026-12-13' },
        refused_reports: [{ reference: 'PAY100', sha256: REPORT.sha256, payout_date: '2026-11-20', code: REFUSAL, retry_at: '2026-12-14T09:00:00.000Z' }],
      }
      importReport.mockResolvedValue({ ok: false, code: 'KUSTOM_SETTLEMENT_TOTALS_MISMATCH' })
      const answer = (call: Call) =>
        payoutsAnswer(call.body.dateFrom === '2026-11-20' ? [feedPayout({ reference: 'PAY100', payoutDate: '2026-11-20', report: REPORT })] : [])
      await run(connect(answer).deps)
      expect(stored().cursors).toMatchObject({
        refused_reports: [{ reference: 'PAY100', code: 'KUSTOM_SETTLEMENT_TOTALS_MISMATCH', retry_at: new Date(NOW.getTime() + DAY_MS).toISOString() }],
      })

      nextRun()
      const sameDay = connect(answer)
      await run(sameDay.deps, { now: new Date(NOW.getTime() + 6 * 60 * 60 * 1000) })
      expect(sameDay.calls.map((call) => call.body.dateFrom)).toEqual(['2026-12-01'])
      expect(importReport).toHaveBeenCalledTimes(1)
    })

    it('is given up, with an error line, once its payout is as old as a read report is remembered', async () => {
      stored().settings = { payouts_from: '2026-10-01' }
      stored().health = 'degraded'
      stored().health_code = 'PAYMENT_FEED_REPORT_REFUSED'
      stored().cursors = {
        payouts: { from: '2026-10-01', through: '2026-12-13' },
        refused_reports: [{ reference: 'OLD', sha256: REPORT.sha256, payout_date: '2026-10-29', code: REFUSAL, retry_at: '2026-12-01T09:00:00.000Z' }],
      }
      const { calls, deps } = connect(() => payoutsAnswer([]))
      const result = await run(deps)
      expect(calls.map((call) => call.body.dateFrom)).toEqual(['2026-11-30'])
      expect(result.attention).toBeUndefined()
      expect(stored()).toMatchObject({ health: 'ok', health_code: null })
      expect(stored().cursors).toMatchObject({ refused_reports: [] })
      const errors = (log as unknown as { error: { mock: { calls: unknown[][] } } }).error.mock.calls
      expect(errors).toEqual([[expect.stringContaining('given up'), expect.objectContaining({ connectionId: 'conn-1', reference: 'OLD', code: REFUSAL })]])
    })
  })

  describe('a report without VAT per sale', () => {
    const NO_VAT = 'KUSTOM_SETTLEMENT_NO_CONSUMER_VAT'
    const DAY_MS = 24 * 60 * 60 * 1000
    const nextRun = () => {
      stored().lease_until = new Date(0).toISOString()
    }
    const payoutWithReport = () => connect(() => payoutsAnswer([feedPayout({ report: REPORT })]))
    const shopFeedOrder = (over: Record<string, unknown> = {}) => ({ id: 'order-1', company_id: COMPANY, platform: 'woocommerce', order_number: '1001', ...over })

    it('is remembered like a read report and not tried again, and shows on the connection of a company without shop feed orders', async () => {
      // Neither is an order of the company's own shop feed: another company's, and a row a settlement report wrote.
      db.tables.webshop_orders = [shopFeedOrder({ company_id: 'company-2' }), shopFeedOrder({ id: 'order-2', platform: 'kustom' })]
      importReport.mockResolvedValue({ ok: false, code: NO_VAT })
      const result = await run(payoutWithReport().deps)
      expect(result).toMatchObject({
        status: 'synced',
        attention: { health: 'degraded', code: 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT' },
        payouts: { stored: 1, reports: { imported: 0, withoutConsumerVat: 1, refused: [] } },
      })
      expect(storePayouts).toHaveBeenCalledTimes(1)
      expect(stored()).toMatchObject({ health: 'degraded', health_code: 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT', failures_in_row: 0 })
      expect(stored().cursors).toMatchObject({
        payouts: { through: TODAY },
        reports: [{ reference: 'PAY123', sha256: REPORT.sha256, payout_date: '2026-12-11', no_consumer_vat: true }],
        refused_reports: [],
      })

      // Two days on, past the wait of a refused report: the same file is not read, the payouts are read from the usual day, the connection says the same.
      nextRun()
      const later = payoutWithReport()
      const twoDaysOn = await run(later.deps, { now: new Date(NOW.getTime() + 2 * DAY_MS) })
      expect(importReport).toHaveBeenCalledTimes(1)
      expect(later.calls.map((call) => call.body.dateFrom)).toEqual(['2026-12-01'])
      expect(twoDaysOn.payouts.reports).toEqual({ imported: 0, withoutConsumerVat: 0, refused: [] })
      expect(twoDaysOn.attention).toEqual({ health: 'degraded', code: 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT' })
      expect(stored()).toMatchObject({ health: 'degraded', health_code: 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT' })
      expect(stored().cursors).toMatchObject({ reports: [{ reference: 'PAY123', no_consumer_vat: true }], refused_reports: [] })
    })

    it('says nothing on the connection of a company whose orders come from a shop feed', async () => {
      db.tables.webshop_orders = [shopFeedOrder()]
      importReport.mockResolvedValue({ ok: false, code: NO_VAT })
      const result = await run(payoutWithReport().deps)
      expect(result.attention).toBeUndefined()
      expect(result.payouts).toMatchObject({ stored: 1, reports: { imported: 0, withoutConsumerVat: 1, refused: [] } })
      expect(stored()).toMatchObject({ health: 'ok', health_code: null, failures_in_row: 0 })
      expect(stored().cursors).toMatchObject({ reports: [{ reference: 'PAY123', no_consumer_vat: true }], refused_reports: [] })

      nextRun()
      const sixHoursOn = await run(payoutWithReport().deps, { now: new Date(NOW.getTime() + 6 * 60 * 60 * 1000) })
      expect(importReport).toHaveBeenCalledTimes(1)
      expect(sixHoursOn.attention).toBeUndefined()
      expect(stored()).toMatchObject({ health: 'ok', health_code: null })
    })

    it.each(['shopify', 'api'])('counts an order from the %s feed as a shop feed order', async (platform) => {
      db.tables.webshop_orders = [shopFeedOrder({ platform })]
      importReport.mockResolvedValue({ ok: false, code: NO_VAT })
      expect((await run(payoutWithReport().deps)).attention).toBeUndefined()
    })

    it('is read at once when the provider issues another file for the payout, and the connection is fine again', async () => {
      importReport.mockResolvedValueOnce({ ok: false, code: NO_VAT }).mockResolvedValueOnce({ ok: true, data: {} })
      await run(payoutWithReport().deps)
      expect(stored()).toMatchObject({ health: 'degraded', health_code: 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT' })
      nextRun()
      const reissued = connect(() => payoutsAnswer([feedPayout({ report: { ...REPORT, sha256: 'b'.repeat(64) } })]))
      const result = await run(reissued.deps, { now: new Date(NOW.getTime() + 60 * 60 * 1000) })
      expect(importReport).toHaveBeenCalledTimes(2)
      expect(result.payouts.reports).toEqual({ imported: 1, withoutConsumerVat: 0, refused: [] })
      expect(result.attention).toBeUndefined()
      expect(stored()).toMatchObject({ health: 'ok', health_code: null })
      const reports = (stored().cursors as { reports: Array<Record<string, unknown>> }).reports
      expect(reports).toEqual([{ reference: 'PAY123', sha256: 'b'.repeat(64), payout_date: '2026-12-11' }])
    })

    it('shows only while the newest report remembered is one: a later payout whose report reads ends it', async () => {
      stored().health = 'degraded'
      stored().health_code = 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT'
      stored().cursors = {
        payouts: { from: '2026-12-01', through: '2026-12-13' },
        reports: [{ reference: 'PAY100', sha256: 'c'.repeat(64), payout_date: '2026-12-10', no_consumer_vat: true }],
      }
      const { deps } = payoutWithReport()
      const result = await run(deps)
      expect(result.payouts.reports).toEqual({ imported: 1, withoutConsumerVat: 0, refused: [] })
      expect(result.attention).toBeUndefined()
      expect(stored()).toMatchObject({ health: 'ok', health_code: null })
      expect(stored().cursors).toMatchObject({
        reports: [
          { reference: 'PAY100', payout_date: '2026-12-10', no_consumer_vat: true },
          { reference: 'PAY123', payout_date: '2026-12-11' },
        ],
      })
    })

    it('shows when the newest report is one, whatever the earlier ones were', async () => {
      stored().cursors = {
        payouts: { from: '2026-12-01', through: '2026-12-13' },
        reports: [{ reference: 'PAY100', sha256: 'c'.repeat(64), payout_date: '2026-12-10' }],
      }
      importReport.mockResolvedValue({ ok: false, code: NO_VAT })
      const result = await run(payoutWithReport().deps)
      expect(result.attention).toEqual({ health: 'degraded', code: 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT' })
    })

    it('gives way to a report refused for another reason, which is still tried again in a day', async () => {
      importReport.mockResolvedValueOnce({ ok: false, code: NO_VAT }).mockResolvedValueOnce({ ok: false, code: 'KUSTOM_SETTLEMENT_TOTALS_MISMATCH' })
      const { deps } = connect(() =>
        payoutsAnswer([feedPayout({ report: REPORT }), feedPayout({ reference: 'PAY124', payoutDate: '2026-12-12', report: { ...REPORT, sha256: 'b'.repeat(64) } })]),
      )
      const result = await run(deps)
      expect(result.payouts.reports).toEqual({ imported: 0, withoutConsumerVat: 1, refused: [{ reference: 'PAY124', code: 'KUSTOM_SETTLEMENT_TOTALS_MISMATCH' }] })
      expect(result.attention).toEqual({ health: 'degraded', code: 'PAYMENT_FEED_REPORT_REFUSED' })
      expect(stored().cursors).toMatchObject({
        reports: [{ reference: 'PAY123', no_consumer_vat: true }],
        refused_reports: [{ reference: 'PAY124', code: 'KUSTOM_SETTLEMENT_TOTALS_MISMATCH', retry_at: new Date(NOW.getTime() + DAY_MS).toISOString() }],
      })
    })

    it('goes on saying what the connection said before when the orders cannot be asked for', async () => {
      importReport.mockResolvedValue({ ok: false, code: NO_VAT })
      const cannotAsk: NonNullable<PaymentFeedSyncOptions['hasShopFeedOrders']> = async () => null
      // Nothing was said before: nothing is said.
      const first = await run(payoutWithReport().deps, { hasShopFeedOrders: cannotAsk })
      expect(first).toMatchObject({ status: 'synced' })
      expect(first.attention).toBeUndefined()
      expect(stored()).toMatchObject({ health: 'ok', health_code: null })

      // It was said before: it is said still.
      nextRun()
      stored().health = 'degraded'
      stored().health_code = 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT'
      const second = await run(payoutWithReport().deps, { hasShopFeedOrders: cannotAsk, now: new Date(NOW.getTime() + 6 * 60 * 60 * 1000) })
      expect(second.attention).toEqual({ health: 'degraded', code: 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT' })
      expect(stored()).toMatchObject({ health: 'degraded', health_code: 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT' })
    })

    it('asks for the orders only while the newest report is one', async () => {
      const asked = vi.fn(async (_supabase: SupabaseClient, _companyId: string): Promise<boolean | null> => false)
      await run(payoutWithReport().deps, { hasShopFeedOrders: asked })
      expect(asked).not.toHaveBeenCalled()

      nextRun()
      importReport.mockResolvedValue({ ok: false, code: NO_VAT })
      const reissued = connect(() => payoutsAnswer([feedPayout({ report: { ...REPORT, sha256: 'b'.repeat(64) } })]))
      await run(reissued.deps, { hasShopFeedOrders: asked })
      expect(asked).toHaveBeenCalledTimes(1)
      expect(asked.mock.calls[0][1]).toBe(COMPANY)
    })

    it('moves a report that was waiting as refused for it over to the remembered ones when it is met again', async () => {
      stored().cursors = {
        payouts: { from: '2026-12-01', through: '2026-12-13' },
        refused_reports: [{ reference: 'PAY123', sha256: REPORT.sha256, payout_date: '2026-12-11', code: NO_VAT, retry_at: '2026-12-14T09:00:00.000Z' }],
      }
      importReport.mockResolvedValue({ ok: false, code: NO_VAT })
      const result = await run(payoutWithReport().deps)
      expect(result.attention).toEqual({ health: 'degraded', code: 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT' })
      expect(stored().cursors).toMatchObject({ reports: [{ reference: 'PAY123', no_consumer_vat: true }], refused_reports: [] })
    })
  })

  describe('the closing line of a run', () => {
    const logged = (level: 'info' | 'warn') =>
      (log as unknown as Record<'info' | 'warn', { mock: { calls: unknown[][] } }>)[level].mock.calls.filter((call) =>
        String(call[0]).startsWith('payment feed sync done'),
      )

    it('names what was left for a person: the payouts not stored by reason, the refused reports by code, the issue codes', async () => {
      importReport.mockResolvedValue({ ok: false, code: 'KUSTOM_SETTLEMENT_TOTALS_MISMATCH' })
      const { deps } = connect(() =>
        payoutsAnswer([
          feedPayout({ reference: 'A', amount: 0 }),
          feedPayout({ reference: 'B', lines: [] }),
          feedPayout({ reference: 'C', lines: [] }),
          feedPayout({ reference: 'D', report: REPORT, issues: [{ code: 'FEE_VAT_ASSUMED', message: 'x' }] }),
        ]),
      )
      await run(deps)
      expect(logged('info')).toEqual([])
      expect(logged('warn')).toEqual([
        [
          expect.any(String),
          expect.objectContaining({
            connectionId: 'conn-1',
            payoutsStored: 1,
            payoutsSkipped: { amount_not_positive: 1, no_lines: 2 },
            reportsRefused: { KUSTOM_SETTLEMENT_TOTALS_MISMATCH: 1 },
            payoutIssues: ['FEE_VAT_ASSUMED'],
            attention: 'PAYMENT_FEED_REPORT_REFUSED',
          }),
        ],
      ])
    })

    it('is an ordinary line when nothing was left', async () => {
      const { deps } = connect(() => payoutsAnswer([feedPayout()]))
      await run(deps)
      expect(logged('warn')).toEqual([])
      expect(logged('info')).toEqual([
        [
          expect.any(String),
          expect.objectContaining({ payoutsStored: 1, payoutsSkipped: {}, reportsWithoutConsumerVat: 0, reportsRefused: {}, payoutIssues: [], attention: null }),
        ],
      ])
    })

    it('counts the reports without VAT per sale, on an ordinary line when a shop feed brings the orders in', async () => {
      db.tables.webshop_orders = [{ id: 'order-1', company_id: COMPANY, platform: 'shopify', order_number: '1001' }]
      importReport.mockResolvedValue({ ok: false, code: 'KUSTOM_SETTLEMENT_NO_CONSUMER_VAT' })
      const { deps } = connect(() => payoutsAnswer([feedPayout({ report: REPORT })]))
      await run(deps)
      expect(logged('warn')).toEqual([])
      expect(logged('info')).toEqual([
        [expect.any(String), expect.objectContaining({ payoutsStored: 1, reportsImported: 0, reportsWithoutConsumerVat: 1, reportsRefused: {}, attention: null })],
      ])
    })
  })

  it('reads the report of a payout it does not store, as the upload does', async () => {
    // Nothing reached the bank, and a payout that states its amount only: neither is stored.
    const { deps } = connect(() =>
      payoutsAnswer([
        feedPayout({ reference: 'ZERO', amount: 0, lines: [{ kind: 'sale', amount: 300 }, { kind: 'return', amount: -300 }], report: REPORT }),
        feedPayout({ reference: 'BARE', lines: [], report: { ...REPORT, sha256: 'c'.repeat(64) } }),
      ]),
    )
    const result = await run(deps)
    expect(result.payouts).toMatchObject({ stored: 0, skipped: { amount_not_positive: 1, no_lines: 1 }, reports: { imported: 2, refused: [] } })
    expect(storePayouts).not.toHaveBeenCalled()
    expect(importReport).toHaveBeenCalledTimes(2)
    expect(stored().cursors).toMatchObject({
      reports: [
        { reference: 'ZERO', sha256: REPORT.sha256 },
        { reference: 'BARE', sha256: 'c'.repeat(64) },
      ],
    })
  })

  it('reads no report that is not a CSV, and none of another provider', async () => {
    const pdf = connect(() => payoutsAnswer([feedPayout({ report: { ...REPORT, contentType: 'application/pdf' } })]))
    await run(pdf.deps)
    stored().lease_until = new Date(0).toISOString()
    stored().provider = 'klarna'
    stored().cursors = {}
    const other = connect(() => payoutsAnswer([feedPayout({ report: REPORT })]))
    expect((await run(other.deps)).payouts).toMatchObject({ stored: 1, reports: { imported: 0, refused: [] } })
    expect(importReport).not.toHaveBeenCalled()
  })

  it('keeps the window unread when a payout or a report could not be written', async () => {
    storePayouts.mockRejectedValueOnce(new Error('payout kustom_M100_payout_PAY123 not stored: boom'))
    const { deps } = connect(() => payoutsAnswer([feedPayout()]))
    expect(await run(deps)).toMatchObject({ status: 'failed', errorCode: 'PAYMENT_FEED_STORE_FAILED', retryable: true })
    expect(stored().cursors).toMatchObject({ payouts: null })

    stored().lease_until = new Date(0).toISOString()
    importReport.mockResolvedValue({ ok: false, code: 'KUSTOM_SETTLEMENT_IMPORT_FAILED' })
    const withReport = connect(() => payoutsAnswer([feedPayout({ report: REPORT })]))
    expect(await run(withReport.deps)).toMatchObject({ status: 'failed', errorCode: 'PAYMENT_FEED_STORE_FAILED' })
    expect(stored().cursors).toMatchObject({ payouts: null, reports: [] })
  })

  it('follows more and nextCursor through the payouts of a window', async () => {
    const { calls, deps } = connect((_call, index) =>
      index === 0 ? payoutsAnswer([feedPayout()], { more: true, nextCursor: 'next' }) : payoutsAnswer([feedPayout({ reference: 'PAY124' })]),
    )
    expect((await run(deps)).payouts.stored).toBe(2)
    expect(calls.map((call) => call.body.cursor ?? null)).toEqual([null, 'next'])
  })
})

describe('a provider that takes supplier invoices', () => {
  const HANDOFF = '33333333-3333-4333-8333-333333333333'
  const handoff = (overrides: Record<string, unknown> = {}) => ({
    id: HANDOFF,
    company_id: COMPANY,
    connection_id: 'conn-1',
    supplier_invoice_id: 'si-1',
    status: 'sent',
    end_reason: null,
    sent_at: '2026-12-13T08:00:00Z',
    ended_at: null,
    refusal: null,
    request: { ...feedInvoice(), ref: HANDOFF },
    ...overrides,
  })
  const stored_tx = (overrides: Record<string, unknown> = {}) => ({
    id: '44444444-4444-4444-8444-444444444444',
    company_id: COMPANY,
    external_id: 'pf_examplepay_M100_acc-sek_tx-1',
    import_source: 'payment_feed',
    provider_transaction_id: 'tx-1',
    journal_entry_id: null,
    supplier_invoice_id: null,
    potential_supplier_invoice_id: null,
    cash_account_id: CASH_SEK,
    updated_at: '2026-12-14T09:00:00+00:00',
    ...overrides,
  })

  beforeEach(() => {
    Object.assign(stored(), { accepts: ['supplier_invoices'] })
  })

  it('closes there, before it reads, an invoice that was settled here', async () => {
    db.tables.supplier_invoice_provider_handoffs = [handoff({ status: 'ending', end_reason: 'settled' })]
    const { calls, deps } = connect((call) =>
      call.path === '/supplier-invoices/end' ? json({ results: [{ ref: HANDOFF, done: true, refusal: null }] }) : transactionsAnswer([]),
    )
    expect((await run(deps)).status).toBe('synced')
    expect(calls.map((call) => call.path)).toEqual(['/supplier-invoices/end', '/transactions'])
    expect(db.tables.supplier_invoice_provider_handoffs[0]).toMatchObject({ status: 'ended', end_reason: 'settled' })
  })

  it('suggests the invoice a row pays, and books nothing', async () => {
    db.tables.supplier_invoice_provider_handoffs = [handoff()]
    db.tables.transactions = [stored_tx()]
    const { deps } = connect(() => transactionsAnswer([feedTransaction({ amount: -1250.5, settles: [{ ref: HANDOFF, amount: 1250.5, currency: 'SEK' }] })]))
    const result = await run(deps)
    expect(result.transactions.suggested).toBe(1)
    expect(db.tables.transactions[0]).toMatchObject({ potential_supplier_invoice_id: 'si-1', journal_entry_id: null, supplier_invoice_id: null })
  })

  it('does not suggest again the invoice a person turned down for the row', async () => {
    db.tables.supplier_invoice_provider_handoffs = [handoff()]
    db.tables.transactions = [stored_tx()]
    const turnedDown = (supplierInvoiceId: string) => ({
      id: 'log-1',
      company_id: COMPANY,
      transaction_id: stored_tx().id,
      supplier_invoice_id: supplierInvoiceId,
      action: 'suggestion_cleared',
      previous_state: { potential_supplier_invoice_id: supplierInvoiceId },
    })
    const pays = () => transactionsAnswer([feedTransaction({ amount: -1250.5, settles: [{ ref: HANDOFF, amount: 1250.5, currency: 'SEK' }] })])

    db.tables.payment_match_log = [turnedDown('si-1')]
    expect((await run(connect(pays).deps)).transactions.suggested).toBe(0)
    expect(db.tables.transactions[0].potential_supplier_invoice_id).toBeNull()

    // Another invoice turned down for the row says nothing about this one.
    db.tables.payment_match_log = [turnedDown('si-2')]
    expect((await run(connect(pays).deps)).transactions.suggested).toBe(1)
  })

  it('leaves a row a person has booked, a ref that is not ours and a row that pays several', async () => {
    db.tables.supplier_invoice_provider_handoffs = [handoff(), handoff({ id: '55555555-5555-4555-8555-555555555555', supplier_invoice_id: 'si-2' })]
    db.tables.transactions = [
      stored_tx({ journal_entry_id: 'je-1' }),
      stored_tx({ id: 't2', external_id: 'pf_examplepay_M100_acc-sek_tx-2' }),
      stored_tx({ id: 't3', external_id: 'pf_examplepay_M100_acc-sek_tx-3' }),
    ]
    const pays = (...refs: string[]) => refs.map((ref) => ({ ref, amount: 10, currency: 'SEK' }))
    const { deps } = connect(() =>
      transactionsAnswer([
        feedTransaction({ settles: pays(HANDOFF) }),
        feedTransaction({ id: 'tx-2', settles: pays('INV-FROM-ANOTHER-SYSTEM') }),
        feedTransaction({ id: 'tx-3', settles: pays(HANDOFF, '55555555-5555-4555-8555-555555555555') }),
      ]),
    )
    expect((await run(deps)).transactions.suggested).toBe(0)
    expect(db.tables.transactions.map((tx) => tx.potential_supplier_invoice_id)).toEqual([null, null, null])
  })

  it('does not read while the provider can not be told, and tries again', async () => {
    db.tables.supplier_invoice_provider_handoffs = [handoff({ status: 'ending', end_reason: 'settled' })]
    const { calls, deps } = connect(() => refusal('CONNECTOR_PAYMENT_FEEDS_PROVIDER_ERROR', 502, true))
    expect(await run(deps)).toMatchObject({ status: 'failed', retryable: true })
    expect(calls).toHaveLength(1)
    expect(db.tables.supplier_invoice_provider_handoffs[0]).toMatchObject({ status: 'ending' })
  })

  it('tells it which rows are booked, once, and asks again about the ones that wait', async () => {
    Object.assign(stored(), { accepts: ['booked_marks'] })
    db.tables.transactions = [
      stored_tx({ journal_entry_id: 'je-1' }),
      stored_tx({ id: '44444444-4444-4444-8444-444444444445', external_id: 'pf_examplepay_M100_acc-sek_tx-2', provider_transaction_id: 'tx-2', journal_entry_id: 'je-2', updated_at: '2026-12-14T09:30:00+00:00' }),
      stored_tx({ id: '44444444-4444-4444-8444-444444444446', external_id: 'pf_otherpay_M100_acc-sek_tx-9', provider_transaction_id: 'tx-9', journal_entry_id: 'je-3' }),
      stored_tx({ id: '44444444-4444-4444-8444-444444444447', external_id: 'pf_examplepay_M100_acc-sek_tx-4', provider_transaction_id: 'tx-4' }),
      // Another merchant's key that starts like this one's: only the cash account tells them apart.
      stored_tx({ id: '44444444-4444-4444-8444-444444444448', external_id: 'pf_examplepay_M100_x_acc_tx-1', provider_transaction_id: 'tx-1x', journal_entry_id: 'je-4', cash_account_id: CASH_EUR }),
    ]
    const first = connect((call) => (call.path === '/booked' ? json({ waiting: ['tx-2'] }) : transactionsAnswer([])))
    await run(first.deps)
    expect(first.calls.filter((call) => call.path === '/booked').map((call) => call.body)).toEqual([{ ids: ['tx-1', 'tx-2'] }])
    expect((stored().cursors as { booked: { waiting: string[] } }).booked.waiting).toEqual(['tx-2'])

    stored().lease_until = new Date(0).toISOString()
    // The fake keeps rows in the order they were written; the cursor stands after the last one it was given.
    ;(stored().cursors as { booked: { at: string; id: string } }).booked = { ...(stored().cursors as { booked: { at: string; id: string } }).booked, at: '2026-12-14T09:30:00+00:00', id: '44444444-4444-4444-8444-444444444445' }
    const second = connect((call) => (call.path === '/booked' ? json({ waiting: [] }) : transactionsAnswer([])))
    await run(second.deps)
    expect(second.calls.filter((call) => call.path === '/booked').map((call) => call.body)).toEqual([{ ids: ['tx-2'] }])
    expect((stored().cursors as { booked: { waiting: string[] } }).booked.waiting).toEqual([])
  })

  it('does not name a waiting row again once its booking was undone', async () => {
    Object.assign(stored(), { accepts: ['booked_marks'], cursors: { booked: { at: '2026-12-14T09:30:00+00:00', id: '44444444-4444-4444-8444-444444444445', waiting: ['tx-2'] } } })
    db.tables.transactions = [stored_tx({ id: '44444444-4444-4444-8444-444444444445', provider_transaction_id: 'tx-2', journal_entry_id: null, updated_at: '2026-12-14T09:30:00+00:00' })]
    const { calls, deps } = connect(() => transactionsAnswer([]))
    await run(deps)
    expect(calls.filter((call) => call.path === '/booked')).toEqual([])
  })
})
