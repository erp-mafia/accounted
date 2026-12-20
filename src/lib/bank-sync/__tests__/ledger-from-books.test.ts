/**
 * Moving a bank account onto the ledger account its imported books keep it
 * on, before the unattended sweep: only a suggestion that one save makes,
 * that rests on the rows' own evidence, and where nothing is booked yet. The
 * suggestions (lib/cash-accounts/ledger-suggestions.ts) and the save
 * (lib/cash-accounts/ledger-change.ts) are mocked: their rules have their own
 * tests, and what is tested here is which suggestion is taken without a
 * person, and what is read before the evidence.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const logged = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
vi.mock('@/lib/logger', () => ({ createLogger: () => logged }))

const { loadSuggestions, changeLedgers } = vi.hoisted(() => ({ loadSuggestions: vi.fn(), changeLedgers: vi.fn() }))
vi.mock('@/lib/cash-accounts/ledger-suggestions', () => ({ loadLedgerSuggestions: loadSuggestions }))
vi.mock('@/lib/cash-accounts/ledger-change', () => ({ changeBankAccountLedgers: changeLedgers }))

import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import type { LedgerSuggestionAccount, LedgerSuggestionView } from '@/lib/cash-accounts/ledger-suggestion-view'
import {
  isSureWithoutReview,
  ledgerAccountsAfterMoves,
  moveBankAccountsToBooksLedgers,
} from '../ledger-from-books'

const COMPANY = 'co-1'
const USER = 'user-1'
const CONNECTION = 'conn-1'

function account(overrides: Partial<LedgerSuggestionAccount> = {}): LedgerSuggestionAccount {
  return {
    cash_account_id: 'ca-busy',
    connection_id: CONNECTION,
    uid: 'uid-busy',
    label: '••1234',
    from_ledger: '1931',
    from_ledger_name: null,
    to_ledger: '1930',
    to_ledger_name: 'Företagskonto',
    basis: 'transactions',
    hits: 120,
    balance_date: '2026-03-31',
    booked_rows: 0,
    ...overrides,
  }
}

/** The common shape: the busy account got 1931 while a savings account with a handful of rows took 1930. */
function swap(overrides: Partial<LedgerSuggestionView> = {}, accounts?: LedgerSuggestionAccount[]): LedgerSuggestionView {
  return {
    id: 'swap:ca-busy>1930|ca-savings>1931',
    kind: 'swap',
    accounts: accounts ?? [
      account(),
      account({ cash_account_id: 'ca-savings', uid: 'uid-savings', from_ledger: '1930', to_ledger: '1931', hits: 12 }),
    ],
    selection: {
      connection_id: CONNECTION,
      enabled_uids: ['uid-busy', 'uid-savings'],
      account_mappings: [
        { uid: 'uid-busy', ledger_account: '1930' },
        { uid: 'uid-savings', ledger_account: '1931' },
      ],
    },
    one_click: true,
    two_connections: false,
    ...overrides,
  }
}

function changed(moves: Array<{ cash_account_id: string; from_ledger: string; to_ledger: string }>) {
  return {
    ok: true,
    data: {
      connection_id: CONNECTION,
      moves: moves.map((m) => ({ ...m, uid: m.cash_account_id, name: null, iban_last4: null, currency: 'SEK', booked_rows: 0, unbooked_rows: 1, swapped: false })),
    },
  }
}

