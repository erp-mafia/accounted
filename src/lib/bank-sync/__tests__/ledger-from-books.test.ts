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

import { createTableMockSupabase } from '@/tests/helpers'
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

    const moves = await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })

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

    expect(await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })).toEqual([])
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

    expect(await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })).toEqual([])
    expect(changeLedgers).not.toHaveBeenCalled()
  })

  it('answers a dry run with the moves it would make and changes nothing', async () => {
    const { supabase } = freshBooks()
    loadSuggestions.mockResolvedValue({ connectionFound: true, suggestions: [swap()] })

    const moves = await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, dryRun: true })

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

    expect(await moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER, connectionId: CONNECTION })).toEqual([])
    expect(logged.warn).toHaveBeenCalledWith(
      'ledger move from the books refused; the suggestion stays for a person',
      expect.objectContaining({ companyId: COMPANY, connectionId: CONNECTION, code: 'BANK_SELECTION_LEDGER_CONFLICT' }),
    )
  })

  it('never throws: a failed read leaves the mapping as it was', async () => {
    const { supabase } = freshBooks()
    loadSuggestions.mockRejectedValue(new Error('statement timeout'))

    await expect(moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER })).resolves.toEqual([])
    expect(changeLedgers).not.toHaveBeenCalled()
    expect(logged.warn).toHaveBeenCalledWith(
      'ledger move from the books not made; the mapping stays as it was',
      expect.objectContaining({ companyId: COMPANY, message: 'statement timeout' }),
    )
  })

  it('never throws when the cash accounts cannot be read', async () => {
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: null, error: { code: '57014', message: 'timeout' } } })

    await expect(moveBankAccountsToBooksLedgers(supabase as never, { companyId: COMPANY, userId: USER })).resolves.toEqual([])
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
