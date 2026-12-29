import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getErrorEntry } from '@/lib/errors/structured-errors'

const mocks = vi.hoisted(() => ({
  door: vi.fn(),
  uncoveredPilot: vi.fn(),
  connect: vi.fn(),
  serviceRpc: vi.fn(),
  resolveLedger: vi.fn(),
  readConfig: vi.fn(),
  saveSelection: vi.fn(),
  ensureChart: vi.fn(),
  disconnect: vi.fn(),
  runSync: vi.fn(),
  emit: vi.fn(),
  signerOnFile: vi.fn(),
  signerSource: vi.fn(),
  storedPsu: vi.fn(),
  rememberPsu: vi.fn(),
  /** The service-role client, the same object for every createServiceClient(): its rpc answers through serviceRpc. */
  service: { rpc: (...a: unknown[]): unknown => mocks.serviceRpc(...a) },
}))
vi.mock('../door', () => ({ openBankFeedDoor: (...a: unknown[]) => mocks.door(...a), reachesUncoveredBanks: (...a: unknown[]) => mocks.uncoveredPilot(...a) }))
vi.mock('../connect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connect')>()),
  getBankFeedConnect: () => mocks.connect(),
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mocks.service }))
vi.mock('@/lib/cash-accounts/service', () => ({ resolvePsd2LedgerAccount: (...a: unknown[]) => mocks.resolveLedger(...a) }))
vi.mock('@/lib/cash-accounts/configuration', () => ({
  readBankConfiguration: (...a: unknown[]) => mocks.readConfig(...a),
  saveBankAccountSelection: (...a: unknown[]) => mocks.saveSelection(...a),
  disconnectBankConnection: (...a: unknown[]) => mocks.disconnect(...a),
}))
vi.mock('@/lib/cash-accounts/invoice-payee', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cash-accounts/invoice-payee')>()),
  ensureChartAccount: (...a: unknown[]) => mocks.ensureChart(...a),
}))
vi.mock('../feed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../feed')>()),
  runOpenPaymentsSync: (...a: unknown[]) => mocks.runSync(...a),
}))
vi.mock('@/lib/events/bus', () => ({ eventBus: { emit: (...a: unknown[]) => mocks.emit(...a) } }))
vi.mock('@/lib/auth/bankid-signer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/bankid-signer')>()),
  signerPersonalNumberOnFile: (...a: unknown[]) => mocks.signerOnFile(...a),
  signerSourceOnFile: (...a: unknown[]) => mocks.signerSource(...a),
}))
vi.mock('@/lib/auth/resource-psu', () => ({
  storedConnectionPsu: (...a: unknown[]) => mocks.storedPsu(...a),
  rememberConnectionPsu: (...a: unknown[]) => mocks.rememberPsu(...a),
}))

import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import { connectionRows } from './connection-rows'
import { BankFeedRefusedError, ConsentOverError, ProviderUnavailableError, type BankFeedConnect } from '../connect'
import {
  INITIAL_SYNC_ANSWER_MS,
  INITIAL_SYNC_WAIT_MS,
  consentStep,
  disconnectBankFeedConnection,
  getBankFeedBankDetails,
  listBankFeedBanks,
  pollBankFeedConsent,
  prepareConsentEnds,
  restartBankFeedConsent,
  selectBankFeedAccounts,
  startBankFeedConsent,
  toStoredAccounts,
} from '../service'

const NOW = Date.parse('2026-10-12T10:00:00Z')
const CONNECTION = '4f6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
const EB_ROW = '9f6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
const ctx = { supabase: null as never, companyId: 'co-1', userId: 'user-1', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never }
const signer = { personalNumber: null, ipAddress: '203.0.113.1', userAgent: 'UA' }
const CHALLENGE = { approach: 'decoupled' as const, autostartToken: null, qrData: 'bankid.qr', qrImage: null, redirectUrl: null }
const BANK = { bic: 'SWEDSESS', name: 'Swedbank', decoupled: true, redirect: false, transactionHistoryMaxDays: 88, extendedTransactionHistoryMaxDays: 760, extendedTransactionHistoryAvailableWindowMinutes: 60, affiliates: [{ id: '08999', name: 'Sparbanken Nord' }] }
const ACCOUNTS = [
  { uid: 'ACC003', currency: 'SEK', iban: 'SE80 5000 0000 0521 3123 4567', bban: '80000052131234567', name: 'Företagskonto', usage: 'ORGA', ownerName: 'Bolaget AB', bankgiro: '5050-1055', plusgiro: null, balance: 1200.5, availableBalance: 1100 },
  { uid: 'ACC001', currency: 'SEK', iban: 'SE7750000000056990607246', bban: null, name: 'Privatkonto', usage: 'PRIV', ownerName: 'Anna', bankgiro: null, plusgiro: null, balance: 5, availableBalance: 5 },
]

/** The shared per-table Supabase mock (tests/helpers.ts), keyed by table or 'rpc:<name>', answers consumed in call order. */
function stub(answers: Record<string, unknown[]>) {
  const mock = createTableMockSupabase(Object.fromEntries(Object.entries(answers).map(([key, value]) => [key, value as TableMockResult[]])))
  return { supabase: mock.supabase as never, calls: mock.calls, rpc: mock.supabase.rpc, payload: mock.payloads }
}

/** The adapter as the service sees it; getBankDetails reads through the `bank` mock unless a test gives its own. */
function fakeConnect(overrides: Partial<BankFeedConnect> = {}): BankFeedConnect {
  const base = {
    banks: vi.fn().mockResolvedValue([{ bic: 'SWEDSESS', name: 'Swedbank', logoUrl: null, decoupled: true, redirect: null }]),
    bank: vi.fn().mockResolvedValue(BANK),
    createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-1', consentStatus: 'received', validUntil: '2027-04-10' }),
    startConsentSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-1', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: 'authenticationStarted' }),
    pollConsentSigning: vi.fn(),
    consentStatus: vi.fn(),
    accounts: vi.fn().mockResolvedValue(ACCOUNTS),
    balances: vi.fn(),
    syncTransactions: vi.fn(),
    revokeConsent: vi.fn().mockResolvedValue({ revoked: true }),
    ...overrides,
  }
  return { getBankDetails: (companyId: string, bic: string) => (base.bank as (c: string, b: string) => unknown)(companyId, bic), ...base } as unknown as BankFeedConnect
}

const REDIRECT_STARTED = (url: string, id = 'auth-r') => ({
  providerAuthorisationId: id, method: 'redirect', state: 'pending', challenge: { ...CHALLENGE, approach: 'redirect', qrData: null, redirectUrl: url }, failureCode: null, scaStatus: null,
})
const ORIGIN = 'https://app.accounted.se'

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: CONNECTION, company_id: 'co-1', user_id: 'user-1', status: 'pending', aggregator: 'open_payments', provider: 'open_payments', bic: 'SWEDSESS',
    affiliated_aspsp_id: null, psu_type: 'business', bank_name: 'Swedbank', session_id: 'consent-1', authorization_id: 'auth-1',
    consent_expires: '2027-04-10T23:59:59Z', last_synced_at: null, initial_sync_completed_at: null, error_message: null,
    accounts_data: null, consent_attempt: { method: 'qr', state: 'pending', started_at: '2026-10-12T09:59:00Z', listing_only: false, replace_connection_id: null, extended_history_days: 760 },
    ...overrides,
  }
}

const orgAnswers = () => ({ company_settings: [{ data: { org_number: '559538-6219' }, error: null }] })

/** A write onto the attempt that found its row (writeAttempt answers with the rows it wrote); as a queue's last answer, every later one. */
const WRITTEN = { data: [{ id: CONNECTION }], error: null }

/** The revocation claim is granted for every consent, except the ones some connection still holds. */
const claims = (held: string[] = []) =>
  mocks.serviceRpc.mockImplementation(async (name: string, args?: { p_session_id?: string }) => {
    if (name !== 'claim_bank_session_revocation') return { data: true, error: null }
    return { data: held.includes(args?.p_session_id ?? '') ? { claimed: false, reason: 'shared' } : { claimed: true, token: 'claim-1' }, error: null }
  })

/** What Connect was asked to end, in the order asked. */
const endsAsked = (connect: BankFeedConnect) =>
  (connect.revokeConsent as ReturnType<typeof vi.fn>).mock.calls.map(([companyId, input]) => ({ companyId: companyId as string, ...(input as { consentId: string; party: Record<string, unknown> }) }))

beforeEach(() => {
  // The app origin these tests sign from is the canonical one: returns go to it directly (a brand host's would go through the hop).
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.accounted.se')
  vi.clearAllMocks()
  mocks.signerOnFile.mockResolvedValue('199001011239')
  mocks.signerSource.mockResolvedValue('bankid_login')
  mocks.storedPsu.mockResolvedValue(null)
  mocks.rememberPsu.mockResolvedValue(undefined)
  mocks.emit.mockResolvedValue(undefined)
  mocks.resolveLedger.mockResolvedValue({ ledgerAccount: '1931', reuseCashAccountId: null, source: 'allocated' })
  mocks.uncoveredPilot.mockReturnValue(false)
})

