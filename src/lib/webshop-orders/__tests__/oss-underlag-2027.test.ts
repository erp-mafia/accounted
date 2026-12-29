import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const fetchEcbEuroRate = vi.fn()
vi.mock('@/lib/currency/ecb', () => ({
  fetchEcbEuroRate: (...args: unknown[]) => fetchEcbEuroRate(...args),
}))

import { generateOssUnderlag } from '../oss-underlag'

/*
 * The quarter of a sale from 1 January 2027 (oss-sale-day.ts), read through
 * the whole underlag: the same books are asked for one quarter and the next,
 * so a sale counted twice, or in neither, shows.
 */

type Row = Record<string, unknown>
type Chain = Array<{ method: string; args: unknown[] }>

/** The rows a chain of filters lets through, with the columns it selects. */
function answer(rows: Row[], chain: Chain): { data: Row[] } {
  const columns = String(chain.find((call) => call.method === 'select')?.args[0]).split(',').map((column) => column.trim())
  const passes = (row: Row) =>
    chain.every(({ method, args: [column, value] }) => {
      if (column === 'journal_entry_lines.account_number') {
        return (row.lines as Row[]).some((l) => (value as unknown[]).includes(l.account_number))
      }
      const cell = row[column as string]
      switch (method) {
        case 'eq': return column === 'company_id' || cell === value
        case 'neq': return cell !== value
        case 'in': return (value as unknown[]).includes(cell)
        case 'is': return (cell ?? null) === value
        case 'gte': return cell != null && (cell as string) >= (value as string)
        case 'gt': return cell != null && (cell as string) > (value as string)
        case 'lte': return cell != null && (cell as string) <= (value as string)
        case 'lt': return cell != null && (cell as string) < (value as string)
        default: return true
      }
    })
  // As PostgREST answers: 1000 rows at the most, however many the range asks for.
  const [from = 0, to = 999] = (chain.find((call) => call.method === 'range')?.args ?? []) as number[]
  return { data: rows.filter(passes).slice(from, Math.min(to + 1, from + 1000)).map((row) => Object.fromEntries(columns.filter((column) => column in row).map((column) => [column, row[column]]))) }
}

const line = (account_number: string, value: number) =>
  value >= 0 ? { account_number, debit_amount: 0, credit_amount: value } : { account_number, debit_amount: -value, credit_amount: 0 }

/** A verifikat booking 1000 on 3106 and 190 on 2670, or minus that. */
function entry(id: string, entry_date: string, overrides: Row & { sign?: number; lines?: unknown[] } = {}): Row {
  const { sign = 1, ...rest } = overrides
  return {
    id, entry_date, voucher_series: 'A', voucher_number: Number(id.replace(/\D/g, '')) || 1, description: `Verifikat ${id}`,
    status: 'posted', source_type: 'webshop_order', source_id: null, reverses_id: null, correction_of_id: null, fiscal_period_id: 'fp',
    lines: [line('3106', 1000 * sign), line('2670', 190 * sign)],
    ...rest,
  }
}

/** A German order of 1000 kr at 19 %, placed and paid on one day unless told otherwise. */
function order(id: string, paid_date: string | null, overrides: Row = {}): Row {
  return {
    id, order_number: `#${id}`, platform: 'woocommerce', row_type: 'order', parent_order_id: null, status: 'processing',
    customer_country: 'DE', customer_country_taxed: true, currency: 'SEK', exchange_rate: 1,
    vat_breakdown: [{ rate: 19, net: 1000, tax: 190 }], total: 1190, total_tax: 190, line_items: [],
    journal_entry_id: null, manually_booked_journal_entry_id: null, manually_booked_at: null, invoice_id: null,
    legacy_transaction_id: null, hidden_at: null, is_paid: paid_date !== null, paid_date, order_date: paid_date,
    ships_nothing: false, ships_everything: true,
    ...overrides,
  }
}

const NAMED_ACCOUNTS: Row[] = [
  { account_number: '3149', account_name: 'Försäljning OSS Tyskland 19 %', oss_country: 'DE', oss_vat_rate: 19 },
]
const NAMED_VAT: Row[] = [{ account_number: '2671', account_name: 'Utgående moms OSS Tyskland', oss_country: 'DE', oss_vat_rate: null }]

function books(entries: Row[], orders: Row[], registrationAccounts: Row[] = [], inlineRattelser: Row[] = []) {
  const mock = createTableMockSupabase({
    vat_registration_accounts: { data: registrationAccounts },
    chart_of_accounts: (chain: Chain) =>
      chain.some((call) => call.method === 'like')
        ? { data: [{ account_number: '2670', account_name: 'Moms OSS', oss_country: null, oss_vat_rate: null }, ...NAMED_VAT] }
        : { data: [{ account_number: '3106', account_name: 'Försäljning OSS', oss_country: null, oss_vat_rate: null }, ...NAMED_ACCOUNTS] },
    webshop_store_settings: { data: [] },
    'rpc:get_entries_with_account_lines': (chain: Chain) => {
      const { p_start, p_end, p_accounts } = chain[0].args[0] as { p_start: string; p_end: string; p_accounts: string[] }
      return {
        data: entries
          .filter((row) => (row.entry_date as string) >= p_start && (row.entry_date as string) <= p_end)
          .map((row) => ({ ...row, lines: (row.lines as Row[]).filter((l) => p_accounts.includes(l.account_number as string)) }))
          .filter((row) => row.lines.length > 0),
      }
    },
    webshop_orders: (chain: Chain) => answer(orders, chain),
    journal_entry_rattelse_log: (chain: Chain) => answer(inlineRattelser, chain),
    journal_entries: (chain: Chain) => {
      const { data } = answer(entries, chain)
      if (!String(chain.find((call) => call.method === 'select')?.args[0]).includes('journal_entry_lines!inner')) return { data }
      const linesOf = new Map(entries.map((row) => [row.id, row.lines]))
      return { data: data.map((row) => ({ ...row, journal_entry_lines: linesOf.get(row.id) })) }
    },
    journal_entry_lines: (chain: Chain) =>
      answer(
        entries.flatMap((row) => (row.lines as Row[]).map((l, i) => ({ id: `${row.id}-${i}`, journal_entry_id: row.id, ...l }))),
        chain,
      ),
  })
  const quarter = (year: number, q: number) => generateOssUnderlag(mock.supabase as never, 'company-1', year, q)
  return { ...mock, quarter }
}

type Underlag = Awaited<ReturnType<typeof generateOssUnderlag>>
const vat = (result: Underlag) => result.totals.vat_sek
const corrections = (result: Underlag) => result.corrections.map((c) => [c.country, c.period.label, c.vat_sek])
const named = (result: Underlag, code: string) => result.warnings.find((w) => w.code === code)?.order_numbers ?? null

beforeEach(() => {
  vi.clearAllMocks()
  fetchEcbEuroRate.mockImplementation(async (currency: string, date: string) => ({ ok: true, rate: { currency, rate: 10, date } }))
})

