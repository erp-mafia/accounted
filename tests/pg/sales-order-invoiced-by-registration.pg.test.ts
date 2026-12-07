import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { describe, it, expect } from 'vitest'
import { getClient, getPool, withUserContext } from './setup'
import { seedCompany, insertPostedJournalEntry } from './fixtures'

// pg-real coverage for 20261207120500_sales_order_invoiced_by_registration:
// an invoice registered from the books (issued, with a verifikat, no lines,
// not a credit note) that points at a kundorder through
// invoices.sales_order_id invoices the order in full. The derived quantity,
// the over-invoice guard and the completion triggers all read it; a draft,
// an unbooked invoice, a credit note or an invoice with lines is never read
// by its header. Lines or registrations invoice an order, never both.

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
    itemIds.push(await insertOrderItem(companyId, orderId, index, quantity))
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

async function insertOrderItem(companyId: string, orderId: string, sortOrder: number, quantity: number): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.sales_order_items
       (id, company_id, sales_order_id, sort_order, line_type, description, quantity, unit, unit_price, vat_rate, line_total)
     VALUES ($1, $2, $3, $4, 'product', 'Konsulttimmar', $5, 'tim', 1000, 25, $6)`,
    [id, companyId, orderId, sortOrder, quantity, quantity * 1000],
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
  overrides: { status?: string; journalEntryId?: string | null; salesOrderId?: string | null; total?: number } = {},
): Promise<string> {
  const id = randomUUID()
  const status = overrides.status ?? 'paid'
  const total = overrides.total ?? 1250
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, document_type,
        invoice_date, due_date, currency, subtotal, vat_amount, total,
        vat_treatment, vat_rate, moms_ruta, status, sales_order_id, journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, 'invoice',
             '2026-06-01', '2026-07-01', 'SEK', $6, $7, $8,
             'standard_25', 25, '05', $9, $10, $11)`,
    [
      id,
      s.userId,
      s.companyId,
      s.customerId,
      status === 'draft' ? null : `R-${id.slice(0, 8)}`,
      total * 0.8,
      total * 0.2,
      total,
      status,
      overrides.salesOrderId === undefined ? s.orderId : overrides.salesOrderId,
      overrides.journalEntryId === undefined ? await bookedEntry(s) : overrides.journalEntryId,
    ],
  )
  return id
}

