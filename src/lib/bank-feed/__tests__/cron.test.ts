import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  persistFailure: vi.fn(),
  notify: vi.fn(),
  entitled: vi.fn(),
  connect: vi.fn(),
  storedPsu: vi.fn(),
  serviceRpc: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({ rpc: (...a: unknown[]) => mocks.serviceRpc(...a) }) }))
vi.mock('@/lib/auth/resource-psu', () => ({ storedConnectionPsu: (...a: unknown[]) => mocks.storedPsu(...a), rememberConnectionPsu: vi.fn() }))
vi.mock('@/lib/auth/bankid-signer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/bankid-signer')>()),
  signerPersonalNumberOnFile: vi.fn().mockResolvedValue(null),
}))
vi.mock('../feed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../feed')>()),
  runOpenPaymentsSync: (...a: unknown[]) => mocks.run(...a),
}))
vi.mock('@/lib/bank-sync/persist-sync-result', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bank-sync/persist-sync-result')>()),
  persistBankSyncFailure: (...a: unknown[]) => mocks.persistFailure(...a),
}))
vi.mock('@/lib/bank-sync/consent-expiry-notification', () => ({ sendConsentExpiryNotification: (...a: unknown[]) => mocks.notify(...a) }))
vi.mock('@/lib/entitlements/has-capability', () => ({ getCompanyIdsWithCapability: (...a: unknown[]) => mocks.entitled(...a) }))
// Asks the real question of a real database in tests/tool-pg/archived-company-sweeps.tool.test.ts.
vi.mock('@/lib/company/live-company', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/live-company')>()),
  liveCompanyIds: async (_supabase: unknown, ids: readonly string[]) => new Set(ids.filter((id) => id !== 'co-archived')),
}))
vi.mock('../connect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connect')>()),
  getBankFeedConnect: () => mocks.connect(),
}))

import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import { connectionRows } from './connection-rows'
import { CONSENT_EXPIRED_MESSAGE } from '../feed'
import { AIS_CONNECT_TIMEOUT_MS, AIS_SYNC_TIMEOUT_MS, ProviderUnavailableError } from '../connect'
import {
  ACCOUNT_STORE_MARGIN_MS,
  CATCHUP_PER_RUN,
  CRON_ROUTE_LIMIT_MS,
  CRON_TIME_BUDGET_MS,
  isScheduledNow,
  nextScheduledTime,
  RENEWAL_NOTICE_DAYS,
  renewalDeepLink,
  runOpenPaymentsCron,
  STUCK_AFTER_MS,
  SYNC_SLOTS,
  SYNC_WINDOW_MS,
  syncSlotOf,
  syncWindowOf,
} from '../cron'

const NOW = Date.parse('2026-10-12T10:20:00Z')
const HOUR = 60 * 60 * 1000
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

/** The shared per-table Supabase mock (tests/helpers.ts), keyed by table, answers consumed in call order. */
function stub(answers: Record<string, unknown[]>) {
  const mock = createTableMockSupabase(Object.fromEntries(Object.entries(answers).map(([key, value]) => [key, value as TableMockResult[]])))
  return { supabase: mock.supabase as never, calls: mock.calls, from: mock.supabase.from }
}

/** A connection last synced 12 hours before `at` (due by age), consent valid, lease free. */
function connection(overrides: Record<string, unknown> = {}, at = NOW) {
  return {
    id: 'conn-1', company_id: 'co-1', user_id: 'owner-1', bank_name: 'Swedbank', bic: 'SWEDSESS', status: 'active', session_id: 'consent-1',
    consent_expires: new Date(at + 30 * 24 * HOUR).toISOString(), last_synced_at: new Date(at - 12 * HOUR).toISOString(),
    last_expiry_notification_at: null, sync_lease_until: '1970-01-01T00:00:00Z', created_at: '2026-10-01T00:00:00Z',
    accounts_data: [{ uid: 'A', enabled: true }], consent_attempt: null, ...overrides,
  }
}

