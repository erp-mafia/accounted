import { describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/currency/ecb', () => ({
  fetchEcbEuroRate: async (currency: string, date: string) => ({ ok: true, rate: { currency, rate: 11, date } }),
}))

import { generateOssUnderlag, ossQuarterBounds } from '../oss-underlag'

type Row = Record<string, unknown>
type Chain = Array<{ method: string; args: unknown[] }>

/** The rows that the read's in, eq, is, gte and lte let through; company_id is left out of the fixtures. */
function read(chain: Chain, rows: Row[]): Row[] {
  return rows.filter((row) => chain.every(({ method, args: [column, value] }) => {
    if (column === 'company_id') return true
    const own = row[column as string] ?? null
    if (method === 'in') return (value as unknown[]).includes(own)
    if (method === 'eq' || method === 'is') return own === value
    if (method === 'gte') return own !== null && String(own) >= String(value)
    if (method === 'lte') return own !== null && String(own) <= String(value)
    return true
  }))
}

interface Voucher extends Row {
  id: string
  entry_date: string
  status: string
  lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
}

/** A verifikat of 1000 and 190 on the OSS pair, taken back when `sign` is -1. */
function voucher(id: string, entry_date: string, extra: Row = {}, sign: 1 | -1 = 1, accounts = ['3106', '2670']): Voucher {
  const line = (account_number: string, value: number) => ({
    account_number, debit_amount: sign < 0 ? value : 0, credit_amount: sign < 0 ? 0 : value,
  })
  return {
    id, entry_date, voucher_series: 'A', voucher_number: 1, description: id, status: 'posted',
    reverses_id: null, correction_of_id: null, lines: [line(accounts[0], 1000), line(accounts[1], 190)], ...extra,
  }
}

const reversed = (id: string, date: string, extra: Row = {}) => voucher(id, date, { status: 'reversed', ...extra })
const storno = (id: string, date: string, of: string) => voucher(id, date, { reverses_id: of }, -1)
const rattelse = (id: string, date: string, of: string, extra: Row = {}) => voucher(id, date, { correction_of_id: of, ...extra })

const ORDER: Row = {
  id: 'o1', platform: 'shopify', row_type: 'order', parent_order_id: null, order_number: '#1001',
  customer_country: 'DE', customer_country_taxed: true, currency: 'SEK', exchange_rate: 1,
  vat_breakdown: [{ rate: 19, net: 1000, tax: 190 }], total: 1190, total_tax: 190, line_items: [],
  journal_entry_id: 'first', manually_booked_journal_entry_id: null, manually_booked_at: null,
  invoice_id: null, legacy_transaction_id: null, hidden_at: null, status: 'paid', is_paid: true,
  paid_date: '2026-12-20', order_date: '2026-12-20', ships_nothing: false, ships_everything: true,
}

/** The underlag of a quarter from these books: who each warning names, its rows and whether it says nothing to declare. */
async function underlagOf(quarter: string, vouchers: Voucher[], orders: Row[] = [ORDER]) {
  const [year, number] = quarter.split('-Q').map(Number)
  const { start, end } = ossQuarterBounds(year, number)
  const onOss = (entry: Voucher) => entry.lines.some((line) => ['3106', '2670'].includes(line.account_number))
  const { supabase } = createTableMockSupabase({
    vat_registration_accounts: { data: [] },
    chart_of_accounts: (chain: Chain) => {
      const account_number = chain.some((call) => call.method === 'like') ? '2670' : '3106'
      return { data: [{ account_number, account_name: 'OSS', oss_country: null, oss_vat_rate: null }] }
    },
    webshop_store_settings: { data: [] },
    'rpc:get_entries_with_account_lines': {
      data: vouchers.filter((entry) => onOss(entry) && entry.entry_date >= start && entry.entry_date <= end),
    },
    webshop_orders: (chain: Chain) => ({ data: read(chain, orders) }),
    journal_entries: (chain: Chain) => ({ data: read(chain, vouchers) }),
    journal_entry_lines: (chain: Chain) => ({
      data: read(chain, vouchers.flatMap((entry) => entry.lines.map((line, i) => ({ ...line, id: `${entry.id}-${i}`, journal_entry_id: entry.id })))),
    }),
  })
  const result = await generateOssUnderlag(supabase as never, 'company-1', year, number)
  return {
    named: Object.fromEntries(result.warnings.filter((w) => w.order_numbers.length > 0).map((w) => [w.code, w.order_numbers])),
    codes: result.warnings.map((w) => w.code),
    rows: result.rows.map((row) => [row.country, row.vat_sek]),
    nil: result.nil_return,
  }
}

