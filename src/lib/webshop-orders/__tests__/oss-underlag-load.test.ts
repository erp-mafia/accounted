import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const fetchEcbEuroRate = vi.fn()
vi.mock('@/lib/currency/ecb', () => ({
  fetchEcbEuroRate: (...args: unknown[]) => fetchEcbEuroRate(...args),
}))

import { generateOssUnderlag, getOssUnderlag } from '../oss-underlag'

type Chain = Array<{ method: string; args: unknown[] }>

const inArg = (chain: Chain, column: string): unknown[] | undefined =>
  chain.find((call) => call.method === 'in' && call.args[0] === column)?.args[1] as unknown[] | undefined
const likeArg = (chain: Chain, column: string): unknown =>
  chain.find((call) => call.method === 'like' && call.args[0] === column)?.args[1]

/** The rows as the database answers them: only the columns the read asks for. */
const selected = (chain: Chain, rows: Array<Record<string, unknown>>) => {
  const columns = String(chain.find((call) => call.method === 'select')?.args[0]).split(', ')
  return rows.map((row) => Object.fromEntries(columns.filter((column) => column in row).map((column) => [column, row[column]])))
}

const ORDER = {
  id: 'o1',
  platform: 'shopify',
  row_type: 'order',
  parent_order_id: null,
  order_number: '#1001',
  customer_country: 'DE',
  currency: 'SEK',
  exchange_rate: 1,
  vat_breakdown: [{ rate: 19, net: 1000, tax: 190 }],
  journal_entry_id: 'e1',
  manually_booked_journal_entry_id: null,
  manually_booked_at: null,
  invoice_id: null,
  legacy_transaction_id: null,
  hidden_at: null,
  is_paid: true,
  paid_date: '2026-08-15',
  order_date: '2026-08-15',
  ships_nothing: false,
  ships_everything: true,
}

// A refund in Q3 of a sale booked in Q2.
const REFUND = {
  ...ORDER,
  id: 'r1',
  row_type: 'refund',
  parent_order_id: 'o0',
  order_number: '#1000',
  vat_breakdown: [{ rate: 19, net: 200, tax: 38 }],
  journal_entry_id: 'e2',
}

const ENTRIES = [
  {
    id: 'e1', voucher_series: 'A', voucher_number: 11, entry_date: '2026-08-15', description: 'Order #1001',
    status: 'posted', source_type: 'webshop_order', source_id: 'o1', reverses_id: null, correction_of_id: null,
    lines: [
      { id: 'l1', account_number: '2670', debit_amount: 0, credit_amount: 190 },
      { id: 'l2', account_number: '3106', debit_amount: 0, credit_amount: 1000 },
    ],
  },
  {
    id: 'e2', voucher_series: 'A', voucher_number: 12, entry_date: '2026-08-20', description: 'Retur #1000',
    status: 'posted', source_type: 'webshop_order', source_id: 'r1', reverses_id: null, correction_of_id: null,
    lines: [
      { id: 'l3', account_number: '2670', debit_amount: 38, credit_amount: 0 },
      { id: 'l4', account_number: '3106', debit_amount: 200, credit_amount: 0 },
    ],
  },
]

const SHARED_CHART = {
  sales: [{ account_number: '3106', account_name: 'Försäljning varor till annat EU-land, momspliktig', oss_country: null, oss_vat_rate: null }],
  class26: [
    { account_number: '2650', account_name: 'Redovisningskonto för moms', oss_country: null, oss_vat_rate: null },
    { account_number: '2670', account_name: 'Utgående moms på försäljning inom EU, OSS', oss_country: null, oss_vat_rate: null },
  ],
}