describe('helpers', () => {
  it('reads the BankID step from the SCA status', () => {
    expect(consentStep('authenticationStarted')).toBe('identify')
    expect(consentStep('psuIdentified')).toBe('identify')
    expect(consentStep('started')).toBe('consent')
    expect(consentStep('authorisationStarted')).toBe('consent')
    expect(consentStep('finalised')).toBeNull()
    expect(consentStep(null)).toBeNull()
  })

  it('stores the company accounts selected with their balance and the signer\'s own unselected and bare', () => {
    const stored = toStoredAccounts(ACCOUNTS, '2026-10-12T10:00:00Z')
    expect(stored[0]).toEqual({ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567', bban: '80000052131234567', name: 'Företagskonto', usage: 'ORGA', balance: 1200.5, available_balance: 1100, balance_updated_at: '2026-10-12T10:00:00Z' })
    expect(stored[1]).toEqual({ uid: 'ACC001', currency: 'SEK', enabled: false, iban: 'SE7750000000056990607246', name: 'Privatkonto', usage: 'PRIV' })
    expect(toStoredAccounts([{ ...ACCOUNTS[1], usage: null }], 'x')[0].enabled).toBe(true)
  })
})

describe('listBankFeedBanks', () => {
  it('runs the door first and answers its reason', async () => {
    mocks.door.mockResolvedValue({ ok: false, reason: 'not_in_pilot' })
    expect(await listBankFeedBanks(ctx)).toEqual({ ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE', details: { reason: 'not_in_pilot' } })
  })

  it('forwards the provider\'s bank names unchanged', async () => {
    mocks.door.mockResolvedValue({ ok: true, connect: fakeConnect() })
    expect(await listBankFeedBanks(ctx)).toEqual({ ok: true, data: { banks: [{ bic: 'SWEDSESS', name: 'Swedbank', logo_url: null, decoupled: true, redirect: null, reached: true }] } })
  })

  it('says a bank on the coverage list is not reached, unless the company is in the pilot for those', async () => {
    const banks = vi.fn().mockResolvedValue([
      { bic: 'SWEDSESS', name: 'Swedbank', logoUrl: null, decoupled: true, redirect: null },
      { bic: 'SVEASESS', name: 'Svea Bank', logoUrl: null, decoupled: false, redirect: true },
      { bic: 'TRWIBEB1', name: 'Wise', logoUrl: null, decoupled: false, redirect: true },
    ])
    mocks.door.mockResolvedValue({ ok: true, connect: fakeConnect({ banks }) })
    const reached = async () => {
      const outcome = await listBankFeedBanks(ctx)
      return outcome.ok && !outcome.dryRun ? outcome.data.banks.map((b) => [b.bic, b.reached]) : outcome
    }
    expect(await reached()).toEqual([['SWEDSESS', true], ['SVEASESS', true], ['TRWIBEB1', false]])
    mocks.uncoveredPilot.mockReturnValue(true)
    expect(await reached()).toEqual([['SWEDSESS', true], ['SVEASESS', true], ['TRWIBEB1', true]])
    expect(mocks.uncoveredPilot).toHaveBeenCalledWith('co-1')
  })
})

describe('startBankFeedConsent', () => {
  it('says another connection or attempt holds the company\'s place when Connect refuses over the quota, not that the bank refused', async () => {
    const connect = fakeConnect({ createConsent: vi.fn().mockRejectedValue(new BankFeedRefusedError('Bank connection quota reached for this company', { code: 'CONNECTOR_QUOTA_EXCEEDED', status: 403 })) })
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase } = stub({
      ...orgAnswers(),
      companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
      bank_connections: [{ data: [], error: null }],
    })
    expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: null, now: NOW })).toEqual({ ok: false, code: 'BANK_CONNECTION_IN_PROGRESS' })
    // Nothing the company holds could be freed: no second ask, nothing ended.
    expect(connect.createConsent).toHaveBeenCalledTimes(1)
    expect(connect.revokeConsent).not.toHaveBeenCalled()
  })

  it('says the connector key covers no more companies when Connect refuses a company past the key\'s limit', async () => {
    const connect = fakeConnect({ createConsent: vi.fn().mockRejectedValue(new BankFeedRefusedError('This connector key covers 21 companies; Accounted adds more on request', { code: 'CONNECTOR_COMPANY_LIMIT', status: 403 })) })
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase } = stub({
      ...orgAnswers(),
      companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
      bank_connections: [{ data: [], error: null }],
    })
    expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: null, now: NOW })).toEqual({ ok: false, code: 'CONNECTOR_COMPANY_LIMIT' })
    // Not the per-company quota: nothing is freed and nothing asked again.
    expect(connect.createConsent).toHaveBeenCalledTimes(1)
    expect(connect.revokeConsent).not.toHaveBeenCalled()
  })

  // A connector key acts only for the companies on its list, and Connect
  // says which rule refused. Each reaches the screen under its own code (its
  // sentence is in lib/errors/structured-errors.ts), never as the bank's refusal.
  it.each([
    ['CONNECTOR_COMPANY_NOT_LISTED', 403],
    ['CONNECTOR_COMPANY_MISMATCH', 403],
    ['CONNECTOR_COMPANY_DAILY_LIMIT', 429],
    ['CONNECTOR_PERIOD_ENDED', 403],
  ])('answers Connect\'s refusal %s under its own code, and asks nothing again', async (code, status) => {
    const connect = fakeConnect({ createConsent: vi.fn().mockRejectedValue(new BankFeedRefusedError('refused', { code, status })) })
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase } = stub({
      ...orgAnswers(),
      companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
      bank_connections: [{ data: [], error: null }],
    })
    expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: null, now: NOW })).toEqual({ ok: false, code })
    expect(getErrorEntry(code)?.message_sv, code).toBeTruthy()
    expect(connect.createConsent).toHaveBeenCalledTimes(1)
    expect(connect.revokeConsent).not.toHaveBeenCalled()
  })

  describe('when Connect refuses a new consent over the company\'s one bank connection (crm#1363)', () => {
    const quota = () => new BankFeedRefusedError('Bank connection quota reached for this company', { code: 'CONNECTOR_QUOTA_EXCEEDED', status: 403 })
    const created = { consentId: 'consent-1', consentStatus: 'received', validUntil: '2027-04-10' }
    const order = (fn: unknown, call = 0) => (fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[call]

    // Connect does not count the consent a new one names as replaced, so
    // ending it frees no place: the company would lose the feed it still
    // reads with, and the new consent be refused all the same.
    it('a renewal keeps the consent it replaces: with no removed connection\'s consent to end, the refusal stands', async () => {
      const OLD = '7a6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
      const connect = fakeConnect({ createConsent: vi.fn().mockRejectedValueOnce(quota()).mockResolvedValueOnce(created) })
      mocks.door.mockResolvedValue({ ok: true, connect })
      const { supabase } = stub({
        ...orgAnswers(),
        companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
        bank_connections: [
          { data: { id: OLD, status: 'error', aggregator: 'open_payments', bic: 'SWEDSESS', affiliated_aspsp_id: null, bank_name: 'Swedbank', psu_type: 'business', session_id: 'consent-0' }, error: null },
          { data: [], error: null },
          { data: [], error: null },
        ],
      })
      const result = await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: OLD, now: NOW })
      expect(result).toEqual({ ok: false, code: 'BANK_CONNECTION_IN_PROGRESS' })
      expect(connect.revokeConsent).not.toHaveBeenCalled()
      expect(connect.createConsent).toHaveBeenCalledTimes(1)
      expect(connect.createConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ replacesConsentId: 'consent-0' }))
    })

    it('ends the consent of a removed connection the bank did not end at the time, clears it from the row, and asks once more', async () => {
      claims()
      const connect = fakeConnect({ createConsent: vi.fn().mockRejectedValueOnce(quota()).mockResolvedValueOnce(created) })
      mocks.door.mockResolvedValue({ ok: true, connect })
      const removed = row({ id: EB_ROW, status: 'revoked', session_id: null, authorization_id: null, consent_attempt: { selection: { listing_only: false }, unended_consent_id: 'consent-gone' } })
      const { supabase, payload } = stub({
        ...orgAnswers(),
        companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
        bank_connections: [
          { data: [], error: null },
          { data: [removed], error: null },
          { data: null, error: null },
          { data: row({ authorization_id: null }), error: null },
          { data: null, error: null },
        ],
      })
      const result = await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: null, now: NOW })
      expect(result).toMatchObject({ ok: true, data: { connection_id: CONNECTION } })
      expect(mocks.serviceRpc).toHaveBeenCalledWith('claim_bank_session_revocation', { p_provider: 'openpayments', p_session_id: 'consent-gone' })
      expect(connect.revokeConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-gone' }))
      expect(mocks.serviceRpc).toHaveBeenCalledWith('finish_bank_session_revocation', expect.objectContaining({ p_session_id: 'consent-gone', p_succeeded: true }))
      expect(payload('bank_connections', 'update')[0]).toEqual({ consent_attempt: { selection: { listing_only: false } } })
      expect(connect.createConsent).toHaveBeenCalledTimes(2)
      expect(order(connect.revokeConsent)).toBeLessThan(order(connect.createConsent, 1))
    })

    it('ends every consent a removed connection still names: one removed during Svea\'s second signing names two', async () => {
      claims()
      const connect = fakeConnect({ createConsent: vi.fn().mockRejectedValueOnce(quota()).mockResolvedValueOnce(created) })
      mocks.door.mockResolvedValue({ ok: true, connect })
      const removed = row({ id: EB_ROW, status: 'revoked', session_id: null, consent_attempt: { method: 'qr', listing_consent_id: 'consent-listing', unended_consent_id: 'consent-second' } })
      const { supabase, payload, calls } = stub({
        ...orgAnswers(),
        companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
        bank_connections: [
          { data: [], error: null },
          { data: [removed], error: null },
          { data: null, error: null },
          { data: row({ authorization_id: null }), error: null },
          { data: null, error: null },
        ],
      })
      expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: null, now: NOW })).toMatchObject({ ok: true })
      expect(calls).toContainEqual({ table: 'bank_connections', method: 'or', args: ['consent_attempt->>listing_consent_id.not.is.null,consent_attempt->>unended_consent_id.not.is.null'] })
      expect((connect.revokeConsent as ReturnType<typeof vi.fn>).mock.calls.map(([, input]) => (input as { consentId: string }).consentId).sort()).toEqual(['consent-listing', 'consent-second'])
      expect(payload('bank_connections', 'update')[0]).toEqual({ consent_attempt: { method: 'qr' } })
      expect(connect.createConsent).toHaveBeenCalledTimes(2)
    })

    it('a renewal has the removed connections\' consents ended first: the one it replaces is then still live, and named again', async () => {
      claims()
      const OLD = '7a6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
      const connect = fakeConnect({ createConsent: vi.fn().mockRejectedValueOnce(quota()).mockResolvedValueOnce(created) })
      mocks.door.mockResolvedValue({ ok: true, connect })
      const rows = [
        row({ id: OLD, status: 'active', session_id: 'consent-0', consent_attempt: null }),
        row({ id: EB_ROW, status: 'revoked', session_id: null, consent_attempt: { unended_consent_id: 'consent-gone' } }),
      ]
      const { supabase } = stub({ ...orgAnswers(), companies: [{ data: { entity_type: 'aktiebolag' }, error: null }], bank_connections: [connectionRows(rows)] })
      expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: OLD, now: NOW })).toMatchObject({ ok: true })
      expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-gone'])
      expect((connect.createConsent as ReturnType<typeof vi.fn>).mock.calls.map(([, input]) => (input as { replacesConsentId?: string }).replacesConsentId)).toEqual(['consent-0', 'consent-0'])
      expect(rows[0]).toMatchObject({ status: 'active', session_id: 'consent-0' })
      expect(rows[1].consent_attempt).toEqual({})
    })

    it('keeps the refusal and the unended consent on the row when the bank still does not end it', async () => {
      claims()
      const connect = fakeConnect({
        createConsent: vi.fn().mockRejectedValue(quota()),
        revokeConsent: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', { code: 'CONNECTOR_AIS_PROVIDER_FAILED' })),
      })
      mocks.door.mockResolvedValue({ ok: true, connect })
      const removed = row({ id: EB_ROW, status: 'revoked', session_id: null, consent_attempt: { unended_consent_id: 'consent-gone' } })
      const { supabase, payload } = stub({
        ...orgAnswers(),
        companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
        bank_connections: [{ data: [], error: null }, { data: [removed], error: null }],
      })
      expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: null, now: NOW })).toEqual({ ok: false, code: 'BANK_CONNECTION_IN_PROGRESS' })
      expect(mocks.serviceRpc).toHaveBeenCalledWith('finish_bank_session_revocation', expect.objectContaining({ p_succeeded: false }))
      expect(payload('bank_connections', 'update')).toEqual([])
      expect(connect.createConsent).toHaveBeenCalledTimes(1)
    })

    it('frees nothing for any other refusal', async () => {
      const connect = fakeConnect({ createConsent: vi.fn().mockRejectedValue(new BankFeedRefusedError('refused', { code: 'CONNECTOR_AIS_REFUSED', status: 422 })) })
      mocks.door.mockResolvedValue({ ok: true, connect })
      const { supabase, calls } = stub({
        ...orgAnswers(),
        companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
        bank_connections: [{ data: [], error: null }],
      })
      expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: null, now: NOW })).toMatchObject({ ok: false, code: 'BANK_PROVIDER_REFUSED' })
      expect(calls).not.toContainEqual(expect.objectContaining({ table: 'bank_connections', method: 'or' }))
      expect(connect.revokeConsent).not.toHaveBeenCalled()
      expect(connect.createConsent).toHaveBeenCalledTimes(1)
    })
  })

  it('creates the consent, stores the pending attempt with provider open_payments and starts BankID', async () => {
    claims()
    const connect = fakeConnect()
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase, payload, calls } = stub({
      ...orgAnswers(),
      companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
      bank_connections: [
        { data: [{ id: 'stale', bic: 'ESSESESS', created_at: '2026-10-01T00:00:00Z', session_id: 'consent-old', consent_attempt: { state: 'pending', started_at: '2026-10-01T00:00:00Z' } }, { id: 'joint', bic: 'SWEDSESS', created_at: '2026-10-01T00:00:00Z', session_id: 'consent-joint', consent_attempt: { state: 'partially_authorised' } }], error: null },
        { data: [{ id: 'stale' }], error: null },
        { data: null, error: null },
        { data: null, error: null },
        { data: row({ authorization_id: null }), error: null },
        { data: null, error: null },
      ],
    })
    const result = await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: null, now: NOW })
    expect(result).toEqual({
      ok: true,
      data: { connection_id: CONNECTION, attempt: { authorisation_id: 'auth-1', method: 'qr', state: 'pending', challenge: CHALLENGE, sca_status: 'authenticationStarted', step: 'identify', failure_code: null, failure_text: null } },
    })
    expect(connect.createConsent).toHaveBeenCalledWith('co-1', {
      party: { orgNumber: '5595386219', accountContext: 'corporate', bic: 'SWEDSESS', personalNumber: '199001011239', psuIpAddress: '203.0.113.1', psuUserAgent: 'UA', affiliatedAspspId: null },
      validUntil: '2027-04-10',
    })
    expect(calls).toContainEqual({ table: 'bank_connections', method: 'eq', args: ['id', 'stale'] })
    expect(calls).not.toContainEqual({ table: 'bank_connections', method: 'eq', args: ['id', 'joint'] })
    // The abandoned attempt's consent is ended before the new one is created, so
    // it cannot hold the company's one bank connection at Connect; the joint
    // attempt waiting for its second signatory is left alone.
    expect(connect.revokeConsent).toHaveBeenCalledTimes(1)
    expect(connect.revokeConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-old' }))
    expect((connect.revokeConsent as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]).toBeLessThan((connect.createConsent as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0])
    expect(payload('bank_connections', 'insert')[0]).toMatchObject({
      aggregator: 'open_payments', provider: 'open_payments', bank_name: 'Swedbank', bic: 'SWEDSESS', session_id: 'consent-1', status: 'pending', psu_type: 'business',
      consent_expires: '2027-04-10T21:59:59Z',
      consent_attempt: { method: 'qr', state: 'pending', listing_only: false, replace_connection_id: null, extended_history_days: 760 },
    })
    expect(payload('bank_connections', 'update').at(-1)).toMatchObject({ authorization_id: 'auth-1', consent_attempt: expect.objectContaining({ state: 'pending', sca_status: 'authenticationStarted' }) })
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1', method: 'qr' }))
  })

  describe('the attempts nobody finished', () => {
    /** Left at Svea's second signing: the listing consent is signed and live; the second one, naming the chosen accounts, was never signed. */
    const left = (overrides: Record<string, unknown> = {}) => row({
      id: 'left', bic: 'SVEASESS', bank_name: 'Svea Bank', session_id: 'consent-second', created_at: '2026-10-12T09:30:00Z', updated_at: 'as-read',
      consent_attempt: { method: 'redirect', state: 'pending', started_at: '2026-10-12T09:40:00Z', listing_consent_id: 'consent-listing' },
      ...overrides,
    })
    /** Starts a new attempt over these rows, which stand afterwards as it leaves them. */
    const starting = async (rows: Record<string, unknown>[], options: { bic?: string; refuse?: Record<string, Error>; held?: string[]; meanwhile?: () => void } = {}) => {
      claims(options.held)
      const connect = fakeConnect({
        bank: vi.fn(async (_companyId: string, bic: string) => ({ ...BANK, bic, affiliates: [] })),
        revokeConsent: vi.fn(async (_companyId: string, input: { consentId: string }) => {
          const refusal = options.refuse?.[input.consentId]
          if (refusal) throw refusal
          return { revoked: true as const }
        }),
      })
      mocks.door.mockResolvedValue({ ok: true, connect })
      const { supabase } = stub({ ...orgAnswers(), companies: [{ data: { entity_type: 'aktiebolag' }, error: null }], bank_connections: [connectionRows(rows, options.meanwhile)] })
      expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: options.bic ?? 'SVEASESS', method: 'qr', signer, now: NOW })).toMatchObject({ ok: true, data: { connection_id: 'new' } })
      return connect
    }
    const DOWN = new ProviderUnavailableError('down', { code: 'CONNECTOR_UNREACHABLE' })

    it('go before the new consent is asked for, each with every consent it names: one left at Svea\'s second signing names two', async () => {
      const rows = [left()]
      const connect = await starting(rows)
      expect(endsAsked(connect).map((end) => end.consentId).sort()).toEqual(['consent-listing', 'consent-second'])
      const order = (fn: unknown, call = 0) => (fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[call]
      expect(order(connect.revokeConsent, 1)).toBeLessThan(order(connect.createConsent))
      expect(rows.map((r) => r.id)).toEqual(['new'])
    })

    it('are ended as their own bank and signer, whichever bank the new attempt is at', async () => {
      mocks.storedPsu.mockImplementation(async (connectionId: string) => (connectionId === 'left' ? { personalNumber: '199001012385', source: 'signatory_link' } : null))
      const connect = await starting([left({ consent_attempt: { state: 'pending', started_at: '2026-10-12T08:00:00Z', listing_consent_id: 'consent-listing' } })], { bic: 'SWEDSESS' })
      expect(endsAsked(connect)).toHaveLength(2)
      for (const end of endsAsked(connect)) expect(end.party).toMatchObject({ bic: 'SVEASESS', personalNumber: '199001012385' })
    })

    it('go one at a time: two of one company at once would refuse each other the company\'s lock', async () => {
      const rows = [left(), left({ id: 'earlier', bic: 'SWEDSESS', session_id: 'consent-earlier', consent_attempt: { state: 'failed', started_at: '2026-10-12T08:00:00Z' } })]
      const connect = await starting(rows)
      expect(endsAsked(connect).map((end) => end.consentId).sort()).toEqual(['consent-earlier', 'consent-listing', 'consent-second'])
      expect(rows.map((r) => r.id)).toEqual(['new'])
    })

    it.each([
      ['Svea\'s listing consent', ['consent-listing'], { listing_consent_id: 'consent-listing' }],
      ['the consent it was signing', ['consent-second'], { unended_consent_id: 'consent-second' }],
      ['both', ['consent-listing', 'consent-second'], { listing_consent_id: 'consent-listing', unended_consent_id: 'consent-second' }],
    ])('stay as a removed connection that names %s when the bank does not end it', async (_name, consentIds, named) => {
      const rows = [left()]
      await starting(rows, { refuse: Object.fromEntries(consentIds.map((consentId) => [consentId, DOWN])) })
      expect(rows[0]).toMatchObject({ id: 'left', status: 'revoked', session_id: null, authorization_id: null })
      expect(rows[0].consent_attempt).toEqual({ method: 'redirect', state: 'pending', started_at: '2026-10-12T09:40:00Z', ...named })
    })

    it.each([
      ['over', new ConsentOverError('expired', { status: 410 })],
      ['unknown to the bank', new BankFeedRefusedError('unknown', { code: 'BANK_FEED_NOT_FOUND', status: 404 })],
      ['not one Connect holds for this key', new BankFeedRefusedError('Unknown consent for this key', { code: 'CONNECTOR_NOT_OWNED', status: 404 })],
    ])('go when the answer is that their consents are %s: there is nothing left to end', async (_name, answer) => {
      const rows = [left()]
      await starting(rows, { refuse: { 'consent-listing': answer, 'consent-second': answer } })
      expect(rows.map((r) => r.id)).toEqual(['new'])
    })

    it.each([
      ['resumed', { authorization_id: 'auth-2' }],
      ['finished', { status: 'pending_selection' }],
    ])('keep their row and their consents when somebody %s them after they were read', async (_name, change) => {
      const rows = [left()]
      const connect = await starting(rows, { meanwhile: () => Object.assign(rows[0], change, { updated_at: 'since' }) })
      expect(endsAsked(connect)).toEqual([])
      expect(rows[0]).toEqual({ ...left(), ...change, updated_at: 'since' })
    })

    it('leave alone a consent some connection still holds, and keep its name', async () => {
      const rows = [left()]
      const connect = await starting(rows, { held: ['consent-listing'] })
      expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-second'])
      expect(rows[0]).toMatchObject({ id: 'left', status: 'revoked', consent_attempt: { listing_consent_id: 'consent-listing' } })
      expect(rows[0].consent_attempt).not.toHaveProperty('unended_consent_id')
    })

    describe('that the new start would only repeat', () => {
      const SIGNER = '199001011239'
      /** Sent to the bank's own page ten minutes ago; the browser never came back. */
      const away = (overrides: Record<string, unknown> = {}) => row({
        id: 'away', bic: 'NOHLSESS', bank_name: 'Northmill Bank', session_id: 'consent-away', authorization_id: 'auth-away', created_at: '2026-10-12T09:50:00Z', updated_at: 'as-read',
        consent_attempt: { method: 'redirect', state: 'pending', started_at: '2026-10-12T09:50:00Z', listing_only: false, replace_connection_id: null },
        ...overrides,
      })
      const progress = (state: string, rest: Record<string, unknown> = {}) => ({ state, challenge: null, failureCode: null, scaStatus: null, validUntil: null, ...rest })
      const again = async (rows: Record<string, unknown>[], poll: () => Promise<unknown>, input: Record<string, unknown> = {}) => {
        mocks.serviceRpc.mockImplementation(async (name: string) =>
          name === 'claim_bank_session_revocation' ? { data: { claimed: true, token: 'claim-1' }, error: null } : { data: { already_finalized: false, accounts: [] }, error: null })
        mocks.storedPsu.mockResolvedValue({ personalNumber: SIGNER, source: 'on_file' })
        const connect = fakeConnect({
          bank: vi.fn(async (_companyId: string, bic: string) => ({ ...BANK, bic, name: 'Northmill Bank', decoupled: false, redirect: true, affiliates: [] })),
          startConsentSigning: vi.fn().mockResolvedValue(REDIRECT_STARTED('https://bank.example/sign')),
          pollConsentSigning: vi.fn(poll) as never,
        })
        mocks.door.mockResolvedValue({ ok: true, connect })
        mocks.connect.mockReturnValue(connect)
        const { supabase } = stub({ ...orgAnswers(), companies: [{ data: { entity_type: 'aktiebolag' }, error: null }], bank_connections: [connectionRows(rows)] })
        const result = await startBankFeedConsent({ ...ctx, supabase }, { bic: 'NOHLSESS', method: 'redirect', signer, returnTo: 'banking', returnOrigin: ORIGIN, now: NOW, ...input })
        return { connect, result }
      }

      it('goes on with the one the person signed at the bank: no new consent, and the signed one is not ended', async () => {
        const rows = [away()]
        const { connect, result } = await again(rows, async () => progress('valid', { validUntil: '2027-04-10' }))
        expect(result).toEqual({
          ok: true,
          data: { connection_id: 'away', attempt: { authorisation_id: 'auth-away', method: 'redirect', state: 'pending', challenge: null, sca_status: null, step: null, failure_code: null, failure_text: null } },
        })
        expect(connect.pollConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-away', providerAuthorisationId: 'auth-away', method: 'redirect' }))
        expect(mocks.serviceRpc).toHaveBeenCalledWith('finalize_open_payments_consent', expect.objectContaining({ p_connection_id: 'away', p_consent_id: 'consent-away' }))
        expect(connect.createConsent).not.toHaveBeenCalled()
        expect(connect.revokeConsent).not.toHaveBeenCalled()
        expect(rows.map((r) => r.id)).toEqual(['away'])
      })

      it.each([
        ['is still waiting', async () => progress('pending', { scaStatus: 'started' })],
        ['was refused', async () => progress('failed', { failureCode: 'SIGNING_SESSION_EXPIRED' })],
        ['cannot be read now', async () => { throw DOWN }],
      ])('drops one whose signing %s, and starts anew', async (_name, poll) => {
        const rows = [away()]
        const { connect, result } = await again(rows, poll)
        expect(result).toMatchObject({ ok: true, data: { connection_id: 'new', attempt: { challenge: { redirectUrl: 'https://bank.example/sign' } } } })
        expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-away'])
        expect(rows.map((r) => r.id)).toEqual(['new'])
      })

      it('leaves one that now waits for a co-signer', async () => {
        const rows = [away()]
        const { connect } = await again(rows, async () => progress('partially_authorised'))
        expect(endsAsked(connect)).toEqual([])
        expect(rows.map((r) => r.id)).toEqual(['away', 'new'])
      })

      it.each([
        ['another agreement', { psu_type: 'personal' }, {}],
        ['another replaced connection', { consent_attempt: { method: 'redirect', state: 'pending', started_at: '2026-10-12T09:50:00Z', replace_connection_id: EB_ROW } }, {}],
        ['another signer', {}, { signer: { ...signer, personalNumber: '199001012385' } }],
      ])('never goes on with one made for %s', async (_name, overrides, input) => {
        const rows = [away(overrides)]
        const { connect, result } = await again(rows, async () => progress('valid', { validUntil: '2027-04-10' }), input)
        expect(connect.pollConsentSigning).not.toHaveBeenCalled()
        expect(result).toMatchObject({ ok: true, data: { connection_id: 'new' } })
        expect(rows.map((r) => r.id)).toEqual(['new'])
      })
    })

    it('are never the ones waiting for a co-signer, however the co-signer\'s own try went', async () => {
      const waiting = () => [
        left({ id: 'partly', consent_attempt: { state: 'partially_authorised', started_at: '2026-10-01T08:00:00Z' } }),
        left({ id: 'tried', session_id: 'consent-tried', consent_attempt: { state: 'failed', co_signing: true, started_at: '2026-10-01T08:00:00Z' } }),
      ]
      const rows = waiting()
      const connect = await starting(rows)
      expect(endsAsked(connect)).toEqual([])
      expect(rows.slice(0, 2)).toEqual(waiting())
    })
  })

  it('defaults an enskild firma to the private context, remembers a switch and the sparbank, and marks Svea as listing only', async () => {
    const connect = fakeConnect({ bank: vi.fn().mockResolvedValue({ ...BANK, bic: 'SVEASESS', name: 'Svea Bank', affiliates: [] }) })
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase, payload } = stub({
      ...orgAnswers(),
      companies: [{ data: { entity_type: 'enskild_firma' }, error: null }],
      bank_connections: [
        { data: { id: EB_ROW, status: 'active', aggregator: 'enable_banking' }, error: null },
        { data: [], error: null },
        { data: row({ bic: 'SVEASESS', authorization_id: null }), error: null },
        { data: null, error: null },
      ],
    })
    const result = await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SVEASESS', method: 'same_device', signer, replaceConnectionId: EB_ROW, now: NOW })
    expect(result.ok).toBe(true)
    expect(payload('bank_connections', 'insert')[0]).toMatchObject({ psu_type: 'personal', consent_attempt: expect.objectContaining({ listing_only: true, replace_connection_id: EB_ROW }) })
    expect(connect.createConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ accountContext: 'private' }) }))
  })

  it('renews an Open Payments row: the row fixes the bank, sparbank, name and agreement, no Enable Banking handover is recorded, and the valid consent leaves the old row alone', async () => {
    const OLD = '7a6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
    const connect = fakeConnect()
    mocks.door.mockResolvedValue({ ok: true, connect })
    const inserted = row({ authorization_id: null, bank_name: 'Sparbanken Nord', affiliated_aspsp_id: '08999', psu_type: 'personal', consent_attempt: { method: 'qr', state: 'pending', replace_connection_id: null } })
    const { supabase, payload, calls } = stub({
      ...orgAnswers(),
      companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
      bank_connections: [
        { data: { id: OLD, status: 'active', aggregator: 'open_payments', bic: 'SWEDSESS', affiliated_aspsp_id: '08999', bank_name: 'Sparbanken Nord', psu_type: 'personal', session_id: 'consent-0' }, error: null },
        { data: [], error: null },
        { data: inserted, error: null },
        { data: null, error: null },
      ],
    })
    // The old consent was created with another signatory's number than the one renewing now.
    mocks.storedPsu.mockImplementation(async (id: string) => (id === OLD ? { personalNumber: '198001011234', source: 'typed' } : null))
    // The browser resolved the sparbank to Swedbank's BIC and sends its default context; the row wins on both.
    const result = await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, accountContext: 'corporate', replaceConnectionId: OLD, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { connection_id: CONNECTION, attempt: { state: 'pending' } } })
    expect(payload('bank_connections', 'insert')[0]).toMatchObject({ bank_name: 'Sparbanken Nord', bic: 'SWEDSESS', affiliated_aspsp_id: '08999', psu_type: 'personal', consent_attempt: expect.objectContaining({ replace_connection_id: null, renews_connection_id: OLD }) })
    expect(connect.createConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ affiliatedAspspId: '08999', accountContext: 'private' }) }))
    // The old consent stays live until the new one is valid: named, with the
    // number it was created with, and never ended here.
    expect(connect.createConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ replacesConsentId: 'consent-0', replacedPersonalNumber: '198001011234' }))
    expect(connect.revokeConsent).not.toHaveBeenCalled()
    expect(calls.some((c) => c.table.startsWith('rpc:supersede_enable_banking'))).toBe(false)

    // Once the new consent is valid the person is at the account step, and the
    // old row is still the company's feed: it is superseded only when the
    // accounts are saved (selectBankFeedAccounts), so leaving here keeps it.
    mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-04-10' }) }))
    const stored = [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567', name: 'Företagskonto' }]
    mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false }, error: null })
    const polled = stub({ bank_connections: [{ data: { ...inserted, authorization_id: 'auth-1' }, error: null }, { data: null, error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, supabase: polled.supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: true, data: { state: 'valid', status: 'pending_selection' } })
    expect(mocks.serviceRpc.mock.calls.map(([name]) => name)).toEqual(['finalize_open_payments_consent'])
    expect(mocks.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded' }))

    // A browser naming another bank for a renewal is refused before anything is created.
    const elsewhere = stub({ ...orgAnswers(), bank_connections: [{ data: { id: OLD, status: 'active', aggregator: 'open_payments', bic: 'SWEDSESS', affiliated_aspsp_id: null, bank_name: 'Swedbank', psu_type: 'business' }, error: null }] })
    expect(await startBankFeedConsent({ ...ctx, supabase: elsewhere.supabase }, { bic: 'ESSESESS', method: 'qr', signer, replaceConnectionId: OLD, now: NOW })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'bic', reason: 'renewal_other_bank' } })
    expect(connect.createConsent).toHaveBeenCalledTimes(1)
  })

  it('refuses a closed door, an unknown bank, a missing personnummer and an unknown replaced row', async () => {
    mocks.door.mockResolvedValueOnce({ ok: false, reason: 'no_connector' })
    expect(await startBankFeedConsent(ctx, { bic: 'SWEDSESS', method: 'qr', signer })).toMatchObject({ ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE' })

    const unknownBank = fakeConnect({ bank: vi.fn().mockRejectedValue(new BankFeedRefusedError('x', { code: 'BANK_FEED_NOT_FOUND', status: 404 })) })
    mocks.door.mockResolvedValue({ ok: true, connect: unknownBank })
    expect(await startBankFeedConsent({ ...ctx, supabase: stub({}).supabase }, { bic: 'XXXXSESS', method: 'qr', signer })).toEqual({ ok: false, code: 'BANK_CONSENT_UNKNOWN_BANK' })

    mocks.door.mockResolvedValue({ ok: true, connect: fakeConnect() })
    mocks.signerOnFile.mockResolvedValueOnce(null)
    const noSigner = stub({ ...orgAnswers(), companies: [{ data: { entity_type: 'aktiebolag' }, error: null }] })
    expect(await startBankFeedConsent({ ...ctx, supabase: noSigner.supabase }, { bic: 'SWEDSESS', method: 'qr', signer })).toEqual({ ok: false, code: 'BANK_CONSENT_PERSONAL_NUMBER_REQUIRED' })

    const noOld = stub({ ...orgAnswers(), companies: [{ data: { entity_type: 'aktiebolag' }, error: null }], bank_connections: [{ data: { id: EB_ROW, status: 'revoked', aggregator: 'enable_banking' }, error: null }] })
    expect(await startBankFeedConsent({ ...ctx, supabase: noOld.supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: EB_ROW })).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    const gone = stub({ ...orgAnswers(), bank_connections: [{ data: null, error: null }] })
    expect(await startBankFeedConsent({ ...ctx, supabase: gone.supabase }, { bic: 'SWEDSESS', method: 'qr', signer, replaceConnectionId: EB_ROW })).toMatchObject({ ok: false, code: 'NOT_FOUND', details: { field: 'replace_connection_id' } })
  })

  it('ends a consent nothing points at when the row cannot be stored, and reports a redirect-only bank', async () => {
    const connect = fakeConnect()
    mocks.door.mockResolvedValue({ ok: true, connect })
    const failing = stub({ ...orgAnswers(), companies: [{ data: { entity_type: 'aktiebolag' }, error: null }], bank_connections: [{ data: [], error: null }, { data: null, error: { message: 'boom' } }] })
    expect(await startBankFeedConsent({ ...ctx, supabase: failing.supabase }, { bic: 'SWEDSESS', method: 'qr', signer })).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(connect.revokeConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1' }))

    const redirect = fakeConnect({ startConsentSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-r', method: 'redirect', state: 'pending', challenge: { ...CHALLENGE, approach: 'redirect', redirectUrl: 'https://bank' }, failureCode: null, scaStatus: null }) })
    mocks.door.mockResolvedValue({ ok: true, connect: redirect })
    const ok = stub({ ...orgAnswers(), companies: [{ data: { entity_type: 'aktiebolag' }, error: null }], bank_connections: [{ data: [], error: null }, { data: row({ authorization_id: null }), error: null }, { data: null, error: null }] })
    expect(await startBankFeedConsent({ ...ctx, supabase: ok.supabase }, { bic: 'SWEDSESS', method: 'qr', signer })).toEqual({ ok: false, code: 'BANK_CONSENT_REDIRECT_UNSUPPORTED' })
  })
})

describe('startBankFeedConsent on the bank\'s own page', () => {
  const company = () => ({ companies: [{ data: { entity_type: 'aktiebolag' }, error: null }] })

  it('starts a redirect-only bank on its page with the entry point\'s return URL, names the sparbank and sends it with the party', async () => {
    const connect = fakeConnect({ bank: vi.fn().mockResolvedValue({ ...BANK, decoupled: false, redirect: true }), startConsentSigning: vi.fn().mockResolvedValue(REDIRECT_STARTED('https://bank.example/sign')) })
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase, payload } = stub({
      ...orgAnswers(), ...company(),
      bank_connections: [{ data: [], error: null }, { data: row({ authorization_id: null, affiliated_aspsp_id: '08999', bank_name: 'Sparbanken Nord' }), error: null }, { data: null, error: null }],
    })
    // The browser asked for a QR: the bank cannot do that, so its page is used, since the caller said where to come back.
    const result = await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', affiliatedAspspId: '08999', method: 'qr', signer, returnTo: 'connections', returnOrigin: ORIGIN, now: NOW })
    expect(result).toMatchObject({
      ok: true,
      data: { connection_id: CONNECTION, attempt: { method: 'redirect', state: 'pending', challenge: expect.objectContaining({ approach: 'redirect', redirectUrl: 'https://bank.example/sign' }) } },
    })
    const party = expect.objectContaining({ bic: 'SWEDSESS', affiliatedAspspId: '08999' })
    expect(connect.createConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ party }))
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', {
      party, consentId: 'consent-1', method: 'redirect', returnUrl: `${ORIGIN}/settings/connections?bank_connect=${CONNECTION}`, returnState: CONNECTION,
    })
    expect(payload('bank_connections', 'insert')[0]).toMatchObject({ bank_name: 'Sparbanken Nord', affiliated_aspsp_id: '08999', consent_attempt: expect.objectContaining({ method: 'redirect', return_to: 'connections' }) })
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ authorization_id: 'auth-r', consent_attempt: expect.objectContaining({ method: 'redirect', state: 'pending', return_to: 'connections' }) })
  })

  it('a white-label host signs at the bank with a return through the hop on the canonical origin, the brand page named', async () => {
    const connect = fakeConnect({ bank: vi.fn().mockResolvedValue({ ...BANK, decoupled: false, redirect: true }), startConsentSigning: vi.fn().mockResolvedValue(REDIRECT_STARTED('https://bank.example/sign')) })
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase } = stub({
      ...orgAnswers(), ...company(),
      bank_connections: [{ data: [], error: null }, { data: row({ authorization_id: null }), error: null }, { data: null, error: null }],
    })
    const brand = 'https://app.brand.example'
    expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, returnTo: 'connections', returnOrigin: brand, now: NOW })).toMatchObject({ ok: true })
    const sent = (connect.startConsentSigning as ReturnType<typeof vi.fn>).mock.calls[0][1] as { returnUrl: string }
    const hop = new URL(sent.returnUrl)
    expect(hop.origin).toBe('https://app.accounted.se')
    expect(hop.pathname).toBe('/api/bank/return')
    expect(hop.searchParams.get('to')).toBe(`${brand}/settings/connections?bank_connect=${CONNECTION}`)
  })

  it('keeps the person\'s method at a bank that signs both ways, and refuses a redirect without a return page before anything is created', async () => {
    const both = fakeConnect({ bank: vi.fn().mockResolvedValue({ ...BANK, redirect: true }) })
    mocks.door.mockResolvedValue({ ok: true, connect: both })
    const one = stub({ ...orgAnswers(), ...company(), bank_connections: [{ data: [], error: null }, { data: row({ authorization_id: null }), error: null }, { data: null, error: null }] })
    expect(await startBankFeedConsent({ ...ctx, supabase: one.supabase }, { bic: 'SWEDSESS', method: 'qr', signer, returnTo: 'banking', returnOrigin: ORIGIN, now: NOW })).toMatchObject({ ok: true, data: { attempt: { method: 'qr' } } })
    expect(both.startConsentSigning).toHaveBeenCalledWith('co-1', { party: expect.anything(), consentId: 'consent-1', method: 'qr' })
    expect(one.payload('bank_connections', 'insert')[0]).toMatchObject({ bank_name: 'Swedbank', consent_attempt: expect.objectContaining({ method: 'qr', return_to: 'banking' }) })

    const connect = fakeConnect()
    mocks.door.mockResolvedValue({ ok: true, connect })
    const two = stub({ ...orgAnswers(), ...company() })
    expect(await startBankFeedConsent({ ...ctx, supabase: two.supabase }, { bic: 'SWEDSESS', method: 'redirect', signer })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'return_to' } })
    expect(connect.createConsent).not.toHaveBeenCalled()
  })

  it('a bank that signs in our screen anyway answers a redirect start with a QR: the attempt goes on with the bank\'s method', async () => {
    const connect = fakeConnect({ bank: vi.fn().mockResolvedValue({ ...BANK, redirect: true }) })
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase, payload } = stub({ ...orgAnswers(), ...company(), bank_connections: [{ data: [], error: null }, { data: row({ authorization_id: null }), error: null }, { data: null, error: null }] })
    const result = await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'redirect', signer, returnTo: 'connections', returnOrigin: ORIGIN, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { attempt: { method: 'qr', state: 'pending', challenge: CHALLENGE, step: 'identify' } } })
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ method: 'redirect', returnState: CONNECTION }))
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ consent_attempt: expect.objectContaining({ method: 'qr', state: 'pending' }) })
  })

  it('creates the consent for the way it will be signed: the bank\'s page asked for before the consent exists, our screen otherwise', async () => {
    // SEB refused every "Signera hos banken" from a phone: the consent was
    // created for BankID in our screen and the signing asked for the bank's
    // page ("request does not match the SCA flow the resource was created with").
    const both = fakeConnect({ bank: vi.fn().mockResolvedValue({ ...BANK, redirect: true }), startConsentSigning: vi.fn().mockResolvedValue(REDIRECT_STARTED('https://bank.example/sign')) })
    mocks.door.mockResolvedValue({ ok: true, connect: both })
    const page = stub({ ...orgAnswers(), ...company(), bank_connections: [{ data: [], error: null }, { data: row({ authorization_id: null }), error: null }, { data: null, error: null }] })
    expect(await startBankFeedConsent({ ...ctx, supabase: page.supabase }, { bic: 'SWEDSESS', method: 'redirect', signer, returnTo: 'connections', returnOrigin: ORIGIN, now: NOW })).toMatchObject({ ok: true, data: { attempt: { method: 'redirect' } } })
    expect((both.createConsent as ReturnType<typeof vi.fn>).mock.calls[0][1].party).toMatchObject({ bic: 'SWEDSESS', redirectPreferred: true })

    const screen = fakeConnect({ bank: vi.fn().mockResolvedValue({ ...BANK, redirect: true }) })
    mocks.door.mockResolvedValue({ ok: true, connect: screen })
    const qr = stub({ ...orgAnswers(), ...company(), bank_connections: [{ data: [], error: null }, { data: row({ authorization_id: null }), error: null }, { data: null, error: null }] })
    expect(await startBankFeedConsent({ ...ctx, supabase: qr.supabase }, { bic: 'SWEDSESS', method: 'qr', signer, returnTo: 'connections', returnOrigin: ORIGIN, now: NOW })).toMatchObject({ ok: true, data: { attempt: { method: 'qr' } } })
    expect((screen.createConsent as ReturnType<typeof vi.fn>).mock.calls[0][1].party).not.toHaveProperty('redirectPreferred')
  })

  it('an unknown sparbank is refused before the consent exists', async () => {
    const connect = fakeConnect()
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase } = stub({ ...orgAnswers(), ...company() })
    expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', affiliatedAspspId: 'nope', method: 'qr', signer })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'affiliated_aspsp_id' } })
    expect(connect.createConsent).not.toHaveBeenCalled()
  })
})

