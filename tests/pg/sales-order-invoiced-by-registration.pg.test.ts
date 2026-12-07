import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany, insertPostedJournalEntry } from './fixtures'

// pg-real coverage for 20261207120500_sales_order_invoiced_by_registration:
// an invoice registered from the books (issued, with a verifikat, no lines)
// that points at a kundorder through invoices.sales_order_id invoices the
// order in full. The derived quantity, the over-invoice guard and the
// completion triggers all read it; a draft, an unbooked invoice or one with
// lines is never read by its header.

type OrderStatus = 'draft' | 'confirmed' | 'completed' | 'cancelled'

async function seedOrder(status: OrderStatus = 'confirmed', quantities: number[] = [10, 3]) {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)
     ON CONFLICT (company_id) DO NOTHING`,
    [userId, companyId],
  )
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Testbrand AB', 'swedish_business')`,
    [customerId, userId, companyId],
  )
  const orderId = await insertOrder(companyId, userId, customerId, status)
  const itemIds: string[] = []
  for (const [index, quantity] of quantities.entries()) {
    const itemId = randomUUID()
    await pool.query(
      `INSERT INTO public.sales_order_items
         (id, company_id, sales_order_id, sort_order, line_type, description, quantity, unit, unit_price, vat_rate, line_total)
       VALUES ($1, $2, $3, $4, 'product', 'Konsulttimmar', $5, 'tim', 1000, 25, $6)`,
      [itemId, companyId, orderId, index, quantity, quantity * 1000],
    )
    itemIds.push(itemId)
  }
  return { userId, companyId, fiscalPeriodId, customerId, orderId, itemIds }
}

type Seeded = Awaited<ReturnType<typeof seedOrder>>

async function insertOrder(companyId: string, userId: string, customerId: string, status: OrderStatus): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.sales_orders (id, company_id, user_id, customer_id, status, order_date)
     VALUES ($1, $2, $3, $4, $5, '2026-05-01')`,
    [id, companyId, userId, customerId, status],
  )
  return id
}

async function bookedEntry(s: Seeded): Promise<string> {
  return insertPostedJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.fiscalPeriodId,
    lines: [
      { accountNumber: '1510', debitAmount: 1250, creditAmount: 0 },
      { accountNumber: '3001', debitAmount: 0, creditAmount: 1000 },
      { accountNumber: '2611', debitAmount: 0, creditAmount: 250 },
    ],
  })
}

/** An invoice header pointing at the order. With a verifikat and no lines it is a registration. */
async function insertLinkedInvoice(
  s: Seeded,
  overrides: { status?: string; journalEntryId?: string | null; salesOrderId?: string | null } = {},
): Promise<string> {
  const id = randomUUID()
  const status = overrides.status ?? 'paid'
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, document_type,
        invoice_date, due_date, currency, subtotal, vat_amount, total,
        vat_treatment, vat_rate, moms_ruta, status, sales_order_id, journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, 'invoice',
             '2026-06-01', '2026-07-01', 'SEK', 1000, 250, 1250,
             'standard_25', 25, '05', $6, $7, $8)`,
    [
      id,
      s.userId,
      s.companyId,
      s.customerId,
      status === 'draft' ? null : `R-${id.slice(0, 8)}`,
      status,
      overrides.salesOrderId === undefined ? s.orderId : overrides.salesOrderId,
      overrides.journalEntryId === undefined ? await bookedEntry(s) : overrides.journalEntryId,
    ],
  )
  return id
}