function mockSupabase(
  entriesAnswer: { data?: unknown; error?: unknown },
  chart: { sales: unknown[]; class26: unknown[] } = SHARED_CHART,
  linkedEntries: Array<{ id: string; entry_date: string; status?: string }> = [{ id: 'e0', entry_date: '2026-05-10' }],
  rules: unknown[] = [],
  quarterRows: unknown[] = [],
  markedByHand: Array<Record<string, unknown>> = [],
  registeredAbroad: string[] = [],
  rattelser: Array<{ id: string; correction_of_id: string }> = [],
) {
  const mock = createTableMockSupabase({
    vat_registration_accounts: { data: registeredAbroad.map((account_number) => ({ account_number, registration: { country: 'NL' } })) },
    chart_of_accounts: (chain: Chain) =>
      likeArg(chain, 'account_number') === '26%' ? { data: chart.class26 } : { data: chart.sales },
    webshop_store_settings: { data: [{ country_account_rules: rules }] },
    'rpc:get_entries_with_account_lines': entriesAnswer,
    webshop_orders: (chain: Chain) => {
      if (inArg(chain, 'journal_entry_id')) return { data: selected(chain, [ORDER, REFUND]) }
      if (inArg(chain, 'manually_booked_journal_entry_id')) return { data: selected(chain, markedByHand) }
      if (inArg(chain, 'id')) return { data: [{ id: 'o0', journal_entry_id: 'e0', manually_booked_journal_entry_id: null }] }
      // The quarter's rows to other EU countries: the paid read.
      if (inArg(chain, 'customer_country') && chain.some((call) => call.method === 'gte' && call.args[0] === 'paid_date')) {
        return { data: quarterRows }
      }
      return { data: [] }
    },
    journal_entries: (chain: Chain) => {
      const ids = inArg(chain, 'id')
      const statuses = inArg(chain, 'status')
      if (ids) {
        return { data: linkedEntries.filter((entry) => ids.includes(entry.id) && (statuses ?? ['posted']).includes(entry.status ?? 'posted')) }
      }
      const corrected = inArg(chain, 'correction_of_id')
      if (corrected) return { data: rattelser.filter((entry) => corrected.includes(entry.correction_of_id)) }
      // The paged fallback read of the quarter's verifikat.
      return {
        data: ENTRIES.map(({ lines, ...entry }) => ({
          ...entry,
          journal_entry_lines: lines.map(({ account_number, debit_amount, credit_amount }) => ({ account_number, debit_amount, credit_amount })),
        })),
      }
    },
    journal_entry_lines: (chain: Chain) => {
      if (!inArg(chain, 'account_number')?.includes('3110')) return { data: [{ id: 'l0', journal_entry_id: 'e0' }] }
      const asked = inArg(chain, 'journal_entry_id') ?? []
      return { data: [{ id: 'l9', journal_entry_id: 'dutch', account_number: '3110' }].filter((line) => asked.includes(line.journal_entry_id)) }
    },
  })
  return mock
}

const LOG = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  fetchEcbEuroRate.mockImplementation(async (currency: string, date: string) => ({
    ok: true,
    rate: { currency, rate: date === '2026-09-30' ? 11.331 : 10.9, date },
  }))
})

