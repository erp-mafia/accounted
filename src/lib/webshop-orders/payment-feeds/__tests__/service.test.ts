import { beforeEach, describe, expect, it, vi } from 'vitest'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { createFakeDb, type FakeDb } from './fake-db'
import { CONNECT_CONFIG, HANDLE, PROVIDER, SERVER_TIME, connectionAnswer } from './fixtures'

const h = vi.hoisted(() => ({ db: null as unknown as FakeDb, sync: vi.fn() }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => h.db.client }))
vi.mock('../sync', () => ({ syncPaymentFeedConnection: (...args: unknown[]) => h.sync(...args) }))

import {
  connectPaymentFeedProvider,
  disconnectPaymentFeedConnection,
  fetchPaymentFeedsNow,
  listAvailablePaymentFeedProviders,
  listPaymentFeedConnections,
  retryOwedPaymentFeedDisconnects,
  setPaymentFeedsConnectDepsForTesting,
  updatePaymentFeedSettings,
} from '../service'

const COMPANY = 'company-1'
const CASH_SEK = '11111111-1111-4111-8111-111111111111'
const CASH_EUR = '22222222-2222-4222-8222-222222222222'
const CASH_OTHER_COMPANY = '33333333-3333-4333-8333-333333333333'
const CASH_SEK_2 = '55555555-5555-4555-8555-555555555555'
const CASH_BANK_FED = '66666666-6666-4666-8666-666666666666'
const CASH_CARD = '77777777-7777-4777-8777-777777777777'
const CASH_STRIPE = '88888888-8888-4888-8888-888888888888'
const CASH_DISABLED = '99999999-9999-4999-8999-999999999999'

/** A cash_accounts row: a manual bank or payment account unless `over` says otherwise. */
const cash = (id: string, currency: string, ledger: string, over: Record<string, unknown> = {}) => ({
  id,
  company_id: 'company-1',
  currency,
  ledger_account: ledger,
  bank_connection_id: null,
  enabled: true,
  kind: 'bank',
  payment_provider: null,
  ...over,
})
const SECRET = 'sk_live_this_must_never_be_stored'
const CREDENTIALS = { client_id: 'client-1', client_secret: SECRET }

const logCalls: unknown[][] = []
const record = (...args: unknown[]) => void logCalls.push(args)
const log = { info: vi.fn(record), warn: vi.fn(record), error: vi.fn(record), child: vi.fn() } as never

function ctx() {
  return { supabase: h.db.client as never, companyId: COMPANY, userId: 'user-1', log }
}

function connectFetch(handler: (path: string, body: unknown, headers: Record<string, string>) => Response) {
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) =>
    handler(new URL(url).pathname, JSON.parse((init.body as string) || '{}'), init.headers as Record<string, string>),
  )
  setPaymentFeedsConnectDepsForTesting({ config: CONNECT_CONFIG, fetch: fetchImpl as unknown as typeof fetch })
  return fetchImpl
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

function connectionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conn-1',
    company_id: COMPANY,
    provider: 'examplepay',
    provider_name: 'Examplepay',
    route: 'connect',
    merchant_ref: 'M100',
    merchant_name: 'Exempelbutiken AB',
    feeds: ['transactions', 'payouts'],
    accounts: connectionAnswer().accounts,
    connection_handle: 'pf_old_handle_abcdefghijklmnop',
    status: 'active',
    health: 'ok',
    health_code: null,
    next_run_at: '2026-12-20T00:00:00.000Z',
    lease_until: new Date(0).toISOString(),
    last_success_at: null,
    last_error_code: null,
    last_error_at: null,
    failures_in_row: 0,
    settings: {},
    cursors: { transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: '2026-12-10' }] },
    created_by: 'user-1',
    created_at: '2026-12-01T08:00:00.000Z',
    ended_by: null,
    ended_at: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  logCalls.length = 0
  h.db = createFakeDb({
    company_settings: [{ company_id: COMPANY, org_number: '556677-8899', is_sandbox: false }],
    payment_feed_connections: [],
    cash_accounts: [
      cash(CASH_SEK, 'SEK', '1941'),
      cash(CASH_EUR, 'EUR', '1942'),
      cash(CASH_OTHER_COMPANY, 'SEK', '1941', { company_id: 'company-2' }),
      cash(CASH_SEK_2, 'SEK', '1943'),
      cash(CASH_BANK_FED, 'SEK', '1930', { bank_connection_id: 'bank-connection-1' }),
      cash(CASH_CARD, 'SEK', '2499', { kind: 'card' }),
      cash(CASH_STRIPE, 'SEK', '1686', { payment_provider: 'stripe' }),
      cash(CASH_DISABLED, 'SEK', '1944', { enabled: false }),
    ],
  })
  setPaymentFeedsConnectDepsForTesting({ config: CONNECT_CONFIG })
})