describe('getBankFeedBankDetails', () => {
  it('answers the bank\'s signing ways and its sparbanker through the door, and names an unknown bank', async () => {
    mocks.door.mockResolvedValue({ ok: true, connect: fakeConnect({ bank: vi.fn().mockResolvedValue({ ...BANK, redirect: true }) }) })
    expect(await getBankFeedBankDetails(ctx, 'SWEDSESS')).toEqual({
      ok: true,
      data: { bic: 'SWEDSESS', name: 'Swedbank', decoupled: true, redirect: true, affiliates: [{ id: '08999', name: 'Sparbanken Nord' }], transaction_history_max_days: 88, extended_transaction_history_max_days: 760 },
    })
    mocks.door.mockResolvedValue({ ok: true, connect: fakeConnect({ bank: vi.fn().mockRejectedValue(new BankFeedRefusedError('x', { code: 'BANK_FEED_NOT_FOUND', status: 404 })) }) })
    expect(await getBankFeedBankDetails(ctx, 'XXXXSESS')).toEqual({ ok: false, code: 'BANK_CONSENT_UNKNOWN_BANK' })
    mocks.door.mockResolvedValueOnce({ ok: false, reason: 'not_in_pilot' })
    expect(await getBankFeedBankDetails(ctx, 'SWEDSESS')).toMatchObject({ ok: false, code: 'OPEN_BANKING_NOT_AVAILABLE', details: { reason: 'not_in_pilot' } })
  })
})

describe('pollBankFeedConsent', () => {
  it('answers fresh BankID data while pending, with the step, and records the state change once', async () => {
    const connect = fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: { ...CHALLENGE, qrData: 'bankid.qr.2' }, failureCode: null, scaStatus: 'started', consentStatus: null, validUntil: null }) })
    mocks.connect.mockReturnValue(connect)
    const { supabase, payload } = stub({ bank_connections: [{ data: row(), error: null }, { data: null, error: null }], ...orgAnswers() })
    const result = await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, signer })
    expect(result).toEqual({ ok: true, data: { connection_id: CONNECTION, state: 'pending', method: 'qr', challenge: { ...CHALLENGE, qrData: 'bankid.qr.2' }, sca_status: 'started', step: 'consent', failure_code: null, failure_text: null, status: 'pending' } })
    expect(connect.pollConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1', providerAuthorisationId: 'auth-1', method: 'qr' }))
    // PSU-ID on the poll too: the signed-in person's number on file when none was typed.
    expect(connect.pollConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ personalNumber: '199001011239' }) }))
    expect(mocks.signerOnFile).toHaveBeenCalledWith('user-1', 'co-1')
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ consent_attempt: expect.objectContaining({ state: 'pending', sca_status: 'started' }) })
  })

  it('writes no state over an attempt dropped while it was polled: the removed row keeps naming its consents', async () => {
    const connect = fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: 'started', consentStatus: null, validUntil: null }) })
    mocks.connect.mockReturnValue(connect)
    const rows: Record<string, unknown>[] = [row()]
    const dropped = { status: 'revoked', session_id: null, authorization_id: null, consent_attempt: { method: 'qr', state: 'pending', unended_consent_id: 'consent-1' } }
    const { supabase } = stub({ ...orgAnswers(), bank_connections: [connectionRows(rows, () => { Object.assign(rows[0], dropped) })] })
    await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, signer })
    expect(connect.pollConsentSigning).toHaveBeenCalledTimes(1)
    expect(rows[0]).toMatchObject(dropped)
  })

  it('writes no state over an attempt another poll finalized meanwhile: its account step stays as finalize left it', async () => {
    const connect = fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: 'started', consentStatus: null, validUntil: null }) })
    mocks.connect.mockReturnValue(connect)
    const rows: Record<string, unknown>[] = [row()]
    const finalized = { status: 'pending_selection', consent_attempt: { method: 'qr', selection: { listing_only: false, extended_history_days: 760, replace_connection_id: null } } }
    const { supabase } = stub({ ...orgAnswers(), bank_connections: [connectionRows(rows, () => { Object.assign(rows[0], finalized) })] })
    await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, signer })
    expect(rows[0]).toMatchObject({ ...finalized, session_id: 'consent-1' })
  })

  it('a typed personnummer on the poll wins over the one on file, and the poll goes on without either', async () => {
    const connect = fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: 'started', consentStatus: null, validUntil: null }) })
    mocks.connect.mockReturnValue(connect)
    const typed = stub({ bank_connections: [{ data: row(), error: null }, { data: null, error: null }], ...orgAnswers() })
    await pollBankFeedConsent({ ...ctx, supabase: typed.supabase }, { connectionId: CONNECTION, signer: { ...signer, personalNumber: '900209-2386' } })
    expect(connect.pollConsentSigning).toHaveBeenLastCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ personalNumber: '199002092386' }) }))
    mocks.signerOnFile.mockResolvedValue(null)
    const nobody = stub({ bank_connections: [{ data: row(), error: null }, { data: null, error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, supabase: nobody.supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: true, data: { state: 'pending' } })
    expect(connect.pollConsentSigning).toHaveBeenLastCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ personalNumber: null }) }))
  })

  it('keeps a failed attempt on the row with the Swedish meaning of the bank\'s code, and a partially authorised one alive', async () => {
    const failed = fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'failed', challenge: null, failureCode: 'AUTHENTICATION_SESSION_PSU_CANCELLED', scaStatus: 'failed', consentStatus: null, validUntil: null }) })
    mocks.connect.mockReturnValue(failed)
    const one = stub({ bank_connections: [{ data: row(), error: null }, { data: null, error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, supabase: one.supabase }, { connectionId: CONNECTION })).toMatchObject({
      ok: true, data: { state: 'failed', failure_code: 'AUTHENTICATION_SESSION_PSU_CANCELLED', failure_text: 'Inloggningen avbröts.' },
    })
    expect(one.calls.some((c) => c.table === 'bank_connections' && c.method === 'delete')).toBe(false)

    const joint = fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'partially_authorised', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'partiallyAuthorised', validUntil: null }) })
    mocks.connect.mockReturnValue(joint)
    const two = stub({ bank_connections: [{ data: row(), error: null }, { data: null, error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, supabase: two.supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: true, data: { state: 'partially_authorised' } })
    expect(two.payload('bank_connections', 'update')[0]).toMatchObject({ consent_attempt: expect.objectContaining({ state: 'partially_authorised' }) })
  })

  it('on valid reads the accounts, finalizes through the service role and answers each account with its ledger suggestion', async () => {
    mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) }))
    const stored = [
      { uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567', name: 'Företagskonto', usage: 'ORGA', dedup_scope: 'eb-legacy' },
      { uid: 'ACC001', currency: 'SEK', enabled: false, iban: 'SE7750000000056990607246', name: 'Privatkonto', usage: 'PRIV' },
    ]
    mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false }, error: null })
    mocks.resolveLedger.mockResolvedValueOnce({ ledgerAccount: '1930', reuseCashAccountId: 'cash-1', source: 'iban' }).mockResolvedValueOnce({ ledgerAccount: '1931', reuseCashAccountId: null, source: 'allocated' })
    const { supabase } = stub({ bank_connections: [{ data: row(), error: null }], ...orgAnswers() })
    const result = await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })
    expect(mocks.serviceRpc).toHaveBeenCalledWith('finalize_open_payments_consent', {
      p_company_id: 'co-1', p_user_id: 'user-1', p_connection_id: CONNECTION, p_consent_id: 'consent-1', p_consent_expires: '2027-03-29T21:59:59Z',
      p_accounts: toStoredAccounts(ACCOUNTS, expect.any(String) as unknown as string).map((a) => ({ ...a, ...(a.balance_updated_at ? { balance_updated_at: expect.any(String) } : {}) })),
    })
    expect(result).toMatchObject({
      ok: true,
      data: {
        state: 'valid', status: 'pending_selection', consent_expires: '2027-03-29T21:59:59Z', needs_second_consent: false,
        accounts: [
          { uid: 'ACC003', preselected: true, enabled: true, suggested_ledger_account: '1930', matches_existing: '1930', ledger_kept: false, iban: 'SE8050000000052131234567' },
          { uid: 'ACC001', preselected: false, enabled: false, suggested_ledger_account: '1931', matches_existing: null, ledger_kept: false },
        ],
      },
    })
    expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.consent_granted' }))
    // An older connection of the bank is still the company's feed at the account step: nothing is superseded yet.
    expect(mocks.serviceRpc.mock.calls.map(([name]) => name)).toEqual(['finalize_open_payments_consent'])
    expect(mocks.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded' }))
  })

  // Off for two months, then renewed: the listing's own balance time would say the account was read today.
  it('keeps the last read of an account no connection reads: switched off, or released by an earlier renewal', async () => {
    const OFF_SINCE = '2026-08-10T03:00:00+00:00'
    const finalized = async (cashRows: unknown[]) => {
      mocks.serviceRpc.mockClear()
      mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) }))
      mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: [], superseded: [], already_finalized: false }, error: null })
      const { supabase } = stub({ bank_connections: [{ data: row(), error: null }], ...orgAnswers(), cash_accounts: [{ data: cashRows, error: null }] })
      expect(await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: true })
      return (mocks.serviceRpc.mock.calls[0][1] as { p_accounts: Array<Record<string, unknown>> }).p_accounts.find((a) => a.uid === 'ACC003')!
    }
    const cashRow = (overrides: Record<string, unknown>) => ({ id: 'cash-1', iban: ACCOUNTS.find((a) => a.uid === 'ACC003')!.iban, currency: 'SEK', ledger_account: '1940', bank_connection_id: 'bc-old', enabled: false, balance_updated_at: OFF_SINCE, ...overrides })

    for (const rows of [[cashRow({})], [cashRow({ bank_connection_id: null, enabled: true })]]) {
      const kept = await finalized(rows)
      expect(kept).toMatchObject({ enabled: true, balance_updated_at: OFF_SINCE })
      expect(kept).not.toHaveProperty('balance')
      expect(kept).not.toHaveProperty('available_balance')
    }

    for (const rows of [[], [cashRow({ enabled: true })], [cashRow({}), cashRow({ id: 'cash-2', enabled: true })], [cashRow({ balance_updated_at: null })]]) {
      const listed = await finalized(rows)
      expect(listed).toHaveProperty('balance')
      expect(listed.balance_updated_at).not.toBe(OFF_SINCE)
    }
  })

  it('answers valid again for a row already awaiting selection, and the consent over as its own code', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    const stored = [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567', ledger_account: '1930' }]
    const picker = stub({ bank_connections: [{ data: row({ status: 'pending_selection', accounts_data: stored, consent_attempt: { selection: { listing_only: true } } }), error: null }] })
    expect(await pollBankFeedConsent({ ...ctx, supabase: picker.supabase }, { connectionId: CONNECTION })).toMatchObject({
      ok: true, data: { state: 'valid', needs_second_consent: true, accounts: [{ uid: 'ACC003', suggested_ledger_account: '1930', matches_existing: null, ledger_kept: true }] },
    })
    mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockRejectedValue(new ConsentOverError('over')) }))
    const over = stub({ bank_connections: [{ data: row(), error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, supabase: over.supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: false, code: 'BANK_CONSENT_OVER' })
    const unknown = stub({ bank_connections: [{ data: null, error: null }] })
    expect(await pollBankFeedConsent({ ...ctx, supabase: unknown.supabase }, { connectionId: CONNECTION })).toEqual({ ok: false, code: 'NOT_FOUND' })
  })

  it('saves Svea\'s earlier selection when the second consent is valid and answers without accounts', async () => {
    mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) }))
    const chosen = [{ uid: 'ACC003', enabled: true, ledger_account: '1930' }, { uid: 'ACC001', enabled: false, ledger_account: null }]
    const second = row({ bic: 'SVEASESS', session_id: 'consent-2', consent_attempt: { method: 'qr', state: 'pending', listing_only: false, selection: { listing_only: false, accounts: chosen, replace_connection_id: null, extended_history_days: 365 } } })
    const stored = [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }, { uid: 'ACC001', currency: 'SEK', enabled: false, iban: 'SE7750000000056990607246' }]
    mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false }, error: null })
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-2', bank_name: 'Svea Bank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    const { supabase } = stub({
      bank_connections: [{ data: second, error: null }, { data: { ...second, status: 'pending_selection', accounts_data: stored }, error: null }, { data: { ...second, status: 'active', accounts_data: stored }, error: null }],
      cash_accounts: [{ data: [], error: null }],
      ...orgAnswers(),
    })
    const result = await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })
    expect(result).toMatchObject({ ok: true, data: { state: 'valid', status: 'active', consent_expires: '2027-03-29T21:59:59Z' } })
    expect((result as unknown as { data: Record<string, unknown> }).data.accounts).toBeUndefined()
    expect(mocks.saveSelection).toHaveBeenCalledWith(supabase, 'co-1', 'user-1', CONNECTION, 'tok', [
      { uid: 'ACC003', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: null },
      { uid: 'ACC001', enabled: false, currency: 'SEK', reuse_cash_account_id: null },
    ])
    expect(mocks.runSync).not.toHaveBeenCalled()
  })

  it('ends Svea\'s listing consent only once the second consent is valid and the selection saved', async () => {
    const connect = fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) })
    mocks.connect.mockReturnValue(connect)
    const chosen = [{ uid: 'ACC003', enabled: true, ledger_account: '1930' }]
    const second = row({ bic: 'SVEASESS', session_id: 'consent-2', consent_attempt: { method: 'qr', state: 'pending', listing_only: false, listing_consent_id: 'consent-1', selection: { listing_only: false, accounts: chosen, replace_connection_id: null, extended_history_days: 365 } } })
    const stored = [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }]
    mocks.serviceRpc.mockImplementation(async (name: string) => ({
      data: name === 'claim_bank_session_revocation' ? { claimed: true, token: 'claim-1' } : { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false },
      error: null,
    }))
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-2', bank_name: 'Svea Bank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    const rows = () => [{ data: second, error: null }, { data: { ...second, status: 'pending_selection', accounts_data: stored }, error: null }, { data: { ...second, status: 'active', accounts_data: stored }, error: null }]
    const { supabase } = stub({ bank_connections: rows(), cash_accounts: [{ data: [], error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: true, data: { state: 'valid', status: 'active' } })
    expect(connect.revokeConsent).toHaveBeenCalledTimes(1)
    expect(connect.revokeConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1' }))
    expect(mocks.serviceRpc).toHaveBeenCalledWith('claim_bank_session_revocation', { p_provider: 'openpayments', p_session_id: 'consent-1' })

    // A selection that cannot be saved keeps the listing consent alive.
    mocks.saveSelection.mockRejectedValueOnce(Object.assign(new Error('BANK_CONFIGURATION_CHANGED'), { code: 'BANK_CONFIGURATION_CHANGED' }))
    const again = stub({ bank_connections: rows(), cash_accounts: [{ data: [], error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, supabase: again.supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: false })
    expect(connect.revokeConsent).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['leaves out the account not chosen', 'ACC003'],
    ['lists the chosen account under an id of its own', 'ACC903'],
  ])('saves Svea\'s earlier selection when the second consent %s', async (_case, secondUid) => {
    mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) }))
    // Svea lists the företagskonto and its card account (no IBAN); the picker sends both, the card account unticked.
    // The second consent names the chosen account by IBAN, so the card account cannot be one of its accounts.
    const listed = [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }, { uid: 'ACC001', currency: 'SEK', enabled: false, name: 'SVEA_MQ_Debit_B2B' }]
    const chosen = [{ uid: 'ACC003', enabled: true, ledger_account: '1930' }, { uid: 'ACC001', enabled: false, ledger_account: null }]
    const second = row({ bic: 'SVEASESS', session_id: 'consent-2', accounts_data: listed, consent_attempt: { method: 'qr', state: 'pending', listing_only: false, listing_consent_id: 'consent-1', selection: { listing_only: false, accounts: chosen, replace_connection_id: null, extended_history_days: 365 } } })
    const stored = [{ uid: secondUid, currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }]
    mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false }, error: null })
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-2', bank_name: 'Svea Bank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    const { supabase } = stub({
      bank_connections: [{ data: second, error: null }, { data: { ...second, status: 'pending_selection', accounts_data: stored }, error: null }, { data: { ...second, status: 'active', accounts_data: stored }, error: null }],
      cash_accounts: [{ data: [], error: null }],
      ...orgAnswers(),
    })
    expect(await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: true, data: { state: 'valid', status: 'active' } })
    expect(mocks.saveSelection).toHaveBeenCalledWith(supabase, 'co-1', 'user-1', CONNECTION, 'tok', [
      { uid: secondUid, enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: null },
    ])
  })

  it('shows Svea\'s picker again, saving nothing, when the second consent leaves out a chosen account', async () => {
    const connect = fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) })
    mocks.connect.mockReturnValue(connect)
    const listed = [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }, { uid: 'ACC001', currency: 'SEK', enabled: true, iban: 'SE7750000000056990607246' }]
    const chosen = [{ uid: 'ACC003', enabled: true, ledger_account: '1930' }, { uid: 'ACC001', enabled: true, ledger_account: '1931' }]
    const second = row({ bic: 'SVEASESS', session_id: 'consent-2', accounts_data: listed, consent_attempt: { method: 'qr', state: 'pending', listing_only: false, listing_consent_id: 'consent-1', selection: { listing_only: false, accounts: chosen, replace_connection_id: null, extended_history_days: 365 } } })
    const stored = [{ uid: 'ACC903', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }]
    mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false }, error: null })
    mocks.resolveLedger.mockResolvedValue({ ledgerAccount: '1930', reuseCashAccountId: null, source: 'allocated' })
    const { supabase } = stub({ bank_connections: [{ data: second, error: null }, { data: { ...second, status: 'pending_selection', accounts_data: stored }, error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })).toMatchObject({
      ok: true, data: { state: 'valid', status: 'pending_selection', needs_second_consent: false, accounts: [{ uid: 'ACC903', suggested_ledger_account: '1930' }] },
    })
    expect(mocks.saveSelection).not.toHaveBeenCalled()
    expect(connect.revokeConsent).not.toHaveBeenCalled()
  })

  it('leaves Svea\'s unticked card account off when the second consent gives its id to another account', async () => {
    mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) }))
    // The chosen account (no ledger picked) is renumbered and the card account, unticked, now carries the chosen account's old id.
    const listed = [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }, { uid: 'ACC001', currency: 'SEK', enabled: false, name: 'SVEA_MQ_Debit_B2B' }]
    const chosen = [{ uid: 'ACC003', enabled: true, ledger_account: null }, { uid: 'ACC001', enabled: false, ledger_account: null }]
    const second = row({ bic: 'SVEASESS', session_id: 'consent-2', accounts_data: listed, consent_attempt: { method: 'qr', state: 'pending', listing_only: false, listing_consent_id: 'consent-1', selection: { listing_only: false, accounts: chosen, replace_connection_id: null, extended_history_days: 365 } } })
    const stored = [{ uid: 'ACC903', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }, { uid: 'ACC003', currency: 'SEK', enabled: true, name: 'SVEA_MQ_Debit_B2B' }]
    mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false }, error: null })
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-2', bank_name: 'Svea Bank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.resolveLedger.mockResolvedValueOnce({ ledgerAccount: '1930', reuseCashAccountId: null, source: 'allocated' }).mockResolvedValueOnce({ ledgerAccount: '1931', reuseCashAccountId: null, source: 'allocated' })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    const { supabase } = stub({
      bank_connections: [{ data: second, error: null }, { data: { ...second, status: 'pending_selection', accounts_data: stored }, error: null }, { data: { ...second, status: 'active', accounts_data: stored }, error: null }],
      cash_accounts: [{ data: [], error: null }],
      ...orgAnswers(),
    })
    expect(await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: true, data: { state: 'valid', status: 'active' } })
    const saved = mocks.saveSelection.mock.calls[0][5] as Array<{ uid: string; enabled: boolean }>
    expect(saved.filter((a) => a.enabled).map((a) => a.uid)).toEqual(['ACC903'])
  })

  it('keeps each currency\'s choice when Svea\'s second consent lists one IBAN in two currencies', async () => {
    mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) }))
    const iban = 'SE8050000000052131234567'
    const listed = [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban }, { uid: 'ACC004', currency: 'EUR', enabled: true, iban }]
    const chosen = [{ uid: 'ACC003', enabled: true, ledger_account: '1930' }, { uid: 'ACC004', enabled: true, ledger_account: '1931' }]
    const second = row({ bic: 'SVEASESS', session_id: 'consent-2', accounts_data: listed, consent_attempt: { method: 'qr', state: 'pending', listing_only: false, listing_consent_id: 'consent-1', selection: { listing_only: false, accounts: chosen, replace_connection_id: null, extended_history_days: 365 } } })
    const stored = [{ uid: 'ACC903', currency: 'SEK', enabled: true, iban }, { uid: 'ACC904', currency: 'EUR', enabled: true, iban }]
    mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false }, error: null })
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-2', bank_name: 'Svea Bank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    const { supabase } = stub({
      bank_connections: [{ data: second, error: null }, { data: { ...second, status: 'pending_selection', accounts_data: stored }, error: null }, { data: { ...second, status: 'active', accounts_data: stored }, error: null }],
      cash_accounts: [{ data: [], error: null }],
      ...orgAnswers(),
    })
    expect(await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: true, data: { state: 'valid', status: 'active' } })
    expect(mocks.saveSelection).toHaveBeenCalledWith(supabase, 'co-1', 'user-1', CONNECTION, 'tok', [
      { uid: 'ACC903', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: null },
      { uid: 'ACC904', enabled: true, currency: 'EUR', ledger_account: '1931', reuse_cash_account_id: null },
    ])
  })

  it('hands over the Enable Banking row reading Svea\'s chosen account when the second consent is valid, even with the switch\'s row lost on the way', async () => {
    mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) }))
    const chosen = [{ uid: 'ACC003', enabled: true, ledger_account: '1930' }]
    const second = row({ bic: 'SVEASESS', session_id: 'consent-2', consent_attempt: { method: 'qr', state: 'pending', listing_only: false, selection: { listing_only: false, accounts: chosen, replace_connection_id: EB_ROW, extended_history_days: 365 } } })
    const stored = [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }]
    mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false }, error: null })
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-2', bank_name: 'Svea Bank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    // The row as finalize left it from an attempt written before the fix: no replace_connection_id kept.
    const finalized = { ...second, status: 'pending_selection', accounts_data: stored, consent_attempt: { selection: { listing_only: false } } }
    const { supabase, rpc } = stub({
      bank_connections: [
        { data: second, error: null },
        { data: finalized, error: null },
        { data: [{ id: EB_ROW, aggregator: 'enable_banking', accounts_data: [{ uid: 'eb-1', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }] }], error: null },
        { data: { ...finalized, status: 'active' }, error: null },
      ],
      cash_accounts: [{ data: [], error: null }],
      'rpc:supersede_enable_banking_connection': [{ data: { superseded: [{ id: EB_ROW, session_id: 'eb-sess' }] }, error: null }],
      ...orgAnswers(),
    })
    expect(await pollBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: true, data: { state: 'valid', status: 'active' } })
    expect(rpc).toHaveBeenCalledWith('supersede_enable_banking_connection', { p_company_id: 'co-1', p_user_id: 'user-1', p_new: CONNECTION, p_old: EB_ROW })
  })
})