describe('generateOssUnderlag', () => {
  it('reads the quarter\'s OSS verifikat, their orders and the refunded orders\' quarters, and converts at the ECB rates', async () => {
    const { supabase, findCall } = mockSupabase({ data: ENTRIES })

    const result = await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)

    expect(findCall('rpc:get_entries_with_account_lines', 'rpc')?.[0]).toEqual({
      p_company_id: 'company-1',
      p_start: '2026-07-01',
      p_end: '2026-09-30',
      p_accounts: ['2670', '3106'],
      p_statuses: ['posted', 'reversed'],
      p_all_lines: false,
    })
    expect(result.rows).toEqual([
      { country: 'DE', supply: 'goods', vat_rate: 19, net_eur: 88.25, vat_eur: 16.77, net_sek: 1000, vat_sek: 190, order_count: 1, voucher_count: 0, rate_mismatch: false },
    ])
    expect(result.corrections).toEqual([
      // -38 / 10.9 at the Q2 rate.
      { country: 'DE', period: { year: 2026, quarter: 2, label: 'Q2 2026' }, vat_eur: -3.49, vat_sek: -38, refund_count: 1, voucher_count: 0 },
    ])
    expect(result.ledger_vat_sek).toBe(152)
    expect(result.unaccounted).toEqual([])
    // Orders on the shared pair: no account names a country, and none waits for one.
    expect(result.accounts).toEqual([])
    expect(fetchEcbEuroRate.mock.calls).toEqual([
      ['SEK', '2026-06-30'],
      ['SEK', '2026-09-30'],
    ])
  })

  it('leaves the accounts of a VAT registration abroad out, also when a country rule books orders on them', async () => {
    const rule = { country: 'NL', mode: 'accounts', vat_rate: 21, revenue_account: '3110', vat_account: '2680' }
    const accountsRead = async (registeredAbroad: string[]) => {
      const chart = {
        sales: SHARED_CHART.sales,
        class26: [
          ...SHARED_CHART.class26,
          { account_number: '2680', account_name: 'Utgående moms Nederländerna', oss_country: null, oss_vat_rate: null },
        ],
      }
      const { supabase, findCall } = mockSupabase({ data: [] }, chart, [], [rule], [], [], registeredAbroad)
      await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)
      return (findCall('rpc:get_entries_with_account_lines', 'rpc')?.[0] as { p_accounts: string[] }).p_accounts
    }
    expect(await accountsRead([])).toEqual(expect.arrayContaining(['2670', '2680', '3106', '3110']))
    expect(await accountsRead(['2680', '3110'])).toEqual(['2670', '3106'])
  })

  it('gives no OSS advice for an order booked under a VAT registration in its own country', async () => {
    const dutch = {
      ...ORDER, id: 'o9', order_number: '#1009', customer_country: 'NL', customer_country_taxed: true,
      vat_breakdown: [{ rate: 21, net: 840, tax: 176.4 }], journal_entry_id: 'dutch',
    }
    const warningsWith = async (order: typeof dutch, registeredAbroad: string[], rattelser: Array<{ id: string; correction_of_id: string }> = []) => {
      const { supabase } = mockSupabase({ data: ENTRIES }, SHARED_CHART, undefined, [], [order], [], registeredAbroad, rattelser)
      return (await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)).warnings.map((w) => w.code)
    }
    expect(await warningsWith(dutch, [])).toContain('foreign_vat_not_oss')
    expect(await warningsWith(dutch, ['2680', '3110'])).not.toContain('foreign_vat_not_oss')

    // The order keeps its link to the verifikat it was first booked on: what counts is the rättelse of the rättelse.
    const first = { ...dutch, journal_entry_id: 'first' }
    expect(await warningsWith(first, ['2680', '3110'])).toContain('foreign_vat_not_oss')
    expect(await warningsWith(first, ['2680', '3110'], [
      { id: 'second', correction_of_id: 'first' },
      { id: 'dutch', correction_of_id: 'second' },
    ])).not.toContain('foreign_vat_not_oss')
    expect(await warningsWith(dutch, ['2680', '3110'], [{ id: 'off-the-registration', correction_of_id: 'dutch' }])).toContain('foreign_vat_not_oss')
  })

  it('reads whether an order of the quarter is booked on the OSS accounts in a later quarter', async () => {
    const late = { ...ORDER, id: 'o8', order_number: '#1008', customer_country_taxed: true, status: 'needs_review', is_paid: false }
    const warningsWith = async (
      order: Record<string, unknown>,
      bookedOn: string,
      status = 'posted',
    ) => {
      const { supabase } = mockSupabase({ data: ENTRIES }, SHARED_CHART, [{ id: 'e0', entry_date: bookedOn, status }], [], [order])
      return (await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)).warnings
        .filter((w) => w.order_numbers.includes('#1008'))
        .map((w) => w.code)
    }
    // Held for booking by hand, then marked with the verifikat a person made (e0, on 3106 and 2670).
    const marked = { ...late, journal_entry_id: null, manually_booked_journal_entry_id: 'e0', manually_booked_at: '2026-10-05T08:00:00Z' }
    expect(await warningsWith(marked, '2026-10-05')).toEqual(['booked_later_quarter'])
    expect(await warningsWith(marked, '2026-05-10')).toEqual([])
    // A reversed verifikat books nothing in any quarter: named as before, never passed over.
    expect(await warningsWith(marked, '2026-10-05', 'reversed')).toEqual(['foreign_vat_not_oss'])
    expect(await warningsWith(marked, '2026-05-10', 'reversed')).toEqual(['foreign_vat_not_oss'])
    // Not on the OSS accounts.
    expect(await warningsWith({ ...late, journal_entry_id: 'first' }, '2026-10-05')).toEqual(['foreign_vat_not_oss'])
  })

  it('reads goods or services on an order marked as booked by hand too', async () => {
    const marked = (id: string, entryId: string, answer: Record<string, unknown>) => ({
      ...ORDER, id, order_number: `#${id}`, journal_entry_id: null, manually_booked_journal_entry_id: entryId, manually_booked_at: '2026-08-16T10:00:00Z', ...answer,
    })
    const { supabase } = mockSupabase(
      { data: ['e3', 'e4'].map((id) => ({ ...ENTRIES[0], id, source_type: 'manual', source_id: null })) },
      SHARED_CHART,
      [],
      [],
      [],
      [marked('o3', 'e3', {}), marked('o4', 'e4', { ships_nothing: true, ships_everything: false })],
    )

    const result = await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)

    expect(result.rows.map((row) => [row.country, row.supply, row.vat_sek, row.order_count])).toEqual([
      ['DE', 'goods', 190, 1],
      ['DE', 'services', 190, 1],
    ])
  })

  it('places the verifikat that book no order by the country their accounts name, and reads the quarter a storno corrects', async () => {
    const chart = {
      sales: [
        { account_number: '3149', account_name: 'Försäljning OSS Tyskland 19 %', oss_country: 'DE', oss_vat_rate: 19 },
        { account_number: '3150', account_name: 'Försäljning OSS Frankrike 20 %', oss_country: null, oss_vat_rate: null },
      ],
      class26: [
        { account_number: '2650', account_name: 'Redovisningskonto för moms', oss_country: 'DE', oss_vat_rate: null },
        { account_number: '2671', account_name: 'Utgående moms OSS Tyskland', oss_country: 'DE', oss_vat_rate: null },
        { account_number: '2672', account_name: 'Utgående moms OSS Frankrike', oss_country: null, oss_vat_rate: null },
      ],
    }
    const line = (account_number: string, value: number) =>
      value >= 0 ? { account_number, debit_amount: 0, credit_amount: value } : { account_number, debit_amount: -value, credit_amount: 0 }
    const manual = (id: string, voucher_number: number, lines: unknown[], extra: Record<string, unknown> = {}) => ({
      id, voucher_series: 'A', voucher_number, entry_date: '2026-08-15', description: `Faktura ${voucher_number}`,
      status: 'posted', source_type: 'manual', source_id: null, reverses_id: null, correction_of_id: null, lines, ...extra,
    })
    const { supabase, findCall } = mockSupabase(
      {
        data: [
          manual('m1', 21, [line('3149', 1000), line('2671', 190)]),
          manual('m2', 22, [line('3149', -500), line('2671', -95)], { reverses_id: 'q2' }),
          manual('m3', 23, [line('3150', 300)]),
        ],
      },
      chart,
      [{ id: 'q2', entry_date: '2026-06-01' }],
    )

    const result = await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)

    // 2650 never holds OSS VAT, whatever its row says; 2672 names no country yet.
    expect((findCall('rpc:get_entries_with_account_lines', 'rpc')?.[0] as { p_accounts: string[] }).p_accounts).toEqual(['2670', '2671', '3149', '3150'])
    expect(result.rows).toEqual([
      { country: 'DE', supply: null, vat_rate: 19, net_eur: 88.25, vat_eur: 16.77, net_sek: 1000, vat_sek: 190, order_count: 0, voucher_count: 1, rate_mismatch: false },
    ])
    expect(result.corrections).toEqual([
      { country: 'DE', period: { year: 2026, quarter: 2, label: 'Q2 2026' }, vat_eur: -8.72, vat_sek: -95, refund_count: 0, voucher_count: 1 },
    ])
    expect(result.unaccounted.map((voucher) => voucher.journal_entry_id)).toEqual(['m3'])
    expect(result.accounts).toEqual([
      { account_number: '2671', account_name: 'Utgående moms OSS Tyskland', kind: 'vat', country: 'DE', vat_rate: null, suggested_country: null, suggested_vat_rate: null, blocks_vouchers: false },
      { account_number: '2672', account_name: 'Utgående moms OSS Frankrike', kind: 'vat', country: null, vat_rate: null, suggested_country: 'FR', suggested_vat_rate: null, blocks_vouchers: false },
      { account_number: '3149', account_name: 'Försäljning OSS Tyskland 19 %', kind: 'sales', country: 'DE', vat_rate: 19, suggested_country: null, suggested_vat_rate: null, blocks_vouchers: false },
      { account_number: '3150', account_name: 'Försäljning OSS Frankrike 20 %', kind: 'sales', country: null, vat_rate: null, suggested_country: 'FR', suggested_vat_rate: 20, blocks_vouchers: true },
    ])
  })

  it('reads a VAT account a country rule names for one country as that country\'s, so its VAT stays with it', async () => {
    const chart = {
      sales: [
        { account_number: '3149', account_name: 'Försäljning OSS Tyskland 19 %', oss_country: 'DE', oss_vat_rate: 19 },
        { account_number: '3150', account_name: 'Försäljning OSS Frankrike 20 %', oss_country: 'FR', oss_vat_rate: 20 },
      ],
      // Neither VAT account names a country on its own row: the rules do.
      class26: [
        { account_number: '2671', account_name: 'Moms 1', oss_country: null, oss_vat_rate: null },
        { account_number: '2672', account_name: 'Moms 2', oss_country: null, oss_vat_rate: null },
      ],
    }
    const rules = [
      { country: 'DE', vat_rate: null, mode: 'accounts', revenue_account: '3149', vat_account: '2671' },
      { country: 'FR', vat_rate: null, mode: 'accounts', revenue_account: '3150', vat_account: '2672' },
    ]
    const line = (account_number: string, value: number) => ({ account_number, debit_amount: 0, credit_amount: value })
    const { supabase } = mockSupabase(
      {
        data: [
          {
            id: 'm1', voucher_series: 'A', voucher_number: 31, entry_date: '2026-08-15', description: 'Faktura 31',
            status: 'posted', source_type: 'manual', source_id: null, reverses_id: null, correction_of_id: null,
            // Germany's VAT is booked 10 kr too high; France's is right.
            lines: [line('3149', 1000), line('3150', 500), line('2671', 200), line('2672', 100)],
          },
        ],
      },
      chart,
      [],
      rules,
    )

    const result = await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)

    // Shared between the two, the 10 kr would spread over both rows and mark both.
    expect(result.rows.map((row) => [row.country, row.vat_sek, row.rate_mismatch])).toEqual([
      ['DE', 200, true],
      ['FR', 100, false],
    ])
    expect(result.unaccounted).toEqual([])
  })

  it('reads the same verifikat the paged way on a database without get_entries_with_account_lines', async () => {
    const { supabase, findCalls } = mockSupabase({ data: null, error: { code: 'PGRST202', message: 'not found' } })

    const result = await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)

    expect(findCalls('journal_entries', 'select').map((args) => String(args[0]))).toContainEqual(
      expect.stringContaining('journal_entry_lines!inner'),
    )
    expect(result.rows).toHaveLength(1)
    expect(result.corrections).toHaveLength(1)
  })

  it('looks for the quarter\'s unbooked EU orders among Shopify, WooCommerce, Nyehandel and api rows to other EU countries', async () => {
    const { supabase, findCalls } = mockSupabase({ data: ENTRIES })

    await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)

    const countries = findCalls('webshop_orders', 'in').find((args) => args[0] === 'customer_country')?.[1] as string[]
    expect(countries).toContain('DE')
    expect(countries).not.toContain('SE')
    const platforms = findCalls('webshop_orders', 'in').find((args) => args[0] === 'platform')?.[1] as string[]
    expect([...platforms].sort()).toEqual(['api', 'nyehandel', 'shopify', 'woocommerce'])
    // Paid in the quarter, or (unpaid) ordered in it.
    expect(findCalls('webshop_orders', 'gte')).toEqual([['paid_date', '2026-07-01'], ['order_date', '2026-07-01']])
    expect(findCalls('webshop_orders', 'lte')).toEqual([['paid_date', '2026-09-30'], ['order_date', '2026-09-30']])
    expect(findCalls('webshop_orders', 'is')).toEqual([['paid_date', null]])
  })
})