/** Two connected accounts, neither with a linked row. */
function freshBooks() {
  return createTableMockSupabase({
    cash_accounts: { data: [{ id: 'ca-busy' }, { id: 'ca-savings' }], error: null },
    transactions: { data: [], error: null },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('isSureWithoutReview', () => {
  it('takes a swap one save makes, on the rows evidence, with nothing booked', () => {
    expect(isSureWithoutReview(swap())).toBe(true)
  })

  it('takes a one-sided swap: the account that only makes room has no evidence of its own', () => {
    expect(isSureWithoutReview(swap({ kind: 'one_sided_swap' }, [
      account(),
      account({ cash_account_id: 'ca-savings', from_ledger: '1930', to_ledger: '1931', basis: null, hits: 0, balance_date: null }),
    ]))).toBe(true)
  })

  it('leaves it to a person once any bank row of its accounts is booked', () => {
    expect(isSureWithoutReview(swap({}, [account(), account({ cash_account_id: 'ca-savings', from_ledger: '1930', to_ledger: '1931', booked_rows: 2 })]))).toBe(false)
  })

  it('leaves a move that rests on a balance match alone to a person', () => {
    expect(isSureWithoutReview(swap({ kind: 'move' }, [account({ basis: 'balance', hits: 0 })]))).toBe(false)
  })

  it('leaves what one save cannot make to a person', () => {
    expect(isSureWithoutReview(swap({ one_click: false }))).toBe(false)
    expect(isSureWithoutReview(swap({ selection: null, one_click: false }))).toBe(false)
    expect(isSureWithoutReview(swap({ two_connections: true }))).toBe(false)
  })
})

describe('moveBankAccountsToBooksLedgers', () => {
  it('makes the sure change through the bank picker save and returns the moves', async () => {
    const { supabase } = freshBooks()
    loadSuggestions.mockResolvedValue({ connectionFound: true, suggestions: [swap()] })
    changeLedgers.mockResolvedValue(changed([
      { cash_account_id: 'ca-savings', from_ledger: '1930', to_ledger: '1931' },
      { cash_account_id: 'ca-busy', from_ledger: '1931', to_ledger: '1930' },
    ]))

    const { moves } = await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })

    expect(loadSuggestions).toHaveBeenCalledWith(supabase, COMPANY, { connectionId: CONNECTION })
    expect(changeLedgers).toHaveBeenCalledWith(
      expect.objectContaining({ supabase, companyId: COMPANY, userId: USER }),
      { connectionId: CONNECTION, accounts: [{ uid: 'uid-busy', ledger_account: '1930' }, { uid: 'uid-savings', ledger_account: '1931' }] },
    )
    // Never a dry run of the save, and no other write.
    expect(changeLedgers.mock.calls[0]).toHaveLength(2)
    expect(moves).toEqual([
      { cashAccountId: 'ca-savings', from: '1930', to: '1931' },
      { cashAccountId: 'ca-busy', from: '1931', to: '1930' },
    ])
  })

  it('reads the whole company when no connection is named', async () => {
    const { supabase, calls } = freshBooks()
    loadSuggestions.mockResolvedValue({ connectionFound: true, suggestions: [] })

    await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER })

    expect(loadSuggestions).toHaveBeenCalledWith(supabase, COMPANY, {})
    expect(calls.filter((c) => c.table === 'cash_accounts' && c.method === 'eq').map((c) => c.args[0])).toEqual(['company_id', 'enabled'])
  })

  it('skips the evidence read when every connected account already has a linked row', async () => {
    const { supabase, calls } = createTableMockSupabase({
      cash_accounts: { data: [{ id: 'ca-busy' }, { id: 'ca-savings' }], error: null },
      transactions: { data: [{ id: 'tx-linked' }], error: null },
    })

    expect(await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })).toEqual({ moves: [], stopped: false })
    expect(loadSuggestions).not.toHaveBeenCalled()
    expect(changeLedgers).not.toHaveBeenCalled()
    // One cheap probe per account: a linked row, scoped to the company and the account.
    const probe = calls.filter((c) => c.table === 'transactions')
    expect(probe.filter((c) => c.method === 'eq').map((c) => c.args)).toEqual([
      ['company_id', COMPANY], ['cash_account_id', 'ca-busy'],
      ['company_id', COMPANY], ['cash_account_id', 'ca-savings'],
    ])
    expect(probe.filter((c) => c.method === 'not').map((c) => c.args)).toEqual([['journal_entry_id', 'is', null], ['journal_entry_id', 'is', null]])
  })

  it('changes nothing for a suggestion a person has to review', async () => {
    const { supabase } = freshBooks()
    loadSuggestions.mockResolvedValue({
      connectionFound: true,
      suggestions: [swap({ kind: 'move' }, [account({ basis: 'balance', hits: 0 })])],
    })

    expect(await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })).toEqual({ moves: [], stopped: false })
    expect(changeLedgers).not.toHaveBeenCalled()
  })

  it('answers a dry run with the moves it would make and changes nothing', async () => {
    const { supabase } = freshBooks()
    loadSuggestions.mockResolvedValue({ connectionFound: true, suggestions: [swap()] })

    const { moves } = await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, dryRun: true })

    expect(changeLedgers).not.toHaveBeenCalled()
    expect(moves).toEqual([
      { cashAccountId: 'ca-busy', from: '1931', to: '1930' },
      { cashAccountId: 'ca-savings', from: '1930', to: '1931' },
    ])
  })

  it('keeps the mapping when the save refuses, and says so', async () => {
    const { supabase } = freshBooks()
    loadSuggestions.mockResolvedValue({ connectionFound: true, suggestions: [swap()] })
    changeLedgers.mockResolvedValue({ ok: false, code: 'BANK_SELECTION_LEDGER_CONFLICT' })

    expect(await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })).toEqual({ moves: [], stopped: false })
    expect(logged.warn).toHaveBeenCalledWith(
      'ledger move from the books refused; the suggestion stays for a person',
      expect.objectContaining({ companyId: COMPANY, connectionId: CONNECTION, code: 'BANK_SELECTION_LEDGER_CONFLICT' }),
    )
  })

  it('reads the suggestions again after a move, since it can free the ledger account the next one needs', async () => {
    const { supabase } = freshBooks()
    const savings = swap({ kind: 'move', selection: { connection_id: CONNECTION, enabled_uids: ['uid-busy', 'uid-savings'], account_mappings: [{ uid: 'uid-savings', ledger_account: '1940' }] } }, [
      account({ cash_account_id: 'ca-savings', uid: 'uid-savings', from_ledger: '1930', to_ledger: '1940', hits: 12 }),
    ])
    const busy = swap({ kind: 'move', selection: { connection_id: CONNECTION, enabled_uids: ['uid-busy', 'uid-savings'], account_mappings: [{ uid: 'uid-busy', ledger_account: '1930' }] } }, [account()])
    loadSuggestions
      .mockResolvedValueOnce({ connectionFound: true, suggestions: [savings] })
      .mockResolvedValueOnce({ connectionFound: true, suggestions: [busy] })
      .mockResolvedValue({ connectionFound: true, suggestions: [] })
    changeLedgers
      .mockResolvedValueOnce(changed([{ cash_account_id: 'ca-savings', from_ledger: '1930', to_ledger: '1940' }]))
      .mockResolvedValueOnce(changed([{ cash_account_id: 'ca-busy', from_ledger: '1931', to_ledger: '1930' }]))

    expect(await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })).toEqual({
      moves: [
        { cashAccountId: 'ca-savings', from: '1930', to: '1940' },
        { cashAccountId: 'ca-busy', from: '1931', to: '1930' },
      ],
      stopped: false,
    })
  })

  it('gives each ledger account out once per run, whatever the next read says', async () => {
    const { supabase } = freshBooks()
    // The save can merge an account into a row that was there, with rows of its own that point elsewhere.
    const movesOn = swap({ kind: 'move' }, [account({ cash_account_id: 'ca-merged', uid: 'uid-savings', from_ledger: '1931', to_ledger: '1940', hits: 200 })])
    const wantsIt = swap({ kind: 'move' }, [account({ cash_account_id: 'ca-other', uid: 'uid-other', from_ledger: '1935', to_ledger: '1930' })])
    loadSuggestions
      .mockResolvedValueOnce({ connectionFound: true, suggestions: [swap()] })
      .mockResolvedValueOnce({ connectionFound: true, suggestions: [swap(), movesOn, wantsIt] })
      .mockResolvedValue({ connectionFound: true, suggestions: [] })
    changeLedgers.mockResolvedValue(changed([
      { cash_account_id: 'ca-savings', from_ledger: '1930', to_ledger: '1931' },
      { cash_account_id: 'ca-busy', from_ledger: '1931', to_ledger: '1930' },
    ]))

    await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })

    expect(changeLedgers).toHaveBeenCalledTimes(1)
  })

  it('tries a refused move again once another one has been made', async () => {
    const { supabase } = freshBooks()
    const savings = swap({ kind: 'move' }, [account({ cash_account_id: 'ca-savings', uid: 'uid-savings', from_ledger: '1930', to_ledger: '1940', hits: 12 })])
    const busy = swap({ kind: 'move' }, [account()])
    loadSuggestions
      .mockResolvedValueOnce({ connectionFound: true, suggestions: [busy, savings] })
      .mockResolvedValueOnce({ connectionFound: true, suggestions: [busy] })
      .mockResolvedValue({ connectionFound: true, suggestions: [] })
    changeLedgers
      .mockResolvedValueOnce({ ok: false, code: 'BANK_SELECTION_LEDGER_CONFLICT' })
      .mockResolvedValueOnce(changed([{ cash_account_id: 'ca-savings', from_ledger: '1930', to_ledger: '1940' }]))
      .mockResolvedValueOnce(changed([{ cash_account_id: 'ca-busy', from_ledger: '1931', to_ledger: '1930' }]))

    const { moves } = await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })

    expect(moves.map((move) => move.cashAccountId)).toEqual(['ca-savings', 'ca-busy'])
  })

  it('answers the moves already made when a later read fails: the sweep has to cover their history', async () => {
    const { supabase } = freshBooks()
    loadSuggestions
      .mockResolvedValueOnce({ connectionFound: true, suggestions: [swap()] })
      .mockRejectedValue(new Error('statement timeout'))
    changeLedgers.mockResolvedValue(changed([{ cash_account_id: 'ca-busy', from_ledger: '1931', to_ledger: '1930' }]))

    expect(await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })).toEqual({
      moves: [{ cashAccountId: 'ca-busy', from: '1931', to: '1930' }],
      stopped: true,
    })
  })

  describe('the primary account', () => {
    type Row = {
      id: string
      company_id: string
      ledger_account: string
      enabled: boolean
      currency: string
      is_primary: boolean
      bank_connection_id: string | null
      external_uid: string | null
    }
    /** A bank account of the connection; `manual` for a row no bank syncs onto. */
    const row = (id: string, ledger: string, flags: { primary?: boolean; manual?: boolean; currency?: string } = {}): Row => ({
      id,
      company_id: COMPANY,
      ledger_account: ledger,
      enabled: true,
      currency: flags.currency ?? 'SEK',
      is_primary: flags.primary ?? false,
      bank_connection_id: flags.manual ? null : CONNECTION,
      external_uid: flags.manual ? null : `uid-${id}`,
    })
    const move = (id: string, from: string, to: string, basis: LedgerSuggestionAccount['basis'] = 'transactions') =>
      account({ cash_account_id: id, uid: `uid-${id}`, from_ledger: from, to_ledger: to, basis })
    /** A suggestion whose save moves exactly `accounts`. */
    const suggestion = (kind: LedgerSuggestionView['kind'], accounts: LedgerSuggestionAccount[]) =>
      swap({
        kind,
        selection: {
          connection_id: CONNECTION,
          enabled_uids: accounts.map((a) => a.uid as string),
          account_mappings: accounts.map((a) => ({ uid: a.uid as string, ledger_account: a.to_ledger })),
        },
      }, accounts)
    /** A write replaces the row, so what a read returned before it stays as it was read. */
    const write = (rows: Row[], target: Row, change: Partial<Row>) => {
      rows[rows.indexOf(target)] = { ...target, ...change }
    }
    const makePrimary = (rows: Row[], id: string) => {
      for (const r of [...rows]) if (r.is_primary !== (r.id === id)) write(rows, r, { is_primary: r.id === id })
    }

    /**
     * The company's cash accounts, read as the database answers. The save
     * moves an account's row and leaves the flag on it; an account that moves
     * onto the ledger account of a row no bank syncs onto is merged into that
     * row, which keeps the flag of either. One read of the suggestions per
     * entry of `rounds`, then none.
     */
    function company(rows: Row[], rounds: LedgerSuggestionView[][], options: { duringSave?: () => void } = {}) {
      for (const round of rounds) loadSuggestions.mockResolvedValueOnce({ connectionFound: true, suggestions: round })
      loadSuggestions.mockResolvedValue({ connectionFound: true, suggestions: [] })
      changeLedgers.mockImplementation(async (_ctx: unknown, input: { accounts: Array<{ uid: string; ledger_account: string }> }) => {
        options.duringSave?.()
        const planned = input.accounts.map(({ uid, ledger_account: to }) => {
          const mover = rows.find((r) => r.external_uid === uid) as Row
          return { id: mover.id, from: mover.ledger_account, to }
        })
        for (const { id, to } of planned) {
          const mover = rows.find((r) => r.id === id) as Row
          const kept = rows.find((r) => r.ledger_account === to && r.bank_connection_id === null)
          if (!kept) {
            write(rows, mover, { ledger_account: to })
            continue
          }
          write(rows, kept, { bank_connection_id: mover.bank_connection_id, external_uid: mover.external_uid, is_primary: kept.is_primary || mover.is_primary })
          rows.splice(rows.indexOf(mover), 1)
        }
        return changed(planned.map(({ id, from, to }) => ({ cash_account_id: id, from_ledger: from, to_ledger: to })))
      })
      const db = createRowsMockSupabase({ cash_accounts: rows, transactions: [] })
      db.setTable('rpc:set_cash_account_primary', ([{ args }]) => {
        makePrimary(rows, (args[0] as { p_cash_account_id: string }).p_cash_account_id)
        return { data: null }
      })
      const primary = () => rows.find((r) => r.is_primary)?.id
      const handovers = () => db.findCalls('rpc:set_cash_account_primary', 'rpc').length
      return { ...db, primary, handovers }
    }
    const run = (supabase: unknown) => moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })
    /** The first account the bank listed got 1930 and the flag; the books keep the busy one there. */
    const firstListed = () => [row('ca-savings', '1930', { primary: true }), row('ca-busy', '1931')]
    const tradeFor1930 = [suggestion('one_sided_swap', [move('ca-busy', '1931', '1930'), move('ca-savings', '1930', '1931', null)])]
    /** The primary leaves 1930 on its own rows, and the busy account takes 1930 once it is free. */
    const leavesOnItsRows = [[suggestion('move', [move('ca-savings', '1930', '1940')])], [suggestion('move', [move('ca-busy', '1931', '1930')])]]

    it('hands its flag to the account that took 1930 when it only made room', async () => {
      const { supabase, primary, handovers } = company(firstListed(), [tradeFor1930])

      await run(supabase)

      expect(primary()).toBe('ca-busy')
      expect(handovers()).toBe(1)
    })

    it.each<[string, Row[], LedgerSuggestionView[][], string]>([
      // It went where the books keep it, which may be the main account's place (1920 for a plusgiro).
      ['it left 1930 on its own rows', firstListed(), leavesOnItsRows, 'ca-savings'],
      ['it left 1930 on its own rows and was merged into the row there', [...firstListed(), row('ca-manual', '1940', { manual: true })], leavesOnItsRows, 'ca-manual'],
      [
        'it left 1930 on its own balance in a swap',
        firstListed(),
        [[suggestion('swap', [move('ca-busy', '1931', '1930'), move('ca-savings', '1930', '1931', 'balance')])]],
        'ca-savings',
      ],
      [
        'a person chose it on another ledger account, even when it makes room',
        [row('ca-main', '1930'), row('ca-payroll', '1931', { primary: true }), row('ca-savings', '1932')],
        [[suggestion('one_sided_swap', [move('ca-savings', '1932', '1931'), move('ca-payroll', '1931', '1932', null)])]],
        'ca-payroll',
      ],
      [
        'a person chose it on another ledger account, it makes room, and another account takes 1930 in the same run',
        [row('ca-payroll', '1931', { primary: true }), row('ca-savings', '1932'), row('ca-busy', '1933')],
        [[
          suggestion('one_sided_swap', [move('ca-savings', '1932', '1931'), move('ca-payroll', '1931', '1932', null)]),
          suggestion('move', [move('ca-busy', '1933', '1930')]),
        ]],
        'ca-payroll',
      ],
      [
        'a person chose it on another ledger account, and 1930 changes hands',
        [...firstListed().map((r) => ({ ...r, is_primary: false })), row('ca-payroll', '1935', { primary: true })],
        [tradeFor1930],
        'ca-payroll',
      ],
      ['nobody took 1930', firstListed(), [[suggestion('move', [move('ca-savings', '1930', '1940')])]], 'ca-savings'],
      [
        'the account now on 1930 only made room',
        [row('ca-busy', '1930', { primary: true }), row('ca-savings', '1931')],
        [[suggestion('one_sided_swap', [move('ca-busy', '1930', '1931'), move('ca-savings', '1931', '1930', null)])]],
        'ca-busy',
      ],
      ['the account now on 1930 cannot be primary', [row('ca-savings', '1930', { primary: true }), row('ca-busy', '1931', { currency: 'EUR' })], [tradeFor1930], 'ca-savings'],
    ])('keeps its flag when %s', async (_when, rows, rounds, kept) => {
      const { supabase, primary, handovers } = company(rows, rounds)

      await run(supabase)

      expect(primary()).toBe(kept)
      expect(handovers()).toBe(0)
    })

    it('hands its flag over also when another account moves after it in the same run', async () => {
      const { supabase, primary } = company([...firstListed(), row('ca-other', '1935')], [
        [...tradeFor1930, suggestion('move', [move('ca-other', '1935', '1950')])],
      ])

      expect((await run(supabase)).moves).toHaveLength(3)
      expect(primary()).toBe('ca-busy')
    })

    it('is left alone when the save gave the flag to the account that took 1930', async () => {
      // A row nothing syncs onto held 1930 and the flag; the busy account is merged into it.
      const rows = [row('ca-manual', '1930', { primary: true, manual: true }), row('ca-busy', '1931')]
      const { supabase, primary, handovers } = company(rows, [[suggestion('move', [move('ca-busy', '1931', '1930')])]])

      await run(supabase)

      expect(primary()).toBe('ca-manual')
      expect(rows.find((r) => r.id === 'ca-manual')?.external_uid).toBe('uid-ca-busy')
      expect(handovers()).toBe(0)
    })

    it('leaves the primary a person chooses while the accounts move', async () => {
      const rows = [...firstListed(), row('ca-payroll', '1935')]
      const { supabase, primary, handovers } = company(rows, [tradeFor1930], { duringSave: () => makePrimary(rows, 'ca-payroll') })

      await run(supabase)

      expect(primary()).toBe('ca-payroll')
      expect(handovers()).toBe(0)
    })

    it('leaves the primary a person chooses while the handover waits for a lock', async () => {
      const rows = [...firstListed(), row('ca-payroll', '1935')]
      const { supabase, setTable, primary } = company(rows, [tradeFor1930])
      let attempts = 0
      setTable('rpc:set_cash_account_primary', ([{ args }]) => {
        attempts += 1
        if (attempts > 1) {
          makePrimary(rows, (args[0] as { p_cash_account_id: string }).p_cash_account_id)
          return { data: null }
        }
        makePrimary(rows, 'ca-payroll')
        return { error: { message: 'CASH_ACCOUNT_OPERATION_BUSY' } }
      })

      await run(supabase)

      expect(primary()).toBe('ca-payroll')
      expect(attempts).toBe(1)
    })

    it('hands its flag over also when the run stops after the move', async () => {
      const { supabase, primary } = company(firstListed(), [tradeFor1930])
      loadSuggestions.mockRejectedValue(new Error('statement timeout'))

      expect((await run(supabase)).moves).toHaveLength(2)
      expect(primary()).toBe('ca-busy')
    })

    it('hands its flag over once the booking that held the lock is done', async () => {
      const rows = firstListed()
      const { supabase, setTable, primary, handovers } = company(rows, [tradeFor1930])
      let attempts = 0
      setTable('rpc:set_cash_account_primary', ([{ args }]) => {
        attempts += 1
        if (attempts === 1) return { error: { message: 'CASH_ACCOUNT_OPERATION_BUSY' } }
        makePrimary(rows, (args[0] as { p_cash_account_id: string }).p_cash_account_id)
        return { data: null }
      })

      await run(supabase)

      expect(primary()).toBe('ca-busy')
      expect(handovers()).toBe(2)
      expect(logged.error).not.toHaveBeenCalled()
    })

    it('still answers the moves when the flag cannot be handed over', async () => {
      const { supabase, setTable, primary } = company(firstListed(), [tradeFor1930])
      setTable('rpc:set_cash_account_primary', { error: { message: 'permission denied' } })

      expect((await run(supabase)).moves).toHaveLength(2)
      expect(primary()).toBe('ca-savings')
      expect(logged.error).toHaveBeenCalledWith(expect.stringContaining('primary account not kept on 1930'), expect.anything())
    })
  })

  it('never throws: a failed read leaves the mapping as it was', async () => {
    const { supabase } = freshBooks()
    loadSuggestions.mockRejectedValue(new Error('statement timeout'))

    await expect(moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER })).resolves.toEqual({ moves: [], stopped: true })
    expect(changeLedgers).not.toHaveBeenCalled()
    expect(logged.warn).toHaveBeenCalledWith(
      'ledger move from the books stopped; an account not moved yet stays where it was',
      expect.objectContaining({ companyId: COMPANY, message: 'statement timeout' }),
    )
  })

  it('never throws when the cash accounts cannot be read', async () => {
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: null, error: { code: '57014', message: 'timeout' } } })

    await expect(moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER })).resolves.toEqual({ moves: [], stopped: true })
    expect(loadSuggestions).not.toHaveBeenCalled()
  })
})

describe('ledgerAccountsAfterMoves', () => {
  it('keeps a swapped pair on the same two ledger accounts', () => {
    expect(new Set(ledgerAccountsAfterMoves(['1930', '1931'], [
      { cashAccountId: 'a', from: '1931', to: '1930' },
      { cashAccountId: 'b', from: '1930', to: '1931' },
    ]))).toEqual(new Set(['1930', '1931']))
  })

  it('adds the ledger account the other half of a swap moved onto when the sync did not fetch it', () => {
    expect(ledgerAccountsAfterMoves(['1931'], [
      { cashAccountId: 'a', from: '1931', to: '1930' },
      { cashAccountId: 'b', from: '1930', to: '1931' },
    ]).sort()).toEqual(['1930', '1931'])
  })

  it('leaves the ledger accounts as they are when nothing moved', () => {
    expect(ledgerAccountsAfterMoves(['1930', '1940'], [])).toEqual(['1930', '1940'])
  })
})