describe('the providers Connect offers', () => {
  it('lists them for the company', async () => {
    const fetchImpl = connectFetch((path, body, headers) => {
      expect(path).toBe('/api/connect/payment-feeds/providers')
      expect(body).toEqual({})
      expect(headers['X-Connector-Company']).toBe(COMPANY)
      return json({ providers: [PROVIDER], serverTime: SERVER_TIME })
    })
    expect(await listAvailablePaymentFeedProviders(ctx())).toEqual({ ok: true, data: { providers: [PROVIDER], available: true } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('lists none without a connector key, and asks nobody', async () => {
    const fetchImpl = vi.fn()
    setPaymentFeedsConnectDepsForTesting({ config: null, fetch: fetchImpl as unknown as typeof fetch })
    expect(await listAvailablePaymentFeedProviders(ctx())).toEqual({ ok: true, data: { providers: [], available: false } })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('lists none from a Connect without the family, and fails on a refusal Connect states itself', async () => {
    connectFetch(() => new Response('<html>Not found</html>', { status: 404 }))
    expect(await listAvailablePaymentFeedProviders(ctx())).toEqual({ ok: true, data: { providers: [], available: true } })
    connectFetch(() => json({ error: 'no scope', code: 'CONNECTOR_SCOPE_MISSING', retryable: false }, 403))
    expect(await listAvailablePaymentFeedProviders(ctx())).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_CONNECT_FAILED',
      details: { connect_code: 'CONNECTOR_SCOPE_MISSING' },
    })
  })
})

describe('connecting', () => {
  it('passes the credentials through to Connect with the ten-digit organisation number, and stores none of them', async () => {
    const fetchImpl = connectFetch((path, body) => {
      expect(path).toBe('/api/connect/payment-feeds/connect')
      expect(body).toEqual({ provider: 'examplepay', orgNumber: '5566778899', credentials: CREDENTIALS })
      return json(connectionAnswer())
    })
    const outcome = await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })
    expect(outcome).toMatchObject({ ok: true, created: true, data: { reconnected: false } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    const [stored] = h.db.tables.payment_feed_connections
    expect(stored).toMatchObject({
      company_id: COMPANY,
      provider: 'examplepay',
      provider_name: 'Examplepay',
      merchant_ref: 'M100',
      merchant_name: 'Exempelbutiken AB',
      feeds: ['transactions', 'payouts'],
      accounts: connectionAnswer().accounts,
      connection_handle: HANDLE,
      status: 'active',
      created_by: 'user-1',
    })
    // Not in the row, not in the answer, not in a log line.
    expect(JSON.stringify(h.db.tables)).not.toContain(SECRET)
    expect(JSON.stringify(h.db.tables)).not.toContain('client_secret')
    expect(JSON.stringify(outcome)).not.toContain(SECRET)
    expect(JSON.stringify(logCalls)).not.toContain(SECRET)
  })

  it('never hands the handle on', async () => {
    connectFetch(() => json(connectionAnswer()))
    const outcome = await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })
    expect(JSON.stringify(outcome)).not.toContain(HANDLE)
    const listed = await listPaymentFeedConnections(ctx())
    expect(JSON.stringify(listed)).not.toContain(HANDLE)
    expect(listed).toMatchObject({
      ok: true,
      data: {
        available: true,
        connections: [
          {
            merchant_ref: 'M100',
            resolved_settings: {
              accounts: [
                { ref: 'acc-sek', cash_account_id: null, sync_from: null },
                { ref: 'acc-eur', cash_account_id: null, sync_from: null },
              ],
              payouts_from: null,
              payouts_account: null,
            },
          },
        ],
      },
    })
  })

  it('needs an organisation number, refuses the sandbox, and says Connect is missing when there is no key', async () => {
    h.db.tables.company_settings[0].org_number = null
    expect(await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_ORG_NUMBER_MISSING',
    })
    h.db.tables.company_settings[0].org_number = '556677-8899'
    h.db.tables.company_settings[0].is_sandbox = true
    expect(await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_SANDBOX_BLOCKED',
    })
    h.db.tables.company_settings[0].is_sandbox = false
    setPaymentFeedsConnectDepsForTesting({ config: null })
    expect(await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_CONNECT_UNCONFIGURED',
    })
    expect(h.db.tables.payment_feed_connections).toEqual([])
  })

  it.each([
    ['CONNECTOR_PAYMENT_FEEDS_CREDENTIALS_INVALID', 'PAYMENT_FEED_CREDENTIALS_INVALID'],
    ['CONNECTOR_PAYMENT_FEEDS_COMPANY_MISMATCH', 'PAYMENT_FEED_COMPANY_MISMATCH'],
    ['CONNECTOR_PAYMENT_FEEDS_ALREADY_CONNECTED', 'PAYMENT_FEED_ALREADY_CONNECTED'],
    ['CONNECTOR_PAYMENT_FEEDS_PROVIDER_UNKNOWN', 'PAYMENT_FEED_PROVIDER_UNKNOWN'],
    ['CONNECTOR_PAYMENT_FEEDS_MERCHANT_UNNAMED', 'PAYMENT_FEED_MERCHANT_UNNAMED'],
  ])('answers %s as %s, storing nothing and echoing nothing', async (connectCode, code) => {
    connectFetch(() => json({ error: `refused ${SECRET}`, code: connectCode, retryable: false, detail: SECRET }, 400))
    const outcome = await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })
    expect(outcome).toEqual({ ok: false, code })
    expect(h.db.tables.payment_feed_connections).toEqual([])
    expect(JSON.stringify(logCalls)).not.toContain(SECRET)
  })

  it('reconnects a merchant the company already holds: the same row takes the new handle and keeps what it has read', async () => {
    h.db.tables.payment_feed_connections.push(
      connectionRow({ status: 'reconnect_required', health: 'action_required', health_code: 'CONNECTOR_PAYMENT_FEEDS_RECONNECT_REQUIRED', failures_in_row: 3 }),
    )
    connectFetch(() => json(connectionAnswer()))
    const outcome = await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })
    expect(outcome).toMatchObject({ ok: true, created: false, data: { reconnected: true, connection: { id: 'conn-1', status: 'active', health: 'ok' } } })
    expect(h.db.tables.payment_feed_connections).toHaveLength(1)
    expect(h.db.tables.payment_feed_connections[0]).toMatchObject({
      connection_handle: HANDLE,
      status: 'active',
      health: 'ok',
      health_code: null,
      failures_in_row: 0,
      cursors: { transactions: [{ ref: 'acc-sek', from: '2026-12-01', through: '2026-12-10' }] },
    })
  })

  it('ends the handle at Connect when the row cannot be stored, so no credentials stay behind it', async () => {
    const paths: string[] = []
    const handles: Array<string | undefined> = []
    connectFetch((path, _body, headers) => {
      paths.push(path)
      handles.push(headers['X-Connector-Connection'])
      return path.endsWith('/connect') ? json(connectionAnswer()) : json({ disconnected: true })
    })
    h.db.failNextWrite.payment_feed_connections = { code: 'XX000', message: 'boom' }
    expect(await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })).toEqual({
      ok: false,
      code: 'PAYMENT_FEED_CONNECT_FAILED',
    })
    expect(paths).toEqual(['/api/connect/payment-feeds/connect', '/api/connect/payment-feeds/disconnect'])
    expect(handles[1]).toBe(HANDLE)
    expect(h.db.tables.payment_feed_connections).toEqual([])
  })
})