describe('generateOssUnderlag: the orders it reads', () => {
  it('asks for hidden_at wherever it reads whole orders, or a hidden one would be named as one to book', async () => {
    const { supabase, findCalls } = mockSupabase({ data: ENTRIES })

    await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)

    const whole = findCalls('webshop_orders', 'select').map(([columns]) => String(columns)).filter((c) => c.includes('vat_breakdown'))
    // Linked to the quarter's verifikat (booked, marked) and the quarter's own (paid, undated).
    expect(whole).toHaveLength(4)
    for (const columns of whole) expect(columns.split(', ')).toContain('hidden_at')
  })
})

describe('generateOssUnderlag: more rows than one read answers', () => {
  /** As PostgREST answers: the asked-for range in id order, and never more than 1000 rows. */
  const page = (chain: Chain, rows: Array<Record<string, unknown>>) => {
    const ordered = chain.some((call) => call.method === 'order' && call.args[0] === 'id')
      ? [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)))
      : rows
    const [from = 0, to = 999] = (chain.find((call) => call.method === 'range')?.args ?? []) as number[]
    return { data: ordered.slice(from, Math.min(to + 1, from + 1000)) }
  }
  const orders = (prefix: string, count: number, link: Record<string, unknown>) =>
    Array.from({ length: count }, (_, i) => ({
      ...ORDER, id: `${prefix}${String(i).padStart(5, '0')}`, order_number: `#${prefix}${i}`, journal_entry_id: null, ...link,
      vat_breakdown: [{ rate: 19, net: 100, tax: 19 }], total: 119, total_tax: 19,
    }))
  const dayVoucher = (id: string, count: number) => ({
    ...ENTRIES[0], id, source_id: null,
    lines: [
      { id: `${id}-1`, account_number: '2670', debit_amount: 0, credit_amount: 19 * count },
      { id: `${id}-2`, account_number: '3106', debit_amount: 0, credit_amount: 100 * count },
    ],
  })
  const read = async (entries: unknown[], linked: Array<Record<string, unknown>>, paged: { entries: Array<Record<string, unknown>>; lines: Array<Record<string, unknown>> } | null = null) => {
    const { supabase } = createTableMockSupabase({
      vat_registration_accounts: { data: [] },
      chart_of_accounts: (chain: Chain) => ({ data: likeArg(chain, 'account_number') === '26%' ? SHARED_CHART.class26 : SHARED_CHART.sales }),
      webshop_store_settings: { data: [] },
      'rpc:get_entries_with_account_lines': paged ? { data: null, error: { code: 'PGRST202', message: 'not found' } } : { data: entries },
      webshop_orders: (chain: Chain) => {
        for (const link of ['journal_entry_id', 'manually_booked_journal_entry_id']) {
          const ids = inArg(chain, link)
          if (ids) return page(chain, linked.filter((order) => ids.includes(order[link])))
        }
        return { data: [] }
      },
      journal_entries: (chain: Chain) => (chain.some((call) => call.method === 'gte') ? page(chain, paged?.entries ?? []) : { data: [] }),
      journal_entry_lines: (chain: Chain) => page(chain, paged?.lines ?? []),
    })
    return generateOssUnderlag(supabase as never, 'company-1', 2026, 4)
  }

  it('counts every order of the verifikat it reads together, booked and marked as booked', async () => {
    const result = await read(
      [dayVoucher('d1', 1200), dayVoucher('d2', 2100)],
      [...orders('b', 1200, { journal_entry_id: 'd1' }), ...orders('m', 2100, { manually_booked_journal_entry_id: 'd2' })],
    )
    expect(result.rows.map((row) => [row.country, row.order_count, row.vat_sek])).toEqual([['DE', 3300, 62700]])
    expect(result.totals.vat_sek).toBe(result.ledger_vat_sek)
    expect(result.warnings).toEqual([])
  })

  it('reads every line of a verifikat on a database without get_entries_with_account_lines', async () => {
    const lines = Array.from({ length: 1500 }, (_, i) => ({
      id: `l${String(i).padStart(5, '0')}`, journal_entry_id: 'v1', account_number: '2670', debit_amount: 0, credit_amount: 1,
    }))
    const { lines: _none, ...entry } = dayVoucher('v1', 1)
    const result = await read([], [], { entries: [{ ...entry, journal_entry_lines: lines.slice(0, 1000) }], lines })
    expect(result.ledger_vat_sek).toBe(1500)
  })
})

