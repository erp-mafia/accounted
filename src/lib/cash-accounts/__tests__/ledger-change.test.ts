import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const emit = vi.fn()
vi.mock('@/lib/events/bus', () => ({ eventBus: { emit: (...a: unknown[]) => emit(...a) } }))

const requireCompanyAdmin = vi.fn()
vi.mock('@/lib/operations/access', () => ({ requireCompanyAdmin: (...a: unknown[]) => requireCompanyAdmin(...a) }))

const prepareTwins = vi.fn()
const applyTwins = vi.fn()
vi.mock('@/lib/composition/ledger-move-twins', () => ({
  LEDGER_MOVE_TWINS: {
    module: 'transactions',
    prepare: (...a: unknown[]) => prepareTwins(...a),
    apply: (...a: unknown[]) => applyTwins(...a),
  },
}))

const ensureChartAccount = vi.fn()
vi.mock('@/lib/cash-accounts/invoice-payee', () => ({ ensureChartAccount: (...a: unknown[]) => ensureChartAccount(...a) }))

const ensureManualCashAccount = vi.fn()
vi.mock('@/lib/cash-accounts/service', () => ({ ensureManualCashAccount: (...a: unknown[]) => ensureManualCashAccount(...a) }))

// The booking guard's coverage rule, per settlement account: which rows' days the books hold there.
const coveredOn = vi.fn<(ledger: string) => string[]>(() => [])
vi.mock('@/lib/bookkeeping/feed-row-coverage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bookkeeping/feed-row-coverage')>()
  return {
    ...actual,
    coveredFeedRows: async (_s: unknown, _c: unknown, rows: Array<{ id: string }>, ledgerOf: (id: string) => string | undefined) => {
      const ledger = rows.length > 0 ? ledgerOf(rows[0].id) : undefined
      const ids = ledger ? coveredOn(ledger).filter((id) => rows.some((r) => r.id === id)) : []
      return ids.length > 0
        ? [{ settlement_account: ledger, covered_through: '2026-11-03', covered_by: 'manual_voucher', transaction_ids: ids }]
        : []
    },
  }
})

import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { changeBankAccountLedgers, changeCashAccountLedgers, changeProviderBalanceLedger } from '../ledger-change'
import { getErrorEntry } from '@/lib/errors/structured-errors'

const COMPANY = 'company-1'
const CONNECTION = 'conn-1'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger

function account(uid: string, overrides: Record<string, unknown> = {}) {
  return { uid, name: `Konto ${uid}`, iban: `SE000000000000000000${uid}`, currency: 'SEK', enabled: true, ...overrides }
}

function cashRow(id: string, uid: string | null, ledger: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    ledger_account: ledger,
    bank_connection_id: uid ? CONNECTION : null,
    external_uid: uid,
    iban: uid ? `SE000000000000000000${uid}` : null,
    currency: 'SEK',
    ...overrides,
  }
}

function setup(options: {
  accounts: unknown[]
  cash: unknown[]
  status?: string
  aggregator?: string
  booked?: number
  unbooked?: number
  readError?: { code: string; message: string }
  saveError?: { code: string; message: string; details?: string }
  /** cash_account_retirement_dependencies() per cash account id. */
  dependencies?: Record<string, string[]>
  dependenciesError?: { code: string; message: string }
}) {
  const mock = createTableMockSupabase({
    'rpc:read_bank_configuration': options.readError
      ? { error: options.readError }
      : {
          data: {
            token: 'token-1',
            connection: {
              id: CONNECTION,
              status: options.status ?? 'active',
              session_id: 'session-1',
              bank_name: 'Testbanken',
              accounts_data: options.accounts,
              aggregator: options.aggregator ?? 'open_payments',
            },
          },
        },
    cash_accounts: { data: options.cash },
    'rpc:cash_account_booked_rows': { data: options.booked ?? 0 },
    open_bank_rows: { count: options.unbooked ?? 0 },
    'rpc:save_bank_account_selection': options.saveError
      ? { error: options.saveError }
      : { data: { status: 'active', accounts: options.accounts } },
  })
  // Answered per row: the service asks one row at a time.
  mock.setTable('rpc:cash_account_retirement_dependencies', () => {
    if (options.dependenciesError) return { error: options.dependenciesError }
    const args = mock.findCalls('rpc:cash_account_retirement_dependencies', 'rpc').at(-1)?.[0] as { p_cash_account_id: string }
    return { data: options.dependencies?.[args.p_cash_account_id] ?? [] }
  })
  const ctx = { supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: 'user-1', log }
  const saved = () => mock.findCall('rpc:save_bank_account_selection', 'rpc')?.[0] as { p_selections: unknown[] } | undefined
  return { ...mock, ctx, saved }
}

beforeEach(() => {
  vi.clearAllMocks()
  coveredOn.mockImplementation(() => [])
  requireCompanyAdmin.mockResolvedValue(null)
  prepareTwins.mockResolvedValue({ setAside: [], overBookedBuckets: 0 })
  applyTwins.mockResolvedValue(0)
})