describe('the quarter of a sale from 1 January 2027', () => {
  it('counts an order in the quarter the customer paid, also when it is booked in the next', async () => {
    const { quarter } = books([entry('e1', '2027-04-02')], [order('o1', '2027-03-30', { journal_entry_id: 'e1' })])

    const q1 = await quarter(2027, 1)
    expect(q1.rows).toEqual([
      { country: 'DE', supply: 'goods', vat_rate: 19, net_eur: 100, vat_eur: 19, net_sek: 1000, vat_sek: 190, order_count: 1, voucher_count: 0, rate_mismatch: false },
    ])
    // The movement on the accounts is the quarter's own; the notice says why the two differ.
    expect(q1.ledger_vat_sek).toBe(0)
    expect(named(q1, 'booked_in_later_quarter')).toEqual(['#o1'])
    expect(q1.unaccounted).toEqual([])

    const q2 = await quarter(2027, 2)
    expect(q2.rows).toEqual([])
    expect(q2.corrections).toEqual([])
    expect(q2.unaccounted).toEqual([])
    expect(q2.ledger_vat_sek).toBe(190)
    expect(q2.warnings.map((w) => w.code)).toEqual(['booked_in_later_quarter'])
    expect(q2.nil_return).toBe(false)
  })

  it('leaves the sales before 2027 where their verifikat are', async () => {
    const { quarter, findCalls } = books(
      [entry('e1', '2027-01-04'), entry('e2', '2026-12-30')],
      [
        // Paid in 2026 and booked in January.
        order('o1', '2026-12-30', { journal_entry_id: 'e1' }),
        // Booked in 2026 and paid in January.
        order('o2', '2027-01-03', { order_date: '2026-12-29', manually_booked_journal_entry_id: 'e2', manually_booked_at: '2027-01-05T10:00:00Z' }),
      ],
    )
    const q4 = await quarter(2026, 4)
    expect(findCalls('rpc:get_entries_with_account_lines', 'rpc').map(([args]) => (args as { p_end: string }).p_end)).toEqual(['2026-12-31'])
    // Q4 reads what it always read: the linked orders twice and its own twice.
    expect(findCalls('webshop_orders', 'select')).toHaveLength(4)
    expect([vat(q4), q4.rows[0].order_count, q4.undecided_orders]).toEqual([190, 1, []])

    const q1 = await quarter(2027, 1)
    expect([vat(q1), q1.rows[0].order_count]).toEqual([190, 1])
    // Not delivered when it was paid, the second one is a sale of Q1: a person decides.
    expect(q1.undecided_orders.map((o) => [o.order_number, o.counted])).toEqual([['#o2', false]])
    expect(named(q1, 'booked_in_later_quarter')).toBeNull()
  })

  it('makes a sale booked after its quarter\'s last day to declare a correction of that quarter', async () => {
    const { quarter } = books(
      [entry('e1', '2027-04-30'), entry('e2', '2027-05-01')],
      [order('o1', '2027-03-30', { journal_entry_id: 'e1' }), order('o2', '2027-03-31', { journal_entry_id: 'e2' })],
    )
    const q1 = await quarter(2027, 1)
    expect([vat(q1), q1.rows[0].order_count]).toEqual([190, 1])
    expect(named(q1, 'booked_in_later_quarter')).toEqual(['#o1', '#o2'])
    // It is booked on the OSS accounts: never named as one that is not.
    expect(named(q1, 'foreign_vat_not_oss')).toBeNull()

    const q2 = await quarter(2027, 2)
    expect(q2.rows).toEqual([])
    expect(q2.corrections).toEqual([
      { country: 'DE', period: { year: 2027, quarter: 1, label: 'Q1 2027' }, vat_eur: 19, vat_sek: 190, refund_count: 0, order_count: 1, voucher_count: 0 },
    ])
    expect(q2.rates.map((rate) => rate.for_date)).toEqual(['2027-03-31'])
  })

  it('follows an order to its rättelse, and takes the sale back when its verifikat is reversed after it was declared', async () => {
    const orders = [order('o1', '2027-03-30', { journal_entry_id: 'e1' })]
    const original = entry('e1', '2027-04-02', { status: 'reversed' })
    const storno = (date: string) => entry('e2', date, { sign: -1, reverses_id: 'e1' })
    const rattelse = (date: string) => entry('e3', date, { correction_of_id: 'e1' })
    const both = async (entries: Row[]) => {
      const { quarter } = books(entries, orders)
      const [q1, q2] = [await quarter(2027, 1), await quarter(2027, 2)]
      return { q1: vat(q1), q2: vat(q2), corrections: corrections(q2), unaccounted: q2.unaccounted.length, unbooked: named(q1, 'unbooked_orders') }
    }

    const inQ1 = { q1: 190, q2: 0, corrections: [], unaccounted: 0, unbooked: null }
    expect(await both([original, storno('2027-04-10'), rattelse('2027-04-10')])).toEqual(inQ1)
    expect(await both([original, storno('2027-05-15'), rattelse('2027-05-15')])).toEqual(inQ1)
    // Reversed with nothing in its place: before the last day it was never declared, after it was.
    expect(await both([original, storno('2027-04-10')])).toEqual({ ...inQ1, q1: 0, unbooked: ['#o1'] })
    expect(await both([original, storno('2027-05-15')])).toEqual({ ...inQ1, corrections: [['DE', 'Q1 2027', -190]] })
    // The rättelse came after the last day: Q1 went in without the sale.
    expect((await both([original, storno('2027-04-10'), rattelse('2027-05-15')])).corrections).toEqual([['DE', 'Q1 2027', 190]])
  })

  it('makes a refund correct the quarter its sale counts in', async () => {
    const refund = (id: string, parent: string, entryId: string) =>
      order(id, '2027-04-20', { row_type: 'refund', parent_order_id: parent, journal_entry_id: entryId })
    const { quarter } = books(
      [entry('e1', '2027-04-02'), entry('e2', '2027-04-20', { sign: -1 }), entry('e3', '2027-07-02', { sign: -1 })],
      [
        order('o1', '2027-03-30', { journal_entry_id: 'e1' }),
        refund('r1', 'o1', 'e2'),
        // Its order is booked outside the quarter: the day is read from the order.
        { ...refund('r2', 'o1', 'e3'), paid_date: '2027-07-02', order_date: '2027-07-02' },
      ],
    )
    expect(vat(await quarter(2027, 1))).toBe(190)
    expect(corrections(await quarter(2027, 2))).toEqual([['DE', 'Q1 2027', -190]])
    expect(corrections(await quarter(2027, 3))).toEqual([['DE', 'Q1 2027', -190]])
  })

  it('splits a verifikat with orders of two quarters by when each was paid', async () => {
    const day = { journal_entry_id: 'e1' }
    const { quarter } = books(
      [entry('e1', '2027-04-03', { lines: [line('3106', 2000), line('2670', 380), line('3001', 100)] })],
      [
        order('o1', '2027-03-31', day),
        order('o2', '2027-04-01', day),
        // A Swedish order on the same day's verifikat is not on the OSS accounts.
        order('o3', '2027-03-31', { ...day, customer_country: 'SE', vat_breakdown: [{ rate: 25, net: 80, tax: 20 }] }),
      ],
    )
    for (const q of [1, 2]) {
      const result = await quarter(2027, q)
      expect([vat(result), result.rows[0].order_count]).toEqual([190, 1])
      expect(named(result, 'booked_in_later_quarter')).toEqual(['#o1'])
      expect(named(result, 'orders_not_placeable')).toBeNull()
    }
  })

  it('leaves a verifikat without an order in the quarter of its date, and corrects a reversed one where its order counted', async () => {
    const named3149 = (sign: number) => [line('3149', 1000 * sign), line('2671', 190 * sign)]
    const { quarter } = books(
      [
        entry('e1', '2027-04-10', { lines: named3149(1) }),
        entry('e2', '2027-04-02', { lines: named3149(1), status: 'reversed' }),
        entry('e3', '2027-08-05', { lines: named3149(-1), reverses_id: 'e2' }),
      ],
      [order('o2', '2027-03-30', { journal_entry_id: 'e2' })],
    )
    const [q1, q2, q3] = [await quarter(2027, 1), await quarter(2027, 2), await quarter(2027, 3)]
    expect(q1.rows.map((row) => [row.supply, row.vat_sek, row.order_count, row.voucher_count])).toEqual([['goods', 190, 1, 0]])
    expect(q2.rows.map((row) => [row.supply, row.vat_sek, row.order_count, row.voucher_count])).toEqual([[null, 190, 0, 1]])
    expect(corrections(q3)).toEqual([['DE', 'Q1 2027', -190]])
  })
})