describe('the sparbank behind a connection', () => {
  it('rides with the party on every call: poll, accounts and revoke', async () => {
    const connect = fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-04-10' }) })
    mocks.connect.mockReturnValue(connect)
    mocks.serviceRpc.mockResolvedValue({ data: { already_finalized: false, accounts: [], superseded: [] }, error: null })
    const party = expect.objectContaining({ bic: 'SWEDSESS', affiliatedAspspId: '08999' })
    const polled = stub({ bank_connections: [{ data: row({ affiliated_aspsp_id: '08999', bank_name: 'Sparbanken Nord' }), error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, supabase: polled.supabase }, { connectionId: CONNECTION, signer })).toMatchObject({ ok: true, data: { state: 'valid' } })
    expect(connect.pollConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ party, method: 'qr' }))
    expect(connect.accounts).toHaveBeenCalledWith('co-1', expect.objectContaining({ party, consentId: 'consent-1' }))

    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, aggregator: 'open_payments' } })
    mocks.disconnect.mockResolvedValue({ connection_id: CONNECTION, session_id: 'consent-1', bank_name: 'Sparbanken Nord', released_cash_accounts: 1 })
    mocks.serviceRpc.mockImplementation(async (name: string) => (name === 'claim_bank_session_revocation' ? { data: { claimed: true, token: 'claim-1' }, error: null } : { data: true, error: null }))
    const gone = stub({ bank_connections: [{ data: row({ status: 'active', affiliated_aspsp_id: '08999' }), error: null }], ...orgAnswers() })
    expect(await disconnectBankFeedConnection({ ...ctx, supabase: gone.supabase }, CONNECTION)).toEqual({ ok: true, data: { connection_id: CONNECTION } })
    expect(connect.revokeConsent).toHaveBeenCalledWith('co-1', { party, consentId: 'consent-1' })
  })
})

describe('restartBankFeedConsent', () => {
  it('restarts a redirect attempt on the bank\'s page with the row\'s return page, and refuses one that cannot come back', async () => {
    const connect = fakeConnect({ startConsentSigning: vi.fn().mockResolvedValue(REDIRECT_STARTED('https://bank.example/sign-2', 'auth-r2')) })
    mocks.connect.mockReturnValue(connect)
    const failedRow = row({ consent_attempt: { method: 'redirect', state: 'failed', failure_code: 'SIGNING_SESSION_PSU_CANCELLED', return_to: 'banking' } })
    const { supabase, payload } = stub({ bank_connections: [{ data: failedRow, error: null }, { data: null, error: null }], ...orgAnswers() })
    const result = await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, returnOrigin: ORIGIN, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { connection_id: CONNECTION, attempt: { authorisation_id: 'auth-r2', method: 'redirect', state: 'pending', challenge: expect.objectContaining({ redirectUrl: 'https://bank.example/sign-2' }) } } })
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ method: 'redirect', returnUrl: `${ORIGIN}/settings/banking?bank_connect=${CONNECTION}`, returnState: CONNECTION }))
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ authorization_id: 'auth-r2', consent_attempt: expect.objectContaining({ method: 'redirect', state: 'pending', return_to: 'banking' }) })

    // The restart may name another page; the body's wins over the row's.
    const elsewhere = stub({ bank_connections: [{ data: failedRow, error: null }, { data: null, error: null }], ...orgAnswers() })
    await restartBankFeedConsent({ ...ctx, supabase: elsewhere.supabase }, { connectionId: CONNECTION, returnTo: 'onboarding', returnOrigin: ORIGIN, now: NOW })
    expect(connect.startConsentSigning).toHaveBeenLastCalledWith('co-1', expect.objectContaining({ returnUrl: `${ORIGIN}/onboarding/books?station=bank&bank_connect=${CONNECTION}` }))

    const bare = stub({ bank_connections: [{ data: failedRow, error: null }], ...orgAnswers() })
    expect(await restartBankFeedConsent({ ...ctx, supabase: bare.supabase }, { connectionId: CONNECTION })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'return_to' } })
  })

  it('starts a new authorisation for the same consent with the row\'s method, and a new consent when the first is over', async () => {
    const connect = fakeConnect({ startConsentSigning: vi.fn().mockRejectedValueOnce(new ConsentOverError('over')).mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }) })
    mocks.connect.mockReturnValue(connect)
    const { supabase, payload } = stub({ bank_connections: [{ data: row({ consent_attempt: { method: 'same_device', state: 'failed', failure_code: 'SIGNING_SESSION_EXPIRED' } }), error: null }, WRITTEN], ...orgAnswers() })
    const result = await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { connection_id: CONNECTION, attempt: { authorisation_id: 'auth-2', method: 'same_device', state: 'pending', step: null } } })
    expect(connect.createConsent).toHaveBeenCalledTimes(1)
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ session_id: 'consent-1', consent_expires: '2027-04-10T21:59:59Z', authorization_id: null })
    expect(connect.startConsentSigning).toHaveBeenLastCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1', method: 'same_device' }))
  })

  it('a renewal whose consent has to be created anew names the renewed row\'s live consent again, with the number it was created with', async () => {
    const OLD = '7a6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
    const connect = fakeConnect({ startConsentSigning: vi.fn().mockRejectedValueOnce(new ConsentOverError('over')).mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }) })
    mocks.connect.mockReturnValue(connect)
    mocks.storedPsu.mockImplementation(async (id: string) => (id === OLD ? { personalNumber: '198001011234', source: 'typed' } : null))
    const renewal = row({ consent_attempt: { method: 'qr', state: 'failed', failure_code: 'SIGNING_SESSION_EXPIRED', renews_connection_id: OLD } })
    const { supabase, payload, calls } = stub({
      bank_connections: [
        { data: renewal, error: null },
        { data: { id: OLD, status: 'active', bic: 'SWEDSESS', affiliated_aspsp_id: null, bank_name: 'Swedbank', psu_type: 'business', session_id: 'consent-0' }, error: null },
        WRITTEN,
      ],
      ...orgAnswers(),
    })
    expect((await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).ok).toBe(true)
    expect(calls).toContainEqual({ table: 'bank_connections', method: 'eq', args: ['id', OLD] })
    expect(connect.createConsent).toHaveBeenCalledTimes(1)
    expect(connect.createConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ replacesConsentId: 'consent-0', replacedPersonalNumber: '198001011234' }))
    expect(connect.revokeConsent).not.toHaveBeenCalled()
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ session_id: 'consent-1', consent_attempt: expect.objectContaining({ renews_connection_id: OLD }) })

    // The renewed row lost its consent meanwhile (revoked): a plain creation.
    const gone = stub({
      bank_connections: [
        { data: renewal, error: null },
        { data: { id: OLD, status: 'revoked', bic: 'SWEDSESS', affiliated_aspsp_id: null, bank_name: 'Swedbank', psu_type: 'business', session_id: 'consent-0' }, error: null },
        WRITTEN,
      ],
      ...orgAnswers(),
    })
    const plain = fakeConnect({ startConsentSigning: vi.fn().mockRejectedValueOnce(new ConsentOverError('over')).mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }) })
    mocks.connect.mockReturnValue(plain)
    expect((await restartBankFeedConsent({ ...ctx, supabase: gone.supabase }, { connectionId: CONNECTION, now: NOW })).ok).toBe(true)
    expect((plain.createConsent as ReturnType<typeof vi.fn>).mock.calls[0][1]).not.toHaveProperty('replacesConsentId')
  })

  it('Svea\'s second consent created anew names the listing consent again, also when asked once more over the count, and the listing consent is not ended for it', async () => {
    claims()
    const quota = new BankFeedRefusedError('Bank connection quota reached for this company', { code: 'CONNECTOR_QUOTA_EXCEEDED', status: 403 })
    const connect = fakeConnect({
      startConsentSigning: vi.fn().mockRejectedValueOnce(new ConsentOverError('over')).mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }),
      createConsent: vi.fn().mockRejectedValueOnce(quota).mockResolvedValueOnce({ consentId: 'consent-3', consentStatus: 'received', validUntil: '2027-04-10' }),
    })
    mocks.connect.mockReturnValue(connect)
    const second = row({
      bic: 'SVEASESS', session_id: 'consent-2',
      accounts_data: [{ uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567', name: 'Företagskonto' }],
      consent_attempt: { method: 'qr', state: 'failed', listing_only: false, listing_consent_id: 'consent-1', selection: { listing_only: false, accounts: [{ uid: 'ACC003', enabled: true, ledger_account: '1930' }] } },
    })
    const removed = row({ id: EB_ROW, status: 'revoked', session_id: null, consent_attempt: { unended_consent_id: 'consent-gone' } })
    const { supabase, payload } = stub({ bank_connections: [{ data: second, error: null }, { data: [removed], error: null }, { data: null, error: null }, WRITTEN], ...orgAnswers() })
    expect((await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).ok).toBe(true)
    const asks = (connect.createConsent as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as Record<string, unknown>)
    expect(asks).toHaveLength(2)
    for (const ask of asks) expect(ask).toMatchObject({ replacesConsentId: 'consent-1', accounts: [{ iban: 'SE8050000000052131234567' }] })
    // The place freed is the removed connection's; the listing consent Connect does not count stays.
    expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-gone'])
    expect(payload('bank_connections', 'update')).toContainEqual(expect.objectContaining({ session_id: 'consent-3' }))
  })

  // A drop (a new start at the same bank, the scheduled clean-up), or another
  // restart (a second tab, the signatory link), can change the attempt
  // between the restart's read and its write: the new consent is then ended,
  // and never written over the row, which names the consents that are still
  // to be ended, or the other restart's.
  describe('when the attempt is dropped or restarted elsewhere while its new consent is created', () => {
    const over = () => fakeConnect({
      startConsentSigning: vi.fn().mockRejectedValueOnce(new ConsentOverError('over')).mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }),
      createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }),
    })
    const attempt = () => row({ consent_attempt: { method: 'qr', state: 'failed', failure_code: 'SIGNING_SESSION_EXPIRED' } })

    it('ends the new consent when the row is gone, and signs nothing', async () => {
      const connect = over()
      mocks.connect.mockReturnValue(connect)
      const rows: Record<string, unknown>[] = [attempt()]
      const { supabase } = stub({ ...orgAnswers(), bank_connections: [connectionRows(rows, () => { rows.length = 0 })] })
      expect(await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).toEqual({ ok: false, code: 'BANK_CONSENT_CHANGED' })
      expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-2'])
      expect(connect.startConsentSigning).toHaveBeenCalledTimes(1)
    })

    it('leaves a row kept as a removed connection as it is, still naming its consent, and ends the new one', async () => {
      const connect = over()
      mocks.connect.mockReturnValue(connect)
      const rows: Record<string, unknown>[] = [attempt()]
      const dropped = { status: 'revoked', session_id: null, authorization_id: null, consent_attempt: { method: 'qr', state: 'failed', failure_code: 'SIGNING_SESSION_EXPIRED', unended_consent_id: 'consent-1' } }
      const { supabase } = stub({ ...orgAnswers(), bank_connections: [connectionRows(rows, () => { Object.assign(rows[0], dropped) })] })
      expect(await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).toEqual({ ok: false, code: 'BANK_CONSENT_CHANGED' })
      expect(rows[0]).toMatchObject(dropped)
      expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-2'])
    })

    it('ends its new consent when another restart wrote its own first, and leaves that one on the row', async () => {
      const connect = over()
      mocks.connect.mockReturnValue(connect)
      const rows: Record<string, unknown>[] = [attempt()]
      const { supabase } = stub({ ...orgAnswers(), bank_connections: [connectionRows(rows, () => { Object.assign(rows[0], { session_id: 'consent-9', authorization_id: null }) })] })
      expect(await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).toEqual({ ok: false, code: 'BANK_CONSENT_CHANGED' })
      expect(rows[0]).toMatchObject({ status: 'pending', session_id: 'consent-9' })
      expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-2'])
    })
  })

  it('a restart refused over the count ends a removed connection\'s consent and asks once more', async () => {
    claims()
    const quota = new BankFeedRefusedError('Bank connection quota reached for this company', { code: 'CONNECTOR_QUOTA_EXCEEDED', status: 403 })
    const connect = fakeConnect({
      startConsentSigning: vi.fn().mockRejectedValueOnce(new ConsentOverError('over')).mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }),
      createConsent: vi.fn().mockRejectedValueOnce(quota).mockResolvedValueOnce({ consentId: 'consent-3', consentStatus: 'received', validUntil: '2027-04-10' }),
    })
    mocks.connect.mockReturnValue(connect)
    const removed = row({ id: EB_ROW, status: 'revoked', session_id: null, consent_attempt: { unended_consent_id: 'consent-gone' } })
    const { supabase, payload } = stub({ bank_connections: [{ data: row({ consent_attempt: { method: 'qr', state: 'failed', failure_code: 'SIGNING_SESSION_EXPIRED' } }), error: null }, { data: [removed], error: null }, { data: null, error: null }, WRITTEN], ...orgAnswers() })
    expect((await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).ok).toBe(true)
    expect(connect.createConsent).toHaveBeenCalledTimes(2)
    expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-gone'])
    expect(payload('bank_connections', 'update')).toContainEqual(expect.objectContaining({ session_id: 'consent-3' }))
  })

  it('lets a second signatory sign a partially authorised consent: their personnummer, the same consent, no new one', async () => {
    const connect = fakeConnect({ startConsentSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: 'authenticationStarted' }) })
    mocks.connect.mockReturnValue(connect)
    mocks.signerOnFile.mockResolvedValue(null)
    const joint = row({ user_id: 'first-signer', consent_attempt: { method: 'qr', state: 'partially_authorised', sca_status: 'finalised', started_at: '2026-10-10T09:00:00Z' } })
    const { supabase, payload } = stub({ bank_connections: [{ data: joint, error: null }, { data: null, error: null }], ...orgAnswers() })
    const result = await restartBankFeedConsent({ ...ctx, userId: 'second-signer', supabase }, { connectionId: CONNECTION, method: 'qr', signer: { ...signer, personalNumber: '900209-2386' }, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { connection_id: CONNECTION, attempt: { authorisation_id: 'auth-2', method: 'qr', state: 'pending', step: 'identify' } } })
    expect(connect.createConsent).not.toHaveBeenCalled()
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1', method: 'qr', party: expect.objectContaining({ personalNumber: '199002092386' }) }))
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ authorization_id: 'auth-2', consent_attempt: expect.objectContaining({ state: 'pending' }) })
  })

  it('a consent first signed on the bank\'s page is co-signed there, whatever the co-signer\'s screen asked for', async () => {
    // The consent was created for the bank's page (consentPartyFor); the
    // co-signer's screen offers BankID here at a bank that signs both ways.
    const connect = fakeConnect({ startConsentSigning: vi.fn().mockResolvedValue(REDIRECT_STARTED('https://bank.example/co-sign', 'auth-co')) })
    mocks.connect.mockReturnValue(connect)
    mocks.signerOnFile.mockResolvedValue(null)
    const joint = () => row({ user_id: 'first-signer', consent_attempt: { method: 'redirect', state: 'partially_authorised', sca_status: 'finalised', return_to: 'connections', started_at: '2026-10-10T09:00:00Z' } })
    const second = { ...signer, personalNumber: '900209-2386' }
    const { supabase } = stub({ bank_connections: [{ data: joint(), error: null }, { data: null, error: null }], ...orgAnswers() })
    const result = await restartBankFeedConsent({ ...ctx, userId: 'second-signer', supabase }, { connectionId: CONNECTION, method: 'qr', signer: second, returnOrigin: ORIGIN, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { attempt: { method: 'redirect', challenge: expect.objectContaining({ redirectUrl: 'https://bank.example/co-sign' }) } } })
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1', method: 'redirect', returnUrl: `${ORIGIN}/settings/connections?bank_connect=${CONNECTION}` }))
    expect(connect.createConsent).not.toHaveBeenCalled()

    // Nowhere to come back to: the asked-for method stands, as after an imposed page.
    const qr = fakeConnect({ startConsentSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-q', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }) })
    mocks.connect.mockReturnValue(qr)
    const bare = stub({ bank_connections: [{ data: joint(), error: null }, { data: null, error: null }], ...orgAnswers() })
    await restartBankFeedConsent({ ...ctx, userId: 'second-signer', supabase: bare.supabase }, { connectionId: CONNECTION, method: 'qr', signer: second, now: NOW })
    expect(qr.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1', method: 'qr' }))
  })

  it('after the bank imposed its own page, a restart that knows where to come back goes there whatever method was asked for', async () => {
    const connect = fakeConnect({ startConsentSigning: vi.fn().mockResolvedValue(REDIRECT_STARTED('https://bank.example/sign-3', 'auth-r3')) })
    mocks.connect.mockReturnValue(connect)
    const imposed = () => row({ consent_attempt: { method: 'qr', state: 'failed', failure_code: 'SCA_REDIRECT_UNSUPPORTED' } })
    const { supabase } = stub({ bank_connections: [{ data: imposed(), error: null }, { data: null, error: null }], ...orgAnswers() })
    const result = await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, method: 'qr', returnTo: 'connections', returnOrigin: ORIGIN, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { attempt: { method: 'redirect', state: 'pending', challenge: expect.objectContaining({ redirectUrl: 'https://bank.example/sign-3' }) } } })
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ method: 'redirect', returnUrl: `${ORIGIN}/settings/connections?bank_connect=${CONNECTION}` }))

    // Without a return page the asked-for method stands (and the bank may impose its page again).
    const qr = fakeConnect({ startConsentSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-q', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }) })
    mocks.connect.mockReturnValue(qr)
    const bare = stub({ bank_connections: [{ data: imposed(), error: null }, { data: null, error: null }], ...orgAnswers() })
    expect(await restartBankFeedConsent({ ...ctx, supabase: bare.supabase }, { connectionId: CONNECTION, method: 'qr', now: NOW })).toMatchObject({ ok: true, data: { attempt: { method: 'qr' } } })
  })

  describe('when the bank refuses to sign the same consent again', () => {
    const STARTED = { providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }
    const refusal = (providerCode: string | null) => new BankFeedRefusedError('Connector ais.startConsentSigning: The bank or the bank reading provider refused the request', { code: 'CONNECTOR_AIS_REFUSED', status: 422, providerCode })
    const failed = (attempt: Record<string, unknown> = {}) => row({ consent_attempt: { method: 'qr', state: 'failed', failure_code: 'UNEXPECTED_ERROR', ...attempt } })

    // What the banks answered in production: FORMAT_ERROR "Cannot create
    // consent authorisation when consentStatus is Rejected" (2026-11-02) and
    // UNEXPECTED_ERROR "A consent authorisation already exist for consent ..."
    // (2026-11-09). Both ended in the generic line, on every Försök igen.
    it.each([['FORMAT_ERROR'], ['UNEXPECTED_ERROR'], [null]])('a refusal with no reason for the person (%s) ends that consent and goes on with a new one', async (providerCode) => {
      const connect = fakeConnect({
        startConsentSigning: vi.fn().mockRejectedValueOnce(refusal(providerCode)).mockResolvedValue(STARTED),
        createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }),
      })
      mocks.connect.mockReturnValue(connect)
      const { supabase, payload } = stub({ bank_connections: [{ data: failed(), error: null }, WRITTEN], ...orgAnswers() })
      const result = await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })
      expect(result).toMatchObject({ ok: true, data: { connection_id: CONNECTION, attempt: { authorisation_id: 'auth-2', method: 'qr', state: 'pending' } } })
      expect(connect.revokeConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1' }))
      expect(connect.createConsent).toHaveBeenCalledTimes(1)
      expect(payload('bank_connections', 'update')[0]).toMatchObject({ session_id: 'consent-2', authorization_id: null })
      expect(connect.startConsentSigning).toHaveBeenCalledTimes(2)
      expect(connect.startConsentSigning).toHaveBeenLastCalledWith('co-1', expect.objectContaining({ consentId: 'consent-2', method: 'qr' }))
    })

    it('the new consent is created for the bank\'s page when the restart signs there', async () => {
      const connect = fakeConnect({
        startConsentSigning: vi.fn().mockRejectedValueOnce(refusal('FORMAT_ERROR')).mockResolvedValue(REDIRECT_STARTED('https://bank.example/sign-4', 'auth-r4')),
        createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }),
      })
      mocks.connect.mockReturnValue(connect)
      const { supabase } = stub({ bank_connections: [{ data: failed({ method: 'redirect', return_to: 'banking' }), error: null }, WRITTEN], ...orgAnswers() })
      expect(await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, returnOrigin: ORIGIN, now: NOW })).toMatchObject({ ok: true, data: { attempt: { method: 'redirect' } } })
      expect((connect.createConsent as ReturnType<typeof vi.fn>).mock.calls[0][1].party).toMatchObject({ redirectPreferred: true })
    })

    it('a refusal that tells the person what to do stands: no new consent, the bank\'s sentence', async () => {
      const connect = fakeConnect({ startConsentSigning: vi.fn().mockRejectedValue(refusal('AUTHENTICATION_SESSION_ONGOING')) })
      mocks.connect.mockReturnValue(connect)
      const { supabase } = stub({ bank_connections: [{ data: failed(), error: null }], ...orgAnswers() })
      const result = await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })
      expect(result).toMatchObject({ ok: false, code: 'BANK_PROVIDER_REFUSED', details: { provider_code: 'AUTHENTICATION_SESSION_ONGOING' }, messageSv: expect.stringContaining('En annan inloggning pågår redan') })
      expect(connect.createConsent).not.toHaveBeenCalled()
      expect(connect.revokeConsent).not.toHaveBeenCalled()
      expect(connect.startConsentSigning).toHaveBeenCalledTimes(1)
    })

    it('a refusal over the missing office is said as that, and no new consent is created for it (for #208)', async () => {
      const connect = fakeConnect({ startConsentSigning: vi.fn().mockRejectedValue(refusal('AFFILIATED_ASPSP_ID_MISSING')) })
      mocks.connect.mockReturnValue(connect)
      const { supabase } = stub({ bank_connections: [{ data: failed(), error: null }], ...orgAnswers() })
      const result = await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })
      expect(result).toMatchObject({ ok: false, code: 'BANK_PROVIDER_REFUSED', details: { provider_code: 'AFFILIATED_ASPSP_ID_MISSING' }, messageSv: expect.stringContaining('vilket kontor') })
      expect(connect.createConsent).not.toHaveBeenCalled()
    })

    it('a bank that does not answer is not a refusal: the same consent is there for the next try', async () => {
      const connect = fakeConnect({ startConsentSigning: vi.fn().mockRejectedValue(new ProviderUnavailableError('timeout', { code: 'CONNECTOR_AIS_PROVIDER_FAILED', status: 502, providerCode: 'TIMEOUT' })) })
      mocks.connect.mockReturnValue(connect)
      const { supabase } = stub({ bank_connections: [{ data: failed(), error: null }], ...orgAnswers() })
      expect(await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).toMatchObject({ ok: false, code: 'BANK_PROVIDER_UNAVAILABLE' })
      expect(connect.createConsent).not.toHaveBeenCalled()
      expect(connect.revokeConsent).not.toHaveBeenCalled()
    })

    it('a co-signer\'s refusal stands: the partly signed consent is never replaced', async () => {
      const connect = fakeConnect({ startConsentSigning: vi.fn().mockRejectedValue(refusal('FORMAT_ERROR')) })
      mocks.connect.mockReturnValue(connect)
      const joint = row({ user_id: 'first-signer', consent_attempt: { method: 'qr', state: 'partially_authorised', sca_status: 'finalised', started_at: '2026-10-10T09:00:00Z' } })
      const { supabase } = stub({ bank_connections: [{ data: joint, error: null }], ...orgAnswers() })
      expect(await restartBankFeedConsent({ ...ctx, userId: 'second-signer', supabase }, { connectionId: CONNECTION, method: 'qr', signer: { ...signer, personalNumber: '900209-2386' }, now: NOW })).toMatchObject({ ok: false, code: 'BANK_PROVIDER_REFUSED', details: { provider_code: 'FORMAT_ERROR' } })
      expect(connect.createConsent).not.toHaveBeenCalled()
      expect(connect.revokeConsent).not.toHaveBeenCalled()
    })

    it('when Connect did not answer the ending of the refused consent, the refusal stands: its place may still be held', async () => {
      // A new consent refused over that place would end the live consent a
      // renewal replaces (createConsentReplacing's release).
      const connect = fakeConnect({
        startConsentSigning: vi.fn().mockRejectedValue(refusal('FORMAT_ERROR')),
        revokeConsent: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', { code: 'CONNECTOR_UNREACHABLE' })),
      })
      mocks.connect.mockReturnValue(connect)
      const { supabase, payload } = stub({ bank_connections: [{ data: failed(), error: null }], ...orgAnswers() })
      expect(await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).toMatchObject({ ok: false, code: 'BANK_PROVIDER_REFUSED', details: { provider_code: 'FORMAT_ERROR' } })
      expect(connect.createConsent).not.toHaveBeenCalled()
      expect(payload('bank_connections', 'update')).toEqual([])
    })

    it('a bank that refuses the ending has still freed the place at Connect: the new consent goes ahead', async () => {
      const connect = fakeConnect({
        startConsentSigning: vi.fn().mockRejectedValueOnce(refusal('FORMAT_ERROR')).mockResolvedValue(STARTED),
        revokeConsent: vi.fn().mockRejectedValue(refusal('CONSENT_INVALID')),
        createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }),
      })
      mocks.connect.mockReturnValue(connect)
      const { supabase } = stub({ bank_connections: [{ data: failed(), error: null }, WRITTEN], ...orgAnswers() })
      expect(await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).toMatchObject({ ok: true })
      expect(connect.startConsentSigning).toHaveBeenLastCalledWith('co-1', expect.objectContaining({ consentId: 'consent-2' }))
    })

    it('a new consent that cannot be created leaves the row as it was, and the next Försök igen creates one: the ended consent is refused without a reason too', async () => {
      const down = fakeConnect({
        startConsentSigning: vi.fn().mockRejectedValue(refusal('FORMAT_ERROR')),
        createConsent: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', { code: 'CONNECTOR_AIS_PROVIDER_FAILED', status: 502 })),
      })
      mocks.connect.mockReturnValue(down)
      const first = stub({ bank_connections: [{ data: failed(), error: null }], ...orgAnswers() })
      expect(await restartBankFeedConsent({ ...ctx, supabase: first.supabase }, { connectionId: CONNECTION, now: NOW })).toMatchObject({ ok: false, code: 'BANK_PROVIDER_UNAVAILABLE' })
      expect(first.payload('bank_connections', 'update')).toEqual([])

      // Connect no longer holds the ended consent: 404 CONNECTOR_NOT_OWNED, no provider code.
      const notOwned = new BankFeedRefusedError('Consent not found for this company', { code: 'CONNECTOR_NOT_OWNED', status: 404 })
      const again = fakeConnect({
        startConsentSigning: vi.fn().mockRejectedValueOnce(notOwned).mockResolvedValue(STARTED),
        revokeConsent: vi.fn().mockRejectedValue(notOwned),
        createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }),
      })
      mocks.connect.mockReturnValue(again)
      const second = stub({ bank_connections: [{ data: failed(), error: null }, WRITTEN], ...orgAnswers() })
      expect(await restartBankFeedConsent({ ...ctx, supabase: second.supabase }, { connectionId: CONNECTION, now: NOW })).toMatchObject({ ok: true, data: { attempt: { authorisation_id: 'auth-2' } } })
      expect(second.payload('bank_connections', 'update')[0]).toMatchObject({ session_id: 'consent-2' })
    })

    it('a new consent the bank refuses too is the answer: one new consent per Försök igen, never a loop', async () => {
      const connect = fakeConnect({
        startConsentSigning: vi.fn().mockRejectedValue(refusal('FORMAT_ERROR')),
        createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }),
      })
      mocks.connect.mockReturnValue(connect)
      const { supabase } = stub({ bank_connections: [{ data: failed(), error: null }, WRITTEN], ...orgAnswers() })
      expect(await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, now: NOW })).toMatchObject({ ok: false, code: 'BANK_PROVIDER_REFUSED', details: { provider_code: 'FORMAT_ERROR' } })
      expect(connect.createConsent).toHaveBeenCalledTimes(1)
      expect(connect.startConsentSigning).toHaveBeenCalledTimes(2)
    })
  })

  it('refuses a connection that is not pending', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    const { supabase } = stub({ bank_connections: [{ data: row({ status: 'active' }), error: null }] })
    expect(await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION })).toEqual({ ok: false, code: 'BANK_CONSENT_CHANGED' })
  })
})