describe('changeBankAccountLedgers', () => {
  // crm#1395 / PH 211: the plusgiro account was mapped onto 1931 at the first
  // connect, and an Open Payments connection offered no way to change it.
  it('previews a move with the rows that follow and the verifikat that stay, writing nothing', async () => {
    const { ctx, saved } = setup({
      accounts: [account('1111'), account('2222')],
      cash: [cashRow('cash-a', '1111', '1930'), cashRow('cash-b', '2222', '1931')],
      booked: 3,
      unbooked: 41,
    })

    const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: '1920' }] }, { dryRun: true })

    expect(outcome).toEqual({
      ok: true,
      dryRun: true,
      preview: {
        connection_id: CONNECTION,
        moves: [{
          uid: '2222',
          name: 'Konto 2222',
          iban_last4: '2222',
          currency: 'SEK',
          cash_account_id: 'cash-b',
          from_ledger: '1931',
          to_ledger: '1920',
          booked_rows: 3,
          unbooked_rows: 41,
          swapped: false,
        }],
      },
    })
    expect(saved()).toBeUndefined()
    expect(emit).not.toHaveBeenCalled()
  })

  it('saves the whole selection: the asked account moves in place, every other account stays as it is', async () => {
    const { ctx, saved } = setup({
      accounts: [account('1111'), account('2222'), account('3333', { enabled: false, ledger_account: '1935' })],
      cash: [cashRow('cash-a', '1111', '1930'), cashRow('cash-b', '2222', '1931')],
    })

    const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: '1920' }] })

    expect(outcome.ok && !outcome.dryRun && outcome.data.moves.map((m) => [m.uid, m.from_ledger, m.to_ledger])).toEqual([['2222', '1931', '1920']])
    expect(saved()).toMatchObject({
      p_company_id: COMPANY,
      p_connection_id: CONNECTION,
      p_expected_token: 'token-1',
      p_selections: [
        // Unchanged, and kept on its own row.
        { uid: '1111', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: 'cash-a' },
        // Moves: no row to reuse, so the save re-ledgers its own row in place.
        { uid: '2222', enabled: true, currency: 'SEK', ledger_account: '1920', reuse_cash_account_id: null },
        // Not synced: stays off and keeps its soft claim.
        { uid: '3333', enabled: false, currency: 'SEK', ledger_account: '1935', reuse_cash_account_id: null },
      ],
    })
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: 'bank_connection.account_selection_changed',
      payload: expect.objectContaining({
        connectionId: CONNECTION, previousStatus: 'active', newStatus: 'active', enabledCount: 2, totalCount: 3,
        // The behandlingshistorik of the change: which account, from where, to where.
        ledgerChanges: [{ cashAccountId: 'cash-b', uid: '2222', from: '1931', to: '1920' }],
      }),
    }))
  })

  // crm#1701: statement files on a manual 1930 account, the bank's feed
  // connected onto 1935 and then moved to 1930, where the save merges them.
  describe('rows of one bank account that no import compared', () => {
    const plan = { setAside: [{ transaction_id: 'feed-1', twin_transaction_id: 'file-1' }], overBookedBuckets: 0 }

    it('plans the copies before the save against the statement account on the target, and sets them aside after', async () => {
      prepareTwins.mockResolvedValue(plan)
      applyTwins.mockResolvedValue(1)
      const { ctx, saved } = setup({
        accounts: [account('1111')],
        cash: [cashRow('cash-a', '1111', '1935'), cashRow('cash-file', null, '1930')],
      })
      prepareTwins.mockImplementation(async () => {
        // Planned while the accounts are still apart: nothing saved yet.
        expect(saved()).toBeUndefined()
        return plan
      })

      const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1930' }] })

      expect(outcome.ok).toBe(true)
      expect(prepareTwins).toHaveBeenCalledWith(ctx.supabase, COMPANY, 'cash-a', ['cash-file'])
      expect(applyTwins).toHaveBeenCalledWith(ctx.supabase, COMPANY, plan, { actor: { type: 'user', id: 'user-1' }, correlationId: CONNECTION })
      expect(saved()).toBeDefined()
    })

    it('names what moved the account for the person in the record of the copies', async () => {
      prepareTwins.mockResolvedValue(plan)
      applyTwins.mockResolvedValue(1)
      const { ctx } = setup({
        accounts: [account('1111')],
        cash: [cashRow('cash-a', '1111', '1935'), cashRow('cash-file', null, '1930')],
      })

      await runWithActor({ type: 'cron', label: 'bank.sync' }, () =>
        changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1930' }] }),
      )

      expect(applyTwins.mock.calls[0][3]).toEqual({
        actor: { type: 'cron', id: 'user-1', label: 'bank.sync' },
        correlationId: CONNECTION,
      })
    })

    it('never compares with an account that has a bank identity or is this connection’s own', async () => {
      const { ctx } = setup({
        accounts: [account('1111'), account('2222')],
        cash: [
          cashRow('cash-a', '1111', '1935'),
          // Another synced account of this connection on 1930, even without an
          // IBAN: it trades places, it is never merged.
          cashRow('cash-b', '2222', '1930', { iban: null }),
          // Another bank account with its own IBAN: never the same account.
          cashRow('cash-other', null, '1930', { iban: 'SE4550000000058398257466' }),
        ],
      })
      await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1930' }] })
      expect(prepareTwins).not.toHaveBeenCalled()
      expect(applyTwins).not.toHaveBeenCalled()
    })

    it('plans nothing on a dry run or when nothing moves', async () => {
      const { ctx } = setup({ accounts: [account('1111')], cash: [cashRow('cash-a', '1111', '1935'), cashRow('cash-file', null, '1930')] })
      await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1930' }] }, { dryRun: true })
      await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1935' }] })
      expect(prepareTwins).not.toHaveBeenCalled()
    })

    it('sets nothing aside when the save is refused', async () => {
      prepareTwins.mockResolvedValue(plan)
      const { ctx } = setup({
        accounts: [account('1111')],
        cash: [cashRow('cash-a', '1111', '1935'), cashRow('cash-file', null, '1930')],
        saveError: { code: '23505', message: 'BANK_SELECTION_LEDGER_CONFLICT' },
      })
      const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1930' }] })
      expect(outcome.ok).toBe(false)
      expect(applyTwins).not.toHaveBeenCalled()
    })

    it('never fails a move because the copies could not be planned or set aside', async () => {
      const cash = [cashRow('cash-a', '1111', '1935'), cashRow('cash-file', null, '1930')]
      prepareTwins.mockRejectedValueOnce(new Error('statement timeout'))
      const first = setup({ accounts: [account('1111')], cash })
      expect((await changeBankAccountLedgers(first.ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1930' }] })).ok).toBe(true)

      prepareTwins.mockResolvedValueOnce(plan)
      applyTwins.mockRejectedValueOnce(new Error('statement timeout'))
      const second = setup({ accounts: [account('1111')], cash })
      expect((await changeBankAccountLedgers(second.ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1930' }] })).ok).toBe(true)
      expect(log.error).toHaveBeenCalledWith('channel twins not set aside after a ledger move', expect.objectContaining({ connectionId: CONNECTION }))
    })
  })

  it('is provider-neutral: an Enable Banking connection changes the same way', async () => {
    const { ctx, saved } = setup({
      aggregator: 'enable_banking',
      accounts: [account('1111')],
      cash: [cashRow('cash-a', '1111', '1930')],
    })

    const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1940' }] })

    expect(outcome.ok).toBe(true)
    expect(saved()?.p_selections).toEqual([
      { uid: '1111', enabled: true, currency: 'SEK', ledger_account: '1940', reuse_cash_account_id: null },
    ])
  })

  it('trades places with a synced account of the same connection that sits on the wanted ledger account', async () => {
    const { ctx, saved } = setup({
      accounts: [account('1111'), account('2222')],
      cash: [cashRow('cash-a', '1111', '1930'), cashRow('cash-b', '2222', '1931')],
    })

    const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: '1930' }] })

    expect(outcome.ok && !outcome.dryRun && outcome.data.moves.map((m) => [m.uid, m.from_ledger, m.to_ledger, m.swapped])).toEqual([
      ['1111', '1930', '1931', true],
      ['2222', '1931', '1930', false],
    ])
    expect(saved()?.p_selections).toEqual([
      { uid: '1111', enabled: true, currency: 'SEK', ledger_account: '1931', reuse_cash_account_id: null },
      { uid: '2222', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: null },
    ])
  })

  it('lets an account that is not synced yield the wanted ledger account', async () => {
    const { ctx, saved } = setup({
      accounts: [account('1111'), account('2222', { enabled: false, ledger_account: '1940' })],
      cash: [cashRow('cash-a', '1111', '1930')],
    })

    await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1940' }] })

    expect(saved()?.p_selections).toEqual([
      { uid: '1111', enabled: true, currency: 'SEK', ledger_account: '1940', reuse_cash_account_id: null },
      { uid: '2222', enabled: false, currency: 'SEK', reuse_cash_account_id: null },
    ])
  })

  it('keeps the row of the same physical account already on the wanted ledger account', async () => {
    const { ctx, saved } = setup({
      accounts: [account('1111')],
      cash: [cashRow('cash-a', '1111', '1931'), cashRow('manual-1920', null, '1920', { iban: 'SE0000000000000000001111' })],
    })

    await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1920' }] })

    expect(saved()?.p_selections).toEqual([
      { uid: '1111', enabled: true, currency: 'SEK', ledger_account: '1920', reuse_cash_account_id: 'manual-1920' },
    ])
  })

  it('saves nothing when the account already books on that ledger account', async () => {
    const { ctx, saved } = setup({ accounts: [account('1111')], cash: [cashRow('cash-a', '1111', '1930')] })

    const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1930' }] })

    expect(outcome).toEqual({ ok: true, data: { connection_id: CONNECTION, moves: [] } })
    expect(saved()).toBeUndefined()
  })

  it.each(['pending_selection', 'expired', 'error'])('refuses a %s connection: nothing to change until it is chosen or renewed', async (status) => {
    const { ctx, saved } = setup({ status, accounts: [account('1111')], cash: [cashRow('cash-a', '1111', '1930')] })

    const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1940' }] })

    expect(outcome).toMatchObject({ ok: false, code: 'BANK_LEDGER_CHANGE_NOT_ACTIVE' })
    expect(saved()).toBeUndefined()
  })

  it('refuses an account that is not synced or not in the connection', async () => {
    const { ctx, saved } = setup({
      accounts: [account('1111'), account('2222', { enabled: false })],
      cash: [cashRow('cash-a', '1111', '1930')],
    })

    expect(await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: '1940' }] }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_synced', uid: '2222' } })
    expect(await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '9999', ledger_account: '1940' }] }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'unknown_account' } })
    expect(saved()).toBeUndefined()
  })

  it('refuses two accounts on one ledger account and a ledger account outside 19xx before reading anything', async () => {
    const { ctx, findCall } = setup({ accounts: [account('1111'), account('2222')], cash: [] })

    expect(await changeBankAccountLedgers(ctx, {
      connectionId: CONNECTION,
      accounts: [{ uid: '1111', ledger_account: '1940' }, { uid: '2222', ledger_account: '1940' }],
    })).toMatchObject({ ok: false, code: 'BANK_SELECTION_LEDGER_CONFLICT' })
    expect(await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '3001' }] }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'ledger_account' } })
    expect(findCall('rpc:read_bank_configuration', 'rpc')).toBeUndefined()
  })

  describe('a credit card the bank connection reads', () => {
    // Banks hand a credit card to the connection as one more account. A
    // company that keeps the card's debt on 2899 (the account Bokio gives a
    // card) books its rows there, as a company card.
    const cardAccounts = () => [account('1111'), account('2222', { name: 'Företagskort' })]
    const cardCash = (overrides: Record<string, unknown> = {}) => [
      cashRow('cash-a', '1111', '1930', { is_primary: true }),
      cashRow('cash-card', '2222', '1935', overrides),
    ]
    const toCard = { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: '2899' }] }

    it('previews the move onto the card ledger with its open rows, owner/admin only, and writes nothing', async () => {
      const { ctx, saved } = setup({ accounts: cardAccounts(), cash: cardCash(), unbooked: 32 })

      const outcome = await changeBankAccountLedgers(ctx, toCard, { dryRun: true })

      expect(outcome).toMatchObject({
        ok: true,
        dryRun: true,
        preview: { moves: [{ uid: '2222', cash_account_id: 'cash-card', from_ledger: '1935', to_ledger: '2899', unbooked_rows: 32, swapped: false }] },
      })
      expect(requireCompanyAdmin).toHaveBeenCalledWith(ctx, expect.stringContaining('företagskort'))
      expect(ensureChartAccount).not.toHaveBeenCalled()
      expect(saved()).toBeUndefined()
    })

    it('adds the card ledger to the chart, then moves the account onto it in place', async () => {
      const { ctx, saved } = setup({ accounts: cardAccounts(), cash: cardCash() })

      const outcome = await changeBankAccountLedgers(ctx, toCard)

      expect(outcome.ok && !outcome.dryRun && outcome.data.moves.map((m) => [m.uid, m.from_ledger, m.to_ledger])).toEqual([['2222', '1935', '2899']])
      expect(ensureChartAccount).toHaveBeenCalledWith(ctx.supabase, COMPANY, 'user-1', '2899', 'Företagskort')
      expect(saved()?.p_selections).toEqual([
        { uid: '1111', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: 'cash-a' },
        // No row of this account on 2899: the save re-ledgers its own row, which becomes the card.
        { uid: '2222', enabled: true, currency: 'SEK', ledger_account: '2899', reuse_cash_account_id: null },
      ])
    })

    it('moves a card back onto 19xx, which makes it a bank account again', async () => {
      const { ctx, saved } = setup({ accounts: cardAccounts(), cash: [cashRow('cash-a', '1111', '1930'), cashRow('cash-card', '2222', '2899', { kind: 'card' })] })

      const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: '1935' }] })

      expect(outcome.ok && !outcome.dryRun && outcome.data.moves.map((m) => [m.from_ledger, m.to_ledger])).toEqual([['2899', '1935']])
      expect(requireCompanyAdmin).toHaveBeenCalled()
      expect(ensureChartAccount).not.toHaveBeenCalled()
      expect(saved()?.p_selections).toContainEqual({ uid: '2222', enabled: true, currency: 'SEK', ledger_account: '1935', reuse_cash_account_id: null })
    })

    it('refuses a member, on the dry run too', async () => {
      requireCompanyAdmin.mockResolvedValue({ ok: false, code: 'FORBIDDEN', messageSv: 'Bara ägare' })
      const { ctx, saved } = setup({ accounts: cardAccounts(), cash: cardCash() })

      expect(await changeBankAccountLedgers(ctx, toCard, { dryRun: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(await changeBankAccountLedgers(ctx, toCard)).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(saved()).toBeUndefined()
    })

    it('leaves a move between bank accounts open to every member, as before', async () => {
      requireCompanyAdmin.mockResolvedValue({ ok: false, code: 'FORBIDDEN', messageSv: 'Bara ägare' })
      const { ctx, saved } = setup({ accounts: cardAccounts(), cash: cardCash() })

      expect(await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: '1936' }] }))
        .toMatchObject({ ok: true })
      expect(requireCompanyAdmin).not.toHaveBeenCalled()
      expect(saved()).toBeDefined()
    })

    it.each([
      ['the primary account', { is_primary: true }, 'card_primary'],
      ['where customers pay invoices', { invoice_payee: true }, 'card_invoice_payee'],
    ])('never makes %s a card', async (_what, overrides, reason) => {
      const { ctx, saved } = setup({ accounts: cardAccounts(), cash: cardCash(overrides) })

      const outcome = await changeBankAccountLedgers(ctx, toCard, { dryRun: true })

      expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason } })
      expect(outcome.ok ? null : outcome.messageSv).toMatch(/Inget sparades/)
      expect(saved()).toBeUndefined()
    })

    it.each([
      ['a card read from statement files', '2222', '2899', [cashRow('cash-a', '1111', '1930'), cashRow('cash-card', '2222', '1935'), cashRow('cash-amex', null, '2899', { kind: 'card' })], /kontoutdrag/],
      ['a bank account kept by hand', '2222', '1940', [cashRow('cash-a', '1111', '1930'), cashRow('cash-card', '2222', '2899', { kind: 'card' }), cashRow('cash-manual', null, '1940')], /bankkonto igen/],
    ])('never moves across the kinds onto a ledger account %s holds', async (_what, uid, ledger, cash, message) => {
      const { ctx, saved } = setup({ accounts: cardAccounts(), cash })

      const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid, ledger_account: ledger }] }, { dryRun: true })

      expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'card_ledger_taken', ledger_account: ledger } })
      expect(outcome.ok ? null : outcome.messageSv).toMatch(message)
      expect(ensureChartAccount).not.toHaveBeenCalled()
      expect(saved()).toBeUndefined()
    })

    it('never moves a card onto a liability account another card holds', async () => {
      const { ctx, saved } = setup({
        accounts: cardAccounts(),
        cash: [cashRow('cash-a', '1111', '1930'), cashRow('cash-card', '2222', '2899', { kind: 'card' }), cashRow('cash-amex', null, '2890', { kind: 'card' })],
      })

      const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: '2890' }] }, { dryRun: true })

      expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'card_ledger_taken', ledger_account: '2890' } })
      expect(saved()).toBeUndefined()
    })

    it('moves a card onto a free liability account', async () => {
      const { ctx, saved } = setup({
        accounts: cardAccounts(),
        cash: [cashRow('cash-a', '1111', '1930'), cashRow('cash-card', '2222', '2899', { kind: 'card' })],
      })

      const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: '2890' }] })

      expect(outcome.ok && !outcome.dryRun && outcome.data.moves.map((m) => [m.from_ledger, m.to_ledger])).toEqual([['2899', '2890']])
      expect(requireCompanyAdmin).toHaveBeenCalled()
      expect(saved()?.p_selections).toContainEqual({ uid: '2222', enabled: true, currency: 'SEK', ledger_account: '2890', reuse_cash_account_id: null })
    })

    it('never makes an account without an IBAN a card: a renewed connection could not find it', async () => {
      const { ctx, saved } = setup({
        accounts: [account('1111'), account('2222', { iban: null })],
        cash: [cashRow('cash-a', '1111', '1930'), cashRow('cash-card', '2222', '1935', { iban: null })],
      })

      const outcome = await changeBankAccountLedgers(ctx, toCard, { dryRun: true })

      expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'card_without_iban', ledger_account: '2899' } })
      expect(outcome.ok ? null : outcome.messageSv).toMatch(/IBAN/)
      expect(saved()).toBeUndefined()
    })

    it('refuses a swap that would make a sibling a card or a bank account nobody named', async () => {
      const { ctx, saved } = setup({
        accounts: cardAccounts(),
        cash: [cashRow('cash-a', '1111', '1930'), cashRow('cash-card', '2222', '2899', { kind: 'card' })],
      })

      // 1111 asks for the card's 2899: the card would trade places onto 1930.
      const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '2899' }] })

      expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'swap_changes_kind', ledger_account: '1930' } })
      expect(saved()).toBeUndefined()
    })

    it.each(['2893', '2440', '1686'])('refuses %s, neither a bank account nor a card ledger, with a sentence', async (ledger) => {
      const { ctx, findCall } = setup({ accounts: cardAccounts(), cash: cardCash() })

      const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '2222', ledger_account: ledger }] })

      expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_a_bank_account' } })
      expect(outcome.ok ? null : outcome.messageSv).toContain('2890')
      expect(findCall('rpc:read_bank_configuration', 'rpc')).toBeUndefined()
    })
  })

  it('answers 404 for a connection the company does not have', async () => {
    const { ctx } = setup({ accounts: [], cash: [], readError: { code: 'P0002', message: 'BANK_CONNECTION_NOT_FOUND' } })

    expect(await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1940' }] }))
      .toMatchObject({ ok: false, code: 'NOT_FOUND' })
  })

  it('passes the database refusal on, with the sentence naming the bank account that holds the ledger account', async () => {
    const detail = JSON.stringify({
      ledger_account: '1940',
      cash_account: { id: 'other', ledger_account: '1940', name: 'Sparkonto', iban_last4: '9876', currency: 'SEK', bank_name: 'Annanbanken', connection_live: true },
    })
    const { ctx } = setup({
      accounts: [account('1111')],
      cash: [cashRow('cash-a', '1111', '1930')],
      saveError: { code: '23505', message: 'CASH_ACCOUNT_LEDGER_CLAIMED', details: detail },
    })

    const outcome = await changeBankAccountLedgers(ctx, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1940' }] })

    expect(outcome).toMatchObject({ ok: false, code: 'CASH_ACCOUNT_LEDGER_CLAIMED' })
    expect(!outcome.ok && (outcome.error as Error).message).toContain('Sparkonto')
    expect(emit).not.toHaveBeenCalled()
  })

  // crm#1683: the account's own row is the invoice payee, and the move lands
  // on the statement account already on 1930, so the save carries the payee
  // details there (crm#1445). That part is owner/admin only: a member got
  // the database's generic "kontakta supporten" refusal at the save.
  describe('a move that carries the invoice payee details', () => {
    const PAYEE = ['invoice-configuration', 'invoice-default']
    const accounts = [account('1111')]
    const cash = [cashRow('cash-a', '1111', '1935'), cashRow('cash-file', null, '1930')]
    const ask = { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1930' }] }

    function asMember() {
      requireCompanyAdmin.mockImplementation(async (_ctx: unknown, messageSv: string) => ({
        ok: false, code: 'FORBIDDEN', messageSv, details: { required_roles: ['owner', 'admin'] },
      }))
    }

    it('tells a member on the preview that an owner or admin makes it, naming the account and ledger accounts', async () => {
      asMember()
      const { ctx, saved } = setup({ accounts, cash, dependencies: { 'cash-a': PAYEE } })

      const outcome = await changeBankAccountLedgers(ctx, ask, { dryRun: true })

      expect(outcome).toMatchObject({
        ok: false,
        code: 'BANK_LEDGER_CHANGE_PAYEE_ADMIN_ONLY',
        details: { required_roles: ['owner', 'admin'] },
      })
      expect(!outcome.ok && outcome.messageSv).toBe(
        'Bytet av bankkontot Konto 1111 (Testbanken ••1111) från 1935 till 1930 flyttar också betalningsuppgifterna för fakturor, '
          + 'och dem kan bara företagets ägare eller en administratör ändra. Inget sparades. Be en ägare eller administratör att göra bytet.',
      )
      expect(saved()).toBeUndefined()
    })

    it('refuses a member before anything is written', async () => {
      asMember()
      const { ctx, saved } = setup({ accounts, cash, dependencies: { 'cash-a': ['invoice-configuration', 'reconciliation'] } })

      const outcome = await changeBankAccountLedgers(ctx, ask)

      expect(outcome).toMatchObject({ ok: false, code: 'BANK_LEDGER_CHANGE_PAYEE_ADMIN_ONLY' })
      expect(saved()).toBeUndefined()
      expect(prepareTwins).not.toHaveBeenCalled()
      expect(emit).not.toHaveBeenCalled()
    })

    it('lets an owner or admin make it', async () => {
      const { ctx, saved } = setup({ accounts, cash, dependencies: { 'cash-a': PAYEE } })

      const outcome = await changeBankAccountLedgers(ctx, ask)

      expect(outcome.ok).toBe(true)
      expect(requireCompanyAdmin).toHaveBeenCalledTimes(1)
      expect(saved()).toBeDefined()
    })

    it('carries the payee to the row of the same physical account on the ledger too', async () => {
      asMember()
      const { ctx } = setup({
        accounts,
        cash: [cashRow('cash-a', '1111', '1935'), cashRow('old-1930', '1111', '1930', { bank_connection_id: 'conn-revoked' })],
        dependencies: { 'cash-a': ['invoice-default'] },
      })

      expect(await changeBankAccountLedgers(ctx, ask, { dryRun: true }))
        .toMatchObject({ ok: false, code: 'BANK_LEDGER_CHANGE_PAYEE_ADMIN_ONLY' })
    })

    it('reports a failed read of the payee ties instead of guessing, saving nothing', async () => {
      const { ctx, saved } = setup({ accounts, cash, dependenciesError: { code: '57014', message: 'canceling statement due to statement timeout' } })

      const outcome = await changeBankAccountLedgers(ctx, ask)

      expect(outcome).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
      expect(saved()).toBeUndefined()
    })

    // Not the role's question: the payee stays on its row, or the database
    // refuses the move for everyone with its own sentence.
    it.each([
      ['the account has no payee details', { accounts, cash, dependencies: { 'cash-a': ['reconciliation'] } }, ask],
      ['the row on the ledger has payee details of its own', {
        accounts, cash, dependencies: { 'cash-a': PAYEE, 'cash-file': ['invoice-configuration'] },
      }, ask],
      ['issued invoices name the account', { accounts, cash, dependencies: { 'cash-a': [...PAYEE, 'invoice-reference'] } }, ask],
      ['the new ledger account can never be printed as payee', {
        accounts, cash: [cashRow('cash-a', '1111', '1935'), cashRow('kassa', null, '1910')], dependencies: { 'cash-a': PAYEE },
      }, { connectionId: CONNECTION, accounts: [{ uid: '1111', ledger_account: '1910' }] }],
      ['the account trades places with another account of the connection', {
        accounts: [account('1111'), account('2222')],
        cash: [cashRow('cash-a', '1111', '1935'), cashRow('cash-b', '2222', '1930')],
        dependencies: { 'cash-a': PAYEE },
      }, ask],
      ['the row on the ledger is another bank account', {
        accounts, cash: [cashRow('cash-a', '1111', '1935'), cashRow('cash-other', null, '1930', { iban: 'SE4550000000058398257466' })],
        dependencies: { 'cash-a': PAYEE },
      }, ask],
      ['nothing is on the ledger account yet', {
        accounts, cash: [cashRow('cash-a', '1111', '1935')], dependencies: { 'cash-a': PAYEE },
      }, ask],
    ])('asks no role when %s', async (_case, options, request) => {
      asMember()
      const { ctx } = setup(options)

      const outcome = await changeBankAccountLedgers(ctx, request, { dryRun: true })

      expect(outcome.ok).toBe(true)
      expect(requireCompanyAdmin).not.toHaveBeenCalled()
    })

    it('is a registered 403', () => {
      expect(getErrorEntry('BANK_LEDGER_CHANGE_PAYEE_ADMIN_ONLY')).toMatchObject({ httpStatus: 403 })
    })
  })
})

describe('changeCashAccountLedgers', () => {
  // crm#1663: an agent names the accounts by cash_account_id (what
  // gnubok_list_cash_accounts answers), not by the connection's account uid.
  it('resolves the cash accounts to their connection and moves them like the dashboard does', async () => {
    const { ctx, saved, findCall } = setup({
      accounts: [account('1111'), account('2222')],
      cash: [cashRow('cash-a', '1111', '1947'), cashRow('cash-b', '2222', '1933')],
      aggregator: 'enable_banking',
      booked: 4,
      unbooked: 20,
    })
    const outcome = await changeCashAccountLedgers(ctx, { accounts: [{ cash_account_id: 'cash-a', ledger_account: '1945' }] }, { dryRun: true })
    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { connection_id: CONNECTION, moves: [{ cash_account_id: 'cash-a', from_ledger: '1947', to_ledger: '1945', booked_rows: 4, unbooked_rows: 20 }] },
    })
    expect(saved()).toBeUndefined()
    expect(findCall('rpc:read_bank_configuration', 'rpc')?.[0]).toMatchObject({ p_connection_id: CONNECTION })
    // The admin gate runs on a dry run too, so a stage is refused up front.
    expect(requireCompanyAdmin).toHaveBeenCalledTimes(1)
  })

  it('commits through the same save as the dashboard', async () => {
    const { ctx, saved } = setup({
      accounts: [account('1111'), account('2222')],
      cash: [cashRow('cash-a', '1111', '1947'), cashRow('cash-b', '2222', '1933')],
    })
    const outcome = await changeCashAccountLedgers(ctx, { accounts: [{ cash_account_id: 'cash-a', ledger_account: '1945' }] })
    expect(outcome.ok && !outcome.dryRun && outcome.data.moves.map((m) => m.to_ledger)).toEqual(['1945'])
    expect(saved()?.p_selections).toContainEqual(expect.objectContaining({ uid: '1111', ledger_account: '1945' }))
  })

  it('is owner/admin only', async () => {
    requireCompanyAdmin.mockResolvedValue({ ok: false, code: 'FORBIDDEN', details: { required_roles: ['owner', 'admin'] } })
    const { ctx, saved } = setup({ accounts: [account('1111')], cash: [cashRow('cash-a', '1111', '1947')] })
    await expect(
      changeCashAccountLedgers(ctx, { accounts: [{ cash_account_id: 'cash-a', ledger_account: '1945' }] }, { dryRun: true }),
    ).resolves.toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(saved()).toBeUndefined()
  })

  it('refuses an unknown account, one its connection does not sync, and accounts of two connections', async () => {
    const { ctx } = setup({
      accounts: [account('1111')],
      cash: [
        cashRow('cash-a', '1111', '1947'),
        cashRow('cash-unsynced', null, '1940', { bank_connection_id: CONNECTION }),
        cashRow('cash-other', '9999', '1932', { bank_connection_id: 'conn-2' }),
      ],
    })
    await expect(
      changeCashAccountLedgers(ctx, { accounts: [{ cash_account_id: 'nope', ledger_account: '1945' }] }),
    ).resolves.toMatchObject({ ok: false, code: 'CASH_ACCOUNT_NOT_FOUND' })
    await expect(
      changeCashAccountLedgers(ctx, { accounts: [{ cash_account_id: 'cash-unsynced', ledger_account: '1945' }] }),
    ).resolves.toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_bank_connected' } })
    await expect(
      changeCashAccountLedgers(ctx, {
        accounts: [
          { cash_account_id: 'cash-a', ledger_account: '1945' },
          { cash_account_id: 'cash-other', ledger_account: '1941' },
        ],
      }),
    ).resolves.toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'several_connections' } })
    await expect(
      changeCashAccountLedgers(ctx, {
        accounts: [
          { cash_account_id: 'cash-a', ledger_account: '1945' },
          { cash_account_id: 'cash-a', ledger_account: '1941' },
        ],
      }),
    ).resolves.toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'duplicate_account' } })
  })
})