describe('a sale reversed after 1 January 2027', () => {
  const ref = (order_id: string) => ({ source_id: order_id, status: 'reversed' })

  it('is declared once when it is booked again, before or after the last day to declare', async () => {
    // Booking it again moves the order's link to the new verifikat.
    const again = async (first: string, storno: string, second: string) => {
      const { quarter } = books(
        [entry('e1', first, ref('o1')), entry('e2', storno, { sign: -1, reverses_id: 'e1' }), entry('e3', second, { source_id: 'o1' })],
        [order('o1', '2027-03-30', { journal_entry_id: 'e3' })],
      )
      const [q1, q2] = [await quarter(2027, 1), await quarter(2027, 2)]
      expect([...q1.unaccounted, ...q2.unaccounted]).toEqual([])
      return [vat(q1), vat(q2), corrections(q2), named(q2, 'booked_in_later_quarter')]
    }
    expect(await again('2027-04-02', '2027-05-15', '2027-05-20')).toEqual([190, 0, [], ['#o1']])
    expect(await again('2027-03-30', '2027-04-10', '2027-04-12')).toEqual([190, 0, [], null])
    expect(await again('2027-03-30', '2027-05-10', '2027-05-12')).toEqual([190, 0, [], null])
    // Not booked on the last day: Q1 went in without it.
    expect(await again('2027-04-02', '2027-04-20', '2027-05-12')).toEqual([0, 0, [['DE', 'Q1 2027', 190]], ['#o1']])
  })

  it('takes each order of a verifikat back from its own quarter, and its refunds with it', async () => {
    const day = { journal_entry_id: 'e1' }
    const { quarter } = books(
      [
        entry('e1', '2027-04-03', { status: 'reversed', lines: [line('3149', 1000), line('2671', 190)] }),
        entry('e2', '2027-08-05', { reverses_id: 'e1', lines: [line('3149', -1000), line('2671', -190)] }),
      ],
      [
        order('o1', '2027-03-31', day),
        order('o2', '2027-04-01', day),
        order('r1', '2027-04-03', { ...day, row_type: 'refund', parent_order_id: 'o1' }),
        order('o3', '2027-03-31', { ...day, customer_country: 'SE' }),
        // Without a split it cannot be taken back beside the others: it is named.
        order('o4', '2027-04-02', { ...day, vat_breakdown: [] }),
      ],
    )
    const [q1, q2, q3] = [await quarter(2027, 1), await quarter(2027, 2), await quarter(2027, 3)]
    expect([vat(q1), vat(q2), corrections(q2)]).toEqual([190, 190, [['DE', 'Q1 2027', -190]]])
    expect(corrections(q3)).toEqual([['DE', 'Q1 2027', 0], ['DE', 'Q2 2027', -190]])
    expect(named(q3, 'orders_not_placeable')).toEqual(['#o4'])
    expect(q3.unaccounted).toEqual([])
  })

  it('corrects a verifikat without a VAT split on the quarter of its date, where it was declared', async () => {
    const lines = (sign: number) => [line('3149', 1000 * sign), line('2671', 190 * sign)]
    const orders = [order('o1', '2027-03-30', { journal_entry_id: 'e1', vat_breakdown: [] })]
    const reversed = books(
      [entry('e1', '2027-04-05', { status: 'reversed', lines: lines(1) }), entry('e2', '2027-08-05', { reverses_id: 'e1', lines: lines(-1) })],
      orders,
    )
    expect([vat(await reversed.quarter(2027, 2)), corrections(await reversed.quarter(2027, 3))]).toEqual([190, [['DE', 'Q2 2027', -190]]])

    // Paid in Q1, and nothing to move it there by: both quarters say so.
    const { quarter } = books([entry('e1', '2027-04-05', { lines: lines(1) })], orders)
    const [q1, q2] = [await quarter(2027, 1), await quarter(2027, 2)]
    expect([named(q1, 'booked_in_later_quarter'), named(q2, 'booked_in_later_quarter')]).toEqual([['#o1'], ['#o1']])
    expect(q1.nil_return).toBe(false)
  })

  it('leaves the storno of a verifikat from 2026 to its accounts, as before', async () => {
    const lines = (sign: number) => [line('3149', 1000 * sign), line('2671', 190 * sign)]
    const { quarter } = books(
      [entry('e1', '2026-12-20', { ...ref('o1'), lines: lines(1) }), entry('e2', '2027-02-10', { reverses_id: 'e1', lines: lines(-1) }), entry('e3', '2027-02-12', { source_id: 'o1' })],
      [order('o1', '2026-12-18', { journal_entry_id: 'e3' })],
    )
    const q1 = await quarter(2027, 1)
    expect([vat(q1), corrections(q1)]).toEqual([190, [['DE', 'Q4 2026', -190]]])
  })

  it('counts no refund for an order at 0 % on a verifikat booked late', async () => {
    const { quarter } = books(
      [entry('e1', '2027-05-10')],
      [
        order('o1', '2027-05-10', { journal_entry_id: 'e1' }),
        order('o2', '2027-03-30', { journal_entry_id: 'e1', customer_country: 'FR', vat_breakdown: [{ rate: 0, net: 500, tax: 0 }], total: 500, total_tax: 0 }),
      ],
    )
    const q2 = await quarter(2027, 2)
    expect([vat(q2), q2.corrections, named(q2, 'booked_in_later_quarter')]).toEqual([190, [], null])
  })
})

