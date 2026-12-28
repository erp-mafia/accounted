/**
 * What the invoice of a paid webshop order asks for: the amount the store was
 * paid. The invoice builder is the real one, since the order's rows are sent
 * to it without VAT and their VAT is worked out again; only the reads are
 * mocked.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeCustomer } from '@/tests/helpers'
import { getAmountToPay } from '@/lib/bookkeeping/invoice-rounding'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import type { Invoice } from '@/types'

vi.mock('@/lib/webshop-orders/same-order', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webshop-orders/same-order')>()),
  sameOrderRefusalOf: vi.fn(async () => null),
}))

import { createInvoiceFromWebshopOrder } from '../create-from-webshop-order'

/** One product, sold at a price with its VAT in it, as a store sells it. */
function paidOrder(total: number, rate: number) {
  const tax = roundOre((total * rate) / (100 + rate))
  return {
    id: 'order-1', company_id: 'company-1', platform: 'shopify', store_scope: 'butik.myshopify.com', store_label: 'Butiken',
    row_type: 'order', order_number: '#1042', status: 'paid', is_paid: true, order_date: '2026-10-13', paid_date: '2026-10-14',
    currency: 'SEK', total, total_tax: tax, total_sek: total,
    vat_breakdown: [{ rate, net: roundOre(total - tax), tax }],
    line_items: [{ name: 'Bok', quantity: 1, total: roundOre(total - tax), total_tax: tax, vat_rate: rate }],
    customer_name: 'Kim Köpare', customer_company: null, customer_email: 'kim@kopare.test', customer_country: 'SE',
    journal_entry_id: null, invoice_id: null, legacy_transaction_id: null, manually_booked_at: null, hidden_at: null,
    updated_at: '2026-10-14T08:15:00.123456+00:00',
  }
}

async function invoiceOf(order: ReturnType<typeof paidOrder>) {
  const { supabase, findCall } = createTableMockSupabase({
    webshop_orders: [{ data: order }, { data: [{ id: order.id }] }],
    customers: { data: makeCustomer({ id: 'customer-1', customer_type: 'individual', country: 'SE' }) },
    company_settings: { data: { vat_registered: true, accounting_method: 'cash' } },
    invoices: { data: { id: 'invoice-1' } },
    invoice_items: { data: null },
  })
  const outcome = await createInvoiceFromWebshopOrder(
    { supabase: supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('test') } as never,
    order.id,
    { customer_id: 'customer-1', paid_at_issue: true } as never,
  )
  expect(outcome).toMatchObject({ ok: true })
  return findCall('invoices', 'insert')![0] as Pick<Invoice, 'total' | 'currency' | 'ore_rounding'>
}

describe('the invoice of a paid webshop order asks for what the store was paid', () => {
  it.each([
    [131, 6, 130.99],
    [250, 12, 250],
    [1250, 25, 1250],
    [687.5, 25, 687.5],
    [99.9, 25, 99.9],
    [79.2, 6, 79.2],
  ])('%s kr with VAT at rate %s, whose rows come to %s', async (paid, rate, rows) => {
    const invoice = await invoiceOf(paidOrder(paid, rate))

    expect(invoice.total).toBe(rows)
    expect(getAmountToPay(invoice, { ore_rounding: true }).toPay).toBe(paid)
  })
})