describe('changeCashAccountLedgers on an account no bank connection holds', () => {
  const manual = (ledger = '1932') => cashRow('cash-manual', null, ledger, { name: 'PayPal EUR', currency: 'EUR' })
  const ask = (ledger: string) => ({ accounts: [{ cash_account_id: 'cash-manual', ledger_account: ledger }] })

  /**
   * The account's row, who holds the asked number, and what the UPDATE
   * answers. `company` is every cash account of the company, as the read of
   * which one is the Stripe balance sees them (default: the row alone).
   */
  function setupManual(options: { row?: unknown; company?: unknown[]; holder?: unknown; update?: { data?: unknown; error?: unknown }; booked?: number; unbooked?: number } = {}) {
    const mock = setup({ accounts: [], cash: [], booked: options.booked, unbooked: options.unbooked })
    mock.setTable('cash_accounts', (chain) => {
      if (mock.findCalls('cash_accounts', 'update').length > 0) return options.update ?? { data: [{ id: 'cash-manual' }] }
      if (mock.findCalls('cash_accounts', 'maybeSingle').length > 0) return { data: options.holder ?? null }
      const providerRead = chain.some((c) => c.method === 'select' && String(c.args[0]).includes('payment_provider'))
      if (providerRead) return { data: options.company ?? [options.row ?? manual()] }
      return { data: [options.row ?? manual()] }
    })
    return { ...mock, updates: () => mock.findCalls('cash_accounts', 'update').map(([values]) => values) }
  }

  it('previews the move with its counts and writes nothing', async () => {
    const { ctx, updates } = setupManual({ booked: 2, unbooked: 7 })
    await expect(changeCashAccountLedgers(ctx, ask('1945'), { dryRun: true })).resolves.toEqual({
      ok: true,
      dryRun: true,
      preview: {
        connection_id: null,
        moves: [{
          name: 'PayPal EUR', iban_last4: null, currency: 'EUR', cash_account_id: 'cash-manual',
          from_ledger: '1932', to_ledger: '1945', booked_rows: 2, unbooked_rows: 7, swapped: false,
        }],
      },
    })
    expect(updates()).toEqual([])
    expect(ensureChartAccount).not.toHaveBeenCalled()
    expect(requireCompanyAdmin).toHaveBeenCalledTimes(1)
  })

  it('re-ledgers the row in place, on the number it was read with and only while no connection holds it', async () => {
    const { ctx, updates, findCalls, saved } = setupManual()
    const outcome = await changeCashAccountLedgers(ctx, ask('1945'))
    expect(outcome).toMatchObject({ ok: true, data: { connection_id: null, moves: [{ from_ledger: '1932', to_ledger: '1945' }] } })
    expect(ensureChartAccount).toHaveBeenCalledWith(ctx.supabase, COMPANY, 'user-1', '1945', 'Bankkonto EUR')
    expect(updates()).toEqual([{ ledger_account: '1945' }])
    expect(findCalls('cash_accounts', 'eq')).toEqual(expect.arrayContaining([['company_id', COMPANY], ['id', 'cash-manual'], ['ledger_account', '1932']]))
    expect(findCalls('cash_accounts', 'is')).toEqual([['bank_connection_id', null]])
    expect(saved()).toBeUndefined()
  })

  it('refuses a number another row holds, also one taken since the read', async () => {
    const held = setupManual({ holder: { id: 'cash-other' } })
    await expect(changeCashAccountLedgers(held.ctx, ask('1945'), { dryRun: true }))
      .resolves.toMatchObject({ ok: false, code: 'CASH_ACCOUNT_LEDGER_TAKEN', messageSv: expect.stringMatching(/^1945 används redan/), details: { ledger_account: '1945' } })
    const raced = setupManual({ update: { error: { code: '23505', message: 'duplicate key' } } })
    await expect(changeCashAccountLedgers(raced.ctx, ask('1945'))).resolves.toMatchObject({ ok: false, code: 'CASH_ACCOUNT_LEDGER_TAKEN' })
  })

  it('refuses when the account was moved or connected since the read', async () => {
    const { ctx } = setupManual({ update: { data: [] } })
    await expect(changeCashAccountLedgers(ctx, ask('1945'))).resolves.toMatchObject({ ok: false, code: 'BANK_CONFIGURATION_CHANGED' })
  })

  it('moves only bank accounts, only to bank accounts', async () => {
    const till = setupManual()
    await expect(changeCashAccountLedgers(till.ctx, ask('1910')))
      .resolves.toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_a_bank_account' } })
    // A clearing account on 1686 that is not the Stripe balance (another
    // account is marked as it) never moves.
    const clearing = setupManual({
      row: manual('1686'),
      company: [manual('1686'), cashRow('cash-stripe', null, '1943', { payment_provider: 'stripe' })],
    })
    await expect(changeCashAccountLedgers(clearing.ctx, ask('1945')))
      .resolves.toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_a_bank_account' } })
    expect([...till.updates(), ...clearing.updates()]).toEqual([])
  })

  it('answers no moves for the number it already has', async () => {
    const { ctx, updates } = setupManual()
    await expect(changeCashAccountLedgers(ctx, ask('1932'))).resolves.toEqual({ ok: true, data: { connection_id: null, moves: [] } })
    expect(updates()).toEqual([])
  })

  it('is named alone', async () => {
    const { ctx } = setup({ accounts: [account('1111')], cash: [cashRow('cash-a', '1111', '1947'), manual()] })
    await expect(
      changeCashAccountLedgers(ctx, {
        accounts: [
          { cash_account_id: 'cash-a', ledger_account: '1945' },
          { cash_account_id: 'cash-manual', ledger_account: '1946' },
        ],
      }),
    ).resolves.toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'unconnected_account_alone', cash_account_id: 'cash-manual' } })
  })
})

