/**
 * "As last time" for a transfer between two of the company's own accounts
 * (../booking-precedent.ts precedentTransferProposal and
 * loadPrecedentTransfers): which earlier booking is such a transfer, which
 * account the row then proposes, and when nothing is proposed.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeTransaction } from '@/tests/helpers'
import { categorizeArgsFor, categorizeBodyFor, whyTextSv } from '@/lib/bookkeeping/proposal'
import type { Logger } from '@/lib/logger'
import {
  loadPrecedentTransfers,
  precedentTransferProposal,
  type PrecedentBooking,
  type PrecedentLine,
} from '../booking-precedent'
import { DIRECT_BOOKING_ON, reviewRequired } from '../direct-booking'

const line = (account: string, debit: number, credit: number): PrecedentLine => ({ account, debit, credit })

let seq = 0
function booking(amount: number, lines: PrecedentLine[], over: Partial<PrecedentBooking> = {}): PrecedentBooking {
  seq += 1
  return { transaction_id: `earlier-${seq}`, date: '2026-06-01', amount, journal_entry_id: `entry-${seq}`, settlement_ledger: null, lines, ...over }
}
/** Money set aside: 1930 to 1935. */
const aside = (kr = 500, over: Partial<PrecedentBooking> = {}) => booking(-kr, [line('1935', kr, 0), line('1930', 0, kr)], over)
/** Money taken back: 1935 to 1930. */
const back = (kr = 500, over: Partial<PrecedentBooking> = {}) => booking(kr, [line('1930', kr, 0), line('1935', 0, kr)], over)

const out = makeTransaction({ id: 'tx-open', amount: -742, description: 'Moms', original_description: 'Moms', merchant_name: null })
const into = { ...out, amount: 742 }

const accountFor = (tx: typeof out, bookings: PrecedentBooking[], ledger = '1930') =>
  precedentTransferProposal(tx, bookings, ledger)?.transfer_account ?? null

describe('precedentTransferProposal', () => {
  it('proposes the other account, with the arguments that book it and no moms, whatever the amount', () => {
    const p = precedentTransferProposal(out, [aside(500), aside(900)], '1930')!
    expect(p).toMatchObject({
      template_id: 'precedent:1935',
      source: 'precedent',
      debit_account: '1935',
      credit_account: '1930',
      transfer_account: '1935',
      seen_count: 2,
      requires_review: true,
      vat_treatment: 'exempt',
    })
    expect(p.name_sv).toMatch(/^Överföring till 1935/)
    expect(whyTextSv(p)).toContain('Som förra gången')
    expect(categorizeArgsFor(p)).toEqual({
      category: 'expense_other',
      account_override: '1935',
      vat_treatment: 'exempt',
      proposal_id: 'precedent:1935',
    })
    expect(categorizeBodyFor(p)).toMatchObject({ account_override: '1935', vat_treatment: 'exempt' })
  })

  it('is never bookable without a review', () => {
    expect(reviewRequired(precedentTransferProposal(out, [aside(), aside(), aside()], '1930')!, DIRECT_BOOKING_ON)).toBe(true)
  })

  it('money back from the other account names it too, as money in', () => {
    const p = precedentTransferProposal(into, [back()], '1930')!
    expect(p).toMatchObject({ transfer_account: '1935', debit_account: '1930', credit_account: '1935' })
    expect(p.name_sv).toMatch(/^Överföring från 1935/)
    expect(categorizeArgsFor(p)).toMatchObject({ category: 'income_other', account_override: '1935', vat_treatment: 'exempt' })
  })

  it('a row on the other account names the first one', () => {
    // The same transfer, booked from the savings account's own row.
    const savingsRow = booking(500, [line('1935', 500, 0), line('1930', 0, 500)], { settlement_ledger: '1935' })
    expect(accountFor(into, [savingsRow], '1935')).toBe('1930')
  })

  it('reads only bookings of the same direction', () => {
    expect(accountFor(out, [back()])).toBeNull()
    expect(accountFor(into, [aside()])).toBeNull()
    expect(accountFor(out, [back(), aside()])).toBe('1935')
  })

  it('reads only bookings on the row’s own account', () => {
    expect(accountFor(out, [aside(500, { settlement_ledger: '1930' })])).toBe('1935')
    // Same text from another bank account: that transfer left 1940, not 1930.
    const other = booking(-500, [line('1935', 500, 0), line('1940', 0, 500)], { settlement_ledger: '1940' })
    expect(accountFor(out, [other])).toBeNull()
    expect(accountFor(out, [other, aside(500, { settlement_ledger: '1930' })])).toBe('1935')
    // Read as the row's own account (its booking names none), but the lines say otherwise.
    expect(accountFor(out, [{ ...other, settlement_ledger: null }])).toBeNull()
  })

  it('the newest booking alone decides', () => {
    const bought = booking(-500, [line('6110', 500, 0), line('1930', 0, 500)])
    expect(accountFor(out, [bought, aside(), aside()])).toBeNull()
    const elsewhere = booking(-500, [line('1940', 500, 0), line('1930', 0, 500)])
    const p = precedentTransferProposal(out, [elsewhere, aside(), bought], '1930')!
    expect([p.transfer_account, p.seen_count]).toEqual(['1940', 1])
  })

  it('none for a transfer with a charge or an exchange difference beside it', () => {
    expect(accountFor(out, [booking(-500, [line('1935', 490, 0), line('6570', 10, 0), line('1930', 0, 500)])])).toBeNull()
  })

  it('none for an ordinary cost, two lines on one account, or lines that move nothing', () => {
    expect(accountFor(out, [booking(-500, [line('6110', 500, 0), line('1930', 0, 500)])])).toBeNull()
    expect(accountFor(out, [booking(-500, [line('1930', 500, 0), line('1930', 0, 500)])])).toBeNull()
    expect(accountFor(out, [booking(-500, [line('1935', 500, 500), line('1930', 500, 500)])])).toBeNull()
    expect(accountFor(out, [])).toBeNull()
  })

  it('sums several lines on an account', () => {
    expect(accountFor(out, [booking(-500, [line('1935', 300, 0), line('1935', 200, 0), line('1930', 0, 500)])])).toBe('1935')
  })

  it('a row of nothing, or the booking of the row itself, is no precedent', () => {
    expect(accountFor({ ...out, amount: 0 }, [aside()])).toBeNull()
    expect(accountFor(out, [aside(500, { transaction_id: 'tx-open' })])).toBeNull()
  })
})