async function insertInvoiceItem(
  invoiceId: string,
  quantity: number,
  salesOrderItemId: string | null,
  db: Pool | PoolClient = getPool(),
): Promise<string> {
  const id = randomUUID()
  await db.query(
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

/** True once the backend waits on a lock; false if it never does within a second. */
async function waitsOnLock(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { rows } = await getPool().query<{ wait_event_type: string | null }>(
      `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
      [pid],
    )
    if (rows[0]?.wait_event_type === 'Lock') return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

describe('a registration linked to a kundorder', () => {
  it('invoices every line in full and completes a confirmed order', async () => {
    const s = await seedOrder('confirmed', [10, 3])
    expect(await invoiced(s.orderId)).toEqual([0, 0])

    await insertLinkedInvoice(s)

    expect(await invoiced(s.orderId)).toEqual([10, 3])
    expect(await statusOf(s.orderId)).toBe('completed')
  })

  it('completes the order when a member links it through RLS, and reads the same for the member', async () => {
    const s = await seedOrder('confirmed', [4])
    const invoiceId = await insertLinkedInvoice(s, { salesOrderId: null })

    const seen = await withUserContext(s.userId, async (client) => {
      await client.query(`UPDATE public.invoices SET sales_order_id = $2 WHERE id = $1`, [invoiceId, s.orderId])
      const quantities = await client.query<{ invoiced_qty: string }>(
        `SELECT invoiced_qty FROM public.sales_order_invoiced_quantities(ARRAY[$1::uuid])`,
        [s.orderId],
      )
      const order = await client.query<{ status: string }>(`SELECT status FROM public.sales_orders WHERE id = $1`, [s.orderId])
      return { invoiced: quantities.rows.map((row) => Number(row.invoiced_qty)), status: order.rows[0]?.status }
    })

    expect(seen).toEqual({ invoiced: [4], status: 'completed' })
  })

  it('keeps anon away from the rule and the trigger function', async () => {
    const { rows } = await getPool().query<{ anon_rule: boolean; member_rule: boolean; anon_trigger: boolean }>(
      `SELECT has_function_privilege('anon', 'public.sales_order_registrations(uuid[])', 'EXECUTE') AS anon_rule,
              has_function_privilege('authenticated', 'public.sales_order_registrations(uuid[])', 'EXECUTE') AS member_rule,
              has_function_privilege('anon', 'public.sales_order_completion_from_invoice_link()', 'EXECUTE') AS anon_trigger`,
    )
    expect(rows[0]).toEqual({ anon_rule: false, member_rule: true, anon_trigger: false })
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

  for (const [change, statement] of [
    ['credited', `UPDATE public.invoices SET status = 'credited' WHERE id = $1`],
    ['unlinked', `UPDATE public.invoices SET sales_order_id = NULL WHERE id = $1`],
  ] as const) {
    it(`leaves the order open when its two registrations are ${change} at the same time`, async () => {
      const s = await seedOrder('confirmed', [5])
      const first = await insertLinkedInvoice(s)
      const second = await insertLinkedInvoice(s)
      expect(await statusOf(s.orderId)).toBe('completed')

      const a = await getClient()
      const b = await getClient()
      let waiting: Promise<unknown> | undefined
      try {
        const { rows } = await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        await a.query('BEGIN')
        await b.query('BEGIN')
        await a.query(statement, [first])
        waiting = b.query(statement, [second])
        // b waits on the order row a holds. Without that, each refresh would
        // still count the other's registration and the order stay completed.
        expect(await waitsOnLock(rows[0]!.pid)).toBe(true)
        await a.query('COMMIT')
        await waiting
        await b.query('COMMIT')
      } finally {
        await a.query('ROLLBACK').catch(() => undefined)
        await waiting?.catch(() => undefined)
        await b.query('ROLLBACK').catch(() => undefined)
        a.release()
        b.release()
      }

      expect(await statusOf(s.orderId)).toBe('confirmed')
    })
  }

  it('takes the two orders of a moved link in id order, so moves the opposite way wait instead of deadlocking', async () => {
    const s = await seedOrder('confirmed', [5])
    const other = await insertOrder(s.companyId, s.userId, s.customerId, 'confirmed')
    await insertOrderItem(s.companyId, other, 0, 1)
    const [low, high] = [s.orderId, other].sort() as [string, string]
    const invoiceId = await insertLinkedInvoice(s, { salesOrderId: low })
    expect(await statusOf(low)).toBe('completed')

    const holder = await getClient()
    const mover = await getClient()
    let waiting: Promise<unknown> | undefined
    try {
      const { rows } = await mover.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await holder.query('BEGIN')
      await holder.query(`SELECT 1 FROM public.sales_orders WHERE id = $1 FOR NO KEY UPDATE`, [high])
      await mover.query('BEGIN')
      // The link moves to the higher order and leaves the lower one: the
      // mover takes the lower order first, then waits for the higher.
      waiting = mover.query(`UPDATE public.invoices SET sales_order_id = $2 WHERE id = $1`, [invoiceId, high])
      expect(await waitsOnLock(rows[0]!.pid)).toBe(true)
      await expect(
        getPool().query(`SELECT 1 FROM public.sales_orders WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [low]),
      ).rejects.toThrow(/could not obtain lock/)
      await holder.query('COMMIT')
      await waiting
      await mover.query('COMMIT')
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      await waiting?.catch(() => undefined)
      await mover.query('ROLLBACK').catch(() => undefined)
      holder.release()
      mover.release()
    }

    expect(await statusOf(low)).toBe('confirmed')
    expect(await statusOf(high)).toBe('completed')
  })

  it('takes the two orders of a re-linked invoice line in id order', async () => {
    const s = await seedOrder('confirmed', [5])
    const other = await insertOrder(s.companyId, s.userId, s.customerId, 'confirmed')
    const otherItem = await insertOrderItem(s.companyId, other, 0, 5)
    const itemOf = { [s.orderId]: s.itemIds[0]!, [other]: otherItem }
    const [low, high] = [s.orderId, other].sort() as [string, string]
    const draft = await insertLinkedInvoice(s, { status: 'draft', journalEntryId: null, salesOrderId: null })
    const lineId = await insertInvoiceItem(draft, 2, itemOf[low]!)

    const holder = await getClient()
    const mover = await getClient()
    let waiting: Promise<unknown> | undefined
    try {
      const { rows } = await mover.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await holder.query('BEGIN')
      await holder.query(`SELECT 1 FROM public.sales_orders WHERE id = $1 FOR NO KEY UPDATE`, [high])
      await mover.query('BEGIN')
      waiting = mover.query(`UPDATE public.invoice_items SET sales_order_item_id = $2 WHERE id = $1`, [lineId, itemOf[high]])
      expect(await waitsOnLock(rows[0]!.pid)).toBe(true)
      await expect(
        getPool().query(`SELECT 1 FROM public.sales_orders WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [low]),
      ).rejects.toThrow(/could not obtain lock/)
      await holder.query('COMMIT')
      await waiting
      await mover.query('COMMIT')
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      await waiting?.catch(() => undefined)
      await mover.query('ROLLBACK').catch(() => undefined)
      holder.release()
      mover.release()
    }

    expect(await invoiced(high)).toEqual([2])
  })

  it('stops invoicing the order when it gets a line, and invoices it again when the line goes', async () => {
    const s = await seedOrder('confirmed', [5])
    const invoiceId = await insertLinkedInvoice(s)
    expect(await statusOf(s.orderId)).toBe('completed')

    const lineId = await insertInvoiceItem(invoiceId, 1, null)
    expect(await invoiced(s.orderId)).toEqual([0])
    expect(await statusOf(s.orderId)).toBe('confirmed')

    await getPool().query(`DELETE FROM public.invoice_items WHERE id = $1`, [lineId])
    expect(await invoiced(s.orderId)).toEqual([5])
    expect(await statusOf(s.orderId)).toBe('completed')
  })

  it('reopens the order the link leaves and completes the one it moves to', async () => {
    const s = await seedOrder('confirmed', [5])
    const other = await insertOrder(s.companyId, s.userId, s.customerId, 'confirmed')
    await insertOrderItem(s.companyId, other, 0, 1)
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

  it('is not linked to an order that has live invoice lines, a draft included', async () => {
    const s = await seedOrder('confirmed', [5])
    const draft = await insertLinkedInvoice(s, { status: 'draft', journalEntryId: null })
    await insertInvoiceItem(draft, 2, s.itemIds[0]!)

    await expect(insertLinkedInvoice(s)).rejects.toThrow(/SALES_ORDER_INVOICED_BY_LINES/)
    const unlinked = await insertLinkedInvoice(s, { salesOrderId: null })
    await expect(
      getPool().query(`UPDATE public.invoices SET sales_order_id = $2 WHERE id = $1`, [unlinked, s.orderId]),
    ).rejects.toThrow(/SALES_ORDER_INVOICED_BY_LINES/)
    expect(await invoiced(s.orderId)).toEqual([2])

    // Once the draft is cancelled its lines no longer invoice the order.
    await getPool().query(`UPDATE public.invoices SET status = 'cancelled' WHERE id = $1`, [draft])
    await getPool().query(`UPDATE public.invoices SET sales_order_id = $2 WHERE id = $1`, [unlinked, s.orderId])
    expect(await invoiced(s.orderId)).toEqual([5])
    expect(await statusOf(s.orderId)).toBe('completed')
  })

  it('refuses a line written for the order while a registration is linked to it at the same time', async () => {
    const s = await seedOrder('confirmed', [5])
    const registration = await insertLinkedInvoice(s, { salesOrderId: null })
    const draft = await insertLinkedInvoice(s, { status: 'draft', journalEntryId: null })

    const a = await getClient()
    const b = await getClient()
    let waiting: Promise<unknown> | undefined
    try {
      const { rows } = await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await a.query('BEGIN')
      await b.query('BEGIN')
      await a.query(`UPDATE public.invoices SET sales_order_id = $2 WHERE id = $1`, [registration, s.orderId])
      // b's guard cannot see a's link yet; its refresh waits on the order
      // row a holds and then reads the link a committed.
      waiting = insertInvoiceItem(draft, 2, s.itemIds[0]!, b)
      // Handled from the start: the refusal can arrive while COMMIT is still
      // being awaited, before the expectation below attaches to it.
      waiting.catch(() => undefined)
      expect(await waitsOnLock(rows[0]!.pid)).toBe(true)
      await a.query('COMMIT')
      await expect(waiting).rejects.toThrow(/SALES_ORDER_INVOICED_BY_LINES/)
    } finally {
      await a.query('ROLLBACK').catch(() => undefined)
      await waiting?.catch(() => undefined)
      await b.query('ROLLBACK').catch(() => undefined)
      a.release()
      b.release()
    }

    expect(await invoiced(s.orderId)).toEqual([5])
    expect(await statusOf(s.orderId)).toBe('completed')
  })

  it('refuses to take the last line off a linked invoice while the order has invoice lines', async () => {
    const s = await seedOrder('confirmed', [5])
    const header = await insertLinkedInvoice(s)
    const lineId = await insertInvoiceItem(header, 1, null)
    const other = await insertLinkedInvoice(s, { status: 'draft', journalEntryId: null })
    await insertInvoiceItem(other, 2, s.itemIds[0]!)

    await expect(getPool().query(`DELETE FROM public.invoice_items WHERE id = $1`, [lineId])).rejects.toThrow(
      /SALES_ORDER_INVOICED_BY_LINES/,
    )
    expect(await invoiced(s.orderId)).toEqual([2])
    expect(await statusOf(s.orderId)).toBe('confirmed')
  })

  it('refuses to book a linked invoice without lines while the order has invoice lines', async () => {
    const s = await seedOrder('confirmed', [5])
    const header = await insertLinkedInvoice(s, { status: 'sent', journalEntryId: null })
    const other = await insertLinkedInvoice(s, { status: 'draft', journalEntryId: null })
    await insertInvoiceItem(other, 2, s.itemIds[0]!)
    const entry = await bookedEntry(s)

    await expect(
      getPool().query(`UPDATE public.invoices SET journal_entry_id = $2 WHERE id = $1`, [header, entry]),
    ).rejects.toThrow(/SALES_ORDER_INVOICED_BY_LINES/)
    expect(await invoiced(s.orderId)).toEqual([2])
    expect(await statusOf(s.orderId)).toBe('confirmed')
  })

  it('is not linked to an order of another company', async () => {
    const s = await seedOrder('confirmed', [5])
    const elsewhere = await seedOrder('confirmed', [5])

    await expect(insertLinkedInvoice(elsewhere, { salesOrderId: s.orderId })).rejects.toThrow(
      /invoices_sales_order_company_fkey/,
    )
    expect(await statusOf(s.orderId)).toBe('confirmed')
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

  it('a credit note registered from the books, by its total below zero, invoices nothing', async () => {
    const s = await seedOrder('confirmed', [5])
    await insertLinkedInvoice(s, { total: -1250 })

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