// A company that has always kept Stripe on an account of its own (1943,
// where its earlier system put the opening balance) got the Stripe balance
// on 1686 when it connected Stripe, with no way to move it.
describe('the Stripe balance, a payment provider\'s balance', () => {
  const stripeRow = (ledger = '1686', overrides: Record<string, unknown> = {}) =>
    cashRow('cash-stripe', null, ledger, { name: 'Stripe-saldo', ...overrides })
  const ask = (ledger: string) => ({ accounts: [{ cash_account_id: 'cash-stripe', ledger_account: ledger }] })

  function setupStripe(options: { row?: unknown; company?: unknown[]; holder?: unknown; booked?: number; unbooked?: number; stripeConnected?: boolean } = {}) {
    const row = options.row ?? stripeRow()
    const mock = setup({ accounts: [], cash: [], booked: options.booked, unbooked: options.unbooked })
    // The company has the Stripe feed: an unmarked account on 1686 is its balance.
    mock.setTable('stripe_connections', { data: options.stripeConnected === false ? [] : [{ id: 'stripe-conn' }] })
    mock.setTable('cash_accounts', (chain) => {
      if (chain.some((c) => c.method === 'update')) return { data: [{ id: 'cash-stripe' }] }
      if (chain.some((c) => c.method === 'maybeSingle')) return { data: options.holder ?? null }
      if (chain.some((c) => c.method === 'select' && String(c.args[0]).includes('payment_provider'))) return { data: options.company ?? [row] }
      return { data: [row] }
    })
    return { ...mock, updates: () => mock.findCalls('cash_accounts', 'update').map(([values]) => values) }
  }

  it('moves the balance off 1686 onto the company\'s own account, marked so the feed follows it', async () => {
    const { ctx, updates } = setupStripe({ booked: 1, unbooked: 0 })
    await expect(changeCashAccountLedgers(ctx, ask('1943'), { dryRun: true })).resolves.toMatchObject({
      ok: true,
      dryRun: true,
      preview: { moves: [{ cash_account_id: 'cash-stripe', from_ledger: '1686', to_ledger: '1943', booked_rows: 1, unbooked_rows: 0 }] },
    })
    expect(updates()).toEqual([])

    await expect(changeCashAccountLedgers(ctx, ask('1943'))).resolves.toMatchObject({
      ok: true,
      data: { connection_id: null, moves: [{ from_ledger: '1686', to_ledger: '1943' }] },
    })
    // The chart has 1943 already in the real case; a number it lacks gets the account's own name.
    expect(ensureChartAccount).toHaveBeenCalledWith(ctx.supabase, COMPANY, 'user-1', '1943', 'Stripe-saldo')
    expect(updates()).toEqual([{ ledger_account: '1943', payment_provider: 'stripe' }])
  })

  it('moves a balance that was moved before, back to 1686 too', async () => {
    const { ctx, updates } = setupStripe({ row: stripeRow('1943', { payment_provider: 'stripe' }) })
    await expect(changeCashAccountLedgers(ctx, ask('1686'))).resolves.toMatchObject({
      ok: true,
      data: { moves: [{ from_ledger: '1943', to_ledger: '1686' }] },
    })
    expect(updates()).toEqual([{ ledger_account: '1686', payment_provider: 'stripe' }])
  })

  it('books the balance on 1686 or a bank account, nothing else', async () => {
    for (const ledger of ['1910', '1580', '1689', '2890']) {
      const { ctx, updates } = setupStripe()
      await expect(changeCashAccountLedgers(ctx, ask(ledger))).resolves.toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: 'Stripe-saldot kan bokföras på 1686 eller på ett bankkonto i 1920-1999.',
        details: { reason: 'not_a_provider_balance_account' },
      })
      expect(updates()).toEqual([])
    }
  })

  it('refuses a number another account holds, and merges nothing', async () => {
    const { ctx, updates } = setupStripe({ holder: { id: 'cash-bank' } })
    await expect(changeCashAccountLedgers(ctx, ask('1930'))).resolves.toMatchObject({ ok: false, code: 'CASH_ACCOUNT_LEDGER_TAKEN' })
    expect(updates()).toEqual([])
  })

  it('takes an unmarked account on 1686 for the Stripe balance only where the company has the Stripe feed', async () => {
    const { ctx, updates } = setupStripe({ stripeConnected: false })
    await expect(changeCashAccountLedgers(ctx, ask('1943')))
      .resolves.toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { reason: 'not_a_bank_account' } })
    expect(updates()).toEqual([])
  })

  it('refuses a move that would let rows the books already hold on the old number be booked again', async () => {
    // tx-1 sits on a day a hand-entered samlingsverifikat on 1686 holds; on
    // 1943 nothing holds it, so moved it could be booked a second time. tx-2
    // is held on both (the migrated ledger counts on every number).
    const { ctx, updates, setTable } = setupStripe()
    setTable('open_bank_rows', (chain: Array<{ method: string }>) =>
      chain.some((c) => c.method === 'range')
        ? { data: [
            { id: 'tx-1', date: '2026-11-02', import_source: 'stripe' },
            { id: 'tx-2', date: '2026-11-03', import_source: 'stripe' },
          ] }
        : { count: 2 })
    coveredOn.mockImplementation((ledger) => (ledger === '1686' ? ['tx-1', 'tx-2'] : ['tx-2']))

    for (const dryRun of [true, false]) {
      await expect(changeCashAccountLedgers(ctx, ask('1943'), { dryRun })).resolves.toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: expect.stringMatching(/^1 obokförda Stripe-rader ligger på dagar som bokföringen redan har på 1686/),
        details: { reason: 'rows_held_on_old_account', transaction_ids: ['tx-1'] },
      })
    }
    expect(updates()).toEqual([])
    expect(ensureChartAccount).not.toHaveBeenCalled()
  })

  it('refuses the same for a Stripe balance in another currency, which moves as a bank account', async () => {
    // The USD balance is not the company's own-currency balance, so it moves
    // through the bank-account rule; its feed rows are held the same way.
    const usd = stripeRow('1935', { currency: 'USD', payment_provider: 'stripe', name: 'Stripe-saldo USD' })
    const { ctx, updates, setTable } = setupStripe({ row: usd, company: [usd] })
    setTable('open_bank_rows', (chain: Array<{ method: string }>) =>
      chain.some((c) => c.method === 'range')
        ? { data: [
            { id: 'tx-1', date: '2026-11-02', import_source: 'stripe' },
            { id: 'tx-2', date: '2026-11-03', import_source: 'stripe' },
          ] }
        : { count: 2 })
    coveredOn.mockImplementation((ledger) => (ledger === '1935' ? ['tx-1', 'tx-2'] : ['tx-2']))

    for (const dryRun of [true, false]) {
      await expect(changeCashAccountLedgers(ctx, ask('1937'), { dryRun })).resolves.toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { reason: 'rows_held_on_old_account', transaction_ids: ['tx-1'] },
      })
    }
    expect(updates()).toEqual([])
    expect(ensureChartAccount).not.toHaveBeenCalled()
  })

  it('moves an account without feed rows as before, after looking for them', async () => {
    const usd = stripeRow('1935', { currency: 'USD', payment_provider: 'stripe', name: 'Stripe-saldo USD' })
    const { ctx, updates } = setupStripe({ row: usd, company: [usd] })
    await expect(changeCashAccountLedgers(ctx, ask('1937'))).resolves.toMatchObject({
      ok: true,
      data: { connection_id: null, moves: [{ from_ledger: '1935', to_ledger: '1937' }] },
    })
    expect(updates()).toEqual([{ ledger_account: '1937' }])
  })

  it('says another account became the balance when the one-per-company index refuses the mark', async () => {
    const { ctx, setTable } = setupStripe()
    setTable('cash_accounts', (chain: Array<{ method: string; args: unknown[] }>) => {
      if (chain.some((c) => c.method === 'update')) {
        return { error: { code: '23505', message: 'duplicate key value violates unique constraint "cash_accounts_one_balance_per_provider"' } }
      }
      if (chain.some((c) => c.method === 'maybeSingle')) return { data: null }
      return { data: [stripeRow()] }
    })
    await expect(changeCashAccountLedgers(ctx, ask('1943'))).resolves.toEqual({ ok: false, code: 'BANK_CONFIGURATION_CHANGED' })
  })
})

