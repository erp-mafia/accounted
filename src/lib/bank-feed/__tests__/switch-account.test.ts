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
  disconnect: vi.fn(),
  service: { rpc: vi.fn() },
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mocks.service }))
vi.mock('@/lib/cash-accounts/service', () => ({ resolvePsd2LedgerAccount: (...a: unknown[]) => mocks.resolveLedger(...a) }))
vi.mock('@/lib/cash-accounts/configuration', () => ({
  readBankConfiguration: (...a: unknown[]) => mocks.readConfig(...a),
  saveBankAccountSelection: (...a: unknown[]) => mocks.saveSelection(...a),
  disconnectBankConnection: (...a: unknown[]) => mocks.disconnect(...a),
}))
vi.mock('../feed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../feed')>()),
  runOpenPaymentsSync: (...a: unknown[]) => mocks.runSync(...a),
}))
vi.mock('@/lib/events/bus', () => ({ eventBus: { emit: (...a: unknown[]) => mocks.emit(...a) } }))

import { CASH_ACCOUNT_BUSY_RETRY } from '@/lib/bookkeeping/cash-account-busy'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { sessionFailureResponse } from '@/lib/operations/session'
import { createTableMockSupabase } from '@/tests/helpers'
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

let calls: ReturnType<typeof createTableMockSupabase>['calls'] = []