const MOVED = { moved_by_correction: ['#1001'] }

describe('generateOssUnderlag: an order whose verifikat a rättelse has moved to another quarter', () => {
  // A new date: the storno stands on the original's date, the rättelse on its own.
  const toJanuary = [reversed('first', '2026-12-20'), storno('storno', '2026-12-20', 'first'), rattelse('second', '2027-01-04', 'first')]

  it('names the order in both quarters, and the first is not answered as nothing to declare', async () => {
    expect(await underlagOf('2026-Q4', toJanuary)).toMatchObject({ named: MOVED, rows: [], nil: false })
    expect(await underlagOf('2027-Q1', toJanuary)).toMatchObject({ named: MOVED, nil: false })
  })

  it('names it at a rate that Sweden has too, and when a person marked it as booked', async () => {
    const danish = { ...ORDER, customer_country: 'DK', vat_breakdown: [{ rate: 25, net: 760, tax: 190 }], total: 950 }
    const marked = { ...ORDER, journal_entry_id: null, manually_booked_journal_entry_id: 'first', manually_booked_at: '2026-12-20T08:00:00Z' }
    for (const order of [danish, marked]) {
      expect(await underlagOf('2026-Q4', toJanuary, [order])).toMatchObject({ named: MOVED, nil: false })
      expect(await underlagOf('2027-Q1', toJanuary, [order])).toMatchObject({ named: MOVED, nil: false })
    }
  })

  it('follows a rättelse of a rättelse', async () => {
    const twice = [
      reversed('first', '2026-12-20'), storno('storno-1', '2026-12-20', 'first'),
      reversed('second', '2026-12-28', { correction_of_id: 'first' }), storno('storno-2', '2026-12-28', 'second'),
      rattelse('third', '2027-01-04', 'second'),
    ]
    expect(await underlagOf('2026-Q4', twice)).toMatchObject({ named: MOVED, nil: false })
    expect(await underlagOf('2027-Q1', twice)).toMatchObject({ named: MOVED, nil: false })

    // Moved, then corrected inside the later quarter.
    const thenInside = [
      reversed('first', '2026-12-20'), storno('storno-1', '2026-12-20', 'first'),
      reversed('second', '2027-01-04', { correction_of_id: 'first' }), storno('storno-2', '2027-01-04', 'second'),
      rattelse('third', '2027-01-05', 'second'),
    ]
    expect(await underlagOf('2026-Q4', thenInside)).toMatchObject({ named: MOVED, nil: false })
    expect(await underlagOf('2027-Q1', thenInside)).toMatchObject({ named: MOVED, nil: false })
  })

  it('counts and does not name an order that stays in its quarter, or whose quarter was locked when it was corrected', async () => {
    const inside = [reversed('first', '2026-12-20'), storno('storno', '2026-12-20', 'first'), rattelse('second', '2026-12-28', 'first')]
    expect(await underlagOf('2026-Q4', inside)).toMatchObject({ named: {}, rows: [['DE', 190]], nil: false })
    expect(await underlagOf('2027-Q1', inside)).toMatchObject({ codes: [], nil: true })

    // Both verifikat in January: December still holds the sale, and January nets to nothing.
    const locked = [reversed('first', '2026-12-20'), storno('storno', '2027-01-04', 'first'), rattelse('second', '2027-01-04', 'first')]
    expect(await underlagOf('2026-Q4', locked)).toMatchObject({ named: {}, rows: [['DE', 190]], nil: false })
    expect((await underlagOf('2027-Q1', locked)).named).toEqual({})
  })

  it('does not name it in a quarter it was only booked in by mistake', async () => {
    // Paid in January, booked in December, moved to January.
    const january = { ...ORDER, paid_date: '2027-01-04' }
    expect(await underlagOf('2026-Q4', toJanuary, [january])).toMatchObject({ named: {}, nil: true })
    expect(await underlagOf('2027-Q1', toJanuary, [january])).toMatchObject({ named: MOVED, nil: false })
  })

  it('says as before that the accounts are wrong when the rättelse is not on the OSS accounts', async () => {
    // Paid in the fourth quarter, first booked in the third.
    const offOss = [
      reversed('first', '2026-09-30'), storno('storno', '2026-09-30', 'first'),
      voucher('second', '2027-01-04', { correction_of_id: 'first' }, 1, ['3001', '2611']),
    ]
    expect((await underlagOf('2026-Q4', offOss)).named).toEqual({ foreign_vat_not_oss: ['#1001'] })
  })
})