describe('changeProviderBalanceLedger', () => {
  const created = cashRow('cash-new', null, '1686', { name: 'Stripe-saldo' })

  /** A company whose Stripe feed has created no account yet, until ensureManualCashAccount does. */
  function setupUnborn(options: { holder?: unknown } = {}) {
    let exists = false
    ensureManualCashAccount.mockImplementation(async () => {
      exists = true
      return 'cash-new'
    })
    const mock = setup({ accounts: [], cash: [] })
    mock.setTable('stripe_connections', { data: [{ id: 'stripe-conn' }] })
    mock.setTable('cash_accounts', (chain) => {
      if (chain.some((c) => c.method === 'update')) return { data: [{ id: 'cash-new' }] }
      if (chain.some((c) => c.method === 'maybeSingle')) return { data: options.holder ?? null }
      return { data: exists ? [created] : [] }
    })
    return { ...mock, updates: () => mock.findCalls('cash_accounts', 'update').map(([values]) => values) }
  }

  it('answers the choice before the feed has created the account as a move from 1686 with nothing on it', async () => {
    const { ctx, updates } = setupUnborn()
    await expect(changeProviderBalanceLedger(ctx, 'stripe', '1943', { dryRun: true })).resolves.toEqual({
      ok: true,
      dryRun: true,
      preview: {
        connection_id: null,
        moves: [{
          name: 'Stripe-saldo', iban_last4: null, currency: 'SEK', cash_account_id: null,
          from_ledger: '1686', to_ledger: '1943', booked_rows: 0, unbooked_rows: 0, swapped: false,
        }],
      },
    })
    expect(ensureManualCashAccount).not.toHaveBeenCalled()
    expect(updates()).toEqual([])
  })

  it('creates the account where the feed would and moves it, so the first sync already reads the chosen one', async () => {
    const { ctx, updates } = setupUnborn()
    await expect(changeProviderBalanceLedger(ctx, 'stripe', '1943')).resolves.toMatchObject({
      ok: true,
      data: { moves: [{ cash_account_id: 'cash-new', from_ledger: '1686', to_ledger: '1943' }] },
    })
    expect(ensureManualCashAccount).toHaveBeenCalledWith(ctx.supabase, COMPANY, '1686', 'SEK', 'Stripe-saldo', {}, expect.any(Function))
    expect(updates()).toEqual([{ ledger_account: '1943', payment_provider: 'stripe' }])
  })

  it('moves no account found on 1686 that is a Stripe account\'s balance when none is connected', async () => {
    // Every balance names its account, none is active: the one on 1686 is that account's, not "the" balance.
    ensureManualCashAccount.mockImplementationOnce(async (...args: unknown[]) => {
      await (args[6] as (found: string) => Promise<void>)('cash-a')
      return 'cash-a'
    })
    const mock = setup({ accounts: [], cash: [] })
    mock.setTable('stripe_connections', { data: [] })
    mock.setTable('cash_accounts', (chain) => {
      if (chain.some((c) => c.method === 'update')) return { data: [{ id: 'cash-a' }] }
      if (chain.some((c) => c.method === 'maybeSingle')) {
        const byId = chain.some((c) => c.method === 'eq' && c.args[0] === 'id')
        return { data: byId ? { payment_provider_account: 'acct_a' } : null }
      }
      return { data: [] }
    })
    await expect(changeProviderBalanceLedger(mock.ctx, 'stripe', '1943')).resolves.toMatchObject({
      ok: false,
      code: 'CASH_ACCOUNT_LEDGER_TAKEN',
    })
    expect(mock.findCalls('cash_accounts', 'update')).toEqual([])
  })

  it('creates nothing for a number it may not book on, or one another account holds', async () => {
    const refused = setupUnborn()
    await expect(changeProviderBalanceLedger(refused.ctx, 'stripe', '1910')).resolves.toMatchObject({
      ok: false,
      details: { reason: 'not_a_provider_balance_account' },
    })
    const held = setupUnborn({ holder: { id: 'cash-bank' } })
    await expect(changeProviderBalanceLedger(held.ctx, 'stripe', '1930')).resolves.toMatchObject({ ok: false, code: 'CASH_ACCOUNT_LEDGER_TAKEN' })
    expect(ensureManualCashAccount).not.toHaveBeenCalled()
  })

  it('needs nothing created to stay on 1686', async () => {
    const { ctx, updates } = setupUnborn()
    await expect(changeProviderBalanceLedger(ctx, 'stripe', '1686')).resolves.toEqual({ ok: true, data: { connection_id: null, moves: [] } })
    expect(ensureManualCashAccount).not.toHaveBeenCalled()
    expect(updates()).toEqual([])
  })

  it('makes the first Stripe account\'s balance on 1686 when 1686 is confirmed, so no further balance moves onto it first', async () => {
    const { ctx, updates } = setupUnborn()
    await expect(changeProviderBalanceLedger(ctx, 'stripe', '1686', { owner: { account: 'acct_a', label: 'Butik A' } }))
      .resolves.toEqual({ ok: true, data: { connection_id: null, moves: [] } })
    expect(ensureManualCashAccount).toHaveBeenCalledWith(ctx.supabase, COMPANY, '1686', 'SEK', 'Stripe-saldo', {
      payment_provider: 'stripe',
      payment_provider_account: 'acct_a',
    }, expect.any(Function))
    expect(updates()).toEqual([])
  })

  it('moves an account the feed has created through the account\'s own door', async () => {
    const mock = setup({ accounts: [], cash: [] })
    mock.setTable('stripe_connections', { data: [{ id: 'stripe-conn' }] })
    mock.setTable('cash_accounts', (chain) => {
      if (chain.some((c) => c.method === 'update')) return { data: [{ id: 'cash-new' }] }
      if (chain.some((c) => c.method === 'maybeSingle')) return { data: null }
      return { data: [created] }
    })
    await expect(changeProviderBalanceLedger({ ...mock.ctx }, 'stripe', '1943')).resolves.toMatchObject({
      ok: true,
      data: { moves: [{ cash_account_id: 'cash-new', to_ledger: '1943' }] },
    })
    expect(ensureManualCashAccount).not.toHaveBeenCalled()
  })

  it('is owner/admin only, on a dry run too', async () => {
    requireCompanyAdmin.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN', messageSv: 'Bara ägare' })
    const { ctx, updates } = setupUnborn()
    await expect(changeProviderBalanceLedger(ctx, 'stripe', '1943', { dryRun: true })).resolves.toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(updates()).toEqual([])
  })

  describe('of a further Stripe account', () => {
    const OWNER = { account: 'acct_b', label: 'Butik B' }
    const first = cashRow('cash-a', null, '1686', { name: 'Stripe-saldo', payment_provider: 'stripe', payment_provider_account: 'acct_a' })
    const further = cashRow('cash-b', null, '1931', {
      name: 'Stripe-saldo Butik B', payment_provider: 'stripe', payment_provider_account: 'acct_b',
    })

    /** The company's first Stripe account has its balance on 1686; the further one has none yet. */
    function setupFurther(options: { chart?: unknown[] } = {}) {
      let exists = false
      const mock = setup({ accounts: [], cash: [] })
      mock.setTable('stripe_connections', { data: [{ id: 'stripe-conn' }] })
      mock.setTable('chart_of_accounts', { data: options.chart ?? [] })
      mock.setTable('cash_accounts', (chain) => {
        if (chain.some((c) => c.method === 'insert')) {
          exists = true
          return { data: { id: 'cash-b' } }
        }
        if (chain.some((c) => c.method === 'update')) return { data: [{ id: 'cash-b' }] }
        if (chain.some((c) => c.method === 'maybeSingle')) return { data: null }
        return { data: exists ? [first, further] : [first] }
      })
      return {
        ...mock,
        updates: () => mock.findCalls('cash_accounts', 'update').map(([values]) => values),
        inserts: () => mock.findCalls('cash_accounts', 'insert').map(([values]) => values),
      }
    }

    it('previews a move from the free bank account the balance would be made on, never from 1686', async () => {
      const { ctx, inserts } = setupFurther()
      await expect(changeProviderBalanceLedger(ctx, 'stripe', '1940', { dryRun: true, owner: OWNER })).resolves.toMatchObject({
        ok: true,
        dryRun: true,
        preview: { moves: [{ name: 'Stripe-saldo Butik B', cash_account_id: null, from_ledger: '1931', to_ledger: '1940' }] },
      })
      expect(inserts()).toEqual([])
    })

    it('makes the balance marked with its account, then moves it', async () => {
      const { ctx, inserts, updates } = setupFurther()
      await expect(changeProviderBalanceLedger(ctx, 'stripe', '1940', { owner: OWNER })).resolves.toMatchObject({
        ok: true,
        data: { moves: [{ cash_account_id: 'cash-b', from_ledger: '1931', to_ledger: '1940' }] },
      })
      expect(inserts()).toEqual([expect.objectContaining({
        ledger_account: '1931', payment_provider: 'stripe', payment_provider_account: 'acct_b', name: 'Stripe-saldo Butik B',
      })])
      expect(updates()).toEqual([{ ledger_account: '1940', payment_provider: 'stripe' }])
      expect(ensureManualCashAccount).not.toHaveBeenCalled()
    })

    it('makes the balance on the planned number when it is confirmed, so no other balance takes it first', async () => {
      const { ctx, inserts, updates } = setupFurther()
      await expect(changeProviderBalanceLedger(ctx, 'stripe', '1931', { owner: OWNER })).resolves.toEqual({
        ok: true,
        data: { connection_id: null, moves: [] },
      })
      expect(inserts()).toEqual([expect.objectContaining({
        ledger_account: '1931', payment_provider: 'stripe', payment_provider_account: 'acct_b',
      })])
      expect(updates()).toEqual([])
    })

    it('says so when every free-use bank account is taken', async () => {
      const chart = Array.from({ length: 29 }, (_, i) => ({ account_number: String(1931 + i), account_name: 'Bank' }))
      const { ctx, inserts } = setupFurther({ chart })
      await expect(changeProviderBalanceLedger(ctx, 'stripe', '1686', { owner: OWNER })).resolves.toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { reason: 'no_free_provider_balance_account' },
      })
      expect(inserts()).toEqual([])
    })

    it('keeps a further account\'s balance off 1686, also while the first account has no balance yet', async () => {
      // 1686 is free, but it is the first account's: a further balance read from it would start from another account's money.
      const refused = { ok: false, code: 'VALIDATION_ERROR', details: { reason: 'provider_balance_default_ledger_taken' } }
      const bothActive = {
        data: [
          { id: 'conn-a', stripe_account_id: 'acct_a', status: 'active' },
          { id: 'conn-b', stripe_account_id: 'acct_b', status: 'active' },
        ],
      }
      const withBalance = (cash: unknown[]) => {
        const mock = setup({ accounts: [], cash: [] })
        mock.setTable('stripe_connections', bothActive)
        mock.setTable('chart_of_accounts', { data: [] })
        mock.setTable('cash_accounts', (chain) => (chain.some((c) => c.method === 'maybeSingle') ? { data: null } : { data: cash }))
        return mock
      }

      // Its balance exists on a free bank account.
      const made = withBalance([further])
      await expect(changeProviderBalanceLedger(made.ctx, 'stripe', '1686', { owner: OWNER })).resolves.toMatchObject(refused)
      expect(made.findCalls('cash_accounts', 'update')).toEqual([])

      // Not made yet: refused on the preview, and nothing is made.
      const unborn = withBalance([])
      await expect(changeProviderBalanceLedger(unborn.ctx, 'stripe', '1686', { owner: OWNER })).resolves.toMatchObject(refused)
      expect(unborn.findCalls('cash_accounts', 'insert')).toEqual([])

      // The first account's own balance still moves onto 1686.
      const firstMoved = withBalance([{ ...first, ledger_account: '1940' }])
      await expect(changeProviderBalanceLedger(firstMoved.ctx, 'stripe', '1686', { owner: { account: 'acct_a', label: 'Butik A' } }))
        .resolves.toMatchObject({ ok: true, data: { moves: [{ cash_account_id: 'cash-a', from_ledger: '1940', to_ledger: '1686' }] } })
    })
  })
})