describe('a reconnect that could not be stored', () => {
  it('makes the row the company already holds due at once: its old handle is dead and it must not look healthy until its next run', async () => {
    h.db.tables.payment_feed_connections.push(connectionRow({ next_run_at: '2026-12-20T00:00:00.000Z' }))
    connectFetch((path) => (path.endsWith('/connect') ? json(connectionAnswer()) : json({ disconnected: true })))
    // The update that would store the new handle fails.
    h.db.failNextWrite.payment_feed_connections = { code: 'XX000', message: 'boom' }
    const before = Date.now()
    expect(await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })).toEqual({
      ok: false,
      code: 'PAYMENT_FEED_CONNECT_FAILED',
    })
    const [row] = h.db.tables.payment_feed_connections
    // The row keeps what it had, the handle Connect has rotated away included.
    expect(row).toMatchObject({ connection_handle: 'pf_old_handle_abcdefghijklmnop', status: 'active', health: 'ok' })
    const due = Date.parse(String(row.next_run_at))
    expect(due).toBeGreaterThanOrEqual(before)
    expect(due).toBeLessThanOrEqual(Date.now())
  })

  it('touches no other row: not another merchant\'s, not an ended one, not another company\'s', async () => {
    const LATER = '2026-12-20T00:00:00.000Z'
    h.db.tables.payment_feed_connections.push(
      connectionRow({ id: 'other-merchant', merchant_ref: 'M200', next_run_at: LATER }),
      connectionRow({ id: 'ended', status: 'disconnected', ended_at: '2026-12-01T00:00:00.000Z', connection_handle: null, next_run_at: LATER }),
      connectionRow({ id: 'other-company', company_id: 'company-2', next_run_at: LATER }),
    )
    connectFetch((path) => (path.endsWith('/connect') ? json(connectionAnswer()) : json({ disconnected: true })))
    // No live row for this merchant here: the insert fails.
    h.db.failNextWrite.payment_feed_connections = { code: 'XX000', message: 'boom' }
    expect(await connectPaymentFeedProvider(ctx(), { provider: 'examplepay', credentials: CREDENTIALS })).toMatchObject({ ok: false })
    expect(h.db.tables.payment_feed_connections.map((row) => row.next_run_at)).toEqual([LATER, LATER, LATER])
  })
})