async function insertInvoiceItem(invoiceId: string, quantity: number, salesOrderItemId: string | null): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoice_items
       (id, invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount, sales_order_item_id)
     VALUES ($1, $2, 0, 'Konsulttimmar', $3, 'tim', 1000, $4, 25, $5, $6)`,
    [id, invoiceId, quantity, quantity * 1000, quantity * 250, salesOrderItemId],
  )
  return id
}

async function invoiced(orderId: string): Promise<number[]> {
  const { rows } = await getPool().query<{ invoiced_qty: string }>(
    `SELECT q.invoiced_qty
       FROM public.sales_order_invoiced_quantities(ARRAY[$1::uuid]) q
       JOIN public.sales_order_items soi ON soi.id = q.sales_order_item_id
      ORDER BY soi.sort_order`,
    [orderId],
  )
  return rows.map((row) => Number(row.invoiced_qty))
}

async function statusOf(orderId: string): Promise<string> {
  const { rows } = await getPool().query<{ status: string }>(`SELECT status FROM public.sales_orders WHERE id = $1`, [orderId])
  return rows[0]!.status
}

describe('a registration linked to a kundorder', () => {
  it('invoices every line in full and completes a confirmed order', async () => {
    const s = await seedOrder('confirmed', [10, 3])
    expect(await invoiced(s.orderId)).toEqual([0, 0])

    await insertLinkedInvoice(s)

    expect(await invoiced(s.orderId)).toEqual([10, 3])
    expect(await statusOf(s.orderId)).toBe('completed')
  })

  it('reads the same for a member through RLS, and anon cannot call the rule', async () => {
    const s = await seedOrder('confirmed', [4])
    await insertLinkedInvoice(s)

    const asMember = await withUserContext(s.userId, async (client) => {
      const { rows } = await client.query<{ invoiced_qty: string }>(
        `SELECT invoiced_qty FROM public.sales_order_invoiced_quantities(ARRAY[$1::uuid])`,
        [s.orderId],
      )
      return rows.map((row) => Number(row.invoiced_qty))
    })
    expect(asMember).toEqual([4])

    const { rows } = await getPool().query<{ anon_can: boolean; member_can: boolean }>(
      `SELECT has_function_privilege('anon', 'public.sales_order_invoiced_by_registration(uuid, uuid)', 'EXECUTE') AS anon_can,
              has_function_privilege('authenticated', 'public.sales_order_invoiced_by_registration(uuid, uuid)', 'EXECUTE') AS member_can`,
    )
    expect(rows[0]).toEqual({ anon_can: false, member_can: true })
  })

  it('leaves a draft order a draft until it is confirmed, then completes it', async () => {
    const s = await seedOrder('draft', [2])
    await insertLinkedInvoice(s)

    expect(await statusOf(s.orderId)).toBe('draft')
    expect(await invoiced(s.orderId)).toEqual([2])

    await getPool().query(`UPDATE public.sales_orders SET status = 'confirmed', confirmed_at = now() WHERE id = $1`, [s.orderId])
    await getPool().query(`SELECT public.refresh_sales_order_completion($1)`, [s.orderId])
    expect(await statusOf(s.orderId)).toBe('completed')
  })

  it('reopens the order when the registration is credited or cancelled', async () => {
    for (const status of ['credited', 'cancelled']) {
      const s = await seedOrder('confirmed', [5])
      const invoiceId = await insertLinkedInvoice(s)
      expect(await statusOf(s.orderId)).toBe('completed')

      await getPool().query(`UPDATE public.invoices SET status = $2 WHERE id = $1`, [invoiceId, status])

      expect(await invoiced(s.orderId)).toEqual([0])
      expect(await statusOf(s.orderId)).toBe('confirmed')
    }
  })

  it('reopens the order the link leaves and completes the one it moves to', async () => {
    const s = await seedOrder('confirmed', [5])
    const other = await insertOrder(s.companyId, s.userId, s.customerId, 'confirmed')
    await getPool().query(
      `INSERT INTO public.sales_order_items
         (id, company_id, sales_order_id, sort_order, line_type, description, quantity, unit, unit_price, vat_rate, line_total)
       VALUES ($1, $2, $3, 0, 'product', 'Konsulttimmar', 1, 'tim', 1000, 25, 1000)`,
      [randomUUID(), s.companyId, other],
    )
    const invoiceId = await insertLinkedInvoice(s)
    expect(await statusOf(s.orderId)).toBe('completed')

    await getPool().query(`UPDATE public.invoices SET sales_order_id = $2 WHERE id = $1`, [invoiceId, other])
    expect(await statusOf(s.orderId)).toBe('confirmed')
    expect(await statusOf(other)).toBe('completed')

    await getPool().query(`UPDATE public.invoices SET sales_order_id = NULL WHERE id = $1`, [invoiceId])
    expect(await statusOf(other)).toBe('confirmed')
  })

  it('leaves nothing to invoice: a linked invoice line on the order is refused', async () => {
    const s = await seedOrder('confirmed', [5])
    await insertLinkedInvoice(s)
    const draft = await insertLinkedInvoice(s, { status: 'draft', journalEntryId: null, salesOrderId: s.orderId })

    await expect(insertInvoiceItem(draft, 1, s.itemIds[0]!)).rejects.toThrow(/SALES_ORDER_OVER_INVOICED/)
  })
})

describe('an invoice that is not a registration is not read by its header', () => {
  it('a draft header, as "create invoice" writes it before its lines, invoices nothing', async () => {
    const s = await seedOrder('confirmed', [5])
    const draft = await insertLinkedInvoice(s, { status: 'draft', journalEntryId: null })

    expect(await invoiced(s.orderId)).toEqual([0])
    expect(await statusOf(s.orderId)).toBe('confirmed')

    // The draft's own linked line still counts the usual way.
    await insertInvoiceItem(draft, 2, s.itemIds[0]!)
    expect(await invoiced(s.orderId)).toEqual([2])
  })

  it('an issued invoice without a verifikat invoices nothing', async () => {
    const s = await seedOrder('confirmed', [5])
    await insertLinkedInvoice(s, { status: 'sent', journalEntryId: null })

    expect(await invoiced(s.orderId)).toEqual([0])
    expect(await statusOf(s.orderId)).toBe('confirmed')
  })

  it('an issued invoice with lines counts only the lines linked to the order', async () => {
    const s = await seedOrder('confirmed', [5])
    const invoiceId = await insertLinkedInvoice(s)
    expect(await statusOf(s.orderId)).toBe('completed')

    await insertInvoiceItem(invoiceId, 2, s.itemIds[0]!)

    expect(await invoiced(s.orderId)).toEqual([2])
    expect(await statusOf(s.orderId)).toBe('confirmed')
  })
})