function setup(options: { role?: string; status?: string; accounts?: unknown[]; cash?: unknown[]; nameWrites?: Array<{ data: unknown; error: unknown }>; row?: Record<string, unknown> } = {}) {
  const accounts = options.accounts ?? [MAIN, SAVINGS, NEVER_CHOSEN]
  const status = options.status ?? 'active'
  const row = {
    id: CONNECTION, company_id: 'co-1', user_id: 'user-1', status, aggregator: 'open_payments', provider: 'open_payments', bic: 'SWEDSESS', bank_name: 'Swedbank',
    session_id: 'consent-1', accounts_data: accounts, consent_attempt: null,
    initial_sync_completed_at: '2026-10-01T08:00:00Z', ...options.row,
  }
  mocks.readConfig.mockResolvedValue({ token: 'tok', connection: { id: CONNECTION, status, session_id: 'consent-1', bank_name: 'Swedbank', accounts_data: accounts, aggregator: 'open_payments' } })
  const cash = { data: options.cash ?? [cashRow(MAIN, '1930', { is_primary: true }), cashRow(SAVINGS, '1940')], error: null }
  const mock = createTableMockSupabase({
    company_members: [{ data: { role: options.role ?? 'owner' }, error: null }],
    bank_connections: { data: row, error: null },
    cash_accounts: [cash, cash, ...(options.nameWrites ?? [{ data: null, error: null }])],
  })
  calls = mock.calls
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

  // The account step's save takes over the bank's other connections, matched
  // on every account this one lists, also those that are off: a newer
  // connection that reads one of them would be ended by an unrelated switch.
  it('leaves every other connection alone, also one that reads an account that is off here', async () => {
    const outcome = await switchBankFeedAccount(
      setup({
        accounts: [MAIN, { ...SAVINGS, enabled: false }, PAYROLL],
        cash: [cashRow(MAIN, '1930', { is_primary: true }), cashRow(SAVINGS, '1940', { bank_connection_id: 'a-newer-connection' }), cashRow(PAYROLL, '1960')],
      }),
      { connectionId: CONNECTION, uid: 'ACC-PAYROLL', enabled: false },
    )
    expect(outcome.ok).toBe(true)
    expect(mocks.saveSelection).toHaveBeenCalledTimes(1)
    expect(mocks.service.rpc).not.toHaveBeenCalled()
    expect(calls.filter((c) => c.table.startsWith('rpc'))).toEqual([])
    expect(mocks.disconnect).not.toHaveBeenCalled()
  })

  // The save writes the bank's own name on every account of the connection.
  it('puts back the name the company gave an account, and writes no other row', async () => {
    const cash = [
      cashRow(MAIN, '1930', { is_primary: true, name: 'Företagskonto' }),
      cashRow(SAVINGS, '1940', { name: 'Skattesparkonto' }),
      cashRow(PAYROLL, '1960', { name: null }),
    ]
    const outcome = await switchBankFeedAccount(setup({ accounts: [MAIN, SAVINGS, PAYROLL], cash }), { connectionId: CONNECTION, uid: 'ACC-PAYROLL', enabled: false })
    expect(outcome.ok).toBe(true)
    const writes = calls.filter((c) => c.table === 'cash_accounts' && c.method === 'update')
    expect(writes.map((c) => JSON.parse(JSON.stringify(c.args[0])))).toEqual([{ name: 'Skattesparkonto' }])
    expect(calls).toContainEqual({ table: 'cash_accounts', method: 'eq', args: ['id', 'cash-ACC-SAVINGS'] })
    // Only while the row still has the bank's name: a rename made after the save is newer, and stays.
    expect(calls).toContainEqual({ table: 'cash_accounts', method: 'eq', args: ['name', 'Sparkonto'] })
    // And only while the row is this connection's: a renewal may have moved it to the next one.
    expect(calls).toContainEqual({ table: 'cash_accounts', method: 'eq', args: ['bank_connection_id', CONNECTION] })
    expect(outcome).not.toHaveProperty('warnings')
  })

  it('writes a name again while a booking holds the lock, and tells which one could not be put back on a switch that is saved', async () => {
    const delays = CASH_ACCOUNT_BUSY_RETRY.delaysMs
    CASH_ACCOUNT_BUSY_RETRY.delaysMs = [0]
    try {
      const cash = [cashRow(MAIN, '1930', { is_primary: true, name: 'Eget namn' }), cashRow(SAVINGS, '1940', { name: 'Skattekonto' })]
      const busy = { data: null, error: { message: 'CASH_ACCOUNT_OPERATION_BUSY' } }
      const written = { data: null, error: null }
      const input = { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false }

      const held = await switchBankFeedAccount(setup({ cash, nameWrites: [busy, written] }), input)
      expect(held.ok).toBe(true)
      expect(held).not.toHaveProperty('warnings')

      const lost = await switchBankFeedAccount(setup({ cash, nameWrites: [busy] }), input)
      expect(lost).toMatchObject({
        ok: true,
        data: { sync: null, sync_pending: false },
        warnings: [
          { code: 'BANK_ACCOUNT_NAME_RESET', message_sv: expect.stringMatching(/Eget namn.*Konton och saldo\.$/), message_en: expect.stringMatching(/Eget namn.*balances\.$/) },
          // The account just switched off is not listed there until it is on again.
          { code: 'BANK_ACCOUNT_NAME_RESET', message_sv: expect.stringMatching(/Skattekonto.*när kontot är på\.$/), message_en: expect.stringMatching(/Skattekonto.*once the account is on\.$/) },
        ],
      })
    } finally {
      CASH_ACCOUNT_BUSY_RETRY.delaysMs = delays
    }
  })

  // The run stops on an account switched off under it, and its retry gets a shorter history from the bank.
  it.each([
    ['is refused while the first import reads the bank', null, 10 * 60_000, false],
    ['goes through when the first import is owed and nothing reads', null, -60_000, true],
    ['goes through when the bank has asked a failed first import to wait for hours', null, 6 * 60 * 60_000, true],
    ['goes through during a later sync', '2026-10-01T08:00:00Z', 10 * 60_000, true],
  ])('%s', async (_name, completedAt, leaseMs, ok) => {
    const row = { initial_sync_completed_at: completedAt, sync_lease_until: new Date(Date.now() + leaseMs).toISOString() }
    const outcome = await switchBankFeedAccount(setup({ row }), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })
    expect(outcome.ok).toBe(ok)
    expect(mocks.saveSelection).toHaveBeenCalledTimes(ok ? 1 : 0)
    if (!ok) expect(outcome).toMatchObject({ code: 'BANK_CONFIGURATION_CHANGED', messageSv: expect.stringContaining('för första gången'), details: { reason: 'first_import_running' } })
  })

  it('answers from the save itself: nothing is read after it that could report a saved switch as failed', async () => {
    mocks.saveSelection.mockResolvedValue({ status: 'active', accounts: [MAIN, { ...SAVINGS, enabled: false }] })
    const outcome = await switchBankFeedAccount(setup(), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })
    expect(outcome).toMatchObject({ ok: true, data: { connection: { accounts: [{ uid: 'ACC-MAIN', enabled: true }, { uid: 'ACC-SAVINGS', enabled: false }] } } })
    expect(calls.filter((c) => c.table === 'bank_connections' && c.method === 'select')).toHaveLength(1)
  })

  it('writes no name when the switch was refused', async () => {
    mocks.saveSelection.mockRejectedValue(Object.assign(new Error('BANK_CONFIGURATION_CHANGED'), { code: 'PT409' }))
    await switchBankFeedAccount(
      setup({ cash: [cashRow(MAIN, '1930', { is_primary: true, name: 'Eget namn' }), cashRow(SAVINGS, '1940')] }),
      { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false },
    )
    expect(calls.filter((c) => c.method === 'update')).toEqual([])
  })

  it.each([
    ['a connection that changed', { status: 'expired' }, 'Ladda om sidan', 'Reload the page'],
    ['an account another connection reads', { cash: [cashRow(MAIN, '1930', { is_primary: true })] }, 'Förnya kopplingen', 'Renew the connection'],
    [
      'the last account that is on',
      { accounts: [{ ...MAIN, enabled: false }, SAVINGS], cash: [cashRow(MAIN, '1930'), cashRow(SAVINGS, '1940')] },
      'Koppla bort banken',
      'Disconnect the bank',
    ],
    ['a member', { role: 'member' }, 'ägare eller en administratör', 'owner or an administrator'],
  ])('tells a Swedish and an English reader what to do about %s', async (_name, options, sv, en) => {
    const outcome = await switchBankFeedAccount(setup(options), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })
    if (outcome.ok) throw new Error('expected a refusal')
    const body = await sessionFailureResponse(outcome, log, 'req-1').json()
    expect(getErrorMessage(body, { locale: 'sv' })).toContain(sv)
    expect(getErrorMessage(body, { locale: 'en' })).toContain(en)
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

  // The mocks answer whole rows whatever is asked for: a column left out of a read would turn its guard off unseen.
  it('reads the columns its guards go by', async () => {
    await switchBankFeedAccount(setup(), { connectionId: CONNECTION, uid: 'ACC-SAVINGS', enabled: false })
    const columnsOf = (table: string) => String(calls.find((c) => c.table === table && c.method === 'select')?.args[0]).split(', ')
    expect(columnsOf('bank_connections')).toEqual(expect.arrayContaining(['initial_sync_completed_at', 'sync_lease_until']))
    expect(columnsOf('cash_accounts')).toEqual(expect.arrayContaining(['bank_connection_id', 'external_uid', 'is_primary', 'name', 'enabled', 'balance_updated_at']))
  })
})
