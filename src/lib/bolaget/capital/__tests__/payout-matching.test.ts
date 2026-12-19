/**
 * Which 2898 payouts a dividend in the register is paid with, and so which
 * ones KU31 still asks the recipients of (payoutsAwaitingRecipients), over
 * the rows of one company: the real entry-line reads answer from the
 * verifikat as a query would.
 */
import { describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2027-02-10',
}))

const { payoutsAwaitingRecipients } = await import('../dividends')

const COMPANY = 'company-1'

type Line = [account: string, debit: number, credit: number]
type Entry = { id: string; date: string; lines: Line[]; source_type?: string }

/** A dividend in the register, booked, naming the payout it is marked paid with if any. */
function registerDividend(decided_on: string, total_amount: number, payout_entry_id: string | null = null) {
  return { id: `div-${decided_on}`, company_id: COMPANY, origin: 'register' as const, status: payout_entry_id ? ('paid' as const) : ('booked' as const), decided_on, payment_date: decided_on, total_amount, decision_entry_id: null as string | null, payout_entry_id }
}

/** Posted verifikat with their lines, and the dividends that name them, as rows of one company. */
function books(entries: Entry[], dividends: Array<Omit<ReturnType<typeof registerDividend>, 'status'> & { status: 'decided' | 'booked' | 'paid' }>) {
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

describe('payoutsAwaitingRecipients: a dividend of December paid up after New Year', () => {
  const december = { ...registerDividend('2026-12-10', 100_000), decision_entry_id: 'dec' }
  const decided = decision('dec', '2026-12-10', 100_000)

  it('its transfer of December waits for no recipients, as the one of January pays the rest', async () => {
    const awaiting = books([decided, payout('anna', '2026-12-20', 60_000), payout('bo', '2027-01-10', 40_000)], [december])
    expect(await awaiting(2026)).toEqual([])
    expect(await awaiting(2027)).toEqual([])
  })

  it('while the rest is unpaid, or another amount, the transfer of December waits', async () => {
    expect(await books([decided, payout('anna', '2026-12-20', 60_000)], [december])(2026)).toEqual(['anna'])
    expect(await books([decided, payout('anna', '2026-12-20', 60_000), payout('other', '2027-01-10', 30_000)], [december])(2026)).toEqual(['anna'])
  })

  it('a payout of December that pays no part of it waits, and the transfer beside it too', async () => {
    const awaiting = books([decided, payout('anna', '2026-12-20', 60_000), payout('stray', '2026-12-21', 7_000), payout('bo', '2027-01-10', 40_000)], [december])
    expect(await awaiting(2026)).toEqual(['anna', 'stray'])
  })

  it('a payout of the whole amount after New Year never takes back what the transfers of the year settled', async () => {
    const awaiting = books([decided, payout('anna', '2026-12-20', 60_000), payout('bo', '2026-12-21', 40_000), payout('whole', '2027-01-10', 100_000)], [december])
    expect(await awaiting(2026)).toEqual([])
  })

  it('a payout of the year left over does not bring back those settled in it', async () => {
    const awaiting = books(
      [decided, payout('anna', '2026-12-20', 60_000), payout('bo', '2026-12-21', 40_000), payout('stray', '2026-12-22', 7_000), payout('whole', '2027-01-10', 100_000)],
      [december],
    )
    expect(await awaiting(2026)).toEqual(['stray'])
  })

  it('while the ledger owes a dividend the register does not have, the transfer of December may be its, so it waits', async () => {
    // Cilla's 60 000 of December pays the dividend booked by hand; the register's was paid with 40 000 in January, and 60 000 is still unpaid.
    const awaiting = books([decided, decision('by hand', '2026-12-12', 60_000), payout('cilla', '2026-12-20', 60_000), payout('anna', '2027-01-10', 40_000)], [december])
    expect(await awaiting(2026)).toEqual(['cilla'])
  })

  // In each of these a dividend paid in December is in the ledger only, and the amounts fit the register's if the January transfer is matched too.
  const first = { ...registerDividend('2026-12-04', 40_000), decision_entry_id: 'first' }
  const second = { ...registerDividend('2026-12-13', 100_000), decision_entry_id: 'second' }
  const nextYear = { ...december, payment_date: '2027-01-10' }
  it.each<{ books: string; entries: Entry[]; register: Parameters<typeof books>[1]; waits: string[] }>([
    {
      books: 'two dividends of the register, where the one paid in January would hide it behind the other',
      entries: [
        decision('first', '2026-12-04', 40_000), decision('by hand', '2026-12-07', 60_000), decision('second', '2026-12-13', 100_000),
        payout('cilla', '2026-12-22', 60_000), payout('anna', '2026-12-23', 50_000), payout('bo', '2026-12-28', 50_000), payout('late', '2027-01-12', 40_000),
      ],
      register: [first, second],
      waits: ['cilla'],
    },
    {
      books: 'a dividend only decided and payable next year',
      entries: [decision('by hand', '2026-12-12', 50_000), payout('cilla', '2026-12-20', 50_000), payout('late', '2027-01-10', 50_000)],
      register: [{ ...nextYear, status: 'decided', decision_entry_id: null }],
      waits: ['cilla'],
    },
    {
      books: 'a dividend booked and payable next year, whose first transfer left in December',
      entries: [decided, payout('anna', '2026-12-20', 50_000), payout('bo', '2027-01-10', 50_000)],
      register: [nextYear],
      waits: ['anna'],
    },
    {
      books: 'a dividend paid in December whose decision is booked in January',
      entries: [decided, payout('cilla', '2026-12-20', 60_000), decision('booked late', '2027-01-05', 60_000), payout('late', '2027-01-12', 40_000)],
      register: [december],
      waits: ['cilla'],
    },
    {
      books: 'a dividend decided before the books here began, in the opening balance',
      entries: [openingBalance('ib', '2026-07-01', 60_000), decided, payout('cilla', '2026-12-20', 60_000), payout('late', '2027-01-10', 40_000)],
      register: [december],
      waits: ['cilla'],
    },
  ])('$books: the transfer of December waits', async ({ entries, register, waits }) => {
    expect(await books(entries, register)(2026)).toEqual(waits)
  })
})