describe('the PSU-ID a consent was created with', () => {
  const STORED = '198001019879'
  const startAnswers = () => ({
    ...orgAnswers(),
    companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
    bank_connections: [{ data: [], error: null }, { data: row({ authorization_id: null }), error: null }, { data: null, error: null }],
  })
  const pending = (state: string) =>
    fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state, challenge: CHALLENGE, failureCode: null, scaStatus: 'started', consentStatus: null, validUntil: state === 'valid' ? '2027-04-10' : null }) })

  it('a session start keeps the number the bank accepted the consent with, typed or on file, by connection id', async () => {
    const connect = fakeConnect()
    mocks.door.mockResolvedValue({ ok: true, connect })
    const onFile = stub(startAnswers())
    expect((await startBankFeedConsent({ ...ctx, supabase: onFile.supabase }, { bic: 'SWEDSESS', method: 'qr', signer, now: NOW })).ok).toBe(true)
    expect(mocks.rememberPsu).toHaveBeenCalledWith({ connectionId: CONNECTION, companyId: 'co-1', personalNumber: '199001011239', source: 'on_file' })
    // A new consent never reads a stored number: it is a new resource.
    expect(mocks.storedPsu).not.toHaveBeenCalled()

    // The e-mail-login person who typed their number: nothing on file, the typed one is kept.
    mocks.signerOnFile.mockResolvedValue(null)
    const typed = stub(startAnswers())
    await startBankFeedConsent({ ...ctx, supabase: typed.supabase }, { bic: 'SWEDSESS', method: 'qr', signer: { ...signer, personalNumber: '900209-2386' }, now: NOW })
    expect(mocks.rememberPsu).toHaveBeenLastCalledWith({ connectionId: CONNECTION, companyId: 'co-1', personalNumber: '199002092386', source: 'typed' })
  })

  it('the signatory link start keeps the firmatecknare\'s typed number, never the sender\'s', async () => {
    mocks.door.mockResolvedValue({ ok: true, connect: fakeConnect() })
    const { supabase } = stub(startAnswers())
    const linkSigner = { ...signer, personalNumber: '900209-2386', lookupOnFile: false }
    expect((await startBankFeedConsent({ ...ctx, userId: 'sender-1', supabase }, { bic: 'SWEDSESS', method: 'qr', signer: linkSigner, returnTo: 'koppla', returnOrigin: ORIGIN, returnToken: 'tok', now: NOW })).ok).toBe(true)
    expect(mocks.rememberPsu).toHaveBeenCalledWith({ connectionId: CONNECTION, companyId: 'co-1', personalNumber: '199002092386', source: 'signatory_link' })
    expect(mocks.signerOnFile).not.toHaveBeenCalled()
  })

  it('keeps nothing when the bank refused the consent', async () => {
    mocks.door.mockResolvedValue({ ok: true, connect: fakeConnect({ createConsent: vi.fn().mockRejectedValue(new BankFeedRefusedError('no', { code: 'CONNECTOR_AIS_REFUSED', status: 400 })) }) })
    const { supabase } = stub(startAnswers())
    expect((await startBankFeedConsent({ ...ctx, supabase }, { bic: 'SWEDSESS', method: 'qr', signer, now: NOW })).ok).toBe(false)
    expect(mocks.rememberPsu).not.toHaveBeenCalled()
  })

  it('a restart of the same consent sends the stored number, not the one on file, and keeps it', async () => {
    const connect = fakeConnect({ startConsentSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }) })
    mocks.connect.mockReturnValue(connect)
    mocks.storedPsu.mockResolvedValue({ personalNumber: STORED, source: 'typed' })
    const { supabase } = stub({ bank_connections: [{ data: row({ consent_attempt: { method: 'qr', state: 'failed', failure_code: 'SIGNING_SESSION_EXPIRED' } }), error: null }, { data: null, error: null }], ...orgAnswers() })
    expect((await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, signer, now: NOW })).ok).toBe(true)
    expect(mocks.storedPsu).toHaveBeenCalledWith(CONNECTION)
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ personalNumber: STORED, psuIpAddress: '203.0.113.1', psuUserAgent: 'UA' }) }))
    expect(connect.createConsent).not.toHaveBeenCalled()
    expect(mocks.rememberPsu).not.toHaveBeenCalled()
  })

  it('a restart that has to create a new consent overwrites the kept number with the one the new consent was created with', async () => {
    const connect = fakeConnect({ startConsentSigning: vi.fn().mockRejectedValueOnce(new ConsentOverError('over')).mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: null }) })
    mocks.connect.mockReturnValue(connect)
    // The kept number could not be read (null): the typed one creates the new consent and replaces it.
    const { supabase, payload } = stub({
      bank_connections: [{ data: row({ consent_attempt: { method: 'qr', state: 'failed', co_signing: true } }), error: null }, WRITTEN],
      ...orgAnswers(),
    })
    expect((await restartBankFeedConsent({ ...ctx, supabase }, { connectionId: CONNECTION, signer: { ...signer, personalNumber: '900209-2386' }, now: NOW })).ok).toBe(true)
    expect(connect.createConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ personalNumber: '199002092386' }) }))
    expect(mocks.rememberPsu).toHaveBeenCalledWith({ connectionId: CONNECTION, companyId: 'co-1', personalNumber: '199002092386', source: 'typed' })
    // A new consent has no co-signer yet.
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ session_id: 'consent-1', consent_attempt: expect.objectContaining({ co_signing: false }) })
  })

  it('a second signatory on a partly signed consent signs with their own number and never overwrites the kept one; the consent\'s reads keep the kept one', async () => {
    const connect = fakeConnect({ startConsentSigning: vi.fn().mockResolvedValue({ providerAuthorisationId: 'auth-2', method: 'qr', state: 'pending', challenge: CHALLENGE, failureCode: null, scaStatus: 'authenticationStarted' }) })
    mocks.connect.mockReturnValue(connect)
    mocks.storedPsu.mockResolvedValue({ personalNumber: STORED, source: 'signatory_link' })
    const joint = row({ consent_attempt: { method: 'qr', state: 'partially_authorised', sca_status: 'finalised', started_at: '2026-10-10T09:00:00Z' } })
    const second = { ...signer, personalNumber: '900209-2386', lookupOnFile: false }
    const { supabase, payload } = stub({ bank_connections: [{ data: joint, error: null }, { data: null, error: null }], ...orgAnswers() })
    expect((await restartBankFeedConsent({ ...ctx, userId: 'sender-1', supabase }, { connectionId: CONNECTION, method: 'qr', signer: second, now: NOW })).ok).toBe(true)
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-1', party: expect.objectContaining({ personalNumber: '199002092386' }) }))
    expect(mocks.storedPsu).not.toHaveBeenCalled()
    expect(mocks.rememberPsu).not.toHaveBeenCalled()
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ consent_attempt: expect.objectContaining({ state: 'pending', co_signing: true }) })

    // The co-signer's poll: their number on the signing poll; the accounts read under the consent sends the kept one.
    const valid = pending('valid')
    mocks.connect.mockReturnValue(valid)
    mocks.serviceRpc.mockResolvedValue({ data: { already_finalized: false, accounts: [], superseded: [] }, error: null })
    const coSigning = row({ authorization_id: 'auth-2', consent_attempt: { method: 'qr', state: 'pending', co_signing: true } })
    const polled = stub({ bank_connections: [{ data: coSigning, error: null }], ...orgAnswers() })
    expect(await pollBankFeedConsent({ ...ctx, userId: 'sender-1', supabase: polled.supabase }, { connectionId: CONNECTION, signer: second })).toMatchObject({ ok: true, data: { state: 'valid' } })
    expect(valid.pollConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ personalNumber: '199002092386' }) }))
    expect(valid.accounts).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ personalNumber: STORED }) }))
    expect(mocks.rememberPsu).not.toHaveBeenCalled()
  })

  it('an ordinary poll, Svea\'s second consent and the disconnect send the kept number; the second consent keeps it again', async () => {
    mocks.storedPsu.mockResolvedValue({ personalNumber: STORED, source: 'on_file' })
    const polling = pending('pending')
    mocks.connect.mockReturnValue(polling)
    const polled = stub({ bank_connections: [{ data: row(), error: null }, { data: null, error: null }], ...orgAnswers() })
    await pollBankFeedConsent({ ...ctx, supabase: polled.supabase }, { connectionId: CONNECTION, signer })
    expect(polling.pollConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ personalNumber: STORED, psuIpAddress: '203.0.113.1' }) }))
    expect(mocks.signerOnFile).not.toHaveBeenCalled()

    const svea = fakeConnect({ bank: vi.fn().mockResolvedValue({ ...BANK, bic: 'SVEASESS', name: 'Svea Bank', affiliates: [] }) })
    mocks.connect.mockReturnValue(svea)
    const listing = row({
      bic: 'SVEASESS', status: 'pending_selection', bank_name: 'Svea Bank',
      accounts_data: [{ uid: 'ACC003', currency: 'SEK', iban: 'SE8050000000052131234567', enabled: true }],
      consent_attempt: { method: 'qr', state: 'pending', selection: { listing_only: true } },
    })
    const selected = stub({ bank_connections: [{ data: listing, error: null }, WRITTEN], ...orgAnswers() })
    expect((await selectBankFeedAccounts({ ...ctx, supabase: selected.supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true }], signer, now: NOW })).ok).toBe(true)
    expect(svea.createConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ personalNumber: STORED }) }))
    expect(mocks.rememberPsu).toHaveBeenCalledWith({ connectionId: CONNECTION, companyId: 'co-1', personalNumber: STORED, source: 'on_file' })

    const revoking = fakeConnect()
    mocks.connect.mockReturnValue(revoking)
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, aggregator: 'open_payments' } })
    mocks.disconnect.mockResolvedValue({ connection_id: CONNECTION, session_id: 'consent-1', bank_name: 'Swedbank', released_cash_accounts: 1 })
    mocks.serviceRpc.mockImplementation(async (name: string) => (name === 'claim_bank_session_revocation' ? { data: { claimed: true, token: 'claim-1' }, error: null } : { data: true, error: null }))
    const gone = stub({ bank_connections: [{ data: row({ status: 'active' }), error: null }], ...orgAnswers() })
    expect((await disconnectBankFeedConnection({ ...ctx, supabase: gone.supabase }, CONNECTION)).ok).toBe(true)
    expect(revoking.revokeConsent).toHaveBeenCalledWith('co-1', { party: expect.objectContaining({ personalNumber: STORED, psuIpAddress: null, psuUserAgent: null }), consentId: 'consent-1' })
  })
})

