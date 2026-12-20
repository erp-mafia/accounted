/**
 * Books imported first, bank connected after. The sweep reads each bank
 * account on its own ledger account only, so before it runs, every account
 * whose rows the books already hold has to be on the ledger account the books
 * keep it on, whichever one the allocation rule gave it
 * (lib/cash-accounts/ledger-slots.ts).
 *
 * The suggestions and the decision run for real over a small state. The save
 * (lib/cash-accounts/ledger-change.ts) has its own tests; here it writes to
 * that state.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const logged = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
vi.mock('@/lib/logger', () => ({ createLogger: () => logged }))

const { changeLedgers } = vi.hoisted(() => ({ changeLedgers: vi.fn() }))
vi.mock('@/lib/cash-accounts/ledger-change', () => ({ changeBankAccountLedgers: changeLedgers }))

import { createTableMockSupabase } from '@/tests/helpers'
import { loadLedgerSuggestions } from '@/lib/cash-accounts/ledger-suggestions'
import { moveBankAccountsToBooksLedgers } from '../ledger-from-books'

const COMPANY = 'co-1'
const CONNECTION = 'conn-1'

type Ledgers = { busy: string; small: string }

const rows = (id: keyof Ledgers, ledger: string, hits: number) => ({ cash_account_id: id, kind: 'transactions', ledger_account: ledger, hits, balance_date: null })
const balance = (id: keyof Ledgers, ledger: string) => ({ cash_account_id: id, kind: 'balance', ledger_account: ledger, hits: null, balance_date: '2026-01-01' })

/** Two accounts of one bank connection, nothing booked on either yet. The one that got 1930 took the company's primary account with it. */
function connectedBank(allocated: Ledgers, evidence: unknown[]) {
  const ledgers: Ledgers = { ...allocated }
  const ids = ['small', 'busy'] as const
  let primary = ids.find((id) => allocated[id] === '1930')!
  const { supabase } = createTableMockSupabase({
    bank_connections: () => ({ data: [{ id: CONNECTION, bank_name: 'Testbanken', status: 'active', accounts_data: ids.map((id) => ({ uid: `uid-${id}`, currency: 'SEK', enabled: true })) }] }),
    cash_accounts: (chain) => {
      const all = ids.map((id) => ({ id, company_id: COMPANY, ledger_account: ledgers[id], bank_connection_id: CONNECTION, enabled: true, external_uid: `uid-${id}`, iban: null, name: id, currency: 'SEK', is_primary: id === primary }))
      const rows = chain.reduce((out, { method, args }) => (method === 'eq' ? out.filter((row) => row[args[0] as keyof (typeof all)[number]] === args[1]) : out), all)
      return { data: chain.some((call) => call.method === 'maybeSingle') ? rows[0] ?? null : rows }
    },
    transactions: { data: [] },
    chart_of_accounts: { data: [] },
    'rpc:cash_account_ledger_evidence': { data: evidence },
    'rpc:cash_account_booked_rows': { data: 0 },
    'rpc:set_cash_account_primary': ([{ args }]) => {
      primary = (args[0] as { p_cash_account_id: keyof Ledgers }).p_cash_account_id
      return { data: null }
    },
  })
  changeLedgers.mockImplementation(async (_ctx: unknown, input: { accounts: Array<{ uid: string; ledger_account: string }> }) => {
    const moves = input.accounts.map(({ uid, ledger_account }) => {
      const id = uid.replace('uid-', '') as keyof Ledgers
      const from = ledgers[id]
      ledgers[id] = ledger_account
      return { cash_account_id: id, from_ledger: from, to_ledger: ledger_account }
    })
    return { ok: true, data: { connection_id: CONNECTION, moves } }
  })
  return { supabase: supabase as never, ledgers, primaryLedger: () => ledgers[primary] }
}

const move = (supabase: never, options: { dryRun?: boolean } = {}) =>
  moveBankAccountsToBooksLedgers(supabase, { companyId: COMPANY, userId: 'user-1', connectionId: CONNECTION, ...options })

beforeEach(() => {
  vi.clearAllMocks()
})

describe('the books keep the busy account on 1930', () => {
  // The last column is where the primary account ends: with an account that
  // moves on its own rows, as on any move, and on 1930 when the one that had
  // it there only made room, so that salaries and other bookings that name
  // no bank account stay there.
  it.each<[string, Ledgers, unknown[], Ledgers, string]>([
    [
      'and the small one on 1931, as allocated',
      { busy: '1930', small: '1931' },
      [rows('busy', '1930', 46), rows('small', '1931', 6)],
      { busy: '1930', small: '1931' },
      '1930',
    ],
    [
      'and the small one on 1931, allocated the other way round',
      { busy: '1931', small: '1930' },
      [rows('busy', '1930', 46), rows('small', '1931', 6)],
      { busy: '1930', small: '1931' },
      '1931',
    ],
    [
      'and say nothing about the small one, which got 1930',
      { busy: '1931', small: '1930' },
      [rows('busy', '1930', 46)],
      { busy: '1930', small: '1931' },
      '1930',
    ],
    [
      'and the small one, which got 1930, on 1940 by its rows',
      { busy: '1931', small: '1930' },
      [rows('busy', '1930', 46), rows('small', '1940', 6)],
      { busy: '1930', small: '1940' },
      '1940',
    ],
    [
      // A balance match alone never places an account without a person: the
      // small one only makes room.
      'and the small one, which got 1930, on 1940 by its balance alone',
      { busy: '1931', small: '1930' },
      [rows('busy', '1930', 46), balance('small', '1940')],
      { busy: '1930', small: '1931' },
      '1930',
    ],
  ])('%s', async (_books, allocated, evidence, after, primaryEnds) => {
    const { supabase, ledgers, primaryLedger } = connectedBank(allocated, evidence)

    await move(supabase)

    expect(ledgers).toEqual(after)
    expect(primaryLedger()).toBe(primaryEnds)
  })

  it('lists only the moves made first on a dry run, and makes none', async () => {
    const { supabase } = connectedBank({ busy: '1931', small: '1930' }, [rows('busy', '1930', 46), rows('small', '1940', 6)])

    expect(await move(supabase, { dryRun: true })).toEqual({ moves: [{ cashAccountId: 'small', from: '1930', to: '1940' }], stopped: false })
    expect(changeLedgers).not.toHaveBeenCalled()
  })

  it('keeps suggesting the ledger account the small one belongs on by its balance', async () => {
    const { supabase } = connectedBank({ busy: '1931', small: '1930' }, [rows('busy', '1930', 46), balance('small', '1940')])

    await move(supabase)

    const { suggestions } = await loadLedgerSuggestions(supabase, COMPANY)
    expect(suggestions.map((s) => [s.kind, s.accounts.map((a) => [a.cash_account_id, a.from_ledger, a.to_ledger, a.basis])])).toEqual([
      ['move', [['small', '1931', '1940', 'balance']]],
    ])
  })
})
