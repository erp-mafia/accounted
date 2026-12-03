/**
 * Deleting an unbooked supplier invoice over a real PostgREST and Postgres:
 * the service behind the dashboard route, v1 and the MCP tool
 * (deleteSupplierInvoice, lib/supplier-invoices/manage.ts), on an invoice with
 * two rows and an unsent bank payment draft.
 *
 * The drafts are deleted before the invoice (payment_orders is ON DELETE
 * RESTRICT), so every table that refuses the invoice's DELETE has to be
 * answered before that: a refusal keeps the invoice, its rows and the draft.
 * A year-end carry and a set-off make the invoice underlag of a verifikat and
 * refuse it; the Bokio recovery's retry receipt goes with it.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { insertCashAccount, insertPostedJournalEntry } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import {
  carrySupplierInvoice,
  insertCustomerInvoice,
  insertSupplierInvoice,
  nextSeq,
  seedCashCompany,
  stornoEntry,
  supplierInvoiceLink,
  type CashCompany,
} from '@/tests/pg/kontantmetod-carry-fixtures'
import { createToolPgClient } from './client'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createServiceClient: () => createToolPgClient() }
})

import { deleteSupplierInvoice } from '@/lib/supplier-invoices/manage'

/** Two rows and an unsent bank payment draft on an unbooked invoice. */
async function addRowsAndDraft(company: CashCompany, invoiceId: string): Promise<void> {
  const pool = getPool()
  for (const [index, account] of ['4000', '6110'].entries()) {
    await pool.query(
      `INSERT INTO public.supplier_invoice_items
         (supplier_invoice_id, sort_order, description, quantity, unit, unit_price,
          line_total, account_number, vat_rate, vat_amount)
       VALUES ($1, $2, 'Rad', 1, 'st', 200, 200, $3, 0.25, 50)`,
      [invoiceId, index + 1, account],
    )
  }
  const cashAccountId = await insertCashAccount({ companyId: company.companyId, ledgerAccount: '1930' })
  await pool.query(
    `INSERT INTO public.payment_orders
       (company_id, user_id, purpose, supplier_invoice_id, status, amount, currency,
        requested_execution_date, cash_account_id, debtor_snapshot, payee_type, payee_bankgiro,
        payee_name, payee_source, reference_type, reference, idempotency_key)
     VALUES ($1, $2, 'supplier_invoice', $3, 'draft', 500, 'SEK', '2027-01-31', $4, '{}'::jsonb,
             'bankgiro', '12345678', 'Leverantör AB', 'invoice', 'message', 'LF-1', $5)`,
    [company.companyId, company.userId, invoiceId, cashAccountId, randomUUID()],
  )
}

async function left(invoiceId: string): Promise<{ invoices: number; rows: number; drafts: number }> {
  const { rows } = await getPool().query<{ invoices: number; rows: number; drafts: number }>(
    `SELECT (SELECT count(*)::int FROM public.supplier_invoices WHERE id = $1) AS invoices,
            (SELECT count(*)::int FROM public.supplier_invoice_items WHERE supplier_invoice_id = $1) AS rows,
            (SELECT count(*)::int FROM public.payment_orders WHERE supplier_invoice_id = $1) AS drafts`,
    [invoiceId],
  )
  return rows[0]
}

function deleteAs(company: CashCompany, invoiceId: string) {
  return deleteSupplierInvoice(
    {
      supabase: createToolPgClient(),
      companyId: company.companyId,
      userId: company.userId,
      log: createLogger('supplier-invoice-delete.tool.test'),
    },
    invoiceId,
  )
}