describe('what the books say is read by the day each verifikat was posted', () => {
  const named3149 = (sign: number) => [line('3149', 1000 * sign), line('2671', 190 * sign)]

  it('follows a rättelse of a verifikat behind the lock date, which stays posted', async () => {
    const orders = [order('o1', '2027-04-02', { journal_entry_id: 'e1' })]
    const original = entry('e1', '2027-04-02', { lines: named3149(1) })
    const storno = entry('e2', '2027-05-05', { lines: named3149(-1), reverses_id: 'e1' })
    const rattelse = (overrides: Row = {}) => entry('e3', '2027-05-05', { lines: named3149(1), correction_of_id: 'e1', ...overrides })

    const corrected = await books([original, storno, rattelse()], orders).quarter(2027, 2)
    expect([vat(corrected), corrected.rows.length, corrected.unaccounted, corrected.warnings]).toEqual([190, 1, [], []])

    // The rättelse reversed in its turn, three verifikat from the one the order names.
    const reversed = [original, storno, rattelse({ status: 'reversed' })]
    const inQuarter = await books([...reversed, entry('e4', '2027-06-01', { lines: named3149(-1), reverses_id: 'e3' })], orders).quarter(2027, 2)
    expect([vat(inQuarter), inQuarter.ledger_vat_sek]).toEqual([0, 0])
    const later = books(
      [...reversed, entry('e4', '2027-08-05', { lines: named3149(-1), reverses_id: 'e3' })],
      [order('o1', '2027-03-30', { journal_entry_id: 'e1' })],
    )
    expect([vat(await later.quarter(2027, 1)), corrections(await later.quarter(2027, 3))]).toEqual([190, [['DE', 'Q1 2027', -190]]])

    // Never paid: it keeps the day it was first booked, not the day of the rättelse.
    const unpaid = books(
      [original, entry('e2', '2027-08-05', { lines: named3149(-1), reverses_id: 'e1' }), entry('e3', '2027-08-05', { lines: named3149(1), correction_of_id: 'e1' })],
      [order('o1', null, { order_date: '2027-04-01', journal_entry_id: 'e1' })],
    )
    const [q2, q3] = [await unpaid.quarter(2027, 2), await unpaid.quarter(2027, 3)]
    expect([vat(q2), vat(q3), corrections(q3)]).toEqual([190, 0, []])

    // Corrected off the OSS accounts: taken back from the quarter it was paid, where it was declared.
    const off = books(
      [original, entry('e2', '2027-08-05', { lines: named3149(-1), reverses_id: 'e1' }), entry('e3', '2027-08-05', { lines: [line('3001', 1190)], correction_of_id: 'e1' })],
      [order('o1', '2027-03-30', { journal_entry_id: 'e1' })],
    )
    expect([vat(await off.quarter(2027, 1)), corrections(await off.quarter(2027, 3))]).toEqual([190, [['DE', 'Q1 2027', -190]]])
  })

  it('makes a storno and a booking with an earlier date, posted after the last day, a correction in the next return', async () => {
    const reversed = books(
      [
        entry('e1', '2027-03-30', { status: 'reversed', committed_at: '2027-03-30T10:00:00Z' }),
        entry('e2', '2027-03-30', { sign: -1, reverses_id: 'e1', committed_at: '2027-06-10T10:00:00Z' }),
      ],
      [order('o1', '2027-03-30', { journal_entry_id: 'e1' })],
    )
    const booked = (committed_at: string) => books(
      [entry('e1', '2027-03-30', { committed_at })],
      [order('o1', '2027-03-30', { journal_entry_id: 'e1' })],
    )
    const both = async ({ quarter }: ReturnType<typeof books>) => {
      const [q1, q2] = [await quarter(2027, 1), await quarter(2027, 2)]
      return [vat(q1), corrections(q2), named(q2, 'booked_in_later_quarter'), q2.nil_return]
    }
    expect(await both(reversed)).toEqual([190, [['DE', 'Q1 2027', -190]], ['#o1'], false])
    expect(await both(booked('2027-05-10T10:00:00Z'))).toEqual([0, [['DE', 'Q1 2027', 190]], ['#o1'], false])
    // Half past midnight on 1 May in Sweden is still 30 April in UTC.
    expect(await both(booked('2027-04-30T22:30:00Z'))).toEqual([0, [['DE', 'Q1 2027', 190]], ['#o1'], false])
    expect(await both(booked('2027-04-30T21:30:00Z'))).toEqual([190, [], null, true])
  })

  it('names a refund posted after the last day to declare the quarter of its date', async () => {
    const { quarter } = books(
      [entry('e1', '2027-05-10'), entry('e2', '2027-06-20', { sign: -1, committed_at: '2027-08-05T10:00:00Z' })],
      [
        order('o1', '2027-05-10', { journal_entry_id: 'e1' }),
        order('r1', '2027-06-20', { row_type: 'refund', parent_order_id: 'o1', journal_entry_id: 'e2' }),
      ],
    )
    const [q2, q3] = [await quarter(2027, 2), await quarter(2027, 3)]
    expect([vat(q2), corrections(q3)]).toEqual([190, [['DE', 'Q2 2027', -190]]])
    expect([named(q2, 'booked_in_later_quarter'), named(q3, 'booked_in_later_quarter')]).toEqual([['#r1'], ['#r1']])
  })

  it('leaves an order declared under a VAT registration in its country out of every quarter', async () => {
    const { quarter } = books(
      [entry('e1', '2027-04-02', { lines: [line('3106', 1000), line('2613', 190)] })],
      [order('o1', '2027-03-30', { journal_entry_id: 'e1' })],
      [{ account_number: '2613', registration: { country: 'DE' } }],
    )
    const [q1, q2] = [await quarter(2027, 1), await quarter(2027, 2)]
    expect([q1.rows, q2.rows, named(q1, 'booked_in_later_quarter'), named(q2, 'booked_in_later_quarter')]).toEqual([[], [], null, null])
  })

  it('names an order that is corrected in a quarter its verifikat is not dated in', async () => {
    // Booked in the month after the quarter, before its last day to declare.
    const { quarter } = books([entry('e1', '2027-07-05')], [order('o1', '2027-03-30', { journal_entry_id: 'e1' })])
    const q2 = await quarter(2027, 2)
    expect([q2.ledger_vat_sek, corrections(q2), named(q2, 'booked_in_later_quarter')]).toEqual([0, [['DE', 'Q1 2027', 190]], ['#o1']])
    const q3 = await quarter(2027, 3)
    expect([q3.ledger_vat_sek, corrections(q3), named(q3, 'booked_in_later_quarter')]).toEqual([190, [], ['#o1']])
  })

  it('counts a verifikat given another date on that date', async () => {
    const { quarter } = books(
      [entry('e1', '2027-03-31', { status: 'reversed' }), entry('e2', '2027-03-31', { sign: -1, reverses_id: 'e1' }), entry('e3', '2027-04-05', { correction_of_id: 'e1' })],
      [order('o1', '2027-04-05', { journal_entry_id: 'e1' })],
    )
    const [q1, q2] = [await quarter(2027, 1), await quarter(2027, 2)]
    expect([vat(q1), vat(q2), corrections(q2), q1.undecided_orders, q2.undecided_orders]).toEqual([0, 190, [], [], []])
  })

  it('counts the orders of a day\'s verifikat once when it is reversed and they are booked again', async () => {
    const again = (storno: string, second: string) => books(
      [
        entry('e1', '2027-03-30', { status: 'reversed', lines: named3149(1) }),
        entry('e2', storno, { reverses_id: 'e1', lines: named3149(-1) }),
        entry('e3', second, { source_id: 'o1', lines: named3149(1) }),
      ],
      [order('o1', '2027-03-30', { journal_entry_id: 'e3' })],
    )
    const before = again('2027-04-10', '2027-04-12')
    expect([vat(await before.quarter(2027, 1)), corrections(await before.quarter(2027, 2))]).toEqual([190, []])
    // Declared by the first one: the storno and the new booking even out.
    const after = again('2027-05-10', '2027-05-12')
    expect([vat(await after.quarter(2027, 1)), corrections(await after.quarter(2027, 2))]).toEqual([190, [['DE', 'Q1 2027', 0]]])
  })

  it('takes back a day\'s verifikat by what it books beside the orders that still name it', async () => {
    const two = (sign: number) => [line('3149', 2000 * sign), line('2671', 380 * sign)]
    // The storno has the date of its original, and was posted after the return was due.
    const day = (id: string, committed_at: string, overrides: Row) => entry(id, '2027-03-30', { committed_at, ...overrides })
    const original = day('e1', '2027-03-30T10:00:00Z', { status: 'reversed', lines: two(1) })
    const storno = day('e2', '2027-05-10T10:00:00Z', { reverses_id: 'e1', lines: two(-1) })
    const again = (id: string, source_id: string) => entry(id, '2027-05-12', { source_id, lines: named3149(1) })
    const paid = (id: string, entryId: string) => order(id, '2027-03-30', { journal_entry_id: entryId })
    const both = async (entries: Row[], orders: Row[]) => {
      const { quarter } = books(entries, orders)
      return [vat(await quarter(2027, 1)), corrections(await quarter(2027, 2)), corrections(await quarter(2027, 3))]
    }
    expect(await both([original, storno, again('e3', 'o1'), again('e4', 'o2')], [paid('o1', 'e3'), paid('o2', 'e4')])).toEqual([380, [['DE', 'Q1 2027', 0]], []])
    // Only one of the two booked again: the other one is taken back.
    expect(await both([original, storno, again('e3', 'o1')], [paid('o1', 'e3'), paid('o2', 'e1')])).toEqual([380, [['DE', 'Q1 2027', -190]], []])

    // Reversed before the return was due, with a Swedish order that still names it: never declared by it.
    const early = books(
      [entry('e1', '2027-03-30', { status: 'reversed', lines: named3149(1) }), entry('e2', '2027-04-10', { reverses_id: 'e1', lines: named3149(-1) }), entry('e3', '2027-04-12', { source_id: 'o1', lines: named3149(1) })],
      [paid('o1', 'e3'), order('o2', '2027-03-30', { journal_entry_id: 'e1', customer_country: 'SE', vat_breakdown: [{ rate: 25, net: 80, tax: 20 }] })],
    )
    const [q1, q2] = [await early.quarter(2027, 1), await early.quarter(2027, 2)]
    expect([vat(q1), corrections(q2), named(q1, 'orders_not_placeable')]).toEqual([190, [], null])
  })

  it('lists what a day\'s verifikat leaves when its accounts name no country', async () => {
    const { quarter } = books(
      [
        entry('e1', '2027-03-30', { status: 'reversed', committed_at: '2027-03-30T10:00:00Z' }),
        entry('e2', '2027-03-30', { sign: -1, reverses_id: 'e1', committed_at: '2027-05-10T10:00:00Z' }),
        entry('e3', '2027-05-12', { source_id: 'o1' }),
      ],
      [order('o1', '2027-03-30', { journal_entry_id: 'e3' })],
    )
    const q2 = await quarter(2027, 2)
    expect([corrections(q2), q2.unaccounted.map((voucher) => [voucher.journal_entry_id, voucher.vat_sek])]).toEqual([[['DE', 'Q1 2027', 190]], [['e2', -190]]])
  })

  it('keeps the date of the first booking through a second rättelse that moves no date', async () => {
    const { quarter } = books(
      [
        entry('e1', '2027-01-04'),
        entry('e2', '2027-05-05', { sign: -1, reverses_id: 'e1' }),
        entry('e3', '2027-05-05', { correction_of_id: 'e1', status: 'reversed' }),
        entry('e4', '2027-05-05', { sign: -1, reverses_id: 'e3' }),
        entry('e5', '2027-05-05', { correction_of_id: 'e3' }),
      ],
      [order('o1', '2026-12-30', { journal_entry_id: 'e1' })],
    )
    const [q1, q2] = [await quarter(2027, 1), await quarter(2027, 2)]
    expect([vat(q1), vat(q2), corrections(q2)]).toEqual([190, 0, []])
  })

  it('makes a refund correct the quarter its sale counts in, also when that is not the date of its first verifikat', async () => {
    const refund = (date: string) => order('r1', date, { row_type: 'refund', parent_order_id: 'o1', journal_entry_id: 'r' })
    // Booked in 2026, behind the lock date, and corrected in the quarter of the refund.
    const before2027 = books(
      [
        entry('e1', '2026-12-20'), entry('e2', '2027-02-10', { sign: -1, reverses_id: 'e1' }), entry('e3', '2027-02-10', { correction_of_id: 'e1' }),
        entry('r', '2027-02-20', { sign: -1 }),
      ],
      [order('o1', '2026-12-20', { journal_entry_id: 'e1' }), refund('2027-02-20')],
    )
    const q1 = await before2027.quarter(2027, 1)
    expect([corrections(q1), named(q1, 'refund_parent_not_oss')]).toEqual([[['DE', 'Q4 2026', -190]], null])

    // Moved to 5 April by a rättelse.
    const moved = books(
      [
        entry('e1', '2027-03-31', { status: 'reversed' }), entry('e2', '2027-03-31', { sign: -1, reverses_id: 'e1' }), entry('e3', '2027-04-05', { correction_of_id: 'e1' }),
        entry('r', '2027-08-10', { sign: -1 }),
      ],
      [order('o1', '2027-04-05', { journal_entry_id: 'e1' }), refund('2027-08-10')],
    )
    expect(corrections(await moved.quarter(2027, 3))).toEqual([['DE', 'Q2 2027', -190]])

    // Without a VAT split the sale stays on the date of its verifikat.
    const withoutSplit = books(
      [entry('e1', '2027-04-05', { lines: named3149(1) }), entry('r', '2027-04-20', { sign: -1 }), entry('r2', '2027-08-10', { sign: -1 })],
      [order('o1', '2027-03-30', { journal_entry_id: 'e1', vat_breakdown: [] }), { ...refund('2027-08-10'), journal_entry_id: 'r2' }],
    )
    expect(corrections(await withoutSplit.quarter(2027, 3))).toEqual([['DE', 'Q2 2027', -190]])
  })

  it('names an order dated in 2026 and posted, or reversed, after Q4 2026 was due', async () => {
    const orders = [order('o1', '2026-12-30', { journal_entry_id: 'e1' })]
    const late = await books([entry('e1', '2026-12-30', { committed_at: '2027-02-10T10:00:00Z' })], orders).quarter(2027, 1)
    expect([named(late, 'booked_in_later_quarter'), late.nil_return]).toEqual([['#o1'], false])
    const reversed = await books(
      [
        entry('e1', '2026-12-30', { status: 'reversed', committed_at: '2026-12-30T10:00:00Z' }),
        entry('e2', '2026-12-30', { sign: -1, reverses_id: 'e1', committed_at: '2027-02-10T10:00:00Z' }),
      ],
      orders,
    ).quarter(2027, 1)
    expect([named(reversed, 'booked_in_later_quarter'), reversed.nil_return]).toEqual([['#o1'], false])
    const inTime = await books([entry('e1', '2026-12-30', { committed_at: '2027-01-20T10:00:00Z' })], orders).quarter(2027, 1)
    expect([named(inTime, 'booked_in_later_quarter'), inTime.nil_return]).toEqual([null, true])
  })

  it('corrects the quarter a verifikat without an order was first booked in, two rättelser on', async () => {
    const { quarter } = books(
      [
        entry('e1', '2026-12-20', { source_type: 'manual', lines: named3149(1) }),
        entry('e2', '2027-02-10', { source_type: 'storno', lines: named3149(-1), reverses_id: 'e1' }),
        entry('e3', '2027-02-10', { source_type: 'correction', status: 'reversed', lines: named3149(1), correction_of_id: 'e1' }),
        entry('e4', '2027-05-10', { source_type: 'storno', lines: named3149(-1), reverses_id: 'e3' }),
      ],
      [],
    )
    expect(corrections(await quarter(2027, 2))).toEqual([['DE', 'Q4 2026', -190]])
  })

  it('counts a day\'s verifikat posted late, reversed and booked again once', async () => {
    const { quarter } = books(
      [
        entry('e1', '2027-03-30', { status: 'reversed', lines: named3149(1), committed_at: '2027-05-10T10:00:00Z' }),
        entry('e2', '2027-08-10', { reverses_id: 'e1', lines: named3149(-1) }),
        entry('e3', '2027-08-11', { source_id: 'o1', lines: named3149(1) }),
      ],
      [order('o1', '2027-03-30', { journal_entry_id: 'e3' })],
    )
    const [q1, q2, q3] = [await quarter(2027, 1), await quarter(2027, 2), await quarter(2027, 3)]
    expect([vat(q1), corrections(q2), corrections(q3)]).toEqual([0, [['DE', 'Q1 2027', 190]], [['DE', 'Q1 2027', 0]]])
    // What the first one booked is known by its accounts only: the notice says how it is corrected.
    expect(named(q2, 'booked_in_later_quarter')).toEqual([])
  })

  it('leaves an order declared under a VAT registration out of what a reversed day\'s verifikat takes back', async () => {
    const lines = (sign: number) => [...named3149(sign), line('3108', 1000 * sign), line('2613', 200 * sign)]
    const { quarter } = books(
      [entry('e1', '2027-03-30', { status: 'reversed', lines: lines(1) }), entry('e2', '2027-05-10', { reverses_id: 'e1', lines: lines(-1) })],
      [
        order('o1', '2027-03-30', { journal_entry_id: 'e1' }),
        order('o2', '2027-03-30', { journal_entry_id: 'e1', customer_country: 'FR', vat_breakdown: [{ rate: 20, net: 1000, tax: 200 }], total: 1200, total_tax: 200 }),
      ],
      [{ account_number: '2613', registration: { country: 'FR' } }],
    )
    const [q1, q2] = [await quarter(2027, 1), await quarter(2027, 2)]
    expect([vat(q1), corrections(q2), q2.unaccounted]).toEqual([190, [['DE', 'Q1 2027', -190]], []])
  })

  it('follows an order that a rättelse moves across the turn of 2026', async () => {
    const chain = (from: string, to: string, status = 'posted') => [
      entry('e1', from, { status: 'reversed', lines: named3149(1), committed_at: `${from}T10:00:00Z` }),
      entry('e2', from, { reverses_id: 'e1', lines: named3149(-1), committed_at: '2027-02-20T10:00:00Z' }),
      entry('e3', to, { correction_of_id: 'e1', lines: named3149(1), status, committed_at: '2027-02-20T10:00:00Z' }),
    ]
    // To 2026, after Q4 2026 was due: named, for a person to correct.
    const back = await books(chain('2027-01-04', '2026-12-30'), [order('o1', '2026-12-30', { journal_entry_id: 'e1' })]).quarter(2027, 1)
    expect([back.rows, named(back, 'booked_in_later_quarter'), back.nil_return]).toEqual([[], ['#o1'], false])

    // To 2027: a sale of Q1.
    const forward = await books(chain('2026-12-30', '2027-01-03'), [order('o1', '2027-01-03', { order_date: '2026-12-29', journal_entry_id: 'e1' })]).quarter(2027, 1)
    expect([vat(forward), corrections(forward), forward.undecided_orders.map((o) => o.counted)]).toEqual([190, [], [true]])
  })

  it('names an order of 2026 reversed on its own date after Q4 2026 was due, and booked again in 2027', async () => {
    const { quarter } = books(
      [
        entry('e1', '2026-12-20', { status: 'reversed', source_id: 'o1', committed_at: '2026-12-20T10:00:00Z' }),
        entry('e2', '2026-12-20', { sign: -1, reverses_id: 'e1', committed_at: '2027-02-10T10:00:00Z' }),
        entry('e3', '2027-02-10', { source_id: 'o1' }),
      ],
      [order('o1', '2026-12-20', { journal_entry_id: 'e3' })],
    )
    const q1 = await quarter(2027, 1)
    expect([vat(q1), named(q1, 'booked_in_later_quarter')]).toEqual([190, ['#o1']])
  })

  it('counts a verifikat without an order on the date a rättelse gives it', async () => {
    const { quarter } = books(
      [
        entry('e1', '2027-03-31', { status: 'reversed', source_type: 'manual', lines: named3149(1) }),
        entry('e2', '2027-03-31', { source_type: 'storno', reverses_id: 'e1', lines: named3149(-1) }),
        entry('e3', '2027-04-05', { source_type: 'correction', correction_of_id: 'e1', lines: named3149(1) }),
      ],
      [],
    )
    const [q1, q2] = [await quarter(2027, 1), await quarter(2027, 2)]
    expect([vat(q1), vat(q2), corrections(q2)]).toEqual([0, 190, []])
  })

  it('does not take a day\'s verifikat that a rättelse replaced for one that released its orders', async () => {
    const { quarter } = books(
      [
        entry('e1', '2027-03-30', { status: 'reversed', lines: named3149(1) }),
        entry('e2', '2027-05-10', { reverses_id: 'e1', lines: named3149(-1) }),
        entry('e3', '2027-05-10', { correction_of_id: 'e1', lines: named3149(1) }),
      ],
      // The order cannot be placed, so the accounts place all three.
      [order('o1', '2027-03-30', { journal_entry_id: 'e1', vat_breakdown: [] })],
    )
    const q2 = await quarter(2027, 2)
    expect([corrections(q2), q2.corrections[0].voucher_count, named(q2, 'booked_in_later_quarter')]).toEqual([[['DE', 'Q1 2027', 0]], 2, null])
  })

  it('names the order on a verifikat changed inside itself after the return it was in was due', async () => {
    const orders = [order('o1', '2027-03-30', { journal_entry_id: 'e1' })]
    const change = (overrides: Row): Row => ({
      id: 'c1', journal_entry_id: 'e1', old_entry_date: null, new_entry_date: null, struck_lines: null, added_lines: null, source: 'user', created_at: '2027-05-10T10:00:00Z', ...overrides,
    })
    const inQ2 = async (entries: Row[], rattelse: Row, q = 2) => {
      const result = await books(entries, orders, [], [change(rattelse)]).quarter(2027, q)
      return [named(result, 'booked_in_later_quarter'), result.nil_return]
    }
    const entries = [entry('e1', '2027-03-30')]
    const toOss = { struck_lines: [line('3001', 1000)], added_lines: [line('3106', 1000)] }
    expect(await inQ2(entries, toOss)).toEqual([['#o1'], false])
    expect(await inQ2([entry('e1', '2027-04-02')], { old_entry_date: '2027-03-30', new_entry_date: '2027-04-02' })).toEqual([['#o1'], false])
    // Dated in Q2 and declared in Q1, where it was paid.
    expect(await inQ2([entry('e1', '2027-04-02')], toOss)).toEqual([['#o1'], false])

    // Only its text, on other accounts, in time for the return, or in the return after.
    expect(await inQ2(entries, {})).toEqual([null, true])
    expect(await inQ2(entries, { struck_lines: [line('6570', 10)], added_lines: [line('6071', 10)] })).toEqual([null, true])
    expect(await inQ2(entries, { ...toOss, created_at: '2027-04-30T21:30:00Z' })).toEqual([null, true])
    expect(await inQ2(entries, toOss, 3)).toEqual([null, true])
    // History a SIE import brought, a line replaced with only another text, a date moved within the quarter.
    expect(await inQ2(entries, { ...toOss, source: 'sie_import' })).toEqual([null, true])
    expect(await inQ2(entries, { struck_lines: [line('3106', 1000)], added_lines: [line('3106', 1000)] })).toEqual([null, true])
    expect(await inQ2(entries, { old_entry_date: '2027-03-29', new_entry_date: '2027-03-30' })).toEqual([null, true])
    // Posted since the return: no return held it before the change, and it is a correction as it stands.
    const late = await books([entry('e1', '2027-03-30', { committed_at: '2027-05-05T10:00:00Z' })], orders, [], [change(toOss)]).quarter(2027, 2)
    expect(corrections(late)).toEqual([['DE', 'Q1 2027', 190]])

    // Two changes that cancel out.
    const undone = await books(entries, orders, [], [
      change({ struck_lines: [line('2670', 190)], added_lines: [line('2670', 95)] }),
      change({ id: 'c2', struck_lines: [line('2670', 95)], added_lines: [line('2670', 190)] }),
    ]).quarter(2027, 2)
    expect(named(undone, 'booked_in_later_quarter')).toBeNull()

    // A date moved past the last day to declare, of a verifikat the return held: a sale, a refund, one without an order.
    const pastDue = { old_entry_date: '2027-03-30', new_entry_date: '2027-05-05' }
    const movedOn = (overrides: Row = {}) => [entry('e1', '2027-05-05', { committed_at: '2027-03-30T10:00:00Z', ...overrides })]
    expect((await inQ2(movedOn(), pastDue))[0]).toEqual(['#o1'])
    const sale = order('o0', '2027-02-01', { journal_entry_id: 'e0' })
    const movedRefund = await books(
      [entry('e0', '2027-02-01'), ...movedOn({ sign: -1 })],
      [sale, order('r1', '2027-03-30', { row_type: 'refund', parent_order_id: 'o0', journal_entry_id: 'e1' })], [], [change(pastDue)],
    ).quarter(2027, 2)
    expect(named(movedRefund, 'booked_in_later_quarter')).toEqual(['#r1'])
    const movedManual = await books(movedOn({ lines: named3149(1) }), [], [], [change(pastDue)]).quarter(2027, 2)
    expect(named(movedManual, 'booked_in_later_quarter')).toEqual([])
    // Dated ahead when the return was due, and moved back into its quarter.
    const movedBack = { old_entry_date: '2027-05-05', new_entry_date: '2027-03-30' }
    expect((await inQ2([entry('e1', '2027-03-30', { committed_at: '2027-04-20T10:00:00Z' })], movedBack))[0]).toEqual(['#o1'])

    // On the rättelse of a verifikat whose own date is in the quarter: the order still names the first.
    const chain = [
      entry('e1', '2027-03-30', { status: 'reversed' }),
      entry('e2', '2027-04-15', { sign: -1, reverses_id: 'e1' }),
      entry('e3', '2027-04-15', { correction_of_id: 'e1', lines: [line('3106', 500), line('2670', 95)] }),
    ]
    const onRattelse = { journal_entry_id: 'e3', struck_lines: [line('2670', 190)], added_lines: [line('2670', 95)] }
    expect((await inQ2(chain, onRattelse))[0]).toEqual(['#o1'])

    // A refund counts on the date of its verifikat, not on the day it was made.
    const refunded = [...orders, order('r1', '2027-03-30', { row_type: 'refund', parent_order_id: 'o1', journal_entry_id: 'e4' })]
    const refund = await books([...entries, entry('e4', '2027-04-05', { sign: -1 })], refunded, [], [change({ ...toOss, journal_entry_id: 'e4' })]).quarter(2027, 2)
    expect(named(refund, 'booked_in_later_quarter')).toBeNull()

    // A verifikat without an order: the notice stands without a number.
    const manual = await books([entry('e1', '2027-03-30', { lines: named3149(1) })], [], [], [change({ added_lines: [line('3149', 1000)] })]).quarter(2027, 2)
    expect([named(manual, 'booked_in_later_quarter'), manual.nil_return]).toEqual([[], false])
  })

  it('names an order the store holds for booking by hand, in the quarter it was paid', async () => {
    const held = order('o1', '2027-02-10', { is_paid: false, status: 'needs_review' })
    const { quarter } = books([], [held])
    const q1 = await quarter(2027, 1)
    expect([named(q1, 'unbooked_orders'), q1.nil_return]).toEqual([['#o1'], false])
    expect((await quarter(2027, 2)).nil_return).toBe(true)
  })

  it('reads more than 1000 orders of the same verifikat', async () => {
    const many = Array.from({ length: 1200 }, (_, i) => order(`o${String(i).padStart(4, '0')}`, '2027-03-30', { journal_entry_id: 'e1' }))
    const { quarter } = books([entry('e1', '2027-03-30', { lines: [line('3106', 1_200_000), line('2670', 228_000)] })], many)
    const q1 = await quarter(2027, 1)
    expect([vat(q1), q1.rows[0].order_count]).toEqual([228_000, 1200])
  })

  it('does not name an order as outside the report once a rättelse puts it on the OSS accounts', async () => {
    const { quarter } = books(
      [
        entry('e1', '2027-04-10', { status: 'reversed', lines: [line('3001', 1000), line('2611', 190)] }),
        entry('e2', '2027-04-10', { reverses_id: 'e1', lines: [line('3001', -1000), line('2611', -190)] }),
        entry('e3', '2027-04-10', { correction_of_id: 'e1' }),
      ],
      [order('o1', '2027-04-10', { journal_entry_id: 'e1' })],
    )
    const q2 = await quarter(2027, 2)
    expect([vat(q2), named(q2, 'foreign_vat_not_oss')]).toEqual([190, null])
  })
})