describe('generateOssUnderlag: unbooked WooCommerce orders', () => {
  const unbooked = (overrides: Record<string, unknown>) => ({
    ...ORDER,
    journal_entry_id: null,
    paid_date: '2026-08-20',
    order_date: '2026-08-20',
    ...overrides,
  })

  it('warns about a WooCommerce order shipped to another EU country, never one synced on its billing country', async () => {
    const { supabase } = mockSupabase({ data: ENTRIES }, SHARED_CHART, undefined, [], [
      unbooked({ id: 'w1', platform: 'woocommerce', order_number: '#2001', customer_country_taxed: true }),
      // Synced before the sync read the shipping address: its country is
      // the billing country, which does not say where the goods went.
      unbooked({ id: 'w2', platform: 'woocommerce', order_number: '#2002', customer_country_taxed: false }),
      unbooked({ id: 's1', platform: 'shopify', order_number: '#3001', customer_country_taxed: false }),
    ])

    const result = await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)

    const warning = result.warnings.find((w) => w.code === 'unbooked_orders')
    expect(warning?.order_numbers).toEqual(['#2001', '#3001'])
  })

  it('warns about an unbooked order sent over the API with a taxed country in another EU country', async () => {
    const { supabase } = mockSupabase({ data: ENTRIES }, SHARED_CHART, undefined, [], [
      unbooked({ id: 'a1', platform: 'api', order_number: 'A-4001', customer_country_taxed: true }),
    ])

    const result = await generateOssUnderlag(supabase as never, 'company-1', 2026, 3)

    const warning = result.warnings.find((w) => w.code === 'unbooked_orders')
    expect(warning?.order_numbers).toEqual(['A-4001'])
  })
})

describe('getOssUnderlag', () => {
  it('answers OSS_UNDERLAG_FAILED when the ledger cannot be read', async () => {
    const { supabase } = mockSupabase({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const outcome = await getOssUnderlag(
      { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: LOG as never },
      { year: 2026, quarter: 3 },
    )

    expect(outcome).toMatchObject({ ok: false, code: 'OSS_UNDERLAG_FAILED' })
    expect(LOG.error).toHaveBeenCalled()
  })
})