describe('deleting an unbooked supplier invoice over PostgREST', () => {
  it('deletes the invoice with its rows and its unsent draft', async () => {
    const company = await seedCashCompany()
    const invoiceId = await insertSupplierInvoice(company)
    await addRowsAndDraft(company, invoiceId)

    const outcome = await deleteAs(company, invoiceId)

    expect(outcome).toEqual({ ok: true, data: { supplier_invoice_id: invoiceId, deleted: true } })
    expect(await left(invoiceId)).toEqual({ invoices: 0, rows: 0, drafts: 0 })
  })

  it('refuses an invoice once carried over a year end, before anything is deleted', async () => {
    // Kontantmetoden: the carry verifikat was stornoed, which releases the
    // invoice's link and keeps the marker (ON DELETE RESTRICT).
    const company = await seedCashCompany()
    const invoiceId = await insertSupplierInvoice(company)
    const carryId = await carrySupplierInvoice(company, invoiceId)
    await stornoEntry(company, carryId)
    expect(await supplierInvoiceLink(invoiceId)).toBeNull()
    await addRowsAndDraft(company, invoiceId)

    const outcome = await deleteAs(company, invoiceId)

    expect(outcome).toEqual({
      ok: false,
      code: 'SI_DELETE_HAS_BOOKING',
      details: { reason: 'kontantmetod_carry', journalEntryId: carryId },
    })
    expect(await left(invoiceId)).toEqual({ invoices: 1, rows: 2, drafts: 1 })
  })

  it('refuses an invoice a set-off names, before anything is deleted', async () => {
    // A reversed set-off: its storno gave the invoice back and removed the
    // payment rows; the set-off row is never deleted (counterparty_setoffs_guard),
    // so the cascade from the invoice would be refused.
    const company = await seedCashCompany()
    const invoiceId = await insertSupplierInvoice(company)
    const customerInvoiceId = await insertCustomerInvoice(company)
    const lines = [
      { accountNumber: '2440', debitAmount: 500, creditAmount: 0 },
      { accountNumber: '1510', debitAmount: 0, creditAmount: 500 },
    ]
    const entry = { userId: company.userId, companyId: company.companyId, fiscalPeriodId: company.fiscalPeriodId }
    const voucherId = await insertPostedJournalEntry({
      ...entry,
      voucherNumber: nextSeq() % 1_000_000_000,
      entryDate: '2026-11-25',
      lines,
    })
    const stornoId = await insertPostedJournalEntry({
      ...entry,
      voucherNumber: nextSeq() % 1_000_000_000,
      entryDate: '2026-11-26',
      lines: lines.map((l) => ({ ...l, debitAmount: l.creditAmount, creditAmount: l.debitAmount })),
    })
    const setoffId = randomUUID()
    await getPool().query(
      `INSERT INTO public.counterparty_setoffs
         (id, company_id, user_id, party_id, invoice_id, supplier_invoice_id, amount, setoff_date,
          journal_entry_id, invoice_payment_id, supplier_invoice_payment_id, status, reversed_at,
          reversal_journal_entry_id)
       VALUES ($1, $2, $3, $4, $5, $6, 500, '2026-11-25', $7, $8, $9, 'reversed', now(), $10)`,
      [
        setoffId,
        company.companyId,
        company.userId,
        randomUUID(),
        customerInvoiceId,
        invoiceId,
        voucherId,
        randomUUID(),
        randomUUID(),
        stornoId,
      ],
    )
    await addRowsAndDraft(company, invoiceId)

    const outcome = await deleteAs(company, invoiceId)

    expect(outcome).toEqual({ ok: false, code: 'SI_DELETE_HAS_BOOKING', details: { reason: 'setoff', setoffId } })
    expect(await left(invoiceId)).toEqual({ invoices: 1, rows: 2, drafts: 1 })
  })

  it('deletes an invoice the Bokio recovery tried, its retry receipt going with it', async () => {
    const company = await seedCashCompany()
    const invoiceId = await insertSupplierInvoice(company)
    await getPool().query(
      `INSERT INTO public.bokio_supplier_completion_work (company_id, user_id, account_key) VALUES ($1, $2, 'bokio-test')`,
      [company.companyId, company.userId],
    )
    await getPool().query(
      `INSERT INTO public.bokio_supplier_completion_entries (company_id, invoice_id, outcome, run_id, receipt)
       VALUES ($1, $2, 'unmatched_or_ambiguous', $3, '{"outcome":"unmatched_or_ambiguous","changed":false}'::jsonb)`,
      [company.companyId, invoiceId, randomUUID()],
    )
    await addRowsAndDraft(company, invoiceId)

    const outcome = await deleteAs(company, invoiceId)

    expect(outcome).toEqual({ ok: true, data: { supplier_invoice_id: invoiceId, deleted: true } })
    expect(await left(invoiceId)).toEqual({ invoices: 0, rows: 0, drafts: 0 })
    const { rows } = await getPool().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.bokio_supplier_completion_entries WHERE invoice_id = $1`,
      [invoiceId],
    )
    expect(rows[0].n).toBe(0)
  })
})
