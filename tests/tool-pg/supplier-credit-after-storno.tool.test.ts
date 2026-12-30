/**
 * Kreditera on a supplier invoice whose registration was reversed, over a real
 * PostgREST and Postgres and through the application's own doors.
 *
 * The storno took the purchase out of the books. The credit used to take it
 * out a second time: the cost and the ingående moms went negative, and 2440
 * said the supplier owed the whole amount. It now books the registration
 * first, as it does for a company that books invoices later.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { createLogger } from '@/lib/logger'
import { bookSupplierInvoice } from '@/lib/supplier-invoices/book-service'
import { creditSupplierInvoice } from '@/lib/supplier-invoices/credit'
import { uncreditSupplierInvoice } from '@/lib/supplier-invoices/manage'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

/** An unpaid supplier invoice of 10 000 kr + moms, not booked, in a company that books at registration. */
async function supplierInvoice() {
  const { userId, companyId } = await seedCompany()
  const pool = getPool()
  const supabase = createToolPgClient({ actingUserId: userId })
  const ctx = { supabase, companyId, userId, log: createLogger('test/credit-after-storno') }
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Köparen AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const [supplierId, invoiceId] = [randomUUID(), randomUUID()]
  await pool.query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type) VALUES ($1, $2, $3, 'Material AB', 'swedish_business')`,
    [supplierId, userId, companyId],
  )
  await pool.query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, status,
        currency, subtotal, vat_amount, total, remaining_amount)
     VALUES ($1, $2, $3, $4, 1, 'M-1', '2026-02-02', '2026-03-04', 'registered', 'SEK', 10000, 2500, 12500, 12500)`,
    [invoiceId, userId, companyId, supplierId],
  )
  await pool.query(
    `INSERT INTO public.supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, line_total, account_number, vat_rate, vat_amount)
     VALUES ($1, 'Material', 1, 10000, 10000, '5410', 0.25, 2500)`,
    [invoiceId],
  )
  const book = async () => {
    const outcome = await bookSupplierInvoice(ctx, invoiceId)
    if (!outcome.ok || outcome.dryRun) throw new Error(`not booked: ${JSON.stringify(outcome)}`)
    return outcome.data.journal_entry_id
  }
  const balances = async (): Promise<Record<string, number>> => {
    const { rows } = await pool.query<{ account: string; balance: string }>(
      `SELECT l.account_number AS account, sum(l.debit_amount - l.credit_amount) AS balance
         FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
        WHERE e.company_id = $1 AND e.status IN ('posted', 'reversed')
        GROUP BY 1 HAVING sum(l.debit_amount - l.credit_amount) <> 0`,
      [companyId],
    )
    return Object.fromEntries(rows.map((row) => [row.account, Number(row.balance)]))
  }
  return { ctx, supabase, companyId, userId, invoiceId, book, balances }
}

const BOOKED = { '2440': -12500, '2641': 2500, '5410': 10000 }
const CREDIT = { credit_date: '2026-03-10' }

describe('Kreditera on a supplier invoice whose registration was reversed', () => {
  it('books the registration again first, so the purchase leaves the books once', async () => {
    const invoice = await supplierInvoice()
    const registration = await invoice.book()
    await reverseEntry(invoice.supabase, invoice.companyId, invoice.userId, registration)
    expect(await invoice.balances()).toEqual({})

    const preview = await creditSupplierInvoice(invoice.ctx, invoice.invoiceId, CREDIT, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { would_book_original_first: true } })
    expect(await invoice.balances()).toEqual({})

    const credited = await creditSupplierInvoice(invoice.ctx, invoice.invoiceId, CREDIT)
    expect(credited).toMatchObject({ ok: true, data: { original_journal_entry_id: expect.any(String) } })
    expect(await invoice.balances()).toEqual({})

    // Undone, the credit leaves the invoice booked once.
    expect(await uncreditSupplierInvoice(invoice.ctx, invoice.invoiceId)).toMatchObject({ ok: true })
    expect(await invoice.balances()).toEqual(BOOKED)
  })

  it('reverses a booked invoice as before, and books nothing first', async () => {
    const invoice = await supplierInvoice()
    await invoice.book()

    const credited = await creditSupplierInvoice(invoice.ctx, invoice.invoiceId, CREDIT)
    expect(credited).toMatchObject({ ok: true, data: { original_journal_entry_id: null } })
    expect(await invoice.balances()).toEqual({})
  })

  it('leaves an invoice that never had a registration here as before: its cost came in with other verifikat', async () => {
    const invoice = await supplierInvoice()

    const credited = await creditSupplierInvoice(invoice.ctx, invoice.invoiceId, CREDIT)
    expect(credited).toMatchObject({ ok: true, data: { original_journal_entry_id: null } })
    expect(await invoice.balances()).toEqual({ '2440': 12500, '2641': -2500, '5410': -10000 })
  })
})
