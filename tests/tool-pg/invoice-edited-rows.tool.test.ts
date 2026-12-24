/**
 * Rows edited in the send dialog are posted with the invoice's number.
 *
 * The dialog makes its rows from the draft, and its confirm can create the
 * invoice too. The draft has no number then, so the rows name it by its draft
 * tag ("Faktura utkast 7c9e6679"), which nobody can look up in the books once
 * they are posted.
 *
 * Over a real PostgREST and Postgres, with the dialog's own proposal.
 */
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { proposeSendLines } from '@/lib/bookkeeping/propose-send-lines'
import { ensureInvoiceNumber } from '@/lib/invoices/ensure-invoice-number'
import { bookingRowsMadeFrom } from '@/lib/invoices/invoice-as-read'
import { parseCustomIssuanceLines } from '@/lib/invoices/issuance-custom-lines'
import { markInvoiceSentAndBook, type IssuableInvoice } from '@/lib/invoices/issue-and-book-invoice'
import type { CompanySettings } from '@/types'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const log = { debug() {}, info() {}, warn() {}, error() {}, child: () => log } as never

it('names the invoice by its number in every row the person did not write', async () => {
  const { userId, companyId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
    [customerId, userId, companyId],
  )
  const invoiceId = randomUUID()
  await pool.query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_date, due_date, status, document_type,
        currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate)
     VALUES ($1, $2, $3, $4, '2026-03-10', '2026-04-09', 'draft', 'invoice', 'SEK', 1000, 250, 1250, 0, 1250, 'standard_25', 25)`,
    [invoiceId, userId, companyId, customerId],
  )
  await pool.query(
    `INSERT INTO public.invoice_items (invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount)
     VALUES ($1, 0, 'Konsulttimme', 1, 'st', 1000, 1000, 25, 250)`,
    [invoiceId],
  )
  const supabase = createToolPgClient()
  const { data, error } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', invoiceId)
    .single()
  if (error) throw error
  const invoice = data as IssuableInvoice

  // The dialog opens on the draft, and the person writes a text of their own on one row.
  const lines = proposeSendLines({ invoice, entityType: 'aktiebolag' }).map((row) => ({
    ...row,
    debit_amount: Number(row.debit_amount) || 0,
    credit_amount: Number(row.credit_amount) || 0,
    line_description: row.account_number === '3001' ? 'Konsultation i mars' : row.line_description,
  }))
  const edited = parseCustomIssuanceLines({ lines, made_from: bookingRowsMadeFrom(invoice) }, invoice)
  if (!edited.ok) throw new Error(edited.error)

  // The confirm: the number first, then the issue with the rows.
  await ensureInvoiceNumber(supabase, companyId, invoice)
  const settings = { accounting_method: 'accrual', entity_type: 'aktiebolag', vat_registered: true } as CompanySettings
  expect(
    await markInvoiceSentAndBook({ supabase, companyId, userId, invoice, settings, log, customLines: edited.lines }),
  ).toMatchObject({ ok: true })

  const { rows: posted } = await pool.query(
    `SELECT e.description, l.account_number, l.line_description
       FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
      WHERE e.company_id = $1 AND e.source_id = $2 AND e.status = 'posted' ORDER BY l.account_number`,
    [companyId, invoiceId],
  )
  expect(posted).toEqual([
    { description: 'Kundfaktura 001, Kund AB', account_number: '1510', line_description: 'Faktura 001' },
    { description: 'Kundfaktura 001, Kund AB', account_number: '2611', line_description: 'Utgående moms 25% faktura 001' },
    { description: 'Kundfaktura 001, Kund AB', account_number: '3001', line_description: 'Konsultation i mars' },
  ])
})
