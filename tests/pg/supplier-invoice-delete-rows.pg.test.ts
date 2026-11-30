import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertTransaction, seedCompany } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * What deleteSupplierInvoice (lib/supplier-invoices/manage.ts) relies on.
 *
 * The delete removes the invoice with one statement and lets its rows go with
 * it (supplier_invoice_items.supplier_invoice_id is ON DELETE CASCADE). The
 * rows used to be deleted first, in a statement of their own: when the
 * invoice delete was then refused, the invoice stayed with no rows while its
 * total still stood.
 *
 * payment_match_log refuses that delete: its supplier_invoice_id is ON DELETE
 * SET NULL and the log's immutability trigger refuses the UPDATE the cascade
 * makes. The app refuses such an invoice before it writes anything
 * (SI_DELETE_HAS_MATCH_HISTORY); this suite pins that a refused delete keeps
 * every row, and that an allowed one takes them along.
 */

async function supplierInvoiceWithRows(companyId: string, userId: string): Promise<string> {
  const supplierId = randomUUID()
  const invoiceId = randomUUID()
  await getPool().query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name) VALUES ($1, $2, $3, 'Leverantör AB')`,
    [supplierId, userId, companyId],
  )
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
        invoice_date, due_date, status, subtotal, vat_amount, total, remaining_amount)
     VALUES ($1, $2, $3, $4, 1, 'F-1', '2026-06-01', '2026-06-30', 'registered', 1000, 250, 1250, 1250)`,
    [invoiceId, userId, companyId, supplierId],
  )
  for (const [index, [account, lineTotal]] of ([['4000', 800], ['5410', 200]] as const).entries()) {
    await getPool().query(
      `INSERT INTO public.supplier_invoice_items
         (supplier_invoice_id, sort_order, description, quantity, unit, unit_price,
          line_total, account_number, vat_rate, vat_amount)
       VALUES ($1, $2, 'Rad', 1, 'st', $3, $3, $4, 0.25, $5)`,
      [invoiceId, index + 1, lineTotal, account, lineTotal * 0.25],
    )
  }
  return invoiceId
}

async function counts(invoiceId: string): Promise<{ invoices: number; rows: number }> {
  const { rows } = await getPool().query<{ invoices: number; rows: number }>(
    `SELECT (SELECT count(*)::int FROM public.supplier_invoices WHERE id = $1) AS invoices,
            (SELECT count(*)::int FROM public.supplier_invoice_items WHERE supplier_invoice_id = $1) AS rows`,
    [invoiceId],
  )
  return rows[0]
}

describe('deleting a supplier invoice', () => {
  it('takes its rows along in the same statement', async () => {
    const { userId, companyId } = await seedCompany()
    const invoiceId = await supplierInvoiceWithRows(companyId, userId)

    const after = await withUserContext(userId, async (client) => {
      const deleted = await client.query(
        `DELETE FROM public.supplier_invoices WHERE id = $1 AND company_id = $2 RETURNING id`,
        [invoiceId, companyId],
      )
      expect(deleted.rowCount).toBe(1)
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.supplier_invoice_items WHERE supplier_invoice_id = $1`,
        [invoiceId],
      )
      return rows[0].n
    })
    expect(after).toBe(0)
  })

  it('is refused whole when the payment match log names the invoice, and keeps every row', async () => {
    const { userId, companyId } = await seedCompany()
    const invoiceId = await supplierInvoiceWithRows(companyId, userId)
    const transactionId = await insertTransaction({ companyId, userId })
    // The bank matcher's suggestion, as it is written at ingest.
    await getPool().query(
      `INSERT INTO public.payment_match_log (user_id, company_id, transaction_id, supplier_invoice_id, action, match_method)
       VALUES ($1, $2, $3, $4, 'auto_suggested', 'amount_date')`,
      [userId, companyId, transactionId, invoiceId],
    )

    await expect(
      withUserContext(userId, (client) =>
        client.query(`DELETE FROM public.supplier_invoices WHERE id = $1 AND company_id = $2`, [invoiceId, companyId]),
      ),
    ).rejects.toThrow(/Audit log entries cannot be modified or deleted/)

    expect(await counts(invoiceId)).toEqual({ invoices: 1, rows: 2 })
    const { rows } = await getPool().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.payment_match_log WHERE supplier_invoice_id = $1`,
      [invoiceId],
    )
    expect(rows[0].n).toBe(1)
  })
})
