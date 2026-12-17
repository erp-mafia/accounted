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
 * every row, and that an allowed one takes them along. The last test pins
 * every key into supplier_invoices and its delete action, so a new or changed
 * key is looked at before it ships. It does not see a trigger on a child
 * table that refuses the cascade (payment_match_log and counterparty_setoffs
 * do; both are asked first): tests/tool-pg/supplier-invoice-delete.tool.test.ts
 * runs the app's delete itself against those.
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

  it("takes the Bokio recovery's retry receipt along, and the audit log keeps it", async () => {
    // 20261203113000: the receipt's key was NO ACTION, which refused the
    // delete of an invoice the recovery had only tried.
    const { userId, companyId } = await seedCompany()
    const invoiceId = await supplierInvoiceWithRows(companyId, userId)
    await getPool().query(
      `INSERT INTO public.bokio_supplier_completion_work (company_id, user_id, account_key) VALUES ($1, $2, 'bokio-test')`,
      [companyId, userId],
    )
    const { rows: receipt } = await getPool().query<{ id: string }>(
      `INSERT INTO public.bokio_supplier_completion_entries (company_id, invoice_id, outcome, run_id, receipt)
       VALUES ($1, $2, 'unmatched_or_ambiguous', $3, '{"outcome":"unmatched_or_ambiguous","changed":false}'::jsonb)
       RETURNING id`,
      [companyId, invoiceId, randomUUID()],
    )

    const after = await withUserContext(userId, async (client) => {
      const deleted = await client.query(
        `DELETE FROM public.supplier_invoices WHERE id = $1 AND company_id = $2 RETURNING id`,
        [invoiceId, companyId],
      )
      expect(deleted.rowCount).toBe(1)
      const { rows } = await client.query<{ receipts: number }>(
        `SELECT (SELECT count(*)::int FROM public.bokio_supplier_completion_entries WHERE invoice_id = $1) AS receipts`,
        [invoiceId],
      )
      // The audit log is not readable to the session: read it as the owner,
      // inside the same transaction, before it rolls back.
      await client.query('RESET ROLE')
      const { rows: audit } = await client.query<{ invoice_id: string }>(
        `SELECT old_state->>'invoice_id' AS invoice_id FROM public.audit_log
          WHERE table_name = 'bokio_supplier_completion_entries' AND action = 'DELETE' AND record_id = $1`,
        [receipt[0].id],
      )
      return { receipts: rows[0].receipts, audited: audit.map((a) => a.invoice_id) }
    })
    expect(after).toEqual({ receipts: 0, audited: [invoiceId] })
  })

  it('names every foreign key into supplier_invoices and what it does to a delete', async () => {
    // deleteSupplierInvoice deletes the unsent bank payment drafts before the
    // invoice, so every key that refuses the invoice's DELETE (RESTRICT or NO
    // ACTION, or a cascade a trigger on the other table refuses) must be asked
    // before that first write. A key added or changed here fails this test:
    // decide what the delete does with it in lib/supplier-invoices/manage.ts,
    // then add it below. A refusing trigger added to a table already listed is
    // not seen here.
    const { rows } = await getPool().query<{ key: string; on_delete: string }>(
      `SELECT r.relname || '.' || (
                SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                  FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
              ) AS key,
              c.confdeltype::text AS on_delete
         FROM pg_constraint c
         JOIN pg_class r ON r.oid = c.conrelid
        WHERE c.contype = 'f' AND c.confrelid = 'public.supplier_invoices'::regclass
        ORDER BY 1`,
    )
    // c cascade, n set null, r restrict, a no action.
    expect(Object.fromEntries(rows.map((row) => [row.key, row.on_delete]))).toEqual({
      'accrual_schedules.supplier_invoice_id': 'r', // asked first: SI_DELETE_HAS_BOOKING
      'bank_transaction_parts.suggested_supplier_invoice_id': 'n',
      'bokio_supplier_completion_entries.invoice_id': 'c', // a retry receipt, goes along
      'cash_forecast_rows.supplier_invoice_id': 'n',
      'counterparty_setoffs.supplier_invoice_id': 'c', // never deleted (guard): asked first
      'invoice_inbox_items.concerns_supplier_invoice_id': 'n', // the inflow sorter's link: the item goes back to Inkommande
      'invoice_inbox_items.created_supplier_invoice_id': 'n',
      'kontantmetod_cutoff_entries.supplier_invoice_id': 'r', // asked first: SI_DELETE_HAS_BOOKING
      'payment_match_log.supplier_invoice_id': 'n', // immutable (trigger): asked first
      'payment_orders.supplier_invoice_id,company_id': 'r', // sent ones refuse, unsent drafts go first
      'peppol_inbound_documents.supplier_invoice_id': 'n',
      'supplier_invoice_attest_links.supplier_invoice_id': 'c',
      'supplier_invoice_attest_mail_state.supplier_invoice_id': 'c',
      'supplier_invoice_attestations.supplier_invoice_id': 'c',
      'supplier_invoice_items.supplier_invoice_id': 'c',
      'supplier_invoice_payments.supplier_invoice_id': 'c', // asked first: SI_DELETE_HAS_BOOKING
      'supplier_invoices.credited_invoice_id': 'n',
      'supplier_payee_confirmations.source_supplier_invoice_id': 'n',
      'supplier_payment_batch_items.supplier_invoice_id,company_id': 'r', // asked first: SI_DELETE_IN_PAYMENT_BATCH
      'supplier_invoice_provider_handoffs.supplier_invoice_id,company_id': 'r', // asked first: SI_DELETE_AT_PAYMENT_PROVIDER
      'transactions.potential_supplier_invoice_id': 'n',
      'transactions.supplier_invoice_id': 'n',
    })
  })
})