describe('selectBankFeedAccounts', () => {
  const stored = [
    { uid: 'ACC003', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567', name: 'Företagskonto' },
    { uid: 'ACC001', currency: 'SEK', enabled: false, iban: 'SE7750000000056990607246', name: 'Privatkonto' },
  ]

  // The takeover of the bank's older Open Payments rows answers through the
  // service role: by default the company has none.
  beforeEach(() => {
    mocks.serviceRpc.mockImplementation(async (name: string) => (name === 'supersede_bank_connections'
      ? { data: { superseded: [], accounts: [], moved_transactions: 0, released_cash_accounts: 0 }, error: null }
      : { data: null, error: null }))
  })

  it('saves the selection with the IBAN\'s existing cash row reused, hands over the replaced Enable Banking row and runs the first import', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    mocks.runSync.mockResolvedValue({ ok: true, connection_id: CONNECTION, bank: 'Swedbank', imported: 120, duplicates: 3, from_date: '2024-09-12', to_date: '2026-10-12', last_synced_at: 'x' })
    const pending = row({ status: 'pending_selection', accounts_data: stored, consent_attempt: { selection: { replace_connection_id: EB_ROW, extended_history_days: 760, listing_only: false } } })
    const { supabase, rpc } = stub({
      bank_connections: [
        { data: pending, error: null },
        { data: [{ id: EB_ROW, aggregator: 'enable_banking', accounts_data: [] }], error: null },
        { data: { ...pending, status: 'active' }, error: null },
        { data: { ...pending, status: 'active', last_synced_at: 'x' }, error: null },
      ],
      cash_accounts: [{ data: [{ id: 'cash-1', iban: 'SE8050000000052131234567', currency: 'SEK', ledger_account: '1930' }], error: null }],
      'rpc:supersede_enable_banking_connection': [{ data: { superseded: [{ id: EB_ROW, session_id: 'eb-sess' }], moved_transactions: 12, released_cash_accounts: 0 }, error: null }],
    })
    const result = await selectBankFeedAccounts({ ...ctx, supabase }, {
      connectionId: CONNECTION,
      accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }, { uid: 'ACC001', enabled: false, ledgerAccount: null }],
      signer, now: NOW,
    })
    expect(result).toMatchObject({ ok: true, data: { sync: { imported: 120, duplicates: 3, from: '2024-09-12', to: '2026-10-12' }, sync_pending: false, connection: { connection_id: CONNECTION, status: 'active' } } })
    expect(mocks.saveSelection).toHaveBeenCalledWith(supabase, 'co-1', 'user-1', CONNECTION, 'tok', [
      { uid: 'ACC003', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: 'cash-1' },
      { uid: 'ACC001', enabled: false, currency: 'SEK', reuse_cash_account_id: null },
    ])
    expect(rpc).toHaveBeenCalledWith('supersede_enable_banking_connection', { p_company_id: 'co-1', p_user_id: 'user-1', p_new: CONNECTION, p_old: EB_ROW })
    expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded', payload: expect.objectContaining({ connectionId: EB_ROW }) }))
    // The first import writes through the service role, not the person's
    // session: a switch to another company mid-import refused every row left.
    expect(mocks.runSync).toHaveBeenCalledWith(mocks.service, expect.objectContaining({ connectionId: CONNECTION, companyId: 'co-1', userId: 'user-1', trigger: 'initial', signer }))
    expect(mocks.runSync).not.toHaveBeenCalledWith(supabase, expect.anything())
  })

  // The same bank connected again (Koppla bank, Förnya) while its older
  // connection still works: the older one is the company's feed until the new
  // one's accounts are saved, so leaving the account step keeps it.
  describe('the bank\'s older Open Payments rows', () => {
    const OLD = '7a6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
    // finalize took ACC003's dedup scope from an Enable Banking feed of the account.
    const scoped = [{ ...stored[0], dedup_scope: 'eb-legacy' }, stored[1]]
    const accounts = [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }, { uid: 'ACC001', enabled: false, ledgerAccount: null }]

    /** The superseded row as the takeover left it: revoked, its consent id cleared. */
    const oldRow = row({ id: OLD, status: 'revoked', session_id: null, authorization_id: null, consent_attempt: { selection: { listing_only: false } } })

    /** afterTakeover: what the bank_connections calls between the takeover and the Enable Banking handover answer (the superseded rows read, and any write). */
    function atAccountStep(status: 'pending_selection' | 'active' = 'pending_selection', attemptsAtAccountStep: unknown[] = [], afterTakeover: Array<{ data: unknown; error: unknown }> = [{ data: [oldRow], error: null }]) {
      mocks.connect.mockReturnValue(fakeConnect())
      mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status, session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: scoped, aggregator: 'open_payments' } })
      mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: scoped })
      mocks.runSync.mockResolvedValue({ ok: true, connection_id: CONNECTION, bank: 'Swedbank', imported: 0, duplicates: 40, from_date: '2024-09-12', to_date: '2026-10-12', last_synced_at: 'x' })
      const picked = row({ status, accounts_data: scoped, consent_attempt: { selection: { extended_history_days: 760, listing_only: false } } })
      return stub({
        bank_connections: [
          { data: picked, error: null },
          // An active connection saved again first asks whether another of the bank is at its account step.
          ...(status === 'active' ? [{ data: attemptsAtAccountStep, error: null }] : []),
          ...afterTakeover,
          { data: [], error: null },
          { data: { ...picked, status: 'active' }, error: null },
          { data: { ...picked, status: 'active' }, error: null },
        ],
        cash_accounts: [{ data: [{ id: 'cash-1', iban: 'SE8050000000052131234567', currency: 'SEK', ledger_account: '1930' }], error: null }],
        ...orgAnswers(),
      })
    }
    /** supersede_bank_connections answers these in turn; every other service call answers nothing. */
    function takeoverAnswers(...answers: Array<{ data: unknown; error: unknown }>) {
      mocks.serviceRpc.mockImplementation(async (name: string) => (name === 'supersede_bank_connections'
        ? answers.shift() ?? { data: { superseded: [] }, error: null }
        : { data: null, error: null }))
    }
    const takeoverCalls = () => mocks.serviceRpc.mock.calls.filter(([name]) => name === 'supersede_bank_connections')
    const tookOver = { data: { superseded: [{ id: OLD, session_id: 'consent-0' }], accounts: scoped, moved_transactions: 40, released_cash_accounts: 0 }, error: null }

    it('are superseded once the saved selection activates the connection: after the save, before the first import, the scope from Enable Banking kept', async () => {
      const { supabase } = atAccountStep()
      takeoverAnswers(tookOver)
      expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW })).toMatchObject({ ok: true, data: { connection: { status: 'active' } } })
      expect(takeoverCalls()).toEqual([['supersede_bank_connections', {
        p_company_id: 'co-1', p_user_id: 'user-1', p_connection_id: CONNECTION, p_expected_token: 'tok', p_expected_session_id: 'consent-1', p_preserve_scope_uids: ['ACC003'],
      }]])
      expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded', payload: expect.objectContaining({ connectionId: OLD, supersededById: CONNECTION, bankName: 'Swedbank' }) }))
      const takeoverAt = mocks.serviceRpc.mock.invocationCallOrder[mocks.serviceRpc.mock.calls.findIndex(([name]) => name === 'supersede_bank_connections')]
      expect(mocks.saveSelection.mock.invocationCallOrder[0]).toBeLessThan(takeoverAt)
      expect(takeoverAt).toBeLessThan(mocks.runSync.mock.invocationCallOrder[0])
    })

    it('stay as they are when the selection is refused', async () => {
      const { supabase } = atAccountStep()
      takeoverAnswers(tookOver)
      mocks.saveSelection.mockRejectedValue(Object.assign(new Error('BANK_SELECTION_LEDGER_CONFLICT'), { code: 'BANK_SELECTION_LEDGER_CONFLICT' }))
      expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW })).toMatchObject({ ok: false, code: 'BANK_SELECTION_LEDGER_CONFLICT' })
      expect(takeoverCalls()).toEqual([])
      expect(mocks.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded' }))
    })

    it('are asked for again by a later save, so a takeover that failed is tried once more, but never while a newer attempt of the bank is at its account step', async () => {
      takeoverAnswers(tookOver)
      expect(await selectBankFeedAccounts({ ...ctx, supabase: atAccountStep('active').supabase }, { connectionId: CONNECTION, accounts })).toMatchObject({ ok: true, data: { sync: null } })
      expect(takeoverCalls()).toHaveLength(1)
      expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded', payload: expect.objectContaining({ connectionId: OLD }) }))

      vi.clearAllMocks()
      takeoverAnswers(tookOver)
      const newer = '6b6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
      expect(await selectBankFeedAccounts({ ...ctx, supabase: atAccountStep('active', [{ id: newer }], []).supabase }, { connectionId: CONNECTION, accounts })).toMatchObject({ ok: true })
      expect(takeoverCalls()).toEqual([])
    })

    it('are read once more when the configuration moved before the takeover, and a takeover still refused leaves the selection standing', async () => {
      const moved = { data: null, error: { message: 'BANK_CONFIGURATION_CHANGED', code: 'PT409' } }
      takeoverAnswers(moved, tookOver)
      expect(await selectBankFeedAccounts({ ...ctx, supabase: atAccountStep().supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW })).toMatchObject({ ok: true })
      expect(takeoverCalls()).toHaveLength(2)
      expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded', payload: expect.objectContaining({ connectionId: OLD }) }))

      vi.clearAllMocks()
      takeoverAnswers(moved, moved)
      expect(await selectBankFeedAccounts({ ...ctx, supabase: atAccountStep('pending_selection', [], []).supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW })).toMatchObject({ ok: true, data: { connection: { status: 'active' } } })
      expect(takeoverCalls()).toHaveLength(2)
      expect((ctx.log as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledWith('older open payments connections not superseded', { connectionId: CONNECTION, message: 'BANK_CONFIGURATION_CHANGED' })
      expect(mocks.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded' }))
      expect(mocks.runSync).toHaveBeenCalled()
    })

    /** supersede_bank_connections answers tookOver; the revocation claim is granted. */
    function takeoverWithClaim() {
      mocks.serviceRpc.mockImplementation(async (name: string) => {
        if (name === 'supersede_bank_connections') return tookOver
        if (name === 'claim_bank_session_revocation') return { data: { claimed: true, token: 'claim-1' }, error: null }
        return { data: true, error: null }
      })
    }

    it('end their consents at the bank: the takeover clears the consent id, and a consent left live keeps holding the company\'s bank connection at Connect', async () => {
      const { supabase, payload } = atAccountStep()
      const connect = fakeConnect()
      mocks.connect.mockReturnValue(connect)
      takeoverWithClaim()
      expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW })).toMatchObject({ ok: true, data: { connection: { status: 'active' } } })
      expect(connect.revokeConsent).toHaveBeenCalledTimes(1)
      expect(connect.revokeConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-0' }))
      expect(mocks.serviceRpc).toHaveBeenCalledWith('claim_bank_session_revocation', { p_provider: 'openpayments', p_session_id: 'consent-0' })
      expect(mocks.serviceRpc).toHaveBeenCalledWith('finish_bank_session_revocation', { p_provider: 'openpayments', p_session_id: 'consent-0', p_claim_token: 'claim-1', p_succeeded: true })
      expect(payload('bank_connections', 'update')).toEqual([])
    })

    it('end a listing consent the superseded row still names too, and clear it from the row', async () => {
      const named = { ...oldRow, consent_attempt: { ...(oldRow.consent_attempt as Record<string, unknown>), listing_consent_id: 'consent-listing' } }
      const { supabase, payload } = atAccountStep('pending_selection', [], [{ data: [named], error: null }, { data: null, error: null }])
      const connect = fakeConnect()
      mocks.connect.mockReturnValue(connect)
      takeoverWithClaim()
      expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW })).toMatchObject({ ok: true, data: { connection: { status: 'active' } } })
      expect(endsAsked(connect).map((end) => end.consentId).sort()).toEqual(['consent-0', 'consent-listing'])
      expect(payload('bank_connections', 'update')).toEqual([{ consent_attempt: { selection: { listing_only: false } } }])
    })

    it('keep a consent the bank did not end named on the superseded row, for the next attempt and the daily retry, and never end the connection\'s own', async () => {
      const { supabase, payload } = atAccountStep('pending_selection', [], [{ data: [oldRow], error: null }, { data: null, error: null }])
      const connect = fakeConnect({ revokeConsent: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', { code: 'CONNECTOR_UNREACHABLE' })) })
      mocks.connect.mockReturnValue(connect)
      takeoverWithClaim()
      expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW })).toMatchObject({ ok: true, data: { connection: { status: 'active' } } })
      expect(mocks.serviceRpc).toHaveBeenCalledWith('finish_bank_session_revocation', expect.objectContaining({ p_session_id: 'consent-0', p_succeeded: false }))
      expect(payload('bank_connections', 'update')).toEqual([{ consent_attempt: { selection: { listing_only: false }, unended_consent_id: 'consent-0' } }])

      // The survivor's own consent, should the takeover ever name it, is never ended.
      vi.clearAllMocks()
      const own = fakeConnect()
      const again = atAccountStep('pending_selection', [], [])
      mocks.connect.mockReturnValue(own)
      mocks.serviceRpc.mockImplementation(async (name: string) => (name === 'supersede_bank_connections'
        ? { data: { superseded: [{ id: OLD, session_id: 'consent-1' }, { id: EB_ROW, session_id: null }] }, error: null }
        : { data: { claimed: true, token: 'claim-1' }, error: null }))
      expect(await selectBankFeedAccounts({ ...ctx, supabase: again.supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW })).toMatchObject({ ok: true })
      expect(own.revokeConsent).not.toHaveBeenCalled()
      // Not even asked for: the queued answers ignore filters, so a read of the rows would answer whatever came next.
      expect(again.calls.filter((c) => c.table === 'bank_connections' && c.method === 'in' && c.args[0] === 'id')).toEqual([])
    })
  })

  // A bank group and its savings bank, or a bank and its brand, are two names
  // of one bank: connected again under the other name, the older connection
  // is not among the rows the takeover by name finds. It read nothing more
  // (its accounts moved with the save) and failed on every round.
  describe('an older Open Payments connection of the same accounts under another bank name', () => {
    const OLD = '7a6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
    const accounts = [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }, { uid: 'ACC001', enabled: false, ledgerAccount: null }]
    const iban = stored.find((a) => a.uid === 'ACC003')?.iban ?? ''
    // The same account as the older connection wrote it, and one that only it reads.
    const sameAccount = { uid: 'old-1', currency: 'SEK', enabled: true, iban: iban.replace(/(.{4})/g, '$1 ') }
    const otherAccount = { uid: 'old-2', currency: 'SEK', enabled: true, iban: 'SE0000000000000000000071' }
    const older = (overrides: Record<string, unknown> = {}) => row({ id: OLD, status: 'error', bank_name: 'Sparbanken Nord', affiliated_aspsp_id: '08999', session_id: 'consent-0', authorization_id: null, accounts_data: [sameAccount], consent_attempt: null, ...overrides })

    /** live: the company's other live rows as the save reads them; afterLive: what the reads of an ended row answer. */
    function save(live: unknown[], afterLive: Array<{ data: unknown; error: unknown }> = [], status: 'pending_selection' | 'active' = 'pending_selection') {
      const connect = fakeConnect()
      mocks.connect.mockReturnValue(connect)
      mocks.readConfig.mockImplementation(async (_client: unknown, _company: unknown, id: unknown) => ({
        token: id === OLD ? 'tok-old' : 'tok',
        connection: { id, status, session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: stored, aggregator: 'open_payments' },
      }))
      mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
      mocks.runSync.mockResolvedValue({ ok: true, connection_id: CONNECTION, bank: 'Swedbank', imported: 0, duplicates: 40, from_date: '2024-09-12', to_date: '2026-10-12', last_synced_at: 'x' })
      mocks.disconnect.mockResolvedValue({ connection_id: OLD, session_id: 'consent-0', bank_name: 'Sparbanken Nord', released_cash_accounts: 0 })
      mocks.serviceRpc.mockImplementation(async (name: string) => {
        if (name === 'supersede_bank_connections') return { data: { superseded: [] }, error: null }
        if (name === 'claim_bank_session_revocation') return { data: { claimed: true, token: 'claim-1' }, error: null }
        return { data: true, error: null }
      })
      const picked = row({ status, accounts_data: stored, consent_attempt: { selection: { extended_history_days: 760, listing_only: false } } })
      const saved = { data: { ...picked, status: 'active' }, error: null }
      const stubbed = stub({
        bank_connections: [
          { data: picked, error: null },
          // An active connection saved again first asks whether another of the bank is at its account step.
          ...(status === 'active' ? [{ data: [], error: null }] : []),
          { data: live, error: null },
          ...afterLive,
          saved,
          saved,
        ],
        cash_accounts: [{ data: [{ id: 'cash-1', iban, currency: 'SEK', ledger_account: '1930' }], error: null }],
        ...orgAnswers(),
      })
      return { ...stubbed, connect, outcome: selectBankFeedAccounts({ ...ctx, supabase: stubbed.supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW }) }
    }

    it('is ended once the accounts are saved, its consent with it, and the new connection still gets its own first import', async () => {
      const { supabase, connect, outcome, calls } = save([older()], [{ data: older(), error: null }])
      expect(await outcome).toMatchObject({ ok: true, data: { sync: { duplicates: 40 }, connection: { status: 'active' } } })
      expect(mocks.disconnect.mock.calls).toEqual([[supabase, 'co-1', 'user-1', OLD, 'tok-old']])
      expect(connect.revokeConsent).toHaveBeenCalledTimes(1)
      expect(connect.revokeConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-0', party: expect.objectContaining({ affiliatedAspspId: '08999' }) }))
      // Told as replaced by this connection, not as removed by the person.
      expect(mocks.emit).toHaveBeenCalledWith({ type: 'bank_connection.superseded', payload: { connectionId: OLD, supersededById: CONNECTION, bankName: 'Sparbanken Nord', userId: 'user-1', companyId: 'co-1' } })
      expect(mocks.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.revoked' }))
      expect(mocks.saveSelection.mock.invocationCallOrder[0]).toBeLessThan(mocks.disconnect.mock.invocationCallOrder[0])
      expect(mocks.disconnect.mock.invocationCallOrder[0]).toBeLessThan(mocks.runSync.mock.invocationCallOrder[0])
      expect(mocks.runSync).toHaveBeenCalledWith(mocks.service, expect.objectContaining({ connectionId: CONNECTION, trigger: 'initial' }))
      // Only this company's rows are asked about.
      expect(calls.filter((c) => c.table === 'bank_connections' && c.method === 'eq' && c.args[0] === 'company_id').every((c) => c.args[1] === 'co-1')).toBe(true)
    })

    it('is ended by a later save too, without a first import', async () => {
      const { outcome } = save([older()], [{ data: older(), error: null }], 'active')
      expect(await outcome).toMatchObject({ ok: true, data: { sync: null, sync_pending: false } })
      expect(mocks.disconnect).toHaveBeenCalledTimes(1)
      expect(mocks.runSync).not.toHaveBeenCalled()
    })

    it('stays when it reads another account as well, or is a newer attempt at its account step', async () => {
      const { connect, outcome } = save([older({ accounts_data: [sameAccount, otherAccount] }), older({ status: 'pending_selection' })])
      expect(await outcome).toMatchObject({ ok: true })
      expect(mocks.disconnect).not.toHaveBeenCalled()
      expect(connect.revokeConsent).not.toHaveBeenCalled()
    })

    it('stays when the account it reads is one the saved connection lists but the person left out', async () => {
      const { connect, outcome } = save([older({ accounts_data: [{ ...sameAccount, iban: stored.find((a) => a.uid === 'ACC001')?.iban }] })])
      expect(await outcome).toMatchObject({ ok: true })
      expect(mocks.disconnect).not.toHaveBeenCalled()
      expect(connect.revokeConsent).not.toHaveBeenCalled()
    })

    it('is asked for once more when a sync wrote the row in between', async () => {
      const { connect, outcome } = save([older()], [{ data: older(), error: null }, { data: older(), error: null }])
      mocks.disconnect.mockRejectedValueOnce(Object.assign(new Error('BANK_CONFIGURATION_CHANGED'), { code: 'PT409' }))
      expect(await outcome).toMatchObject({ ok: true, data: { connection: { status: 'active' } } })
      expect(mocks.disconnect).toHaveBeenCalledTimes(2)
      expect(connect.revokeConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-0' }))
    })

    it('is looked for among this company\'s live rows, by their status', async () => {
      const { outcome, calls } = save([])
      expect(await outcome).toMatchObject({ ok: true })
      const on = calls.filter((c) => c.table === 'bank_connections')
      const end = on.findIndex((c) => c.method === 'is' && c.args[0] === 'superseded_by')
      const asked = on.slice(on.slice(0, end).map((c) => c.method).lastIndexOf('select'), end + 1)
      expect(asked[0].args[0]).toMatch(/\bstatus\b/)
      expect(asked).toContainEqual({ table: 'bank_connections', method: 'eq', args: ['company_id', 'co-1'] })
    })

    it('never fails the save: a row that cannot be read leaves it live, and the first import runs', async () => {
      const { outcome } = save([older()], [{ data: null, error: { message: 'connection reset' } }])
      expect(await outcome).toMatchObject({ ok: true, data: { connection: { status: 'active' } } })
      expect(mocks.disconnect).not.toHaveBeenCalled()
      expect(mocks.runSync).toHaveBeenCalledTimes(1)
    })

    it('never undoes the save: one that could not be ended is logged, and the first import runs', async () => {
      const refused = save([older()], [{ data: older(), error: null }, { data: older(), error: null }])
      mocks.disconnect.mockRejectedValue(Object.assign(new Error('BANK_CONFIGURATION_CHANGED'), { code: 'PT409' }))
      expect(await refused.outcome).toMatchObject({ ok: true, data: { connection: { status: 'active' } } })
      expect(mocks.disconnect).toHaveBeenCalledTimes(2)
      expect(refused.connect.revokeConsent).not.toHaveBeenCalled()
      expect((ctx.log as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledWith('open payments connection of the same accounts not ended', expect.objectContaining({ connectionId: CONNECTION, replaced: OLD }))
      expect(mocks.runSync).toHaveBeenCalledTimes(1)
    })
  })

  // 2026-10-27: a two-year first import (3 447 rows, matching passes, the
  // SIE-overlap sweep) held the account picker's spinner for 243 s and the
  // platform cut the function at 300 s.
  describe('the first import that outlasts the wait', () => {
    function pendingSelection() {
      mocks.connect.mockReturnValue(fakeConnect())
      mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: stored, aggregator: 'open_payments' } })
      mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
      const pending = row({ status: 'pending_selection', accounts_data: stored, consent_attempt: { selection: { extended_history_days: 760, listing_only: false } } })
      return stub({
        bank_connections: [
          { data: pending, error: null },
          { data: [], error: null },
          { data: { ...pending, status: 'active' }, error: null },
          { data: { ...pending, status: 'active' }, error: null },
        ],
        cash_accounts: [{ data: [], error: null }],
      }).supabase
    }
    const accounts = [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }, { uid: 'ACC001', enabled: false, ledgerAccount: null }]
    let finishImport: (value: unknown) => void = () => {}

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.runSync.mockReturnValue(new Promise((resolve) => { finishImport = resolve }))
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('a door that keeps the work alive answers after the short wait and hands it the running import', async () => {
      const supabase = pendingSelection()
      const keepAlive = vi.fn()
      let settled = false
      const answer = selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW, keepAlive })
        .finally(() => { settled = true })

      await vi.advanceTimersByTimeAsync(INITIAL_SYNC_ANSWER_MS - 1)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)

      expect(await answer).toMatchObject({ ok: true, data: { sync: null, sync_pending: true, connection: { status: 'active' } } })
      expect(keepAlive).toHaveBeenCalledTimes(1)
      expect(keepAlive.mock.calls[0][0]).toBe(mocks.runSync.mock.results[0].value)
      // The person is still present for the bank (the signer: the extended window
      // needs them), while the rows are written through the service role, so a
      // company switch during the background part refuses none of them.
      expect(mocks.runSync).toHaveBeenCalledWith(mocks.service, expect.objectContaining({ trigger: 'initial', signer }))
      expect(INITIAL_SYNC_ANSWER_MS).toBeLessThanOrEqual(30_000)
    })

    it('an import inside the short wait still answers with its count', async () => {
      const supabase = pendingSelection()
      const keepAlive = vi.fn()
      const answer = selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW, keepAlive })
      await vi.advanceTimersByTimeAsync(1_000)
      finishImport({ ok: true, connection_id: CONNECTION, bank: 'Swedbank', imported: 42, duplicates: 0, from_date: '2024-09-12', to_date: '2026-10-12', last_synced_at: 'x' })

      expect(await answer).toMatchObject({ ok: true, data: { sync: { imported: 42 }, sync_pending: false } })
      expect(keepAlive).not.toHaveBeenCalled()
    })

    it('a door without keepAlive is the only thing running the import, so it waits the long way', async () => {
      const supabase = pendingSelection()
      let settled = false
      const answer = selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW })
        .finally(() => { settled = true })

      await vi.advanceTimersByTimeAsync(INITIAL_SYNC_ANSWER_MS)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(INITIAL_SYNC_WAIT_MS - INITIAL_SYNC_ANSWER_MS)

      expect(await answer).toMatchObject({ ok: true, data: { sync: null, sync_pending: true } })
    })
  })

  it('takes over the Enable Banking row reading the same account when the connection came through a door that named no switch, and keeps one still reading another account', async () => {
    const EB_OTHER = '8e6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
    mocks.connect.mockReturnValue(fakeConnect())
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    mocks.runSync.mockResolvedValue({ ok: true, connection_id: CONNECTION, bank: 'Swedbank', imported: 0, duplicates: 4, from_date: '2024-09-12', to_date: '2026-10-12', last_synced_at: 'x' })
    // Koppla bank (or a flow started over): no replace_connection_id anywhere on the attempt.
    const pending = row({ status: 'pending_selection', accounts_data: stored, consent_attempt: { selection: { extended_history_days: 760, listing_only: false } } })
    const { supabase, rpc, calls } = stub({
      bank_connections: [
        { data: pending, error: null },
        {
          data: [
            // The same account at Enable Banking, its IBAN written with spaces.
            { id: EB_ROW, aggregator: 'enable_banking', accounts_data: [{ uid: 'eb-1', currency: 'SEK', enabled: true, iban: 'SE80 5000 0000 0521 3123 4567' }] },
            // An account the new connection does not read: its feed stays.
            { id: EB_OTHER, aggregator: 'enable_banking', accounts_data: [{ uid: 'eb-2', currency: 'SEK', enabled: true, iban: 'SE4550000000058398257466' }] },
          ],
          error: null,
        },
        { data: { ...pending, status: 'active' }, error: null },
      ],
      cash_accounts: [{ data: [{ id: 'cash-1', iban: 'SE8050000000052131234567', currency: 'SEK', ledger_account: '1930' }], error: null }],
      'rpc:supersede_enable_banking_connection': [{ data: { superseded: [{ id: EB_ROW, session_id: 'eb-sess' }], moved_transactions: 40, released_cash_accounts: 0 }, error: null }],
    })
    const result = await selectBankFeedAccounts({ ...ctx, supabase }, {
      connectionId: CONNECTION,
      accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }, { uid: 'ACC001', enabled: false, ledgerAccount: null }],
      signer, now: NOW,
    })
    expect(result).toMatchObject({ ok: true, data: { connection: { status: 'active' } } })
    const handovers = rpc.mock.calls.filter(([name]) => name === 'supersede_enable_banking_connection')
    expect(handovers).toEqual([['supersede_enable_banking_connection', { p_company_id: 'co-1', p_user_id: 'user-1', p_new: CONNECTION, p_old: EB_ROW }]])
    expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded', payload: expect.objectContaining({ connectionId: EB_ROW, supersededById: CONNECTION }) }))
    // The company's other live rows: never this connection itself, never a revoked or superseded one.
    expect(calls).toContainEqual({ table: 'bank_connections', method: 'neq', args: ['id', CONNECTION] })
    expect(calls).toContainEqual({ table: 'bank_connections', method: 'is', args: ['superseded_by', null] })
  })

  it('an active connection saved again takes over a live Enable Banking row it now reads, without a first import', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'active', session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    const active = row({ status: 'active', accounts_data: stored, consent_attempt: { selection: { extended_history_days: 760, listing_only: false } } })
    const { supabase, rpc } = stub({
      bank_connections: [
        { data: active, error: null },
        // No other connection of the bank at its account step: the takeover is asked again.
        { data: [], error: null },
        { data: [{ id: EB_ROW, aggregator: 'enable_banking', accounts_data: [{ uid: 'eb-1', currency: 'SEK', enabled: true, iban: 'SE8050000000052131234567' }] }], error: null },
        { data: active, error: null },
      ],
      cash_accounts: [{ data: [], error: null }],
      'rpc:supersede_enable_banking_connection': [{ data: { superseded: [{ id: EB_ROW, session_id: null }] }, error: null }],
    })
    expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }] })).toMatchObject({ ok: true, data: { sync: null, sync_pending: false } })
    expect(rpc).toHaveBeenCalledWith('supersede_enable_banking_connection', { p_company_id: 'co-1', p_user_id: 'user-1', p_new: CONNECTION, p_old: EB_ROW })
    expect(mocks.runSync).not.toHaveBeenCalled()
  })

  it('keeps the selection when the live rows cannot be read: the row a switch named is still handed over, nothing else', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    mocks.runSync.mockResolvedValue({ ok: true, connection_id: CONNECTION, bank: 'Swedbank', imported: 1, duplicates: 0, from_date: '2024-09-12', to_date: '2026-10-12', last_synced_at: 'x' })
    const pending = row({ status: 'pending_selection', accounts_data: stored, consent_attempt: { selection: { replace_connection_id: EB_ROW, extended_history_days: 760, listing_only: false } } })
    const { supabase, rpc } = stub({
      bank_connections: [{ data: pending, error: null }, { data: null, error: { message: 'read failed' } }, { data: { ...pending, status: 'active' }, error: null }],
      cash_accounts: [{ data: [], error: null }],
      'rpc:supersede_enable_banking_connection': [{ data: { superseded: [{ id: EB_ROW, session_id: null }] }, error: null }],
    })
    expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }], signer, now: NOW })).toMatchObject({ ok: true })
    const handovers = rpc.mock.calls.filter(([name]) => name === 'supersede_enable_banking_connection')
    expect(handovers).toEqual([['supersede_enable_banking_connection', expect.objectContaining({ p_old: EB_ROW })]])
  })

  it('refuses a consent still signing, an unknown account, a non-bank ledger and nothing selected', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    const signing = stub({ bank_connections: [{ data: row(), error: null }] })
    expect(await selectBankFeedAccounts({ ...ctx, supabase: signing.supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true }] })).toEqual({ ok: false, code: 'BANK_CONSENT_NOT_READY' })
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: stored, aggregator: 'open_payments' } })
    const picker = () => stub({ bank_connections: [{ data: row({ status: 'pending_selection', accounts_data: stored }), error: null }] })
    expect(await selectBankFeedAccounts({ ...ctx, supabase: picker().supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'nope', enabled: true }] })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'unknown_account' } })
    expect(await selectBankFeedAccounts({ ...ctx, supabase: picker().supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '3001' }] })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_a_bank_account' } })
    expect(await selectBankFeedAccounts({ ...ctx, supabase: picker().supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: false }] })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'none_selected' } })
  })

  it('keeps a company card on its liability account through a renewal, and makes no account a card for a door that does not ask who chooses', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'active', session_id: 'consent-1', bank_name: 'Danske Bank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    const active = row({ status: 'active', accounts_data: stored })
    const picker = (cash: unknown[]) => stub({
      bank_connections: [{ data: active, error: null }, { data: [], error: null }, { data: [], error: null }, { data: active, error: null }],
      cash_accounts: [{ data: cash, error: null }],
    })
    const choose = { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '2899' }] }

    // No row of this account on 2899, and the door did not say it may make cards (a signatory's link).
    const iban = ACCOUNTS[0].iban.replace(/ /g, '')
    const bank = picker([{ id: 'cash-1', iban, currency: 'SEK', ledger_account: '1935' }])
    expect(await selectBankFeedAccounts({ ...ctx, supabase: bank.supabase }, choose))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_a_bank_account' } })
    expect(mocks.saveSelection).not.toHaveBeenCalled()

    // The same account already books on 2899 as a card: it stays there, on its own row.
    const card = picker([{ id: 'cash-card', iban, currency: 'SEK', ledger_account: '2899' }])
    expect(await selectBankFeedAccounts({ ...ctx, supabase: card.supabase }, choose)).toMatchObject({ ok: true })
    expect(mocks.saveSelection).toHaveBeenCalledWith(card.supabase, 'co-1', 'user-1', CONNECTION, 'tok', [
      { uid: 'ACC003', enabled: true, currency: 'SEK', ledger_account: '2899', reuse_cash_account_id: 'cash-card' },
      { uid: 'ACC001', enabled: false, currency: 'SEK', reuse_cash_account_id: null },
    ])
  })

  it('reads a bound account by its own row: a row left with the same IBAN on a card ledger neither holds it back nor makes it a card', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    const bankStored = stored.map((a) => (a.uid === 'ACC003' ? { ...a, ledger_account: '1935' } : a))
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'active', session_id: 'consent-1', bank_name: 'Danske Bank', accounts_data: bankStored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: bankStored })
    const active = row({ status: 'active', accounts_data: bankStored })
    const iban = ACCOUNTS[0].iban.replace(/ /g, '')
    const picker = () => stub({
      bank_connections: [{ data: active, error: null }, { data: [], error: null }, { data: [], error: null }, { data: active, error: null }],
      cash_accounts: [{ data: [
        { id: 'cash-bank', iban, currency: 'SEK', ledger_account: '1935', bank_connection_id: CONNECTION, external_uid: 'ACC003' },
        { id: 'cash-left', iban, currency: 'SEK', ledger_account: '2899', bank_connection_id: null, external_uid: null },
      ], error: null }],
    })

    expect(await selectBankFeedAccounts({ ...ctx, supabase: picker().supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1935' }] }))
      .toMatchObject({ ok: true })
    expect(mocks.saveSelection).toHaveBeenLastCalledWith(expect.anything(), 'co-1', 'user-1', CONNECTION, 'tok', expect.arrayContaining([
      { uid: 'ACC003', enabled: true, currency: 'SEK', ledger_account: '1935', reuse_cash_account_id: 'cash-bank' },
    ]))
    mocks.saveSelection.mockClear()

    expect(await selectBankFeedAccounts({ ...ctx, supabase: picker().supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '2899' }] }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_a_bank_account' } })
    expect(mocks.saveSelection).not.toHaveBeenCalled()
  })

  it('never turns a company card back into a bank account at the account step', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    const cardStored = stored.map((a) => (a.uid === 'ACC003' ? { ...a, ledger_account: '2899' } : a))
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'active', session_id: 'consent-1', bank_name: 'Danske Bank', accounts_data: cardStored, aggregator: 'open_payments' } })
    const active = row({ status: 'active', accounts_data: cardStored })
    const { supabase } = stub({
      bank_connections: [{ data: active, error: null }, { data: [], error: null }, { data: [], error: null }, { data: active, error: null }],
      cash_accounts: [{ data: [{ id: 'cash-card', iban: ACCOUNTS[0].iban.replace(/ /g, ''), currency: 'SEK', ledger_account: '2899' }], error: null }],
    })

    expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1935' }] }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'card_keeps_ledger' } })
    expect(mocks.saveSelection).not.toHaveBeenCalled()
  })

  it('holds an account to one card when two carry its IBAN, the oldest, whatever order the rows come in', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'active', session_id: 'consent-1', bank_name: 'Danske Bank', accounts_data: stored, aggregator: 'open_payments' } })
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: stored })
    const active = row({ status: 'active', accounts_data: stored })
    const iban = ACCOUNTS[0].iban.replace(/ /g, '')
    const newer = { id: 'cash-newer', iban, currency: 'SEK', ledger_account: '2899', created_at: '2026-06-01T00:00:00Z' }
    const older = { id: 'cash-older', iban, currency: 'SEK', ledger_account: '2890', created_at: '2026-01-01T00:00:00Z' }
    const picker = (cards: unknown[]) => stub({
      bank_connections: [{ data: active, error: null }, { data: [], error: null }, { data: [], error: null }, { data: active, error: null }],
      cash_accounts: [{ data: cards, error: null }],
    })
    const choose = (ledgerAccount: string) => ({ connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount }] })

    for (const cards of [[newer, older], [older, newer]]) {
      mocks.saveSelection.mockClear()
      expect(await selectBankFeedAccounts({ ...ctx, supabase: picker(cards).supabase }, choose('2890'))).toMatchObject({ ok: true })
      expect(mocks.saveSelection).toHaveBeenLastCalledWith(expect.anything(), 'co-1', 'user-1', CONNECTION, 'tok', expect.arrayContaining([
        { uid: 'ACC003', enabled: true, currency: 'SEK', ledger_account: '2890', reuse_cash_account_id: 'cash-older' },
      ]))
      mocks.saveSelection.mockClear()

      expect(await selectBankFeedAccounts({ ...ctx, supabase: picker(cards).supabase }, choose('2899')))
        .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'card_keeps_ledger' } })
      expect(mocks.saveSelection).not.toHaveBeenCalled()
    }
  })

  it('for Svea refuses a card mapping the save would refuse before the second consent exists, so nobody signs for it', async () => {
    const connect = fakeConnect({ createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }) })
    mocks.connect.mockReturnValue(connect)
    const iban = ACCOUNTS[0].iban.replace(/ /g, '')
    const listing = row({ status: 'pending_selection', bic: 'SVEASESS', accounts_data: stored, consent_attempt: { selection: { listing_only: true, extended_history_days: 365, replace_connection_id: null } } })
    const svea = (cash: unknown[]) => stub({ bank_connections: [{ data: listing, error: null }, WRITTEN], cash_accounts: [{ data: cash, error: null }], ...orgAnswers() })
    const choose = (ledgerAccount: string) => ({
      connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount }, { uid: 'ACC001', enabled: false, ledgerAccount: null }], method: 'qr' as const, signer, now: NOW,
    })

    // The account books on 1935, and the door did not say it may make cards.
    const bank = svea([{ id: 'cash-1', iban, currency: 'SEK', ledger_account: '1935' }])
    expect(await selectBankFeedAccounts({ ...ctx, supabase: bank.supabase }, choose('2899')))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_a_bank_account' } })
    // A company card keeps its liability account: onto 19xx is refused as well.
    const card = svea([{ id: 'cash-card', iban, currency: 'SEK', ledger_account: '2899' }])
    expect(await selectBankFeedAccounts({ ...ctx, supabase: card.supabase }, choose('1930')))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'card_keeps_ledger' } })
    expect(connect.createConsent).not.toHaveBeenCalled()
    expect(connect.startConsentSigning).not.toHaveBeenCalled()
    expect(bank.payload('bank_connections', 'update')).toEqual([])
    expect(card.payload('bank_connections', 'update')).toEqual([])

    // On its own liability account the card goes on to the second signing.
    const kept = svea([{ id: 'cash-card', iban, currency: 'SEK', ledger_account: '2899' }])
    expect(await selectBankFeedAccounts({ ...ctx, supabase: kept.supabase }, choose('2899'))).toMatchObject({ ok: true, data: { connection: { status: 'pending' } } })
    expect(connect.createConsent).toHaveBeenCalledTimes(1)
    expect(kept.payload('bank_connections', 'update')[0]).toMatchObject({
      consent_attempt: expect.objectContaining({ selection: expect.objectContaining({ accounts: [{ uid: 'ACC003', enabled: true, ledger_account: '2899' }, { uid: 'ACC001', enabled: false, ledger_account: null }] }) }),
    })
  })

  describe('an account put on a card\'s liability account at the account step (mayMakeCards)', () => {
    const iban = ACCOUNTS[0].iban.replace(/ /g, '')
    const toCard = [{ uid: 'ACC003', enabled: true, ledgerAccount: '2890' }, { uid: 'ACC001', enabled: false, ledgerAccount: null }]
    const setup = (input: { cash?: unknown[]; role?: string | null; accounts?: unknown[]; row?: Record<string, unknown> } = {}) => {
      mocks.connect.mockReturnValue(fakeConnect())
      const accounts = input.accounts ?? stored
      mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-1', bank_name: 'Danske Bank', accounts_data: accounts, aggregator: 'open_payments' } })
      mocks.saveSelection.mockResolvedValue({ status: 'active', accounts })
      const pending = row({ status: 'pending_selection', accounts_data: accounts, ...input.row })
      return stub({
        bank_connections: [{ data: pending, error: null }, { data: [], error: null }, { data: [], error: null }, { data: pending, error: null }],
        cash_accounts: [{ data: input.cash ?? [], error: null }],
        company_members: [{ data: input.role === null ? null : { role: input.role ?? 'owner' }, error: null }],
        ...orgAnswers(),
      })
    }
    const choose = (supabase: never, accounts = toCard, mayMakeCards = true) =>
      selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts, signer, now: NOW, mayMakeCards })

    it.each(['owner', 'admin'])('becomes a card for an %s: its account is added to the chart, then the save binds it there', async (role) => {
      const { supabase } = setup({ role })
      expect(await choose(supabase)).toMatchObject({ ok: true })
      expect(mocks.ensureChart).toHaveBeenCalledTimes(1)
      expect(mocks.ensureChart).toHaveBeenCalledWith(supabase, 'co-1', 'user-1', '2890', expect.any(String))
      expect(mocks.saveSelection).toHaveBeenCalledWith(supabase, 'co-1', 'user-1', CONNECTION, 'tok', [
        { uid: 'ACC003', enabled: true, currency: 'SEK', ledger_account: '2890', reuse_cash_account_id: null },
        { uid: 'ACC001', enabled: false, currency: 'SEK', reuse_cash_account_id: null },
      ])
      expect(mocks.ensureChart.mock.invocationCallOrder[0]).toBeLessThan(mocks.saveSelection.mock.invocationCallOrder[0])
    })

    it('leaves the row this connection already binds for the save to move in place (no reused row named)', async () => {
      const { supabase } = setup({ cash: [{ id: 'cash-1', iban, currency: 'SEK', ledger_account: '1935', bank_connection_id: CONNECTION, external_uid: 'ACC003' }] })
      expect(await choose(supabase)).toMatchObject({ ok: true })
      expect(mocks.saveSelection.mock.calls[0][5]).toContainEqual({ uid: 'ACC003', enabled: true, currency: 'SEK', ledger_account: '2890', reuse_cash_account_id: null })
    })

    it('adds nothing to the chart for a card that keeps its account', async () => {
      const { supabase } = setup({ role: 'member', cash: [{ id: 'cash-card', iban, currency: 'SEK', ledger_account: '2890' }] })
      expect(await choose(supabase)).toMatchObject({ ok: true })
      expect(mocks.ensureChart).not.toHaveBeenCalled()
    })

    const other = { iban: 'SE4550000000058398257466', currency: 'SEK', bank_connection_id: null, external_uid: null }
    const bound = { id: 'cash-1', iban, currency: 'SEK', ledger_account: '1935', bank_connection_id: CONNECTION, external_uid: 'ACC003' }
    it.each([
      ['for a member', { role: 'member' }, { code: 'FORBIDDEN', details: { required_roles: ['owner', 'admin'] } }],
      ['for someone with no role', { role: null }, { code: 'FORBIDDEN' }],
      ['when another account books there', { cash: [{ ...other, id: 'cash-2', ledger_account: '2890' }] }, { details: { reason: 'card_ledger_taken', ledger_account: '2890' } }],
      ['when the account has no IBAN', { accounts: [{ ...stored[0], iban: undefined }, stored[1]] }, { details: { reason: 'card_without_iban' } }],
      ['when the company knows the account on 19xx elsewhere', { cash: [{ id: 'cash-3', iban, currency: 'SEK', ledger_account: '1930', bank_connection_id: null, external_uid: null }] }, { details: { reason: 'card_account_known' }, messageSv: expect.stringContaining('1930') }],
      ['when it is the primary account', { cash: [{ ...bound, is_primary: true }] }, { details: { reason: 'card_primary' } }],
      ['when customers pay invoices to it', { cash: [{ ...bound, invoice_payee: true }] }, { details: { reason: 'card_invoice_payee' } }],
    ])('is refused %s, and nothing is written', async (_case, input, expected) => {
      const { supabase } = setup(input as Parameters<typeof setup>[0])
      expect(await choose(supabase)).toMatchObject({ ok: false, ...expected })
      expect(mocks.ensureChart).not.toHaveBeenCalled()
      expect(mocks.saveSelection).not.toHaveBeenCalled()
    })

    it('is refused for an account that is not fetched', async () => {
      const { supabase } = setup()
      expect(await choose(supabase, [{ uid: 'ACC003', enabled: false, ledgerAccount: '2890' }, { uid: 'ACC001', enabled: true, ledgerAccount: '1930' }]))
        .toMatchObject({ ok: false, details: { reason: 'not_a_bank_account' } })
      expect(mocks.saveSelection).not.toHaveBeenCalled()
    })

    it('answers a chart that cannot be written as a failure, and saves nothing', async () => {
      const { supabase } = setup()
      mocks.ensureChart.mockRejectedValueOnce(new Error('chart sync failed for 2890: x'))
      expect(await choose(supabase)).toMatchObject({ ok: false })
      expect(mocks.saveSelection).not.toHaveBeenCalled()
    })

    it('for Svea a member is refused before the second consent exists', async () => {
      const { supabase } = setup({ role: 'member', row: { bic: 'SVEASESS', consent_attempt: { selection: { listing_only: true, extended_history_days: 365, replace_connection_id: null } } } })
      const connect = fakeConnect()
      mocks.connect.mockReturnValue(connect)
      expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: toCard, method: 'qr', signer, now: NOW, mayMakeCards: true }))
        .toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(connect.createConsent).not.toHaveBeenCalled()
    })

    it.each([
      ['makes the card where the door may', true, { ok: true, data: { status: 'active' } }, 1],
      ['makes none where it may not', undefined, { ok: false, details: { reason: 'not_a_bank_account' } }, 0],
    ])('Svea\'s choice kept for the second consent %s', async (_case, mayMakeCards, expected, saves) => {
      const second = { bic: 'SVEASESS', session_id: 'consent-2', status: 'pending', consent_attempt: { method: 'qr', state: 'pending', listing_only: false, selection: { listing_only: false, accounts: [{ uid: 'ACC003', enabled: true, ledger_account: '2890' }, { uid: 'ACC001', enabled: false, ledger_account: null }], replace_connection_id: null, extended_history_days: 365 } } }
      setup({ row: second })
      mocks.connect.mockReturnValue(fakeConnect({ pollConsentSigning: vi.fn().mockResolvedValue({ state: 'valid', challenge: null, failureCode: null, scaStatus: 'finalised', consentStatus: 'valid', validUntil: '2027-03-29' }) }))
      mocks.serviceRpc.mockResolvedValue({ data: { connection_id: CONNECTION, accounts: stored, superseded: [], already_finalized: false }, error: null })
      mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status: 'pending_selection', session_id: 'consent-2', bank_name: 'Svea Bank', accounts_data: stored, aggregator: 'open_payments' } })
      const pendingSelection = row({ ...second, status: 'pending_selection', accounts_data: stored })
      const db = stub({
        bank_connections: [{ data: row({ ...second, accounts_data: stored }), error: null }, { data: pendingSelection, error: null }, { data: { ...pendingSelection, status: 'active' }, error: null }],
        cash_accounts: [{ data: [], error: null }],
        company_members: [{ data: { role: 'owner' }, error: null }],
        ...orgAnswers(),
      })
      expect(await pollBankFeedConsent({ ...ctx, supabase: db.supabase }, { connectionId: CONNECTION, mayMakeCards })).toMatchObject(expected)
      expect(mocks.saveSelection).toHaveBeenCalledTimes(saves)
      expect(mocks.ensureChart).toHaveBeenCalledTimes(saves)
    })
  })

  it('for Svea creates the second consent as the listing consent\'s replacement and keeps the selection on the row', async () => {
    const connect = fakeConnect({ createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }) })
    mocks.connect.mockReturnValue(connect)
    const listing = row({ status: 'pending_selection', bic: 'SVEASESS', accounts_data: stored, consent_attempt: { selection: { listing_only: true, extended_history_days: 365, replace_connection_id: null } } })
    const { supabase, payload } = stub({ bank_connections: [{ data: listing, error: null }, WRITTEN], ...orgAnswers() })
    const result = await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }, { uid: 'ACC001', enabled: false, ledgerAccount: null }], method: 'qr', signer, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { sync: null, sync_pending: false, attempt: { authorisation_id: 'auth-1', method: 'qr', state: 'pending' }, connection: { status: 'pending' } } })
    expect(connect.createConsent).toHaveBeenCalledWith('co-1', expect.objectContaining({
      accounts: [{ iban: 'SE8050000000052131234567' }],
      replacesConsentId: 'consent-1',
    }))
    expect(connect.revokeConsent).not.toHaveBeenCalled()
    expect(payload('bank_connections', 'update')[0]).toMatchObject({
      session_id: 'consent-2', status: 'pending', authorization_id: null,
      consent_attempt: expect.objectContaining({ listing_only: false, listing_consent_id: 'consent-1', selection: expect.objectContaining({ listing_only: false, accounts: [{ uid: 'ACC003', enabled: true, ledger_account: '1930' }, { uid: 'ACC001', enabled: false, ledger_account: null }] }) }),
    })
    expect(mocks.saveSelection).not.toHaveBeenCalled()
  })

  it('for Svea ends the second consent when the row changed before it was written, and keeps the row as it was', async () => {
    const connect = fakeConnect({ createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }) })
    mocks.connect.mockReturnValue(connect)
    const rows: Record<string, unknown>[] = [row({ status: 'pending_selection', bic: 'SVEASESS', accounts_data: stored, consent_attempt: { selection: { listing_only: true, extended_history_days: 365, replace_connection_id: null } } })]
    // Another tab's choice got there first, with its own second consent.
    const other = { status: 'pending', session_id: 'consent-other', consent_attempt: { listing_only: false, listing_consent_id: 'consent-1' } }
    const { supabase } = stub({ ...orgAnswers(), bank_connections: [connectionRows(rows, () => { Object.assign(rows[0], other) })] })
    const result = await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }], method: 'qr', signer, now: NOW })
    expect(result).toEqual({ ok: false, code: 'BANK_CONFIGURATION_CHANGED' })
    expect(rows[0]).toMatchObject(other)
    expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-2'])
    expect(connect.startConsentSigning).not.toHaveBeenCalled()
    expect(mocks.rememberPsu).not.toHaveBeenCalled()
  })

  it('for Svea, refused over the count, ends a removed connection\'s consent and asks once more naming the listing consent again, which stays', async () => {
    claims()
    const quota = new BankFeedRefusedError('Bank connection quota reached for this company', { code: 'CONNECTOR_QUOTA_EXCEEDED', status: 403 })
    const connect = fakeConnect({
      createConsent: vi.fn().mockRejectedValueOnce(quota).mockResolvedValueOnce({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }),
    })
    mocks.connect.mockReturnValue(connect)
    const listing = row({ status: 'pending_selection', bic: 'SVEASESS', accounts_data: stored, consent_attempt: { selection: { listing_only: true, extended_history_days: 365, replace_connection_id: null } } })
    const removed = row({ id: EB_ROW, status: 'revoked', session_id: null, consent_attempt: { unended_consent_id: 'consent-gone' } })
    const { supabase, payload } = stub({ bank_connections: [{ data: listing, error: null }, { data: [removed], error: null }, { data: null, error: null }, WRITTEN], ...orgAnswers() })
    const result = await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }], method: 'qr', signer, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { connection: { status: 'pending' } } })
    const asks = (connect.createConsent as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as Record<string, unknown>)
    expect(asks).toHaveLength(2)
    for (const ask of asks) expect(ask).toMatchObject({ replacesConsentId: 'consent-1', accounts: [{ iban: 'SE8050000000052131234567' }] })
    expect(endsAsked(connect).map((end) => end.consentId)).toEqual(['consent-gone'])
    const order = (fn: unknown, call = 0) => (fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[call]
    expect(order(connect.revokeConsent)).toBeLessThan(order(connect.createConsent, 1))
    expect(payload('bank_connections', 'update')).toContainEqual(expect.objectContaining({ session_id: 'consent-2', consent_attempt: expect.objectContaining({ listing_consent_id: 'consent-1' }) }))
  })

  it('for Svea answers any other refusal of the second consent without ending the listing consent', async () => {
    const connect = fakeConnect({ createConsent: vi.fn().mockRejectedValue(new BankFeedRefusedError('refused', { code: 'CONNECTOR_AIS_REFUSED', status: 422 })) })
    mocks.connect.mockReturnValue(connect)
    const listing = row({ status: 'pending_selection', bic: 'SVEASESS', accounts_data: stored, consent_attempt: { selection: { listing_only: true, extended_history_days: 365, replace_connection_id: null } } })
    const { supabase } = stub({ bank_connections: [{ data: listing, error: null }], ...orgAnswers() })
    expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }], method: 'qr', signer, now: NOW })).toMatchObject({ ok: false, code: 'BANK_PROVIDER_REFUSED' })
    expect(connect.createConsent).toHaveBeenCalledTimes(1)
    expect(connect.revokeConsent).not.toHaveBeenCalled()
  })

  it('for Svea keeps the switch\'s Enable Banking row and the history window on the second consent where finalize reads them, at the top of the attempt', async () => {
    const connect = fakeConnect({ createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }) })
    mocks.connect.mockReturnValue(connect)
    // The listing consent's row after finalize: the facts live under selection only.
    const listing = row({ status: 'pending_selection', bic: 'SVEASESS', accounts_data: stored, consent_attempt: { selection: { listing_only: true, extended_history_days: 365, replace_connection_id: EB_ROW } } })
    const { supabase, payload } = stub({ bank_connections: [{ data: listing, error: null }, WRITTEN], ...orgAnswers() })
    expect(await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }], method: 'qr', signer, now: NOW })).toMatchObject({ ok: true })
    // finalize_open_payments_consent rebuilds the attempt from its top-level
    // replace_connection_id, extended_history_days and listing_only.
    expect(payload('bank_connections', 'update')[0]).toMatchObject({
      consent_attempt: expect.objectContaining({ replace_connection_id: EB_ROW, extended_history_days: 365, listing_only: false, selection: expect.objectContaining({ replace_connection_id: EB_ROW }) }),
    })
  })

  it('starts Svea\'s second consent on the bank\'s page with the entry point\'s return when the bank signs only there, and refuses without a return', async () => {
    const connect = fakeConnect({
      bank: vi.fn().mockResolvedValue({ ...BANK, bic: 'SVEASESS', name: 'Svea Bank', decoupled: false, redirect: true, affiliates: [] }),
      createConsent: vi.fn().mockResolvedValue({ consentId: 'consent-2', consentStatus: 'received', validUntil: '2027-04-10' }),
      startConsentSigning: vi.fn().mockResolvedValue(REDIRECT_STARTED('https://svea.example/sign', 'auth-s2')),
    })
    mocks.connect.mockReturnValue(connect)
    const listing = () => row({ status: 'pending_selection', bic: 'SVEASESS', accounts_data: stored, consent_attempt: { selection: { listing_only: true, extended_history_days: 365, replace_connection_id: null } } })
    const { supabase, payload } = stub({ bank_connections: [{ data: listing(), error: null }, WRITTEN], ...orgAnswers() })
    const result = await selectBankFeedAccounts({ ...ctx, supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }], method: 'qr', returnTo: 'connections', returnOrigin: ORIGIN, signer, now: NOW })
    expect(result).toMatchObject({ ok: true, data: { attempt: { authorisation_id: 'auth-s2', method: 'redirect', state: 'pending', challenge: expect.objectContaining({ redirectUrl: 'https://svea.example/sign' }) } } })
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ consentId: 'consent-2', method: 'redirect', returnUrl: `${ORIGIN}/settings/connections?bank_connect=${CONNECTION}`, returnState: CONNECTION }))
    // The second consent is created for the page it is signed on, as the first is.
    expect((connect.createConsent as ReturnType<typeof vi.fn>).mock.calls[0][1].party).toMatchObject({ bic: 'SVEASESS', redirectPreferred: true })
    expect(payload('bank_connections', 'update')[0]).toMatchObject({ consent_attempt: expect.objectContaining({ method: 'redirect', return_to: 'connections', listing_consent_id: 'consent-1' }) })

    const bare = stub({ bank_connections: [{ data: listing(), error: null }], ...orgAnswers() })
    expect(await selectBankFeedAccounts({ ...ctx, supabase: bare.supabase }, { connectionId: CONNECTION, accounts: [{ uid: 'ACC003', enabled: true, ledgerAccount: '1930' }], method: 'qr', signer, now: NOW })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'return_to' } })
    expect(connect.createConsent).toHaveBeenCalledTimes(1)
  })
})

