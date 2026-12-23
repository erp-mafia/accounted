/**
 * One account of an active Open Payments connection on or off: the caller
 * names one account, the others are saved as they are now.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  readConfig: vi.fn(),
  saveSelection: vi.fn(),
  runSync: vi.fn(),
  resolveLedger: vi.fn(),
  emit: vi.fn(),
  service: { rpc: vi.fn() },
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mocks.service }))
vi.mock('@/lib/cash-accounts/service', () => ({ resolvePsd2LedgerAccount: (...a: unknown[]) => mocks.resolveLedger(...a) }))
vi.mock('@/lib/cash-accounts/configuration', () => ({
  readBankConfiguration: (...a: unknown[]) => mocks.readConfig(...a),
  saveBankAccountSelection: (...a: unknown[]) => mocks.saveSelection(...a),
  disconnectBankConnection: vi.fn(),
}))
vi.mock('../feed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../feed')>()),
  runOpenPaymentsSync: (...a: unknown[]) => mocks.runSync(...a),
}))
vi.mock('@/lib/events/bus', () => ({ eventBus: { emit: (...a: unknown[]) => mocks.emit(...a) } }))

import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import { switchBankFeedAccount } from '../service'

const CONNECTION = '4f6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

const MAIN = { uid: 'ACC-MAIN', currency: 'SEK', enabled: true, iban: 'SE0050000000000000000001', name: 'Företagskonto', ledger_account: '1930' }
const SAVINGS = { uid: 'ACC-SAVINGS', currency: 'SEK', enabled: true, iban: 'SE0050000000000000000002', name: 'Sparkonto', ledger_account: '1940' }
const PAYROLL = { uid: 'ACC-PAYROLL', currency: 'SEK', enabled: true, iban: 'SE0050000000000000000003', name: 'Lönekonto', ledger_account: '1960' }
const NEVER_CHOSEN ={ uid: 'ACC-PRIVATE', currency: 'SEK', enabled: false, iban: 'SE4550000000058398257466', name: 'Privatkonto' }

const cashRow = (account: { uid: string; iban: string }, ledger: string, overrides: Record<string, unknown> = {}) => ({
  id: `cash-${account.uid}`, iban: account.iban, currency: 'SEK', ledger_account: ledger, bank_connection_id: CONNECTION, external_uid: account.uid, is_primary: false, ...overrides,
})

function setup(options: { role?: string; status?: string; accounts?: unknown[]; cash?: unknown[] } = {}) {
  const accounts = options.accounts ?? [MAIN, SAVINGS, NEVER_CHOSEN]
  const status = options.status ?? 'active'
  const row = {
    id: CONNECTION, company_id: 'co-1', user_id: 'user-1', status, aggregator: 'open_payments', provider: 'open_payments', bic: 'SWEDSESS', bank_name: 'Swedbank',
    session_id: 'consent-1', accounts_data: accounts, consent_attempt: null,
  }
  mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status, session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: accounts, aggregator: 'open_payments' } })
  const cash = { data: options.cash ?? [cashRow(MAIN, '1930', { is_primary: true }), cashRow(SAVINGS, '1940')], error: null }
  const mock = createTableMockSupabase({
    company_members: [{ data: { role: options.role ?? 'owner' }, error: null }],
    bank_connections: [
      { data: row, error: null },
      // No other attempt of the bank at its account step, no other live row, then the row as saved.
      { data: [], error: null },
      { data: [], error: null },
      { data: row, error: null },
    ] as TableMockResult[],
    cash_accounts: [cash, cash],
  })
  return { supabase: mock.supabase as never, companyId: 'co-1', userId: 'user-1', log }
}

const savedSelection = () => mocks.saveSelection.mock.calls[0]?.[5]

beforeEach(() => {
  vi.clearAllMocks()
  mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: [] })
  mocks.service.rpc.mockResolvedValue({ data: { superseded: [] }, error: null })
})

describe('switchBankFeedAccount', () => {
  it('switches one account off and leaves the others as they are, without reading the bank', async () => {
    const outcome = await switchBankFeedAccount(setup(), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })
    expect(outcome).toMatchObject({ ok: true, data: { sync: null, sync_pending: false } })
    expect(savedSelection()).toEqual([
      { uid: 'ACC-MAIN', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: 'cash-ACC-MAIN' },
      // Its ledger account goes along, so its cash row keeps it and stays on the connection.
      { uid: 'ACC-SAVINGS', enabled: false, currency: 'SEK', ledger_account: '1940', reuse_cash_account_id: null },
      { uid: 'ACC-PRIVATE', enabled: false, currency: 'SEK', reuse_cash_account_id: null },
    ])
    expect(mocks.runSync).not.toHaveBeenCalled()
    expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({
      type: 'bank_connection.account_selection_changed',
      payload: expect.objectContaining({ connectionId: CONNECTION, enabledCount: 1, totalCount: 3 }),
    }))
  })

  it('switches it on again onto the ledger account and the cash row it had', async () => {
    const off = { ...SAVINGS, enabled: false }
    const outcome = await switchBankFeedAccount(
      setup({ accounts: [MAIN, off], cash: [cashRow(MAIN, '1930', { is_primary: true }), cashRow(SAVINGS, '1940', { enabled: false })] }),
      { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: true },
    )
    expect(outcome.ok).toBe(true)
    expect(savedSelection()).toEqual([
      { uid: 'ACC-MAIN', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: 'cash-ACC-MAIN' },
      { uid: 'ACC-SAVINGS', enabled: true, currency: 'SEK', ledger_account: '1940', reuse_cash_account_id: 'cash-ACC-SAVINGS' },
    ])
    expect(mocks.resolveLedger).not.toHaveBeenCalled()
  })

  it('keeps an account on the ledger account its cash row books on when the connection still names an older one', async () => {
    await switchBankFeedAccount(
      setup({ cash: [cashRow(MAIN, '1920', { is_primary: true }), cashRow(SAVINGS, '1940')] }),
      { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false },
    )
    expect(savedSelection()[0]).toMatchObject({ uid: 'ACC-MAIN', ledger_account: '1920' })
  })

  it('leaves the cash row of an account that is off where it books, and makes none for an account without one', async () => {
    await switchBankFeedAccount(
      setup({
        accounts: [MAIN, { ...SAVINGS, enabled: false }, PAYROLL, { ...NEVER_CHOSEN, ledger_account: '1950' }],
        cash: [cashRow(MAIN, '1930', { is_primary: true }), cashRow(SAVINGS, '1941', { enabled: false }), cashRow(PAYROLL, '1961')],
      }),
      { connectionId: CONNECTION, uid: 'ACC-PAYROLL', enabled: false },
    )
    expect(savedSelection()).toEqual([
      { uid: 'ACC-MAIN', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: 'cash-ACC-MAIN' },
      { uid: 'ACC-SAVINGS', enabled: false, currency: 'SEK', ledger_account: '1941', reuse_cash_account_id: null },
      { uid: 'ACC-PAYROLL', enabled: false, currency: 'SEK', ledger_account: '1961', reuse_cash_account_id: null },
      { uid: 'ACC-PRIVATE', enabled: false, currency: 'SEK', reuse_cash_account_id: null },
    ])
  })

  it.each([
    ['another account is switched off', true, 'ACC-PAYROLL', false],
    ['it is switched off itself', true, 'ACC-SAVINGS', false],
    ['it is switched on itself', false, 'ACC-SAVINGS', true],
  ])('does not take an account back from the connection that reads it now when %s', async (_name, savingsOn, uid, enabled) => {
    const outcome = await switchBankFeedAccount(
      setup({
        accounts: [MAIN, { ...SAVINGS, enabled: savingsOn }, PAYROLL],
        cash: [cashRow(MAIN, '1930', { is_primary: true }), cashRow(SAVINGS, '1940', { bank_connection_id: 'a-newer-connection' }), cashRow(PAYROLL, '1960')],
      }),
      { connectionId: CONNECTION, uid, enabled },
    )
    expect(outcome).toMatchObject({
      ok: false, code: 'BANK_CONFIGURATION_CHANGED', messageSv: expect.stringContaining('Förnya kopplingen'), details: { reason: 'not_on_connection' },
    })
    expect(mocks.saveSelection).not.toHaveBeenCalled()
  })

  it('counts an account without a flag as on, as the sync does', async () => {
    const { enabled: _enabled, ...unflagged } = MAIN
    await switchBankFeedAccount(setup({ accounts: [unflagged, SAVINGS] }), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })
    expect(savedSelection()[0]).toMatchObject({ uid: 'ACC-MAIN', enabled: true })
  })

  it('saves against the configuration it read, so a change made meanwhile is refused and not overwritten', async () => {
    mocks.saveSelection.mockRejectedValue(Object.assign(new Error('BANK_CONFIGURATION_CHANGED'), { code: 'PT409' }))
    const outcome = await switchBankFeedAccount(setup(), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })
    expect(outcome).toMatchObject({ ok: false, code: 'BANK_CONFIGURATION_CHANGED', messageSv: expect.stringContaining('Ladda om sidan') })
    expect(mocks.readConfig).toHaveBeenCalledTimes(1)
    expect(mocks.saveSelection.mock.calls[0]?.[4]).toBe('tok')
  })

  it.each([
    ['the primary account', {}, 'ACC-MAIN', { code: 'CASH_ACCOUNT_DISABLE_PRIMARY' }],
    [
      'the last account that is on',
      { accounts: [{ ...MAIN, enabled: false }, SAVINGS], cash: [cashRow(MAIN, '1930'), cashRow(SAVINGS, '1940')] },
      'ACC-SAVINGS',
      { code: 'VALIDATION_ERROR', details: { reason: 'last_account' }, messageSv: expect.stringContaining('Koppla bort banken') },
    ],
  ])('does not switch off %s', async (_name, options, uid, refusal) => {
    expect(await switchBankFeedAccount(setup(options), { connectionId: CONNECTION, uid, enabled: false })).toMatchObject({ ok: false, ...refusal })
    expect(mocks.saveSelection).not.toHaveBeenCalled()
  })

  it('is for an owner or admin: a member is refused before anything is read', async () => {
    for (const role of ['member', 'viewer']) {
      expect(await switchBankFeedAccount(setup({ role }), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    }
    expect(mocks.readConfig).not.toHaveBeenCalled()
    expect(mocks.saveSelection).not.toHaveBeenCalled()
    expect((await switchBankFeedAccount(setup({ role: 'admin' }), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })).ok).toBe(true)
  })

  it('refuses an account the connection does not have, a connection the company does not have and one that is not active', async () => {
    expect(await switchBankFeedAccount(setup(), { connectionId: CONNECTION, uid: 'ACC-OTHER', enabled: false })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'unknown_account' } })
    const missing = createTableMockSupabase({ company_members: [{ data: { role: 'owner' }, error: null }], bank_connections: [{ data: null, error: null }] })
    expect(await switchBankFeedAccount({ supabase: missing.supabase as never, companyId: 'co-1', userId: 'user-1', log }, { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    expect(await switchBankFeedAccount(setup({ status: 'expired' }), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })).toMatchObject({ ok: false, code: 'BANK_CONFIGURATION_CHANGED' })
    expect(mocks.saveSelection).not.toHaveBeenCalled()
  })
})
