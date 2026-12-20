/**
 * Goods sold abroad through a kundorder, over a real PostgREST: the country
 * an offert states reaches the order and the invoice the order produces, for
 * an order saved today and for one saved before orders recorded it, whose
 * offert is read through the source_vat embed. A column or an embed PostgREST
 * does not know fails here, where a mocked client answers cheerfully.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { convertToSalesOrder } from '@/lib/sales-orders/convert-to-sales-order'
import { createInvoiceFromSalesOrder } from '@/lib/sales-orders/create-invoice-from-order'
import { transitionSalesOrder } from '@/lib/sales-orders/transitions'
import { updateSalesOrder } from '@/lib/sales-orders/write'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

describe('goods sold abroad from offert through kundorder to faktura', () => {
  const supabase = createToolPgClient()
  let companyId: string
  let userId: string

  beforeAll(async () => {
    ;({ companyId, userId } = await seedCompany())
  })

  async function insertCustomer(country: string): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country)
       VALUES ($1, $2, $3, 'Kund ${country}', 'non_eu_business', $4)`,
      [id, userId, companyId, country],
    )
    return id
  }

  /** The order made of an offert for goods delivered to the United States. */
  async function exportOrder(): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, document_type, invoice_date, due_date,
          valid_until, quote_status, currency, subtotal, vat_amount, total, vat_treatment, vat_rate,
          moms_ruta, status, vat_treatment_override, delivery_country)
       VALUES ($1, $2, $3, $4, $5, 'quote', '2026-09-01', '2026-09-30', '2026-09-30', 'open', 'SEK',
               1000, 0, 1000, 'export', 0, '36', 'sent', 'export', 'US')`,
      [id, userId, companyId, await insertCustomer('US'), `OF-${id.slice(0, 8)}`],
    )
    await getPool().query(
      `INSERT INTO public.invoice_items
         (id, invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount)
       VALUES ($1, $2, 0, 'Pallställ', 1, 'st', 1000, 1000, 0, 0)`,
      [randomUUID(), id],
    )
    const converted = await convertToSalesOrder(supabase, { companyId, userId, invoiceId: id })
    if (!converted.ok) throw new Error(`convert failed: ${JSON.stringify(converted)}`)
    return converted.order.id
  }

  async function invoiceFrom(orderId: string) {
    const confirmed = await transitionSalesOrder(supabase, { companyId, orderId, action: 'confirm' })
    if (!confirmed.ok) throw new Error(`confirm failed: ${JSON.stringify(confirmed)}`)
    const invoiced = await createInvoiceFromSalesOrder(supabase, { companyId, userId, orderId, input: {} })
    if (!invoiced.ok) return invoiced
    const { rows } = await getPool().query(
      'SELECT vat_treatment, moms_ruta, delivery_country FROM public.invoices WHERE id = $1',
      [invoiced.invoice.id],
    )
    return rows[0]
  }

  const goodsExport = { vat_treatment: 'export', moms_ruta: '36', delivery_country: 'US' }
  const forget = (orderId: string) =>
    getPool().query('UPDATE public.sales_orders SET vat_statement = NULL WHERE id = $1', [orderId])

  it("keeps the offert's goods export on the order and its invoice", async () => {
    const orderId = await exportOrder()
    const { rows } = await getPool().query('SELECT vat_statement FROM public.sales_orders WHERE id = $1', [orderId])
    expect(rows[0].vat_statement).toEqual({ vat_treatment: 'export', delivery_country: 'US' })
    expect(await invoiceFrom(orderId)).toEqual(goodsExport)
  })

  it('reads the offert for an order saved before orders recorded it', async () => {
    const orderId = await exportOrder()
    await forget(orderId)
    expect(await invoiceFrom(orderId)).toEqual(goodsExport)
  })

  it('asks where the goods go when the order gets another customer, and follows the answer', async () => {
    const orderId = await exportOrder()
    const customer_id = await insertCustomer('NO')
    const move = (input: { delivery_country?: string | null }) =>
      updateSalesOrder(supabase, { companyId, orderId, input: { customer_id, ...input } })

    expect(await move({})).toMatchObject({ ok: false, code: 'SALES_ORDER_GOODS_DESTINATION_REQUIRED' })
    expect(await move({ delivery_country: 'NO' })).toMatchObject({ ok: true })
    expect(await invoiceFrom(orderId)).toEqual({ ...goodsExport, delivery_country: 'NO' })
  })
})