describe('disconnectBankFeedConnection', () => {
  it('removes under the configuration a caller read before deciding, never a newer one', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    mocks.disconnect.mockResolvedValue({ connection_id: CONNECTION, session_id: 'consent-1', bank_name: 'Swedbank', released_cash_accounts: 0 })
    mocks.serviceRpc.mockImplementation(async (name: string) => name === 'claim_bank_session_revocation' ? { data: { claimed: true, token: 'claim-1' }, error: null } : { data: true, error: null })
    const { supabase } = stub({ bank_connections: [{ data: row({ status: 'active' }), error: null }], ...orgAnswers() })
    expect(await disconnectBankFeedConnection({ ...ctx, supabase }, CONNECTION, 'replacing-1', 'tok-before')).toEqual({ ok: true, data: { connection_id: CONNECTION } })
    expect(mocks.readConfig).not.toHaveBeenCalled()
    expect(mocks.disconnect).toHaveBeenCalledWith(supabase, 'co-1', 'user-1', CONNECTION, 'tok-before')
    expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.superseded', payload: expect.objectContaining({ connectionId: CONNECTION, supersededById: 'replacing-1' }) }))

    // Changed since: the database refuses the token, and nothing is ended at the bank.
    mocks.disconnect.mockRejectedValueOnce(Object.assign(new Error('BANK_CONFIGURATION_CHANGED'), { code: 'PT409' }))
    const changed = fakeConnect()
    mocks.connect.mockReturnValue(changed)
    const again = stub({ bank_connections: [{ data: row({ status: 'active' }), error: null }], ...orgAnswers() })
    expect(await disconnectBankFeedConnection({ ...ctx, supabase: again.supabase }, CONNECTION, 'replacing-1', 'tok-before')).toMatchObject({ ok: false, code: 'BANK_CONFIGURATION_CHANGED' })
    expect(changed.revokeConsent).not.toHaveBeenCalled()
  })

  it('releases the connection locally, then ends the consent under the openpayments claim', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, aggregator: 'open_payments' } })
    mocks.disconnect.mockResolvedValue({ connection_id: CONNECTION, session_id: 'consent-1', bank_name: 'Swedbank', released_cash_accounts: 1 })
    mocks.serviceRpc.mockImplementation(async (name: string) => name === 'claim_bank_session_revocation' ? { data: { claimed: true, token: 'claim-1' }, error: null } : { data: true, error: null })
    const { supabase, payload } = stub({ bank_connections: [{ data: row({ status: 'active' }), error: null }], ...orgAnswers() })
    expect(await disconnectBankFeedConnection({ ...ctx, supabase }, CONNECTION)).toEqual({ ok: true, data: { connection_id: CONNECTION } })
    expect(payload('bank_connections', 'update')).toEqual([])
    expect(mocks.disconnect).toHaveBeenCalledWith(supabase, 'co-1', 'user-1', CONNECTION, 'tok')
    expect(mocks.serviceRpc).toHaveBeenCalledWith('claim_bank_session_revocation', { p_provider: 'openpayments', p_session_id: 'consent-1' })
    expect(mocks.serviceRpc).toHaveBeenCalledWith('finish_bank_session_revocation', { p_provider: 'openpayments', p_session_id: 'consent-1', p_claim_token: 'claim-1', p_succeeded: true })
    expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'bank_connection.revoked' }))
  })

  it('keeps the local disconnect when the bank cannot be reached, and answers NOT_FOUND for a stranger\'s row', async () => {
    mocks.connect.mockReturnValue(fakeConnect({ revokeConsent: vi.fn().mockRejectedValue(new ProviderUnavailableError('down', { code: 'CONNECTOR_UNREACHABLE' })) }))
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, aggregator: 'open_payments' } })
    mocks.disconnect.mockResolvedValue({ connection_id: CONNECTION, session_id: 'consent-1', bank_name: 'Swedbank', released_cash_accounts: 0 })
    mocks.serviceRpc.mockImplementation(async (name: string) => name === 'claim_bank_session_revocation' ? { data: { claimed: true, token: 'claim-1' }, error: null } : { data: true, error: null })
    const { supabase, payload } = stub({ bank_connections: [{ data: row({ status: 'active' }), error: null }], ...orgAnswers() })
    expect(await disconnectBankFeedConnection({ ...ctx, supabase }, CONNECTION)).toMatchObject({ ok: true })
    expect(mocks.serviceRpc).toHaveBeenCalledWith('finish_bank_session_revocation', expect.objectContaining({ p_succeeded: false }))
    // Connect keeps counting a consent the bank did not end as the company's
    // bank connection (crm#1363): the removed row names it for the next attempt.
    expect(payload('bank_connections', 'update')).toEqual([{ consent_attempt: expect.objectContaining({ method: 'qr', unended_consent_id: 'consent-1' }) }])
    const none = stub({ bank_connections: [{ data: null, error: null }] })
    expect(await disconnectBankFeedConnection({ ...ctx, supabase: none.supabase }, CONNECTION)).toEqual({ ok: false, code: 'NOT_FOUND' })
  })

  describe('while Svea\'s second consent is being signed', () => {
    const signing = () => row({ bic: 'SVEASESS', session_id: 'consent-second', consent_attempt: { method: 'qr', state: 'pending', listing_consent_id: 'consent-listing' } })
    const disconnecting = async (refused: string[]) => {
      const connect = fakeConnect({
        revokeConsent: vi.fn(async (_companyId: string, input: { consentId: string }) => {
          if (refused.includes(input.consentId)) throw new ProviderUnavailableError('down', { code: 'CONNECTOR_UNREACHABLE' })
          return { revoked: true as const }
        }),
      })
      mocks.connect.mockReturnValue(connect)
      mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, aggregator: 'open_payments' } })
      mocks.disconnect.mockResolvedValue({ connection_id: CONNECTION, session_id: 'consent-second', bank_name: 'Svea Bank', released_cash_accounts: 0 })
      mocks.serviceRpc.mockImplementation(async (name: string) => name === 'claim_bank_session_revocation' ? { data: { claimed: true, token: 'claim-1' }, error: null } : { data: true, error: null })
      const { supabase, payload } = stub({ bank_connections: [{ data: signing(), error: null }, { data: null, error: null }], ...orgAnswers() })
      expect(await disconnectBankFeedConnection({ ...ctx, supabase }, CONNECTION)).toMatchObject({ ok: true })
      expect((connect.revokeConsent as ReturnType<typeof vi.fn>).mock.calls.map(([, input]) => (input as { consentId: string }).consentId).sort()).toEqual(['consent-listing', 'consent-second'])
      return payload('bank_connections', 'update')
    }

    it('ends the listing consent with the second one, and names neither on the removed row', async () => {
      expect(await disconnecting([])).toEqual([{ consent_attempt: { method: 'qr', state: 'pending' } }])
    })

    it('keeps named what the bank did not end, for the next attempt and the daily retry', async () => {
      expect(await disconnecting(['consent-second'])).toEqual([{ consent_attempt: { method: 'qr', state: 'pending', unended_consent_id: 'consent-second' } }])
      // The listing consent is on the row already: nothing to write.
      expect(await disconnecting(['consent-listing'])).toEqual([])
      expect(await disconnecting(['consent-listing', 'consent-second'])).toEqual([{ consent_attempt: { method: 'qr', state: 'pending', listing_consent_id: 'consent-listing', unended_consent_id: 'consent-second' } }])
    })
  })

  it.each([
    ['over at the bank', new ConsentOverError('expired', { status: 410 })],
    ['unknown to the bank', new BankFeedRefusedError('not found', { code: 'BANK_FEED_NOT_FOUND', status: 404 })],
  ])('names nothing on the removed row when the provider says the consent is already gone (%s) (#97)', async (_label, refusal) => {
    mocks.connect.mockReturnValue(fakeConnect({ revokeConsent: vi.fn().mockRejectedValue(refusal) }))
    mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, aggregator: 'open_payments' } })
    mocks.disconnect.mockResolvedValue({ connection_id: CONNECTION, session_id: 'consent-1', bank_name: 'Swedbank', released_cash_accounts: 0 })
    mocks.serviceRpc.mockImplementation(async (name: string) => name === 'claim_bank_session_revocation' ? { data: { claimed: true, token: 'claim-1' }, error: null } : { data: true, error: null })
    const { supabase, payload } = stub({ bank_connections: [{ data: row({ status: 'active' }), error: null }], ...orgAnswers() })
    expect(await disconnectBankFeedConnection({ ...ctx, supabase }, CONNECTION)).toMatchObject({ ok: true })
    // Nothing is live to end or to bill: the claim records it as ended, and no retry is left behind.
    expect(mocks.serviceRpc).toHaveBeenCalledWith('finish_bank_session_revocation', expect.objectContaining({ p_session_id: 'consent-1', p_succeeded: true }))
    expect(payload('bank_connections', 'update')).toEqual([])
  })
})

