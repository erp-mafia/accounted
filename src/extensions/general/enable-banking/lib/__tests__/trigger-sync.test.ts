import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  syncAccountTransactions: vi.fn(),
  rpc: vi.fn(),
  emit: vi.fn(),
}))

vi.mock('../sync', () => ({
  syncAccountTransactions: (...args: unknown[]) => mocks.syncAccountTransactions(...args),
}))
vi.mock('@/lib/events/bus', () => ({
  eventBus: { emit: (...args: unknown[]) => mocks.emit(...args) },
}))

import {
  SessionExpiredError,
  AspspUnavailableError,
  REAUTH_REQUIRED_MESSAGE,
  SYNC_FAILED_MESSAGE,
  ConnectorSyncError,
  ProviderCredentialError,
} from '../api-client'
import { DAILY_QUOTA_COOLDOWN_MS } from '../sync-lease'
import { SYNC_COOLDOWN_MS, triggerConnectionSync } from '../trigger-sync'
import { BANK_ROUTE_NEEDS_CONFIGURATION_MESSAGE } from '@/lib/bank-sync/ingest-route'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CONNECTION_ID = '11111111-1111-4111-8111-111111111111'
const NOW = Date.parse('2026-09-02T09:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000

interface State {
  connection: Record<string, unknown> | null
  membershipRole: string | null
  sieOverlap: boolean
  updates: Record<string, unknown>[]
  /**
   * The durable lease as the database holds it (epoch when never claimed).
   * The conditional UPDATE the runner issues (`sync_lease_until <= now`) is
   * reproduced here: a held lease makes the claim return no row.
   */
  leaseUntil: string
}

const EPOCH = '1970-01-01T00:00:00.000Z'

function makeClient(state: State) {
  return {
    rpc: mocks.rpc,
    from: (table: string) => {
      let updatePayload: Record<string, unknown> | null = null
      let lteFilter: { column: string; value: string } | null = null
      const chain: Record<string, unknown> = {}
      const passthrough = ['select', 'eq', 'or', 'gte', 'order', 'limit', 'in', 'is']
      for (const m of passthrough) chain[m] = vi.fn(() => chain)
      chain.lte = vi.fn((column: string, value: string) => {
        lteFilter = { column, value }
        return chain
      })
      let ltFilter: { column: string; value: string } | null = null
      chain.lt = vi.fn((column: string, value: string) => {
        ltFilter = { column, value }
        return chain
      })
      chain.update = vi.fn((payload: Record<string, unknown>) => {
        updatePayload = payload
        return chain
      })
      const resolve = () => {
        if (updatePayload && 'sync_lease_until' in updatePayload && ltFilter) {
          // Extend-only hold (rate-limit cooldown): `.lt('sync_lease_until', <until>)`.
          if (state.leaseUntil < ltFilter.value) state.leaseUntil = updatePayload.sync_lease_until as string
          return { data: null, error: null }
        }
        if (updatePayload && 'sync_lease_until' in updatePayload) {
          // Atomic claim: `.lte('sync_lease_until', <now>)`.
          if (lteFilter?.column !== 'sync_lease_until') {
            throw new Error('lease claim must carry the conditional filter')
          }
          if (state.leaseUntil > lteFilter.value) return { data: [], error: null }
          state.leaseUntil = updatePayload.sync_lease_until as string
          state.updates.push(updatePayload)
          return { data: [{ id: CONNECTION_ID }], error: null }
        }
        if (updatePayload) {
          state.updates.push(updatePayload)
          return { data: null, error: null }
        }
        if (table === 'bank_connections') return { data: state.connection, error: null }
        if (table === 'company_members')
          return { data: state.membershipRole ? { role: state.membershipRole } : null, error: null }
        if (table === 'sie_imports') return { data: state.sieOverlap ? { id: 'sie-1' } : null, error: null }
        if (table === 'transactions') return { data: [{ id: 'tx-1' }], error: null }
        return { data: null, error: null }
      }
      chain.maybeSingle = vi.fn(() => Promise.resolve(resolve()))
      chain.then = (onFulfilled: (v: unknown) => unknown) => Promise.resolve(resolve()).then(onFulfilled)
      return chain
    },
  }
}

function connection(overrides: Record<string, unknown> = {}) {
  return {
    id: CONNECTION_ID,
    company_id: COMPANY_ID,
    bank_name: 'Swedbank',
    status: 'active',
    accounts_data: [
      { uid: 'acc-1', currency: 'SEK', enabled: true, balance: 100 },
      { uid: 'acc-2', currency: 'SEK', enabled: false, balance: 5 },
    ],
    last_synced_at: new Date(NOW - 2 * DAY_MS).toISOString(),
    error_message: null,
    sync_lease_until: EPOCH,
    ...overrides,
  }
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
let state: State

function run(now = NOW) {
  return triggerConnectionSync(makeClient(state) as never, {
    companyId: COMPANY_ID,
    userId: 'user-1',
    connectionId: CONNECTION_ID,
    log,
    now,
  })
}

describe('triggerConnectionSync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state = {
      connection: connection(),
      membershipRole: 'owner',
      sieOverlap: false,
      updates: [],
      leaseUntil: EPOCH,
    }
    mocks.syncAccountTransactions.mockResolvedValue({ imported: 2, duplicates: 5, errors: 0, transactionIds: ['tx-1', 'tx-2'] })
    mocks.rpc.mockImplementation(async (name: string) => ({ data: name === 'persist_bank_sync_result' ? { applied: true } : true, error: null }))
    mocks.emit.mockResolvedValue(undefined)
  })

  const syncedEvents = () =>
    mocks.emit.mock.calls
      .map((c) => c[0] as { type: string; payload: Record<string, unknown> })
      .filter((e) => e.type === 'transaction.synced')

  it.each(['active', 'error'])('leaves %s connection state and cursor intact on a routing conflict', async status => {
    state.connection = connection({ status, error_message: 'existing message' })
    mocks.syncAccountTransactions.mockRejectedValue(Object.assign(new Error('BANK_CONFIGURATION_CHANGED'), { code: 'PT409' }))
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_FAILED', status })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(state.updates.every(update => Object.keys(update).join() === 'sync_lease_until')).toBe(true)
  })

  it('stores the account selection advice on an unresolved route, keeping status and cursor', async () => {
    mocks.syncAccountTransactions.mockRejectedValue(Object.assign(new Error('BANK_INGEST_ROUTE_UNRESOLVED'), { code: 'PT409' }))
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_FAILED', status: 'active' })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(state.updates.filter(update => !('sync_lease_until' in update)))
      .toEqual([{ error_message: BANK_ROUTE_NEEDS_CONFIGURATION_MESSAGE }])
  })

  it('syncs only the enabled accounts over the gap-aware window and stamps last_synced_at', async () => {
    const result = await run()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result).toMatchObject({ connection_id: CONNECTION_ID, bank: 'Swedbank', imported: 2, duplicates: 5 })
    // Synced 2 days ago: the 7-day floor applies.
    expect(result.from_date).toBe(new Date(NOW - 7 * DAY_MS).toISOString().split('T')[0])
    expect(result.to_date).toBe('2026-09-02')
    expect(mocks.syncAccountTransactions).toHaveBeenCalledTimes(1)
    expect(mocks.syncAccountTransactions.mock.calls[0][4]).toMatchObject({ uid: 'acc-1' })
    expect(mocks.rpc).toHaveBeenCalledWith('persist_bank_sync_result', expect.objectContaining({
      p_company_id: COMPANY_ID,
      p_completed_at: result.last_synced_at,
      p_accounts: [{ uid: 'acc-1', balance: 100 }],
    }))
    expect(state.updates.some(update => 'accounts_data' in update)).toBe(false)
  })

  // The runner announces the rows it inserted (run-connection-sync.ts); the
  // trigger used to announce them again from a created_at re-read.
  it('announces the inserted rows exactly once, through the runner', async () => {
    expect((await run()).ok).toBe(true)
    const events = syncedEvents()
    expect(events).toHaveLength(1)
    expect(events[0].payload).toEqual({ transactions: [{ id: 'tx-1' }], userId: 'user-1', companyId: COMPANY_ID })
  })

  it('announces nothing when the sync inserted no row', async () => {
    mocks.syncAccountTransactions.mockResolvedValue({ imported: 0, duplicates: 7, errors: 0, transactionIds: [] })
    expect((await run()).ok).toBe(true)
    expect(syncedEvents()).toHaveLength(0)
  })

  it('announces nothing for a viewer, whose sync stores the rows raw', async () => {
    state.membershipRole = 'viewer'
    expect((await run()).ok).toBe(true)
    expect(syncedEvents()).toHaveLength(0)
  })

  it('widens the window to cover a longer gap and asks for the deepest history past a month', async () => {
    state.connection = connection({ last_synced_at: new Date(NOW - 40 * DAY_MS).toISOString() })
    const result = await run()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.from_date).toBe(new Date(NOW - 41 * DAY_MS).toISOString().split('T')[0])
    expect(mocks.syncAccountTransactions.mock.calls[0][8]).toMatchObject({ strategy: 'longest' })
  })

  it('does not report success or write a cursor when persistence rejects the fetched snapshot', async () => {
    mocks.rpc.mockResolvedValue({ data: { applied: false, reason: 'session_changed' }, error: null })
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_FAILED' })
    expect(state.updates.some(update => 'last_synced_at' in update || 'accounts_data' in update)).toBe(false)
    expect(syncedEvents()).toHaveLength(0)
  })

  it('surfaces a database persistence error after bank rows have been fetched', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '57014', message: 'timeout' } })
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_FAILED' })
    expect(state.updates.some(update => 'last_synced_at' in update)).toBe(false)
  })

  it('refuses with a cooldown when the connection synced within 15 minutes', async () => {
    const syncedAt = NOW - 5 * 60 * 1000
    state.connection = connection({ last_synced_at: new Date(syncedAt).toISOString() })
    const result = await run()
    expect(result).toMatchObject({
      ok: false,
      code: 'BANK_SYNC_COOLDOWN',
      next_allowed_at: new Date(syncedAt + SYNC_COOLDOWN_MS).toISOString(),
      retry_after_seconds: 600,
    })
    expect(mocks.syncAccountTransactions).not.toHaveBeenCalled()
  })

  it('claims the durable lease before calling the bank', async () => {
    await run()
    expect(state.leaseUntil).toBe(new Date(NOW + SYNC_COOLDOWN_MS).toISOString())
    // The claim is issued before syncAccountTransactions: the lease row
    // update is the first write recorded.
    expect(state.updates[0]).toEqual({ sync_lease_until: state.leaseUntil })
  })

  it('throttles a failing connection by the lease, not only by last_synced_at', async () => {
    mocks.syncAccountTransactions.mockRejectedValue(new Error('ASPSP 500'))
    const first = await run()
    expect(first).toMatchObject({ ok: false, code: 'BANK_SYNC_FAILED' })
    // A second instance re-reads the row: the lease is now held.
    state.connection = connection({ sync_lease_until: state.leaseUntil })
    const second = await run(NOW + 60 * 1000)
    expect(second).toMatchObject({
      ok: false,
      code: 'BANK_SYNC_COOLDOWN',
      next_allowed_at: state.leaseUntil,
      retry_after_seconds: 14 * 60,
    })
    expect(mocks.syncAccountTransactions).toHaveBeenCalledTimes(1)
  })

  it('loses the race to a concurrent claimer and never calls the bank', async () => {
    // Our read saw no lease; between the read and the claim another
    // serverless instance took it. The conditional UPDATE returns no row.
    state.leaseUntil = new Date(NOW + SYNC_COOLDOWN_MS - 1000).toISOString()
    const result = await run()
    expect(result).toMatchObject({ ok: false, code: 'BANK_SYNC_COOLDOWN' })
    expect(mocks.syncAccountTransactions).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('accepts a sync once a previous lease has expired', async () => {
    state.leaseUntil = new Date(NOW - 1000).toISOString()
    state.connection = connection({ sync_lease_until: state.leaseUntil })
    const result = await run()
    expect(result.ok).toBe(true)
    expect(state.leaseUntil).toBe(new Date(NOW + SYNC_COOLDOWN_MS).toISOString())
  })

  it('refuses with ENABLE_BANKING_SUNSET once the feed has ended: no lease, no bank call, row untouched', async () => {
    vi.stubEnv('OPENPAYMENTS_SWITCH_DEADLINE', '2026-01-01')
    try {
      expect(await run()).toEqual({ ok: false, code: 'ENABLE_BANKING_SUNSET', connection_id: CONNECTION_ID, status: 'active' })
      expect(mocks.syncAccountTransactions).not.toHaveBeenCalled()
      expect(mocks.rpc).not.toHaveBeenCalled()
      expect(state.updates).toEqual([])
      expect(state.leaseUntil).toBe(EPOCH)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('syncs as before while the deadline is ahead', async () => {
    vi.stubEnv('OPENPAYMENTS_SWITCH_DEADLINE', '2099-01-01')
    try {
      expect(await run()).toMatchObject({ ok: true, imported: 2 })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('answers retryable and leaves the row alone when Enable Banking refuses the application credentials', async () => {
    state.connection = connection({ status: 'error', error_message: 'old' })
    mocks.syncAccountTransactions.mockRejectedValue(new ProviderCredentialError(401, '{"error":"Unauthorized"}'))
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_FAILED', status: 'error' })
    // No status flip, no error_message: only the lease claim was written.
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(state.updates.every(update => Object.keys(update).join() === 'sync_lease_until')).toBe(true)
    expect(log.warn).toHaveBeenCalledWith('agent-triggered bank sync: application credentials refused', { connectionId: CONNECTION_ID, status: 401 })
  })

  it('answers NOT_FOUND for a connection outside the company or a non-uuid id', async () => {
    state.connection = null
    expect(await run()).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    const bogus = await triggerConnectionSync(makeClient(state) as never, {
      companyId: COMPANY_ID,
      userId: 'user-1',
      connectionId: 'not-a-uuid',
      log,
      now: NOW,
    })
    expect(bogus).toMatchObject({ ok: false, code: 'NOT_FOUND' })
  })

  it('answers NOT_FOUND when the caller is not a member of the company, before any lease or bank call', async () => {
    state.membershipRole = null
    expect(await run()).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    expect(state.leaseUntil).toBe(EPOCH)
    expect(mocks.syncAccountTransactions).not.toHaveBeenCalled()
  })

  it('refuses an expired or pending connection: only BankID can fix those', async () => {
    state.connection = connection({ status: 'expired' })
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_NOT_ACTIVE', status: 'expired' })
    state.connection = connection({ status: 'pending_selection' })
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_NOT_ACTIVE' })
    expect(mocks.syncAccountTransactions).not.toHaveBeenCalled()
  })

  it('retries an errored connection and recovers it to active on success', async () => {
    state.connection = connection({ status: 'error', error_message: 'Hämtningen från banken misslyckades.' })
    const result = await run()
    expect(result.ok).toBe(true)
    expect(mocks.rpc).toHaveBeenCalledWith('persist_bank_sync_result', expect.anything())
  })

  it('refuses when every account is deselected', async () => {
    state.connection = connection({ accounts_data: [{ uid: 'acc-1', enabled: false }] })
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_NO_ACCOUNTS' })
  })

  it('never fetches a mirror card account, even one an old row still has switched on (crm#1097)', async () => {
    state.connection = connection({
      accounts_data: [
        { uid: 'acc-1', currency: 'SEK', enabled: true, iban: 'SE1' },
        { uid: 'card', currency: 'SEK', enabled: true, name: 'SVEA_MQ_Debit_B2B' },
      ],
    })
    expect((await run()).ok).toBe(true)
    expect(mocks.syncAccountTransactions).toHaveBeenCalledTimes(1)
    expect(mocks.syncAccountTransactions.mock.calls[0][4]).toMatchObject({ uid: 'acc-1' })
  })

  it('counts a switched-on mirror card account as no account to sync', async () => {
    state.connection = connection({
      accounts_data: [
        { uid: 'acc-1', currency: 'SEK', enabled: false, iban: 'SE1' },
        { uid: 'card', currency: 'SEK', enabled: true, name: 'BOKIO_Debit_Business' },
      ],
    })
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_NO_ACCOUNTS' })
    expect(mocks.syncAccountTransactions).not.toHaveBeenCalled()
  })

  it('answers retryable and leaves the row alone when the connector hop fails', async () => {
    state.connection = connection({ status: 'error', error_message: 'old' })
    mocks.syncAccountTransactions.mockRejectedValue(new ConnectorSyncError(null, 'CONNECTOR_TIMEOUT', 'aborted'))
    const result = await run()
    expect(result).toMatchObject({ ok: false, code: 'BANK_SYNC_FAILED', status: 'error' })
    expect(state.updates.some((u) => 'status' in u || 'error_message' in u)).toBe(false)
    expect(log.warn).toHaveBeenCalledWith(
      'agent-triggered bank sync: connector hop failed',
      expect.objectContaining({ code: 'CONNECTOR_TIMEOUT' }),
    )
  })

  it('flips the connection to expired when the bank reports the session dead', async () => {
    mocks.syncAccountTransactions.mockRejectedValue(new SessionExpiredError(401, 'consent closed'))
    const result = await run()
    expect(result).toMatchObject({ ok: false, code: 'BANK_SESSION_EXPIRED', status: 'expired' })
    expect(mocks.rpc).toHaveBeenCalledWith('persist_bank_sync_failure', expect.objectContaining({ p_status: 'expired', p_message: REAUTH_REQUIRED_MESSAGE }))
  })

  it('suppresses auto-categorisation over a completed SIE import and for viewers', async () => {
    state.sieOverlap = true
    state.membershipRole = 'viewer'
    await run()
    expect(mocks.syncAccountTransactions.mock.calls[0][8]).toMatchObject({
      skipAutoCategorization: true,
      rawInsertOnly: true,
    })
  })
})

describe('triggerConnectionSync: bank_connection.sync_failed (feedback seq 340107)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state = {
      connection: connection(),
      membershipRole: 'owner',
      sieOverlap: false,
      updates: [],
      leaseUntil: EPOCH,
    }
    mocks.rpc.mockImplementation(async (name: string) => ({ data: name === 'persist_bank_sync_result' ? { applied: true } : true, error: null }))
    mocks.emit.mockResolvedValue(undefined)
  })

  const failedEvents = () =>
    mocks.emit.mock.calls
      .map((c) => c[0] as { type: string; payload: Record<string, unknown> })
      .filter((e) => e.type === 'bank_connection.sync_failed')

  it('emits one event on the unknown branch with the internal message, never the Swedish string', async () => {
    mocks.syncAccountTransactions.mockRejectedValue(new Error('boom: ECONNRESET'))
    const result = await run()
    expect(result).toMatchObject({ ok: false, code: 'BANK_SYNC_FAILED', status: 'active' })
    const events = failedEvents()
    expect(events).toHaveLength(1)
    expect(events[0].payload).toEqual({
      connectionId: CONNECTION_ID,
      companyId: COMPANY_ID,
      userId: 'user-1',
      bankName: 'Swedbank',
      provider: 'enable_banking',
      trigger: 'agent',
      errorClass: 'unknown',
      status: 'active',
      diagnostic: 'Error: boom: ECONNRESET',
    })
    expect(events[0].payload.diagnostic).not.toBe(SYNC_FAILED_MESSAGE)
  })

  it('holds the lease for hours, not minutes, when the bank answers 429', async () => {
    mocks.syncAccountTransactions.mockRejectedValue(
      new AspspUnavailableError(429, '{"message":"Consent daily limit 4 is exceeded"}', 'rate-limited', undefined, {
        dailyQuota: true,
      }),
    )
    const result = await run()
    // Its own code with the time, the row is left alone, and no renewal
    // advice is written.
    expect(result).toMatchObject({
      ok: false,
      code: 'BANK_RATE_LIMITED',
      status: 'active',
      next_allowed_at: new Date(NOW + DAILY_QUOTA_COOLDOWN_MS).toISOString(),
      retry_after_seconds: DAILY_QUOTA_COOLDOWN_MS / 1000,
    })
    expect(state.updates).toEqual([{ sync_lease_until: new Date(NOW + SYNC_COOLDOWN_MS).toISOString() }])
    expect(state.leaseUntil).toBe(new Date(NOW + DAILY_QUOTA_COOLDOWN_MS).toISOString())
  })

  it('records the 429 as rate_limited with the provider code and the cooldown applied', async () => {
    mocks.syncAccountTransactions.mockRejectedValue(
      new AspspUnavailableError(429, '{"code":429,"error":"ASPSP_RATE_LIMIT_EXCEEDED"}', 'rate-limited', undefined, {
        dailyQuota: true,
      }),
    )
    await run()
    expect(failedEvents()[0].payload).toMatchObject({
      errorClass: 'rate_limited',
      trigger: 'agent',
      status: 'active',
      httpStatus: 429,
      ebCode: 'ASPSP_RATE_LIMIT_EXCEEDED',
      cooldownSeconds: DAILY_QUOTA_COOLDOWN_MS / 1000,
    })
  })

  it('answers BANK_RATE_LIMITED from a held cooldown without calling the bank or claiming the lease', async () => {
    // Held by ANY path: the cron, the web button, or a sibling company
    // sharing this consent. BANK_SYNC_COOLDOWN would claim the data is fresh.
    const until = new Date(NOW + 3 * 60 * 60_000).toISOString()
    state.connection = connection({ sync_lease_until: until })
    state.leaseUntil = until

    const result = await run()

    expect(result).toMatchObject({
      ok: false,
      code: 'BANK_RATE_LIMITED',
      next_allowed_at: until,
      retry_after_seconds: 3 * 60 * 60,
    })
    expect(mocks.syncAccountTransactions).not.toHaveBeenCalled()
    expect(state.updates).toHaveLength(0)
  })

  it('an ordinary held lease is still BANK_SYNC_COOLDOWN, and a sync runs once a cooldown has expired', async () => {
    const held = new Date(NOW + SYNC_COOLDOWN_MS - 1000).toISOString()
    state.connection = connection({ sync_lease_until: held })
    state.leaseUntil = held
    expect(await run()).toMatchObject({ ok: false, code: 'BANK_SYNC_COOLDOWN' })

    const expired = new Date(NOW - 1000).toISOString()
    state.connection = connection({ sync_lease_until: expired })
    state.leaseUntil = expired
    mocks.syncAccountTransactions.mockResolvedValue({ imported: 1, duplicates: 0, errors: 0 })
    expect((await run()).ok).toBe(true)
    expect(mocks.syncAccountTransactions).toHaveBeenCalledTimes(1)
  })

  it('emits session_expired with the HTTP status, the envelope code and the post-handling status', async () => {
    mocks.syncAccountTransactions.mockRejectedValue(
      new SessionExpiredError(401, '{"code":"SESSION_EXPIRED","message":"Session has expired"}'),
    )
    const result = await run()
    expect(result).toMatchObject({ ok: false, code: 'BANK_SESSION_EXPIRED', status: 'expired' })
    const events = failedEvents()
    expect(events).toHaveLength(1)
    expect(events[0].payload).toMatchObject({
      errorClass: 'session_expired',
      status: 'expired',
      httpStatus: 401,
      ebCode: 'SESSION_EXPIRED',
    })
    expect(events[0].payload.diagnostic).not.toBe(REAUTH_REQUIRED_MESSAGE)
    expect(events[0].payload.diagnostic).toBe('SessionExpiredError: bank session expired (HTTP 401)')
  })

  it('emits connector with the connector code, and a failing bus never changes the sync outcome', async () => {
    mocks.syncAccountTransactions.mockRejectedValue(
      new ConnectorSyncError(502, 'CONNECTOR_UPSTREAM_ERROR', 'body never in the event'),
    )
    mocks.emit.mockRejectedValue(new Error('bus down'))
    const result = await run()
    expect(result).toMatchObject({ ok: false, code: 'BANK_SYNC_FAILED', status: 'active' })
    const events = failedEvents()
    expect(events).toHaveLength(1)
    expect(events[0].payload).toMatchObject({
      errorClass: 'connector',
      status: 'active',
      httpStatus: 502,
      ebCode: 'CONNECTOR_UPSTREAM_ERROR',
    })
    expect(JSON.stringify(events[0].payload)).not.toContain('body never in the event')
    // The row is left alone, as before: no status flip on a connector hop failure.
    expect(state.updates.some((u) => 'status' in u)).toBe(false)
  })
})
