import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createFakeDb } from '@/lib/pos-sales/__tests__/fake-db'
import {
  KUSTOM_SHOP_FEEDS,
  readSameOrderRefusals,
  sameOrderRefusal,
  sameOrderRefusalOf,
  sameOrderSourceOf,
  type SameOrderRow,
} from '../same-order'

const COMPANY = 'company-1'

const EARLY = '2026-11-01T10:00:00Z'
const LATE = '2026-11-02T10:00:00Z'

const kustom = (over: Partial<SameOrderRow> = {}): SameOrderRow => ({ source: 'kustom', posted: false, markedAt: null, closed: false, ...over })
const shop = (over: Partial<SameOrderRow> = {}): SameOrderRow => ({ source: 'shop', posted: false, markedAt: null, closed: false, ...over })

describe('sameOrderSourceOf', () => {
  it('puts Kustom on one side and the shop feeds on the other, and no other platform on either', () => {
    expect(sameOrderSourceOf('kustom')).toBe('kustom')
    for (const platform of KUSTOM_SHOP_FEEDS) expect(sameOrderSourceOf(platform)).toBe('shop')
    expect(KUSTOM_SHOP_FEEDS).toEqual(['woocommerce', 'shopify', 'nyehandel', 'api'])
    expect(sameOrderSourceOf('zettle')).toBeNull()
  })
})

describe('sameOrderRefusal', () => {
  it('lets a row book when the other source has no row of its order number', () => {
    expect(sameOrderRefusal('kustom', [kustom()])).toBeNull()
    expect(sameOrderRefusal('shop', [shop(), shop({ posted: true })])).toBeNull()
  })

  it('refuses the other source once one has posted a row of the order, either way round', () => {
    expect(sameOrderRefusal('shop', [shop(), kustom({ posted: true })])).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
    expect(sameOrderRefusal('kustom', [kustom(), shop({ posted: true })])).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
  })

  it("keeps an order the Kustom report booked first with Kustom: its return books there, the shop's rows do not", () => {
    const rows = [kustom({ posted: true }), kustom(), shop(), shop()]
    expect(sameOrderRefusal('kustom', rows)).toBeNull()
    expect(sameOrderRefusal('shop', rows)).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
  })

  it("keeps it with Kustom when a person marks the shop's copy as booked: a mark does not outrank a posted row", () => {
    const rows = [kustom({ posted: true }), kustom(), shop({ markedAt: EARLY }), shop()]
    expect(sameOrderRefusal('kustom', rows)).toBeNull()
    expect(sameOrderRefusal('shop', rows)).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
    // The mirror: the shop posted, the Kustom copy marked.
    const mirror = [shop({ posted: true }), shop(), kustom({ markedAt: EARLY }), kustom()]
    expect(sameOrderRefusal('shop', mirror)).toBeNull()
    expect(sameOrderRefusal('kustom', mirror)).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
  })

  it('with nothing posted, gives the order to the source a person marked as booked', () => {
    const rows = [kustom(), shop({ markedAt: EARLY }), shop()]
    expect(sameOrderRefusal('shop', rows)).toBeNull()
    expect(sameOrderRefusal('kustom', rows)).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
    const kustomMarked = [kustom({ markedAt: EARLY }), kustom(), shop()]
    expect(sameOrderRefusal('kustom', kustomMarked)).toBeNull()
    expect(sameOrderRefusal('shop', kustomMarked)).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
  })

  it('books nothing more of an order both sources have booked already, until one is corrected', () => {
    const posted = [kustom({ posted: true }), shop({ posted: true }), kustom(), shop()]
    expect(sameOrderRefusal('kustom', posted)).toBe('WEBSHOP_ORDER_BOOKED_FROM_BOTH_SOURCES')
    expect(sameOrderRefusal('shop', posted)).toBe('WEBSHOP_ORDER_BOOKED_FROM_BOTH_SOURCES')
  })

  it('with marks on both sides and nothing posted, gives the order to the side marked first', () => {
    // The Kustom sale booked by hand first; a return marked later on the shop's side.
    const kustomFirst = [kustom({ markedAt: EARLY }), shop({ markedAt: LATE }), shop()]
    expect(sameOrderRefusal('shop', kustomFirst)).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
    expect(sameOrderRefusal('kustom', kustomFirst)).toBeNull()
    // The shop's sale marked first; a Kustom refund marked later.
    const shopFirst = [shop({ markedAt: EARLY }), kustom({ markedAt: LATE }), shop()]
    expect(sameOrderRefusal('shop', shopFirst)).toBeNull()
    expect(sameOrderRefusal('kustom', shopFirst)).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
    // The same moment goes to the shop.
    const together = [shop({ markedAt: EARLY }), kustom({ markedAt: EARLY })]
    expect(sameOrderRefusal('shop', together)).toBeNull()
    expect(sameOrderRefusal('kustom', together)).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
  })

  it("gives an order nobody has booked to the shop's feed, whichever row arrived first", () => {
    const rows = [kustom(), shop()]
    expect(sameOrderRefusal('shop', rows)).toBeNull()
    expect(sameOrderRefusal('kustom', rows)).toBe('WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED')
  })

  it("gives it to Kustom only when a person closed every row the feed holds of it (hidden or voided)", () => {
    expect(sameOrderRefusal('kustom', [kustom(), shop({ closed: true }), shop({ closed: true })])).toBeNull()
    expect(sameOrderRefusal('kustom', [kustom(), shop({ closed: true }), shop()])).toBe('WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED')
  })
})

