/**
 * Which 2898 payouts a dividend in the register is paid with, and so which
 * ones KU31 still asks the recipients of (payoutsAwaitingRecipients), over
 * the rows of one company: the real entry-line reads answer from the
 * verifikat as a query would.
 */
import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { payoutsAwaitingRecipients } from '../dividends'

const COMPANY = 'company-1'

type Line = [account: string, debit: number, credit: number]
type Entry = { id: string; date: string; lines: Line[]; source_type?: string }

/** A dividend in the register, booked, naming the payout it is marked paid with if any. */
function registerDividend(decided_on: string, total_amount: number, payout_entry_id: string | null = null) {
  return { id: `div-${decided_on}`, company_id: COMPANY, origin: 'register' as const, status: payout_entry_id ? ('paid' as const) : ('booked' as const), decided_on, total_amount, decision_entry_id: null, payout_entry_id }
}

/** Posted verifikat with their lines, and the dividends that name them, as rows of one company. */
function books(entries: Entry[], dividends: ReturnType<typeof registerDividend>[]) {
  const { supabase } = createRowsMockSupabase({
    journal_entries: entries.map((e, i) => ({
      id: e.id,
      company_id: COMPANY,
      entry_date: e.date,
      status: 'posted',
      source_type: e.source_type ?? 'manual',
      voucher_series: 'A',
      voucher_number: i + 1,
      description: e.id,
    })),
    journal_entry_lines: entries.flatMap((e) =>
      e.lines.map(([account_number, debit_amount, credit_amount], j) => ({
        id: `${e.id}-${j}`,
        journal_entry_id: e.id,
        account_number,
        debit_amount,
        credit_amount,
      })),
    ),
    dividends,
  })
  return async (year: number) => (await payoutsAwaitingRecipients(supabase as never, COMPANY, year, dividends)).map((p) => p.journal_entry_id)
}

const decision = (id: string, date: string, amount: number): Entry => ({ id, date, lines: [['2098', amount, 0], ['2898', 0, amount]] })
const payout = (id: string, date: string, amount: number): Entry => ({ id, date, lines: [['2898', amount, 0], ['1930', 0, amount]] })
/** The opening balance of a year, carrying a dividend unpaid at year-end on 2898. */
const openingBalance = (id: string, date: string, unpaid: number): Entry => ({ id, date, source_type: 'opening_balance', lines: [['1930', unpaid, 0], ['2898', 0, unpaid]] })