describe('prepareConsentEnds', () => {
  const log = ctx.log as never
  afterEach(() => { delete (mocks.service as { from?: unknown }).from })

  /** The person's connections, as the erasure finds them, and the erasure itself: its update of the rows and the numbers it deletes. */
  const erasing = (rows: Record<string, unknown>[]) => {
    const { supabase } = stub({ ...orgAnswers(), bank_connections: [connectionRows(rows)] })
    Object.assign(mocks.service, { from: (supabase as unknown as { from: unknown }).from })
    return () => {
      for (const r of rows) if (r.user_id === 'user-1') Object.assign(r, { status: 'revoked', session_id: null })
      mocks.storedPsu.mockResolvedValue(null)
      mocks.signerOnFile.mockResolvedValue(null)
    }
  }

  it('reads every consent the person gave, and the numbers, before the erasure; ends them when called after it', async () => {
    claims()
    const rows = [
      row({ id: 'a', company_id: 'co-a', status: 'active', session_id: 'consent-a', consent_attempt: { selection: { listing_only: false } } }),
      row({ id: 'b', company_id: 'co-b', session_id: 'consent-b', consent_attempt: { method: 'qr', listing_consent_id: 'consent-b0' } }),
      row({ id: 'colleague', user_id: 'user-2', status: 'active', session_id: 'consent-colleague' }),
      row({ id: 'other-aggregator', aggregator: 'enable_banking', status: 'active', session_id: 'session-eb', consent_attempt: null }),
    ]
    const erase = erasing(rows)
    let atFirstEnd: typeof rows | null = null
    const connect = fakeConnect({
      revokeConsent: vi.fn(async (_companyId: string, input: { consentId: string }) => {
        atFirstEnd ??= structuredClone(rows)
        if (input.consentId === 'consent-b') throw new ProviderUnavailableError('down', { code: 'CONNECTOR_UNREACHABLE' })
        return { revoked: true as const }
      }),
    })
    mocks.connect.mockReturnValue(connect)
    mocks.storedPsu.mockResolvedValue({ personalNumber: '199001012385', source: 'typed' })

    const end = await prepareConsentEnds('user-1', log)
    expect(connect.revokeConsent).not.toHaveBeenCalled()
    erase()
    await end!()

    // The numbers read before the erasure are what goes to the bank.
    expect(endsAsked(connect).map((asked) => [asked.companyId, asked.consentId]).sort()).toEqual([['co-a', 'consent-a'], ['co-b', 'consent-b'], ['co-b', 'consent-b0']])
    for (const asked of endsAsked(connect)) expect(asked.party).toMatchObject({ personalNumber: '199001012385' })
    // Every row names its consents before the first bank is asked, so a run cut short leaves them to the daily retry.
    expect(atFirstEnd!.slice(0, 2).map((r) => r.consent_attempt)).toEqual([
      { selection: { listing_only: false }, unended_consent_id: 'consent-a' },
      { method: 'qr', listing_consent_id: 'consent-b0', unended_consent_id: 'consent-b' },
    ])
    // Afterwards only the one the bank did not end is.
    expect(rows.slice(0, 2).map((r) => r.consent_attempt)).toEqual([{ selection: { listing_only: false } }, { method: 'qr', unended_consent_id: 'consent-b' }])
  })

  it('still ends a consent whose number could not be read before the erasure', async () => {
    claims()
    const connect = fakeConnect()
    mocks.connect.mockReturnValue(connect)
    mocks.storedPsu.mockRejectedValueOnce(new Error('db down'))
    const erase = erasing([row({ id: 'a', status: 'active', session_id: 'consent-a', consent_attempt: null })])
    const end = await prepareConsentEnds('user-1', log)
    erase()
    await end!()
    expect(endsAsked(connect)).toMatchObject([{ companyId: 'co-1', consentId: 'consent-a' }])
  })

  it('is null when the person holds no consent, and without a connector key, when nothing is read', async () => {
    mocks.connect.mockReturnValue(fakeConnect())
    const none = stub({ bank_connections: [{ data: [], error: null }] })
    Object.assign(mocks.service, { from: (none.supabase as unknown as { from: unknown }).from })
    expect(await prepareConsentEnds('user-1', log)).toBeNull()

    mocks.connect.mockReturnValue(null)
    const dark = stub({ bank_connections: [{ data: [row()], error: null }] })
    Object.assign(mocks.service, { from: (dark.supabase as unknown as { from: unknown }).from })
    expect(await prepareConsentEnds('user-1', log)).toBeNull()
    expect(dark.calls).toEqual([])
  })
})

describe('startBankFeedConsent at Nordea Corporate Netbank', () => {
  const NORDEA = { ...BANK, bic: 'NDEASESS', name: 'Nordea', decoupled: true, redirect: true, affiliates: [] }
  const answers = () => ({
    ...orgAnswers(),
    companies: [{ data: { entity_type: 'aktiebolag' }, error: null }],
    bank_connections: [
      { data: [], error: null },
      { data: row({ bic: 'NDEASESS', bank_name: 'Nordea', authorization_id: null }), error: null },
      { data: null, error: null },
    ],
  })

  it('sends the typed logon id in the party of the consent and its BankID start', async () => {
    const connect = fakeConnect({ bank: vi.fn().mockResolvedValue(NORDEA) })
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase } = stub(answers())
    const result = await startBankFeedConsent({ ...ctx, supabase }, { bic: 'NDEASESS', method: 'qr', signer: { ...signer, psuAuthoriserId: ' corp-user-1 ' }, now: NOW })
    expect(result.ok).toBe(true)
    expect(connect.startConsentSigning).toHaveBeenCalledWith('co-1', expect.objectContaining({ party: expect.objectContaining({ bic: 'NDEASESS', psuAuthoriserId: 'corp-user-1' }) }))
  })

  it('names the missing logon id in the bank\'s words when the bank refuses the start for it', async () => {
    const connect = fakeConnect({
      bank: vi.fn().mockResolvedValue(NORDEA),
      startConsentSigning: vi.fn().mockRejectedValue(new BankFeedRefusedError('refused', { code: 'CONNECTOR_AIS_REFUSED', status: 422, providerCode: 'PSU_AUTHORISER_ID_MISSING' })),
    })
    mocks.door.mockResolvedValue({ ok: true, connect })
    const { supabase } = stub(answers())
    const sentence = 'Nordea Corporate Netbank behöver ert inloggnings-ID. Fyll i det och försök igen.'
    expect(await startBankFeedConsent({ ...ctx, supabase }, { bic: 'NDEASESS', method: 'qr', signer, now: NOW })).toEqual({
      ok: false,
      code: 'BANK_PROVIDER_REFUSED',
      details: { provider_code: 'PSU_AUTHORISER_ID_MISSING', provider_text: sentence },
      messageSv: sentence,
    })
  })

  it('says any refusal the provider has a sentence for in its words, logs the bank\'s code, and keeps the generic refusal for a code it does not know', async () => {
    const refusing = (providerCode: string) => fakeConnect({
      bank: vi.fn().mockResolvedValue(NORDEA),
      startConsentSigning: vi.fn().mockRejectedValue(new BankFeedRefusedError('refused', { code: 'CONNECTOR_AIS_REFUSED', status: 422, providerCode })),
    })
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
    mocks.door.mockResolvedValue({ ok: true, connect: refusing('PSU_OPEN_BANKING_RIGHTS_MISSING') })
    const first = stub(answers())
    const known = await startBankFeedConsent({ ...ctx, supabase: first.supabase, log: log as never }, { bic: 'NDEASESS', method: 'qr', signer, now: NOW })
    expect(known).toMatchObject({
      ok: false,
      code: 'BANK_PROVIDER_REFUSED',
      messageSv: 'Behörighet saknas för Open Banking. Lägg till tredjepartstjänster (API/Open Banking) i internetbanken.',
    })
    expect(log.warn).toHaveBeenCalledWith('bank provider refused', expect.objectContaining({ code: 'CONNECTOR_AIS_REFUSED', provider_code: 'PSU_OPEN_BANKING_RIGHTS_MISSING', status: 422 }))

    mocks.door.mockResolvedValue({ ok: true, connect: refusing('SOMETHING_NEW') })
    const second = stub(answers())
    const unknown = await startBankFeedConsent({ ...ctx, supabase: second.supabase }, { bic: 'NDEASESS', method: 'qr', signer, now: NOW })
    expect(unknown).toMatchObject({ ok: false, code: 'BANK_PROVIDER_REFUSED', details: { provider_code: 'SOMETHING_NEW' } })
    expect(unknown).not.toHaveProperty('messageSv')
  })
})