let seq = 0
function stored(platform: string, orderNumber: string, over: Record<string, unknown> = {}) {
  seq += 1
  return {
    id: `row-${seq}`,
    company_id: COMPANY,
    platform,
    order_number: orderNumber,
    row_type: 'order',
    status: 'paid',
    is_paid: true,
    journal_entry_id: null,
    manually_booked_at: null,
    manually_voided: false,
    invoice_id: null,
    hidden_at: null,
    legacy_transaction_id: null,
    ...over,
  }
}

function db(rows: Record<string, unknown>[], entries: Record<string, unknown>[] = [], transactions: Record<string, unknown>[] = []) {
  const fake = createFakeDb({ webshop_orders: rows, journal_entries: entries, transactions })
  return { fake, supabase: fake.client as unknown as SupabaseClient }
}

describe('readSameOrderRefusals', () => {
  it('reads the booking state of both sources per order number and answers only the refused numbers', async () => {
    const { supabase } = db(
      [
        // 1001: booked from Kustom, the shop's copy arrived later.
        stored('kustom', '1001', { journal_entry_id: 'je-k' }),
        stored('woocommerce', '1001'),
        // 1002: both open.
        stored('kustom', '1002'),
        stored('shopify', '1002'),
        // 1003: marked as booked in the shop's row.
        stored('kustom', '1003'),
        stored('api', '1003', { manually_booked_at: '2026-11-01T10:00:00Z' }),
        // 1004: Kustom only.
        stored('kustom', '1004'),
        // 1005: the shop's row was booked in the transactions feed the Orders page replaced.
        stored('kustom', '1005'),
        stored('woocommerce', '1005', { legacy_transaction_id: 'txn-1' }),
        // 1006: booked from Kustom, and the shop's copy marked as booked to clear it.
        stored('kustom', '1006', { journal_entry_id: 'je-k' }),
        stored('woocommerce', '1006', { manually_booked_at: '2026-11-01T10:00:00Z' }),
        stored('woocommerce', '1006', { row_type: 'refund', status: 'refund' }),
        // Another company's shop row of 1004 is not this company's order.
        stored('woocommerce', '1004', { company_id: 'company-2' }),
      ],
      [{ id: 'je-k', company_id: COMPANY, status: 'posted', voucher_series: 'A', fiscal_period_id: 'fp-1' }],
      [{ id: 'txn-1', company_id: COMPANY, journal_entry_id: 'je-t' }],
    )
    const kustomSide = await readSameOrderRefusals(supabase, COMPANY, 'kustom', ['1001', '1002', '1003', '1004', '1005', '1006'])
    expect(Object.fromEntries(kustomSide)).toEqual({
      '1002': 'WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED',
      '1003': 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
      '1005': 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
    })
    const shopSide = await readSameOrderRefusals(supabase, COMPANY, 'shop', ['1001', '1002', '1003', '1005', '1006'])
    expect(Object.fromEntries(shopSide)).toEqual({
      '1001': 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
      '1006': 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
    })
  })

  it('counts a verifikat a plain storno reversed as not booked, and one a rättelse replaced as booked', async () => {
    const entries = [
      { id: 'je-rev', company_id: COMPANY, status: 'reversed', voucher_series: 'A', fiscal_period_id: 'fp-1', correction_of_id: null },
      { id: 'je-fixed', company_id: COMPANY, status: 'reversed', voucher_series: 'A', fiscal_period_id: 'fp-1', correction_of_id: null },
      { id: 'je-corr', company_id: COMPANY, status: 'posted', voucher_series: 'A', fiscal_period_id: 'fp-1', correction_of_id: 'je-fixed' },
    ]
    const { supabase } = db(
      [stored('kustom', '2001', { journal_entry_id: 'je-rev' }), stored('shopify', '2001'), stored('kustom', '2002', { journal_entry_id: 'je-fixed' }), stored('shopify', '2002')],
      entries,
    )
    expect(Object.fromEntries(await readSameOrderRefusals(supabase, COMPANY, 'shop', ['2001', '2002']))).toEqual({
      '2002': 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
    })
  })

  it('counts a row as posted by its links, also when the Orders page shows it hidden or voided', async () => {
    const { supabase } = db(
      [
        // Hidden, but booked in the transactions feed the Orders page replaced.
        stored('kustom', '6001'),
        stored('woocommerce', '6001', { hidden_at: '2026-11-01T10:00:00Z', legacy_transaction_id: 'txn-booked' }),
        // Voided, but invoiced.
        stored('kustom', '6002'),
        stored('woocommerce', '6002', { manually_booked_at: '2026-11-01T10:00:00Z', manually_voided: true, invoice_id: 'inv-1' }),
        // Hidden, and its transactions-feed row was never booked there: closed.
        stored('kustom', '6003'),
        stored('woocommerce', '6003', { hidden_at: '2026-11-01T10:00:00Z', legacy_transaction_id: 'txn-open' }),
      ],
      [],
      [
        { id: 'txn-booked', company_id: COMPANY, journal_entry_id: 'je-t' },
        { id: 'txn-open', company_id: COMPANY, journal_entry_id: null },
      ],
    )
    expect(Object.fromEntries(await readSameOrderRefusals(supabase, COMPANY, 'kustom', ['6001', '6002', '6003']))).toEqual({
      '6001': 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
      '6002': 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
    })
  })

  it("counts an invoiced row as booked and a hidden or voided one as closed", async () => {
    const { supabase } = db([
      stored('kustom', '3001'),
      stored('woocommerce', '3001', { invoice_id: 'inv-1' }),
      stored('kustom', '3002'),
      stored('woocommerce', '3002', { hidden_at: '2026-11-01T10:00:00Z' }),
      stored('woocommerce', '3002', { row_type: 'refund', status: 'refund', manually_booked_at: '2026-11-01T10:00:00Z', manually_voided: true }),
    ])
    expect(Object.fromEntries(await readSameOrderRefusals(supabase, COMPANY, 'kustom', ['3001', '3002']))).toEqual({
      '3001': 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE',
    })
  })

  it('asks nothing for no order numbers, and only the other source when it has none of them', async () => {
    const { fake } = db([stored('woocommerce', '4001')])
    const reads: string[] = []
    const client = {
      from: (table: string) => {
        reads.push(table)
        return (fake.client as { from: (t: string) => unknown }).from(table)
      },
    } as unknown as SupabaseClient
    expect((await readSameOrderRefusals(client, COMPANY, 'shop', [])).size).toBe(0)
    expect(reads).toEqual([])
    expect((await readSameOrderRefusals(client, COMPANY, 'shop', ['4001'])).size).toBe(0)
    expect(reads).toEqual(['webshop_orders'])
  })

  it('throws when a read fails, so a door refuses rather than guesses', async () => {
    const failing = {
      from: () => {
        const chain: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'in', 'order', 'range']) chain[m] = () => chain
        chain.then = (resolve: (v: unknown) => void) => resolve({ data: null, error: { message: 'boom' } })
        return chain
      },
    } as unknown as SupabaseClient
    await expect(readSameOrderRefusals(failing, COMPANY, 'kustom', ['1'])).rejects.toThrow()
  })
})

describe('sameOrderRefusalOf', () => {
  it('answers for one row by its platform and order number, and nothing for a platform no other source repeats', async () => {
    const { supabase } = db([stored('kustom', '5001'), stored('shopify', '5001'), stored('zettle', '5001')])
    expect(await sameOrderRefusalOf(supabase, COMPANY, { platform: 'kustom', order_number: '5001' })).toBe(
      'WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED',
    )
    expect(await sameOrderRefusalOf(supabase, COMPANY, { platform: 'shopify', order_number: '5001' })).toBeNull()
    expect(await sameOrderRefusalOf(supabase, COMPANY, { platform: 'zettle', order_number: '5001' })).toBeNull()
  })
})