describe('payoutsAwaitingRecipients: a dividend is paid before the next dividend is decided', () => {
  it("a dividend paid in two transfers last year leaves this year's payout of the same amount to this year's dividend", async () => {
    const awaiting = books(
      [
        decision('dec-25', '2025-05-20', 100_000),
        payout('anna-25', '2025-06-01', 60_000),
        payout('bo-25', '2025-07-01', 40_000),
        // A new dividend that only the ledger has.
        decision('dec-26', '2026-05-20', 100_000),
        payout('all-26', '2026-06-01', 100_000),
      ],
      [registerDividend('2025-05-20', 100_000)],
    )
    expect(await awaiting(2026)).toEqual(['all-26'])
    expect(await awaiting(2025)).toEqual([])
  })

  it('the same within one year: a payout of the whole amount after a later decision is that decision\'s', async () => {
    const awaiting = books(
      [
        decision('dec', '2026-03-01', 100_000),
        payout('anna', '2026-03-10', 60_000),
        payout('bo', '2026-03-12', 40_000),
        decision('dec-extra', '2026-10-01', 100_000),
        payout('extra', '2026-11-01', 100_000),
      ],
      [registerDividend('2026-03-01', 100_000)],
    )
    expect(await awaiting(2026)).toEqual(['extra'])
  })

  it('a dividend paid across the year-end is not cut short by the opening balance that carries its rest', async () => {
    const awaiting = books(
      [
        decision('dec-25', '2025-11-15', 100_000),
        payout('anna-25', '2025-12-20', 60_000),
        openingBalance('ib-26', '2026-01-01', 40_000),
        payout('bo-26', '2026-01-10', 40_000),
        decision('dec-26', '2026-05-20', 100_000),
        payout('all-26', '2026-06-01', 100_000),
      ],
      [registerDividend('2025-11-15', 100_000)],
    )
    expect(await awaiting(2026)).toEqual(['all-26'])
  })

  it("the opening balance is no decision: a dividend paid whole in January after an earlier dividend's instalments keeps its payout", async () => {
    const awaiting = books(
      [
        decision('dec-earlier', '2025-10-01', 100_000),
        decision('dec-25', '2025-11-15', 100_000),
        payout('inst-1', '2025-11-20', 50_000),
        payout('inst-2', '2025-12-10', 50_000),
        openingBalance('ib-26', '2026-01-01', 100_000),
        payout('whole', '2026-01-20', 100_000),
      ],
      [registerDividend('2025-11-15', 100_000)],
    )
    expect(await awaiting(2026)).toEqual([])
  })

  it('more transfers than the search takes, paid before the next decision, still leave the next payout of the same amount', async () => {
    const monthly = Array.from({ length: 12 }, (_, i) => payout(`m${i + 1}`, `2025-${String(i + 1).padStart(2, '0')}-25`, 10_000))
    const awaiting = books(
      [decision('dec-25', '2025-01-15', 120_000), ...monthly, decision('dec-26', '2026-04-01', 120_000), payout('all-26', '2026-04-15', 120_000)],
      [registerDividend('2025-01-15', 120_000)],
    )
    expect(await awaiting(2026)).toEqual(['all-26'])
    expect(await awaiting(2025)).toEqual([])
  })

  it("the dividend's own payout of the whole amount stays its own when an earlier dividend's instalments add up to it first", async () => {
    const awaiting = books(
      [
        decision('dec-25', '2025-11-01', 100_000),
        decision('dec-26', '2026-05-20', 100_000),
        payout('inst-1', '2026-06-10', 50_000),
        payout('inst-2', '2026-07-10', 50_000),
        payout('whole', '2026-09-01', 100_000),
      ],
      [registerDividend('2026-05-20', 100_000)],
    )
    expect(await awaiting(2026)).toEqual(['inst-1', 'inst-2'])
  })

  it('marked paid against one transfer: the transfer of the rest stays its own when other payouts add up to the rest first', async () => {
    const awaiting = books(
      [
        decision('dec-25', '2025-11-01', 40_000),
        decision('dec-26', '2026-05-20', 100_000),
        payout('anna', '2026-06-01', 60_000),
        payout('inst-1', '2026-06-15', 20_000),
        payout('inst-2', '2026-07-15', 20_000),
        payout('bo', '2026-09-01', 40_000),
      ],
      [registerDividend('2026-05-20', 100_000, 'anna')],
    )
    expect(await awaiting(2026)).toEqual(['inst-1', 'inst-2'])
  })

  it('a dividend still being paid after the next was decided is matched with its late transfer', async () => {
    const awaiting = books(
      [
        decision('dec-25', '2025-05-20', 100_000),
        payout('anna-25', '2025-06-01', 60_000),
        decision('dec-26', '2026-05-20', 50_000),
        payout('all-26', '2026-06-01', 50_000),
        payout('bo-late', '2026-06-15', 40_000),
      ],
      [registerDividend('2025-05-20', 100_000)],
    )
    expect(await awaiting(2026)).toEqual(['all-26'])
  })

  it('on the same day a payout of the whole amount goes before transfers that add up to it', async () => {
    const awaiting = books(
      [decision('dec', '2026-05-01', 100_000), payout('part-a', '2026-05-20', 60_000), payout('part-b', '2026-05-20', 40_000), payout('whole', '2026-05-20', 100_000)],
      [registerDividend('2026-05-01', 100_000)],
    )
    expect(await awaiting(2026)).toEqual(['part-a', 'part-b'])
  })

  it('payouts after the decision that nothing adds up with still wait for their recipients', async () => {
    const awaiting = books(
      [decision('dec', '2026-05-01', 100_000), payout('a', '2026-05-10', 60_000), payout('b', '2026-05-15', 30_000)],
      [registerDividend('2026-05-01', 100_000)],
    )
    expect(await awaiting(2026)).toEqual(['a', 'b'])
  })
})