describe('disconnecting', () => {
  it('tells Connect, then ends the row and drops the handle', async () => {
    h.db.tables.payment_feed_connections.push(connectionRow())
    const fetchImpl = connectFetch((path, _body, headers) => {
      expect(path).toBe('/api/connect/payment-feeds/disconnect')
      expect(headers['X-Connector-Connection']).toBe('pf_old_handle_abcdefghijklmnop')
      return json({ disconnected: true })
    })
    expect(await disconnectPaymentFeedConnection(ctx(), { connection_id: 'conn-1' })).toEqual({
      ok: true,
      data: { connection_id: 'conn-1', status: 'disconnected' },
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(h.db.tables.payment_feed_connections[0]).toMatchObject({ status: 'disconnected', connection_handle: null, ended_by: 'user-1' })
    expect(h.db.tables.payment_feed_connections[0].ended_at).toEqual(expect.any(String))
  })

  it('is refused while the provider holds supplier invoices to pay, unless it can no longer be told', async () => {
    const openHandoff = { id: 'handoff-1', company_id: connectionRow().company_id, connection_id: 'conn-1', status: 'sent', end_reason: null, ended_at: null }
    h.db.tables.payment_feed_connections.push(connectionRow())
    h.db.tables.supplier_invoice_provider_handoffs = [openHandoff]
    const fetchImpl = connectFetch(() => json({ disconnected: true }))
    expect(await disconnectPaymentFeedConnection(ctx(), { connection_id: 'conn-1' })).toMatchObject({ ok: false, code: 'PAYMENT_FEED_HOLDS_INVOICES', details: { count: 1 } })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(h.db.tables.payment_feed_connections[0].status).toBe('active')

    h.db.tables.payment_feed_connections[0].status = 'reconnect_required'
    expect(await disconnectPaymentFeedConnection(ctx(), { connection_id: 'conn-1' })).toMatchObject({
      ok: true,
      warnings: [{ code: 'PAYMENT_FEED_INVOICES_LEFT_AT_PROVIDER', message_sv: expect.stringContaining('en leverantörsfaktura') }],
    })
    expect(h.db.tables.supplier_invoice_provider_handoffs[0]).toMatchObject({ status: 'ended', end_reason: 'disconnected' })
  })

  it('a repeated disconnect makes a clean-up the first one could not make', async () => {
    h.db.tables.payment_feed_connections.push(connectionRow({ status: 'disconnected', ended_at: '2026-12-15T10:00:00.000Z', connection_handle: null }))
    h.db.tables.supplier_invoice_provider_handoffs = [
      { id: 'left', company_id: connectionRow().company_id, connection_id: 'conn-1', status: 'sent', end_reason: null, ended_at: null },
    ]
    expect(await disconnectPaymentFeedConnection(ctx(), { connection_id: 'conn-1' })).toMatchObject({ ok: true, warnings: [{ code: 'PAYMENT_FEED_INVOICES_LEFT_AT_PROVIDER' }] })
    expect(h.db.tables.supplier_invoice_provider_handoffs[0]).toMatchObject({ status: 'ended', end_reason: 'disconnected' })
  })

  it('ends, with a warning, an invoice handed over while Connect was being told', async () => {
    h.db.tables.payment_feed_connections.push(connectionRow())
    h.db.tables.supplier_invoice_provider_handoffs = []
    connectFetch(() => {
      h.db.tables.supplier_invoice_provider_handoffs.push({ id: 'late', company_id: connectionRow().company_id, connection_id: 'conn-1', status: 'sending', end_reason: null, ended_at: null })
      return json({ disconnected: true })
    })
    expect(await disconnectPaymentFeedConnection(ctx(), { connection_id: 'conn-1' })).toMatchObject({
      ok: true,
      warnings: [{ code: 'PAYMENT_FEED_INVOICES_LEFT_AT_PROVIDER' }],
    })
    expect(h.db.tables.supplier_invoice_provider_handoffs[0]).toMatchObject({ status: 'ended', end_reason: 'disconnected' })
  })

  it('ends the row with a warning when Connect cannot be reached, and keeps the handle so the end there is made again', async () => {
    h.db.tables.payment_feed_connections.push(connectionRow())
    connectFetch(() => json({ error: 'down', code: 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_ERROR', retryable: true }, 502))
    const outcome = await disconnectPaymentFeedConnection(ctx(), { connection_id: 'conn-1' })
    expect(outcome).toMatchObject({ ok: true, warnings: [{ code: 'PAYMENT_FEED_DISCONNECT_REMOTE_FAILED' }] })
    expect(h.db.tables.payment_feed_connections[0]).toMatchObject({ status: 'disconnected', connection_handle: 'pf_old_handle_abcdefghijklmnop' })

    // A repeated disconnect, and the cron, make the owed end.
    connectFetch(() => json({ disconnected: true }))
    expect(await disconnectPaymentFeedConnection(ctx(), { connection_id: 'conn-1' })).toMatchObject({ ok: true })
    expect(h.db.tables.payment_feed_connections[0]).toMatchObject({ status: 'disconnected', connection_handle: null })
  })

  it('the cron ends what is owed at Connect and keeps a handle Connect could not be asked about', async () => {
    const past = '2026-01-01T00:00:00.000Z'
    h.db.tables.payment_feed_connections.push(
      connectionRow({ id: 'owed-1', status: 'disconnected', ended_at: past, next_run_at: past, connection_handle: 'pf_owed_one_abcdefghijklmnop' }),
      connectionRow({ id: 'owed-2', status: 'disconnected', ended_at: past, next_run_at: past, connection_handle: 'pf_owed_two_abcdefghijklmnop' }),
      connectionRow({ id: 'live', next_run_at: past }),
    )
    connectFetch((_path, _body, headers) =>
      headers['X-Connector-Connection'] === 'pf_owed_one_abcdefghijklmnop'
        ? json({ disconnected: true })
        : json({ error: 'later', code: 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_ERROR', retryable: true }, 502),
    )
    expect(await retryOwedPaymentFeedDisconnects(log)).toEqual({ ended: 1, failed: 1 })
    const byId = Object.fromEntries(h.db.tables.payment_feed_connections.map((row) => [row.id, row]))
    expect(byId['owed-1'].connection_handle).toBeNull()
    expect(byId['owed-2'].connection_handle).toBe('pf_owed_two_abcdefghijklmnop')
    expect(String(byId['owed-2'].next_run_at) > past).toBe(true)
    expect(byId.live).toMatchObject({ status: 'active', connection_handle: 'pf_old_handle_abcdefghijklmnop' })
  })

  it('answers 404 for a connection that is not the company\'s', async () => {
    h.db.tables.payment_feed_connections.push(connectionRow({ company_id: 'company-2' }))
    const fetchImpl = connectFetch(() => json({ disconnected: true }))
    expect(await disconnectPaymentFeedConnection(ctx(), { connection_id: 'conn-1' })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('settings', () => {
  beforeEach(() => {
    // Not due for long, so a row that is due has been made so by the save.
    h.db.tables.payment_feed_connections.push(connectionRow({ next_run_at: '2099-01-01T00:00:00.000Z' }))
  })
  const save = (settings: unknown) => updatePaymentFeedSettings(ctx(), { connection_id: 'conn-1', settings: settings as never })

  it('stores a cash account of the company in the balance\'s currency, and the first days', async () => {
    const outcome = await save({ accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-11-01' }], payouts_from: '2026-11-15' })
    const expected = {
      accounts: [
        { ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-11-01' },
        { ref: 'acc-eur', cash_account_id: null, sync_from: null },
      ],
      payouts_from: '2026-11-15',
      payouts_account: null,
    }
    expect(outcome).toEqual({ ok: true, data: { connection_id: 'conn-1', settings: expected } })
    expect(h.db.tables.payment_feed_connections[0].settings).toEqual(expected)
    // Due at once, so the newly chosen account is read at the next run.
    expect(Date.parse(String(h.db.tables.payment_feed_connections[0].next_run_at))).toBeLessThanOrEqual(Date.now())
  })

  it('changes only what the patch names', async () => {
    await save({ accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-11-01' }], payouts_from: '2026-11-15' })
    const outcome = await save({ accounts: [{ ref: 'acc-eur', cash_account_id: CASH_EUR }] })
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        settings: {
          accounts: [
            { ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-11-01' },
            { ref: 'acc-eur', cash_account_id: CASH_EUR, sync_from: null },
          ],
          payouts_from: '2026-11-15',
        },
      },
    })
    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: null }] })).toMatchObject({
      ok: true,
      data: { settings: { accounts: [{ ref: 'acc-sek', cash_account_id: null, sync_from: '2026-11-01' }, { ref: 'acc-eur' }] } },
    })
  })

  it('stores the account payouts clear: one of the chart, or a standard one the chart does not hold yet, and lets it go again', async () => {
    h.db.tables.chart_of_accounts = [{ company_id: COMPANY, account_number: '1678', is_active: true }]
    expect(await save({ payouts_account: '1678' })).toMatchObject({ ok: true, data: { settings: { payouts_account: '1678', payouts_from: null } } })
    expect(await save({ payouts_account: '1680' })).toMatchObject({ ok: true, data: { settings: { payouts_account: '1680' } } })
    // A change of something else keeps it.
    expect(await save({ payouts_from: '2026-11-15' })).toMatchObject({ ok: true, data: { settings: { payouts_account: '1680' } } })
    expect(await save({ payouts_account: null })).toMatchObject({ ok: true, data: { settings: { payouts_account: null } } })
  })

  it('refuses an account payouts cannot clear, a deactivated one and one that does not exist', async () => {
    h.db.tables.chart_of_accounts = [
      { company_id: COMPANY, account_number: '1680', is_active: false },
      { company_id: 'company-2', account_number: '1678', is_active: true },
    ]
    for (const account of ['1930', '3001', '6570']) {
      expect(await save({ payouts_account: account })).toMatchObject({ ok: false, code: 'PAYMENT_FEED_PAYOUTS_ACCOUNT_KIND' })
    }
    for (const account of ['1680', '1678']) {
      expect(await save({ payouts_account: account })).toMatchObject({ ok: false, code: 'PAYMENT_FEED_PAYOUTS_ACCOUNT_UNKNOWN' })
    }
    expect(await save({ payouts_account: '16' })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(h.db.tables.payment_feed_connections[0].settings).toEqual({})
  })

  it("refuses another company's cash account, and one that does not exist", async () => {
    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: CASH_OTHER_COMPANY }] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_CASH_ACCOUNT_UNKNOWN',
      details: { account_ref: 'acc-sek' },
    })
    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: '44444444-4444-4444-8444-444444444444' }] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_CASH_ACCOUNT_UNKNOWN',
    })
    expect(h.db.tables.payment_feed_connections[0].settings).toEqual({})
  })

  it('refuses a cash account in another currency than the balance', async () => {
    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: CASH_EUR }] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_CASH_ACCOUNT_CURRENCY',
      details: { account_ref: 'acc-sek', currency: 'SEK', cash_account_currency: 'EUR' },
    })
    expect(h.db.tables.payment_feed_connections[0].settings).toEqual({})
  })

  it('judges only the balances the request gives an account: a stored choice that stopped qualifying does not refuse another change', async () => {
    h.db.tables.payment_feed_connections[0].settings = { accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-11-01' }] }
    // Since it was chosen, a bank connection has come to feed the account.
    h.db.tables.cash_accounts[0].bank_connection_id = 'bank-connection-1'

    expect(await save({ payouts_from: '2026-11-15' })).toMatchObject({ ok: true, data: { settings: { payouts_from: '2026-11-15' } } })
    expect(await save({ accounts: [{ ref: 'acc-sek', sync_from: '2026-11-10' }] })).toMatchObject({ ok: true })
    expect(await save({ accounts: [{ ref: 'acc-eur', cash_account_id: CASH_EUR }] })).toMatchObject({ ok: true })
    expect(h.db.tables.payment_feed_connections[0].settings).toMatchObject({
      accounts: [
        { ref: 'acc-sek', cash_account_id: CASH_SEK, sync_from: '2026-11-10' },
        { ref: 'acc-eur', cash_account_id: CASH_EUR },
      ],
      payouts_from: '2026-11-15',
    })
    // Choosing it again is a choice, and is judged.
    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK }] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_CASH_ACCOUNT_BANK_FED',
    })
  })

  it('refuses an account that already holds another feed, or is switched off: a bank connection\'s, a company card, another provider\'s balance', async () => {
    const refusals: Array<[string, string]> = [
      [CASH_BANK_FED, 'PAYMENT_FEED_CASH_ACCOUNT_BANK_FED'],
      [CASH_CARD, 'PAYMENT_FEED_CASH_ACCOUNT_CARD'],
      [CASH_STRIPE, 'PAYMENT_FEED_CASH_ACCOUNT_PROVIDER_BALANCE'],
      [CASH_DISABLED, 'PAYMENT_FEED_CASH_ACCOUNT_DISABLED'],
    ]
    for (const [cashAccountId, code] of refusals) {
      expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: cashAccountId }] })).toEqual({
        ok: false,
        code,
        details: { account_ref: 'acc-sek' },
      })
    }
    expect(h.db.tables.payment_feed_connections[0].settings).toEqual({})
  })

  it('refuses an account another payment feed connection of the company lands on, and takes it once that one has ended', async () => {
    h.db.tables.payment_feed_connections.push(
      connectionRow({
        id: 'conn-2',
        merchant_ref: 'M200',
        accounts: [{ ref: 'other-sek', currency: 'SEK', name: null }],
        settings: { accounts: [{ ref: 'other-sek', cash_account_id: CASH_SEK, sync_from: null }] },
      }),
      // Another company's connection on an id that happens to match changes nothing.
      connectionRow({
        id: 'conn-3',
        company_id: 'company-2',
        accounts: [{ ref: 'theirs', currency: 'SEK', name: null }],
        settings: { accounts: [{ ref: 'theirs', cash_account_id: CASH_SEK_2, sync_from: null }] },
      }),
    )
    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK }] })).toEqual({
      ok: false,
      code: 'PAYMENT_FEED_CASH_ACCOUNT_IN_USE',
      details: { account_ref: 'acc-sek' },
    })
    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK_2 }] })).toMatchObject({ ok: true })

    h.db.tables.payment_feed_connections[1].status = 'disconnected'
    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK }] })).toMatchObject({ ok: true })
  })

  it('refuses the same account for two balances, in one request or across two', async () => {
    h.db.tables.payment_feed_connections[0].accounts = [
      { ref: 'acc-sek', currency: 'SEK', name: null },
      { ref: 'acc-sek-2', currency: 'SEK', name: null },
    ]
    const both = await save({
      accounts: [
        { ref: 'acc-sek', cash_account_id: CASH_SEK },
        { ref: 'acc-sek-2', cash_account_id: CASH_SEK },
      ],
    })
    expect(both).toEqual({ ok: false, code: 'PAYMENT_FEED_CASH_ACCOUNT_TWICE', details: { cash_account_id: CASH_SEK } })
    expect(h.db.tables.payment_feed_connections[0].settings).toEqual({})

    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: CASH_SEK }] })).toMatchObject({ ok: true })
    expect(await save({ accounts: [{ ref: 'acc-sek-2', cash_account_id: CASH_SEK }] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_CASH_ACCOUNT_TWICE',
    })
    expect(await save({ accounts: [{ ref: 'acc-sek-2', cash_account_id: CASH_SEK_2 }] })).toMatchObject({ ok: true })
  })

  it('refuses a balance the connection does not list, a first day after today, and a shape that is not the settings', async () => {
    expect(await save({ accounts: [{ ref: 'acc-usd', cash_account_id: CASH_SEK }] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_FEED_ACCOUNT_UNKNOWN',
      details: { account_refs: ['acc-usd'] },
    })
    const tomorrow = addDaysIso(todayIsoStockholm(), 1)
    expect(await save({ payouts_from: tomorrow })).toMatchObject({ ok: false, code: 'PAYMENT_FEED_FIRST_DAY_INVALID' })
    expect(await save({ accounts: [{ ref: 'acc-sek', sync_from: tomorrow }] })).toMatchObject({ ok: false, code: 'PAYMENT_FEED_FIRST_DAY_INVALID' })
    expect(await save({ payouts_from: todayIsoStockholm() })).toMatchObject({ ok: true })
    expect(await save({ payouts_from: '2026-13-45' })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(await save({ accounts: [{ ref: 'acc-sek', cash_account_id: 'not-a-uuid' }] })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(await save({ accounts: [{ ref: 'acc-sek', ledger_account: '1941' }] })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(await save({ wallet_account: '1941' })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(h.db.tables.payment_feed_connections[0].settings).toMatchObject({ payouts_from: todayIsoStockholm() })
  })

  it('answers 404 for an ended connection and for one that is not the company\'s', async () => {
    h.db.tables.payment_feed_connections[0].status = 'disconnected'
    expect(await save({ payouts_from: '2026-11-15' })).toMatchObject({ ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND' })
    h.db.tables.payment_feed_connections[0] = connectionRow({ company_id: 'company-2' })
    expect(await save({ payouts_from: '2026-11-15' })).toMatchObject({ ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND' })
  })
})

describe('fetch now', () => {
  it("runs the company's active connections, one at a time", async () => {
    h.db.tables.payment_feed_connections.push(
      connectionRow(),
      connectionRow({ id: 'conn-2', merchant_ref: 'M200' }),
      connectionRow({ id: 'conn-3', merchant_ref: 'M300', status: 'reconnect_required' }),
      connectionRow({ id: 'conn-4', company_id: 'company-2' }),
    )
    h.sync.mockImplementation(async (_client: unknown, id: string) => ({ connectionId: id, status: 'synced' }))
    const outcome = await fetchPaymentFeedsNow(ctx(), {})
    expect(outcome).toMatchObject({ ok: true, data: { results: [{ connectionId: 'conn-1' }, { connectionId: 'conn-2' }] } })
    expect(h.sync.mock.calls.map((call) => call[1])).toEqual(['conn-1', 'conn-2'])
  })

  it('answers 404 when the named connection is not an active one of the company, and refuses the sandbox', async () => {
    h.db.tables.payment_feed_connections.push(connectionRow({ status: 'reconnect_required' }))
    expect(await fetchPaymentFeedsNow(ctx(), { connection_id: 'conn-1' })).toMatchObject({ ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND' })
    h.db.tables.company_settings[0].is_sandbox = true
    expect(await fetchPaymentFeedsNow(ctx(), {})).toMatchObject({ ok: false, code: 'PAYMENT_FEED_SANDBOX_BLOCKED' })
    expect(h.sync).not.toHaveBeenCalled()
  })
})