describe('orders whose quarter the days do not settle', () => {
  it('lists an order placed in one quarter and paid in a later one in both, and says where it is counted', async () => {
    const { quarter } = books(
      [entry('e1', '2027-04-02'), entry('e2', '2027-03-30')],
      [
        order('o1', '2027-04-02', { order_date: '2027-03-29', journal_entry_id: 'e1' }),
        // Booked by hand before it was paid: it stays with its verifikat.
        order('o2', '2027-04-05', { order_date: '2027-03-30', manually_booked_journal_entry_id: 'e2', manually_booked_at: '2027-04-06T10:00:00Z' }),
        // Placed and paid in one quarter: delivered whenever, it is that quarter's.
        order('o3', '2027-04-07', { order_date: '2027-04-01' }),
      ],
    )
    const q1 = await quarter(2027, 1)
    expect(q1.undecided_orders).toEqual([
      { webshop_order_id: 'o1', order_number: '#o1', country: 'DE', supply: 'goods', vat_rate: 19, order_date: '2027-03-29', paid_date: '2027-04-02', counted: false, net_eur: 100, vat_eur: 19 },
      { webshop_order_id: 'o2', order_number: '#o2', country: 'DE', supply: 'goods', vat_rate: 19, order_date: '2027-03-30', paid_date: '2027-04-05', counted: true, net_eur: 100, vat_eur: 19 },
    ])
    expect(named(q1, 'delivery_day_unknown')).toEqual(['#o1', '#o2'])
    expect(named(q1, 'foreign_vat_not_oss')).toBeNull()
    expect(vat(q1)).toBe(190)

    const q2 = await quarter(2027, 2)
    expect(q2.undecided_orders.map((o) => [o.order_number, o.counted])).toEqual([['#o1', true], ['#o2', false]])
    expect(named(q2, 'foreign_vat_not_oss')).toBeNull()
    expect(vat(q2)).toBe(190)
    expect((await quarter(2027, 3)).undecided_orders).toEqual([])
  })

  it('lists an order booked and never paid where it counts and in the next quarter', async () => {
    const { quarter } = books(
      [entry('e1', '2027-03-30')],
      [order('o1', null, { order_date: '2027-03-25', manually_booked_journal_entry_id: 'e1', manually_booked_at: '2027-04-01T10:00:00Z' })],
    )
    const asked = async (q: number) => (await quarter(2027, q)).undecided_orders.map((o) => o.counted)
    expect([await asked(1), await asked(2), await asked(3)]).toEqual([[true], [false], []])
  })

  it('names an order without a VAT split whose quarter the days leave open', async () => {
    const { quarter } = books([], [order('o1', '2027-04-02', { order_date: '2027-03-29', vat_breakdown: [] })])
    const q1 = await quarter(2027, 1)
    expect([q1.undecided_orders, named(q1, 'delivery_day_unknown'), q1.nil_return]).toEqual([[], ['#o1'], false])
  })

  it('lists an unpaid order in every quarter until it is paid, and never answers a nil return beside it', async () => {
    const { quarter } = books([], [order('o1', null, { order_date: '2027-02-10', status: 'on-hold' })])
    for (const q of [1, 2, 3]) {
      const result = await quarter(2027, q)
      expect(result.undecided_orders.map((o) => [o.order_number, o.paid_date, o.counted])).toEqual([['#o1', null, false]])
      expect(result.nil_return).toBe(false)
    }
    expect((await quarter(2026, 4)).nil_return).toBe(true)
  })

  it('leaves out what is not an OSS sale waiting for a day', async () => {
    const open = (id: string, overrides: Row) => order(id, null, { order_date: '2027-03-20', ...overrides })
    const { quarter } = books(
      [entry('e1', '2027-04-10', { lines: [] })],
      [
        open('cancelled', { status: 'cancelled' }),
        open('hidden', { hidden_at: '2027-03-21T10:00:00Z' }),
        open('invoiced', { invoice_id: 'inv-1' }),
        open('marked', { manually_booked_at: '2027-03-21T10:00:00Z' }),
        open('swedish', { customer_country: 'SE' }),
        open('without-vat', { vat_breakdown: [{ rate: 0, net: 1000, tax: 0 }], total: 1000, total_tax: 0 }),
        open('refund', { row_type: 'refund' }),
        // Booked, but not on the OSS accounts.
        order('elsewhere', '2027-04-10', { order_date: '2027-03-20', journal_entry_id: 'e1', vat_breakdown: [{ rate: 25, net: 1000, tax: 250 }], total: 1250, total_tax: 250 }),
      ],
    )
    const q1 = await quarter(2027, 1)
    expect(q1.undecided_orders).toEqual([])
    expect(q1.nil_return).toBe(true)
  })

  it('asks about an order placed in 2026 in each quarter of 2027 it can belong to, and not when it was paid in 2026', async () => {
    const { quarter } = books([entry('e1', '2027-01-04')], [
      order('o1', '2027-02-01', { order_date: '2026-12-20' }),
      order('o2', '2027-04-02', { order_date: '2026-12-20' }),
      order('o3', '2026-12-30', { order_date: '2026-12-20', journal_entry_id: 'e1' }),
    ])
    expect((await quarter(2026, 4)).undecided_orders).toEqual([])
    expect((await quarter(2027, 1)).undecided_orders.map((o) => o.order_number)).toEqual(['#o1', '#o2'])
    expect((await quarter(2027, 2)).undecided_orders.map((o) => o.order_number)).toEqual(['#o2'])
  })
})