describe('loadPrecedentTransfers', () => {
  const log = { warn: vi.fn() } as unknown as Logger
  const account = (over: Record<string, unknown>) => ({
    id: 'cash-1930', company_id: 'company-1', ledger_account: '1930', currency: 'SEK', kind: 'bank', enabled: true,
    iban: null, bank_connection_id: null, external_uid: null, is_primary: true, ...over,
  })
  const main = account({})
  const mainRow = { ...out, cash_account_id: 'cash-1930' }

  async function load(cashAccounts: unknown[], tx = mainRow, bookings = [aside(500, { settlement_ledger: '1930' })]) {
    const mock = createTableMockSupabase({
      cash_accounts: (chain) => {
        const byId = chain.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
        const rows = cashAccounts as Array<{ id: string }>
        return { data: byId ? (rows.find((r) => r.id === byId) ?? null) : rows, error: null }
      },
      bank_connections: { data: [{ id: 'conn-revoked', status: 'revoked' }, { id: 'conn-live', status: 'active' }], error: null },
    })
    const found = await loadPrecedentTransfers(mock.supabase as unknown as SupabaseClient, 'company-1', [tx], new Map([[tx.id, bookings]]), log)
    return { account: found.get(tx.id)?.transfer_account ?? null, mock }
  }

  it('proposes the other account on the row’s own ledger, one with no bank feed included', async () => {
    expect((await load([main])).account).toBe('1935')
  })

  it('asks nothing of the cash accounts when no earlier booking is a transfer', async () => {
    const { account: none, mock } = await load([main], mainRow, [booking(-500, [line('6110', 500, 0), line('1930', 0, 500)])])
    expect(none).toBeNull()
    expect(mock.findCalls('cash_accounts', 'select')).toEqual([])
  })

  it('never against a twin of the row’s own account: the same bank account on another ledger', async () => {
    const iban = 'SE4550000000058398257466'
    const own = account({ iban, bank_connection_id: 'conn-live' })
    const twin = account({ id: 'cash-1935', ledger_account: '1935', iban, bank_connection_id: 'conn-live', is_primary: false })
    expect((await load([own, twin])).account).toBeNull()
  })

  it('never to or from an account in another currency', async () => {
    const euro = account({ id: 'cash-1935', ledger_account: '1935', currency: 'EUR', is_primary: false })
    expect((await load([main, euro])).account).toBeNull()
    expect((await load([main], { ...mainRow, currency: 'EUR' })).account).toBeNull()
  })

  it('never against a ledger that a live account has replaced: the same bank account, left behind by a reconnect', async () => {
    const iban = 'SE4550000000058398257466'
    const dead = account({ id: 'cash-1935', ledger_account: '1935', iban, bank_connection_id: 'conn-revoked', is_primary: false })
    const live = account({ id: 'cash-1940', ledger_account: '1940', iban, bank_connection_id: 'conn-live', is_primary: false })
    expect((await load([main, dead, live])).account).toBeNull()
  })
})