/** An id whose window is NOT open at `at`, from a few candidates. */
function offSlotId(at: number): string {
  const id = ['off-1', 'off-2', 'off-3', 'off-4'].find((candidate) => !isScheduledNow(candidate, at))
  if (!id) throw new Error('no off-slot id')
  return id
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.run.mockResolvedValue({ ok: true })
  mocks.persistFailure.mockResolvedValue(true)
  mocks.notify.mockResolvedValue(undefined)
  mocks.entitled.mockResolvedValue(new Set(['co-1']))
  mocks.connect.mockReturnValue({})
  mocks.storedPsu.mockResolvedValue(null)
  mocks.serviceRpc.mockImplementation(async (name: string) => ({ data: name === 'claim_bank_session_revocation' ? { claimed: true, token: 'claim-1' } : true, error: null }))
  vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '*')
})
afterEach(() => vi.unstubAllEnvs())

describe('the sync schedule', () => {
  it('gives every connection a fixed slot and two windows a day, twelve hours apart', () => {
    const slot = syncSlotOf('d3b07384-d9a0-4c2a-9f1e-000000000001')
    expect(slot).toBe(syncSlotOf('d3b07384-d9a0-4c2a-9f1e-000000000001'))
    expect(slot).toBeGreaterThanOrEqual(0)
    expect(slot).toBeLessThan(SYNC_SLOTS)
    const first = nextScheduledTime('conn-1', NOW)
    expect(first).toBeGreaterThanOrEqual(NOW)
    expect(first - NOW).toBeLessThan(SYNC_SLOTS * SYNC_WINDOW_MS)
    expect(isScheduledNow('conn-1', first)).toBe(true)
    expect(isScheduledNow('conn-1', first + 12 * HOUR)).toBe(true)
    expect(isScheduledNow('conn-1', first + SYNC_WINDOW_MS)).toBe(false)
    expect(syncWindowOf(Date.parse('2026-10-12T00:05:00Z'))).toBe(0)
    expect(syncWindowOf(Date.parse('2026-10-12T23:55:00Z'))).toBe(143)
  })

  it('spreads real ids across the slots instead of piling them up', () => {
    const slots = new Set<number>()
    for (let i = 0; i < 200; i++) slots.add(syncSlotOf(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`))
    expect(slots.size).toBeGreaterThan(SYNC_SLOTS / 2)
  })
})

describe('runOpenPaymentsCron', () => {
  it('reads every live connection, past the 1000 rows one PostgREST answer holds', async () => {
    const dueId = 'conn-1000'
    const now = nextScheduledTime(dueId, NOW)
    // In id order, the paging key: a thousand never-synced connections of a
    // company without bank_sync, then one due in its window.
    const unpaid = Array.from({ length: 1000 }, (_, i) => connection({ id: `conn-${String(i).padStart(4, '0')}`, company_id: 'co-unpaid', last_synced_at: null }, now))
    const rows = [...unpaid, connection({ id: dueId }, now)]
    const { supabase, calls } = stub({
      bank_connections: [
        { data: [], error: null },
        // PostgREST's max-rows: at most 1000 rows per answer, without an error.
        (chain: Array<{ method: string; args: unknown[] }>) => {
          const [from, to] = (chain.find((c) => c.method === 'range')?.args ?? [0, rows.length - 1]) as [number, number]
          return { data: rows.slice(from, Math.min(to + 1, from + 1000)), error: null }
        },
      ],
    })
    const result = await runOpenPaymentsCron(supabase, log, { now })
    expect(result.skipped.notEntitled).toBe(1000)
    expect(result.synced).toBe(1)
    expect(mocks.run).toHaveBeenCalledWith(supabase, expect.objectContaining({ connectionId: dueId }))
    expect(calls).toContainEqual({ table: 'bank_connections', method: 'order', args: ['id', { ascending: true }] })
  })

  it('works through the connections oldest sync first, whatever order the pages arrive in', async () => {
    const now = NOW
    // Served in id order, freshest sync first: all waited long enough to be caught up.
    const rows = Array.from({ length: CATCHUP_PER_RUN + 3 }, (_, i) =>
      connection({ id: `late-${String(i).padStart(2, '0')}`, last_synced_at: new Date(now - (15 + i) * HOUR).toISOString() }, now),
    ).filter((row) => !isScheduledNow(row.id, now))
    expect(rows.length).toBeGreaterThan(CATCHUP_PER_RUN)
    const { supabase } = stub({ bank_connections: [{ data: [], error: null }, { data: rows, error: null }] })
    const result = await runOpenPaymentsCron(supabase, log, { now })
    expect(result.caughtUp).toBe(CATCHUP_PER_RUN)
    const synced = mocks.run.mock.calls.map(([, input]) => (input as { connectionId: string }).connectionId)
    expect(synced).toEqual(rows.slice(-CATCHUP_PER_RUN).map((row) => row.id).reverse())
  })

  describe('attempts nobody finished', () => {
    const ago = (ms: number) => new Date(NOW - ms).toISOString()
    /** Left at Svea's second signing an hour and a half ago: the listing consent is signed and live, the second one is not. */
    const left = (overrides: Record<string, unknown> = {}) => ({
      id: 'left', company_id: 'co-9', user_id: 'owner-9', aggregator: 'open_payments', status: 'pending', bic: 'SVEASESS', bank_name: 'Svea Bank',
      affiliated_aspsp_id: null, psu_type: 'business', session_id: 'consent-second', authorization_id: 'auth-1', superseded_by: null,
      created_at: ago(2 * HOUR), updated_at: 'as-read',
      consent_attempt: { state: 'pending', started_at: ago(1.5 * HOUR), listing_consent_id: 'consent-listing' }, ...overrides,
    })
    const running = (rows: Record<string, unknown>[], options: { startedAt?: number } = {}) =>
      runOpenPaymentsCron(stub({ company_settings: [{ data: { org_number: '556000-0001' }, error: null }], bank_connections: [connectionRows(rows)] }).supabase, log, { now: NOW, ...options })

    it('are removed after an hour; one restarted since stays, and one waiting for a co-signer, however the co-signer\'s own try went', async () => {
      const bare = (id: string, consent_attempt: unknown) => left({ id, session_id: null, created_at: ago(20 * HOUR), consent_attempt })
      const rows = [
        bare('old', { state: 'pending', started_at: ago(1.5 * HOUR) }),
        bare('restarted', { state: 'pending', started_at: ago(HOUR / 6) }),
        bare('joint', { state: 'partially_authorised', started_at: ago(20 * HOUR) }),
        bare('co-signer-failed', { state: 'failed', co_signing: true, started_at: ago(20 * HOUR) }),
        bare('legacy', null),
      ]
      expect((await running(rows)).staleAttemptsRemoved).toBe(2)
      expect(rows.map((r) => r.id)).toEqual(['restarted', 'joint', 'co-signer-failed'])
    })

    it('have every consent they name ended, as the company, bank and signer it was created with', async () => {
      const revokeConsent = vi.fn().mockResolvedValue({ revoked: true })
      mocks.connect.mockReturnValue({ revokeConsent })
      mocks.storedPsu.mockResolvedValue({ personalNumber: '199001012385', source: 'typed' })
      const rows = [left()]
      expect((await running(rows)).staleAttemptsRemoved).toBe(1)
      expect(mocks.storedPsu).toHaveBeenCalledWith('left')
      expect(revokeConsent.mock.calls.map(([companyId, input]) => [companyId, input.consentId]).sort()).toEqual([['co-9', 'consent-listing'], ['co-9', 'consent-second']])
      for (const [, input] of revokeConsent.mock.calls) expect(input.party).toMatchObject({ orgNumber: '5560000001', bic: 'SVEASESS', personalNumber: '199001012385', psuIpAddress: null })
      expect(rows).toEqual([])
    })

    it('stay as a removed connection naming what the bank did not end, without stopping the others', async () => {
      const revokeConsent = vi.fn(async (_companyId: string, input: { consentId: string }) => {
        if (input.consentId === 'consent-listing') throw new ProviderUnavailableError('down', { code: 'CONNECTOR_UNREACHABLE' })
        return { revoked: true }
      })
      mocks.connect.mockReturnValue({ revokeConsent })
      const rows: Record<string, unknown>[] = [left(), left({ id: 'other', company_id: 'co-8', session_id: 'consent-other', consent_attempt: { state: 'failed', started_at: ago(1.5 * HOUR) } })]
      expect((await running(rows)).staleAttemptsRemoved).toBe(2)
      expect(rows).toMatchObject([{ id: 'left', status: 'revoked', session_id: null, consent_attempt: { listing_consent_id: 'consent-listing' } }])
    })

    it('go one at a time within a company: two at once would refuse each other the company\'s lock', async () => {
      const rows = ['co-9', 'co-9', 'co-8', 'co-9'].map((company_id, i) => left({ id: `left-${i}`, company_id, session_id: null, consent_attempt: null }))
      expect((await running(rows)).staleAttemptsRemoved).toBe(4)
      expect(rows).toEqual([])
    })

    it('wait for a later run once the time budget is spent', async () => {
      const revokeConsent = vi.fn()
      mocks.connect.mockReturnValue({ revokeConsent })
      const rows = [left()]
      expect((await running(rows, { startedAt: Date.now() - CRON_TIME_BUDGET_MS })).staleAttemptsRemoved).toBe(0)
      expect(revokeConsent).not.toHaveBeenCalled()
      expect(rows).toEqual([left()])
    })

    describe('are asked about at the bank first', () => {
      const asking = (poll: () => Promise<unknown>) => {
        const connect = { revokeConsent: vi.fn().mockResolvedValue({ revoked: true }), pollConsentSigning: vi.fn(poll), accounts: vi.fn().mockResolvedValue([]) }
        mocks.connect.mockReturnValue(connect)
        return connect
      }
      const answer = (state: string) => async () => ({ state, challenge: null, failureCode: null, scaStatus: 'asked', validUntil: null })
      const away = (startedAgo: number) => left({ consent_attempt: { method: 'redirect', state: 'pending', started_at: ago(startedAgo) } })

      it('one signed there without the browser coming back is kept, and its consent not ended', async () => {
        const connect = asking(answer('valid'))
        mocks.serviceRpc.mockResolvedValue({ data: { already_finalized: false, accounts: [] }, error: null })
        const rows = [away(1.5 * HOUR)]
        expect(await running(rows)).toMatchObject({ signedAttemptsKept: 1, staleAttemptsRemoved: 0 })
        expect(mocks.serviceRpc).toHaveBeenCalledWith('finalize_open_payments_consent', expect.objectContaining({ p_company_id: 'co-9', p_user_id: 'owner-9', p_connection_id: 'left', p_consent_id: 'consent-second' }))
        expect(connect.revokeConsent).not.toHaveBeenCalled()
        expect(rows).toHaveLength(1)
      })

      it('one still unsigned is removed, though the answer was written on its row', async () => {
        const connect = asking(answer('pending'))
        const rows = [away(1.5 * HOUR)]
        expect(await running(rows)).toMatchObject({ signedAttemptsKept: 0, staleAttemptsRemoved: 1 })
        expect(connect.revokeConsent).toHaveBeenCalledTimes(1)
        expect(rows).toEqual([])
      })

      it('one the bank cannot answer about waits for a later run, for a day', async () => {
        const down = async () => { throw new ProviderUnavailableError('down', { code: 'CONNECTOR_UNREACHABLE' }) }
        const connect = asking(down)
        const young = [away(1.5 * HOUR)]
        expect(await running(young)).toMatchObject({ staleAttemptsRemoved: 0 })
        expect(connect.revokeConsent).not.toHaveBeenCalled()
        expect(young).toHaveLength(1)
        const old = [away(25 * HOUR)]
        expect(await running(old)).toMatchObject({ staleAttemptsRemoved: 1 })
        expect(old).toEqual([])
      })

      it.each([
        ['waits for a second signatory', answer('partially_authorised'), 0],
        ['the bank cannot answer about', async () => { throw new ProviderUnavailableError('down', { code: 'CONNECTOR_UNREACHABLE' }) }, 0],
        ['was never signed', answer('pending'), 1],
      ])('a renewal that %s: the renewal mail goes out only when it was dropped', async (_name, poll, mails) => {
        asking(poll)
        const old = connection({
          id: 'old', company_id: 'co-9', bic: 'SVEASESS', bank_name: 'Svea Bank', aggregator: 'open_payments', superseded_by: null,
          consent_expires: new Date(NOW + 5 * 24 * HOUR).toISOString(), last_synced_at: ago(HOUR),
        })
        expect(await running([old, away(1.5 * HOUR)])).toMatchObject({ renewalNoticed: mails })
      })

      it('one a first signatory has signed waits for the second', async () => {
        const connect = asking(answer('partially_authorised'))
        const rows = [away(1.5 * HOUR)]
        expect(await running(rows)).toMatchObject({ staleAttemptsRemoved: 0, signedAttemptsKept: 0 })
        expect(connect.revokeConsent).not.toHaveBeenCalled()
        expect(rows).toHaveLength(1)
      })
    })

    it('go without a connector key too, when nobody can be asked to end their consents', async () => {
      mocks.connect.mockReturnValue(null)
      const rows = [left()]
      expect(await running(rows)).toMatchObject({ connector: false, staleAttemptsRemoved: 1 })
      expect(rows).toEqual([])
    })
  })

  it('expires consents that have run out, through the sync-failure writer for synced rows, and sends the mail once each', async () => {
    const now = nextScheduledTime('conn-1', NOW)
    const expired = connection({ id: 'gone', consent_expires: new Date(now - HOUR).toISOString() }, now)
    const waiting = connection({ id: 'picker', status: 'pending_selection', consent_expires: new Date(now - HOUR).toISOString() }, now)
    const { supabase, calls } = stub({
      bank_connections: [
        { data: [], error: null },
        { data: [expired, waiting, connection({}, now)], error: null },
        { data: [{ id: 'picker' }], error: null },
      ],
    })
    const result = await runOpenPaymentsCron(supabase, log, { now, baseUrl: 'https://app.test' })
    expect(result.expired).toBe(2)
    expect(mocks.persistFailure).toHaveBeenCalledWith(supabase, expect.objectContaining({ connectionId: 'gone', status: 'expired', message: CONSENT_EXPIRED_MESSAGE }))
    expect(calls).toContainEqual({ table: 'bank_connections', method: 'update', args: [{ status: 'expired', error_message: CONSENT_EXPIRED_MESSAGE }] })
    expect(mocks.notify).toHaveBeenCalledTimes(2)
    expect(mocks.notify).toHaveBeenCalledWith(supabase, expect.objectContaining({ id: 'gone' }), 0, true, 'https://app.test')
    expect(result.synced).toBe(1)
  })

  it('mails the renewal notice once, inside the last 14 days, with the renew deep link, and not when a renewal is in flight', async () => {
    const now = NOW
    const soon = (overrides: Record<string, unknown>) => connection({ consent_expires: new Date(now + 10 * 24 * HOUR).toISOString(), last_synced_at: new Date(now - HOUR).toISOString(), created_at: '2026-04-15T00:00:00Z', ...overrides }, now)
    const rows = [
      soon({ id: 'due-notice' }),
      // Told already: last_expiry_notification_at is the once.
      soon({ id: 'told', last_expiry_notification_at: new Date(now - 5 * 24 * HOUR).toISOString() }),
      // A younger row of the same company at the same bank is its renewal: nothing to ask for.
      soon({ id: 'renewing', company_id: 'co-2' }),
      connection({ id: 'renewal', company_id: 'co-2', created_at: new Date(now - HOUR).toISOString(), consent_expires: new Date(now + 170 * 24 * HOUR).toISOString(), last_synced_at: new Date(now - HOUR).toISOString() }, now),
      // Same company, another bank: its own lineage.
      soon({ id: 'other-bank', company_id: 'co-2', bic: 'ESSESESS', bank_name: 'SEB' }),
      // Far from expiry, and a picker that never synced: no notice.
      connection({ id: 'far', company_id: 'co-4', last_synced_at: new Date(now - HOUR).toISOString() }, now),
      soon({ id: 'picker', status: 'pending_selection' }),
    ]
    // A pending renewal (signing right now) also counts as in flight.
    const pendingRenewal = { id: 'signing', company_id: 'co-3', bic: 'SWEDSESS', bank_name: 'Swedbank', created_at: new Date(now - 10 * 60_000).toISOString(), consent_attempt: { state: 'pending', started_at: new Date(now - 10 * 60_000).toISOString() } }
    rows.push(soon({ id: 'renewing-pending', company_id: 'co-3' }))
    const { supabase } = stub({ bank_connections: [{ data: [pendingRenewal], error: null }, { data: rows, error: null }] })
    const result = await runOpenPaymentsCron(supabase, log, { now, baseUrl: 'https://app.test' })
    expect(result.renewalNoticed).toBe(2)
    expect(result.expired).toBe(0)
    const noticed = mocks.notify.mock.calls.map((c) => [(c[1] as { id: string }).id, c[2], c[3], c[4], c[5]])
    expect(noticed).toEqual([
      ['due-notice', 10, false, 'https://app.test', { renewalUrl: 'https://app.test/settings/connections?bank_connect=due-notice&renew=1' }],
      ['other-bank', 10, false, 'https://app.test', { renewalUrl: 'https://app.test/settings/connections?bank_connect=other-bank&renew=1' }],
    ])
    expect(renewalDeepLink('https://app.test', 'a b')).toBe('https://app.test/settings/connections?bank_connect=a%20b&renew=1')
    expect(RENEWAL_NOTICE_DAYS).toBe(14)
  })

  it('syncs the connections whose window is open, catches up the ones that waited too long, and skips the rest for a reason', async () => {
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', 'co-1,co-listed')
    const now = nextScheduledTime('due', NOW)
    const offslot = offSlotId(now)
    const rows = [
      connection({ id: 'due' }, now),
      connection({ id: 'listed-no-plan', company_id: 'co-listed', last_synced_at: new Date(now - 15 * HOUR).toISOString() }, now),
      connection({ id: offslot }, now),
      connection({ id: 'fresh', last_synced_at: new Date(now - 10 * HOUR).toISOString() }, now),
      connection({ id: 'leased', sync_lease_until: new Date(now + HOUR).toISOString() }, now),
      connection({ id: 'empty', accounts_data: [{ uid: 'A', enabled: false }] }, now),
      connection({ id: 'stranger', company_id: 'co-other' }, now),
      connection({ id: 'picker', status: 'pending_selection' }, now),
      connection({ id: 'never', last_synced_at: null, status: 'error' }, now),
    ]
    const { supabase } = stub({ bank_connections: [{ data: [], error: null }, { data: rows, error: null }] })
    // The summary tallies what the re-reads updated and whether each window carried the bank's enrichment.
    mocks.run
      .mockResolvedValueOnce({ ok: true, enriched_updated: 2, window_enriched: true })
      .mockResolvedValueOnce({ ok: true, enriched_updated: 1, window_enriched: false })
    const result = await runOpenPaymentsCron(supabase, log, { now })
    expect(result).toMatchObject({
      connector: true, due: 3, synced: 3, failed: 0, caughtUp: 2,
      skipped: { notAdmitted: 1, notEntitled: 0, noAccounts: 1, fresh: 1, leased: 1, notScheduled: 1, budget: 0 },
      enrichedUpdated: 3, windowEnriched: { yes: 1, no: 1, unknown: 1 },
    })
    expect(mocks.run.mock.calls.map((c) => (c[1] as { connectionId: string }).connectionId).sort()).toEqual(['due', 'listed-no-plan', 'never'])
    expect(mocks.run).toHaveBeenCalledWith(supabase, expect.objectContaining({ trigger: 'cron', unattended: true, userId: 'owner-1' }))
  })

  it('caps the catch-ups per run so a recovery stays spread, and runs one connection at a time per bank (by BIC: every sparbank is Swedbank)', async () => {
    const now = NOW
    // Sparbanker carry their own names but one BIC; SEB is its own bank; a legacy row without a BIC falls back to its name.
    const banks: Array<{ bank_name: string; bic: string | null }> = [
      { bank_name: 'Sparbanken Nord', bic: 'SWEDSESS' },
      { bank_name: 'Swedbank', bic: 'SWEDSESS' },
      { bank_name: 'Bjursås Sparbank', bic: 'SWEDSESS' },
      { bank_name: 'SEB', bic: 'ESSESESS' },
      { bank_name: 'Nordea', bic: null },
    ]
    const rows = Array.from({ length: CATCHUP_PER_RUN + 2 }, (_, i) =>
      connection({ id: `late-${i}`, ...banks[i % banks.length], last_synced_at: new Date(now - 20 * HOUR).toISOString() }, now),
    ).filter((row) => !isScheduledNow(row.id, now))
    const inFlight: string[] = []
    let maxPerBank = 0
    const bankOf = new Map(rows.map((row) => [row.id, row.bic ?? row.bank_name]))
    mocks.run.mockImplementation(async (_s: unknown, input: { connectionId: string }) => {
      inFlight.push(input.connectionId)
      const bank = bankOf.get(input.connectionId)
      maxPerBank = Math.max(maxPerBank, inFlight.filter((id) => bankOf.get(id) === bank).length)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight.splice(inFlight.indexOf(input.connectionId), 1)
      return { ok: true }
    })
    const { supabase, calls } = stub({ bank_connections: [{ data: [], error: null }, { data: rows, error: null }] })
    const result = await runOpenPaymentsCron(supabase, log, { now })
    expect(result.caughtUp).toBe(Math.min(CATCHUP_PER_RUN, rows.length))
    expect(result.skipped.notScheduled).toBe(Math.max(0, rows.length - CATCHUP_PER_RUN))
    expect(maxPerBank).toBe(1)
    expect(calls.some((c) => c.table === 'bank_connections' && c.method === 'select' && String(c.args[0]).includes(' bic,'))).toBe(true)
  })

  it('never reads two sparbank connections at Swedbank at once, whatever their names', async () => {
    const now = NOW
    const rows = ['Sparbanken Nord', 'Bjursås Sparbank', 'Sparbanken Skåne', 'Swedbank']
      .map((bank_name, i) => connection({ id: `sb-${i}`, bank_name, bic: 'SWEDSESS', last_synced_at: new Date(now - 20 * HOUR).toISOString() }, now))
      .filter((row) => !isScheduledNow(row.id, now))
    let inFlight = 0
    let maxInFlight = 0
    mocks.run.mockImplementation(async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return { ok: true }
    })
    const { supabase } = stub({ bank_connections: [{ data: [], error: null }, { data: rows, error: null }] })
    await runOpenPaymentsCron(supabase, log, { now })
    expect(mocks.run).toHaveBeenCalledTimes(rows.length)
    expect(maxInFlight).toBe(1)
  })

  it('with * asks the paid plan and counts a sync that answered a failure', async () => {
    const now = nextScheduledTime('conn-1', NOW)
    mocks.entitled.mockResolvedValue(new Set(['co-1']))
    mocks.run.mockResolvedValueOnce({ ok: false, code: 'BANK_SYNC_FAILED' })
    const { supabase } = stub({ bank_connections: [{ data: [], error: null }, { data: [connection({}, now), connection({ id: 'unpaid', company_id: 'co-free' }, now)], error: null }] })
    const result = await runOpenPaymentsCron(supabase, log, { now })
    expect(result).toMatchObject({ due: 1, synced: 0, failed: 1, skipped: expect.objectContaining({ notEntitled: 1 }) })
  })

  it('does not read the bank for an archived company whose connection the delete could not end', async () => {
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', 'co-archived')
    const now = nextScheduledTime('conn-1', NOW)
    const { supabase } = stub({ bank_connections: [{ data: [], error: null }, { data: [connection({ company_id: 'co-archived' }, now)], error: null }] })
    const result = await runOpenPaymentsCron(supabase, log, { now })
    expect(result).toMatchObject({ due: 0, skipped: expect.objectContaining({ notAdmitted: 1 }) })
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it('counts the budget from the start of the route, and hands every sync the same deadline', async () => {
    // The clock used to start after the sweep and the expiry pass, and a sync
    // (120 s for one account read) could start at its very end.
    const now = nextScheduledTime('conn-1', NOW)
    const startedAt = Date.now() - 10_000
    const { supabase } = stub({ bank_connections: [{ data: [], error: null }, { data: [connection({}, now)], error: null }] })
    await runOpenPaymentsCron(supabase, log, { now, startedAt })
    expect(mocks.run).toHaveBeenCalledWith(supabase, expect.objectContaining({ deadlineMs: startedAt + CRON_TIME_BUDGET_MS }))
  })

  it('leaves room inside the route\'s 300 s for the slowest account started last, its balance read included', () => {
    // An account is a transactions read (120 s), archive and ingest, then a balance read (30 s).
    expect(AIS_SYNC_TIMEOUT_MS).toBe(120_000)
    expect(AIS_CONNECT_TIMEOUT_MS).toBe(30_000)
    expect(CRON_TIME_BUDGET_MS + AIS_SYNC_TIMEOUT_MS + AIS_CONNECT_TIMEOUT_MS + ACCOUNT_STORE_MARGIN_MS).toBeLessThanOrEqual(CRON_ROUTE_LIMIT_MS)
    expect(CRON_ROUTE_LIMIT_MS).toBe(300_000)
    expect(CRON_TIME_BUDGET_MS).toBe(130_000)
  })

  it('starts no sync once the budget from the start of the route is spent, and counts what is left', async () => {
    const now = nextScheduledTime('conn-1', NOW)
    const { supabase } = stub({ bank_connections: [{ data: [], error: null }, { data: [connection({}, now)], error: null }] })
    const result = await runOpenPaymentsCron(supabase, log, { now, startedAt: Date.now() - CRON_TIME_BUDGET_MS - 1 })
    expect(mocks.run).not.toHaveBeenCalled()
    expect(result).toMatchObject({ due: 1, synced: 0, failed: 0, skipped: expect.objectContaining({ budget: 1 }) })
  })

  it('counts a sync the deadline stopped between accounts as left for later, not as failed', async () => {
    const now = nextScheduledTime('conn-1', NOW)
    mocks.run.mockResolvedValueOnce({ ok: false, code: 'BANK_SYNC_COOLDOWN', deadline_reached: true })
    const { supabase } = stub({ bank_connections: [{ data: [], error: null }, { data: [connection({}, now)], error: null }] })
    const result = await runOpenPaymentsCron(supabase, log, { now })
    expect(result).toMatchObject({ synced: 0, failed: 0, skipped: expect.objectContaining({ budget: 1 }) })
  })

  it('reports an active connection in the window its age passes 48 hours without a sync, and in that window every day after', async () => {
    const errors = (log as unknown as { error: ReturnType<typeof vi.fn> }).error
    const stuckSince = NOW - STUCK_AFTER_MS
    const rows = (at: number) => [
      connection({ id: 'stuck', last_synced_at: new Date(stuckSince).toISOString(), sync_lease_until: new Date(at + HOUR).toISOString() }, at),
      // Already visible to the user as a failed connection, and reported when it failed.
      connection({ id: 'errored', status: 'error', last_synced_at: new Date(stuckSince).toISOString(), sync_lease_until: new Date(at + HOUR).toISOString() }, at),
      // Not ours to read: no plan.
      connection({ id: 'unpaid', company_id: 'co-free', last_synced_at: new Date(stuckSince).toISOString() }, at),
      connection({ id: 'fine', last_synced_at: new Date(at - HOUR).toISOString() }, at),
    ]
    const DAY = 24 * HOUR
    // The window of the mark, and the same window on later days: a run that
    // is skipped, or fails before this step, costs a day, never the report.
    for (const [at, daysPastMark] of [[NOW, 0], [NOW + DAY, 1], [NOW + 3 * DAY + 5 * 60_000, 3]] as const) {
      errors.mockClear()
      const during = stub({ bank_connections: [{ data: [], error: null }, { data: rows(at), error: null }] })
      expect((await runOpenPaymentsCron(during.supabase, log, { now: at })).stuck).toBe(1)
      expect(errors).toHaveBeenCalledTimes(1)
      expect(errors).toHaveBeenCalledWith('open payments connection has not synced for 48 hours or more', expect.objectContaining({ connectionId: 'stuck', companyId: 'co-1', daysPastMark }))
    }

    // Every other run says nothing: once a day, not once a run.
    for (const at of [NOW - SYNC_WINDOW_MS, NOW + SYNC_WINDOW_MS, NOW + DAY - SYNC_WINDOW_MS, NOW + DAY + SYNC_WINDOW_MS, NOW + 12 * HOUR]) {
      errors.mockClear()
      const other = stub({ bank_connections: [{ data: [], error: null }, { data: rows(at), error: null }] })
      expect((await runOpenPaymentsCron(other.supabase, log, { now: at })).stuck).toBe(0)
      expect(errors).not.toHaveBeenCalled()
    }
  })

  it('is a truthful no-op on syncs without a connector key, after the sweep and the expiry pass', async () => {
    mocks.connect.mockReturnValue(null)
    const { supabase } = stub({ bank_connections: [{ data: [], error: null }, { data: [connection()], error: null }] })
    const result = await runOpenPaymentsCron(supabase, log, { now: NOW })
    expect(result).toMatchObject({ connector: false, due: 0, synced: 0 })
    expect(mocks.run).not.toHaveBeenCalled()
  })
})
