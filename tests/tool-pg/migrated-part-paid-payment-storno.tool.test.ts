/**
 * The storno of a payment verifikat no payment row names, on an invoice that
 * came from another system already paid in part. The migration brought the
 * paid amount without payment rows, so the storno cannot tell what of it the
 * verifikat added: it is refused, naming the invoice, and the invoice keeps
 * what was paid. Linked to the invoice as its payment first, the verifikat
 * has a row, and its storno takes back exactly that row.
 *
 * Over a real PostgREST and Postgres, through the application's own doors.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { settleInvoicePayment } from '@/lib/invoices/settle-invoice-payment'
import { linkInvoiceToVoucher } from '@/lib/invoices/voucher-matching'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'

/** The database posts the next verifikat; its answer never arrives. */
function clientLosingFirstCommitAnswer() {
  let lost = false
  return createToolPgClient({
    afterResponse: async (method, url) => {
      if (lost || method !== 'POST' || !url.includes('/rpc/commit_journal_entry')) return
      lost = true
      throw new TypeError('fetch failed')
    },
  })
}

describe('the storno of an unlinked payment on an invoice migrated as paid in part', () => {
  it('is refused, names the invoice and leaves the migrated payment, until the verifikat is linked', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const pool = getPool()
    const supabase = createToolPgClient()
    await pool.query(
      `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
       VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
      [userId, companyId],
    )
    const [customerId, invoiceId] = [randomUUID(), randomUUID()]
    const invoiceNumber = `F-${invoiceId.slice(0, 8)}`
    await pool.query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
      [customerId, userId, companyId],
    )
    // Brought over from the previous system with 400 of 1 250 paid there.
    await pool.query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
          currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate)
       VALUES ($1, $2, $3, $4, $5, $6, '2099-12-31', 'partially_paid', 'invoice', 'SEK', 1000, 250, 1250, 400, 850, 'standard_25', 25)`,
      [invoiceId, userId, companyId, customerId, invoiceNumber, DAY],
    )
    await pool.query(
      `INSERT INTO public.migration_source_records (company_id, user_id, provider, account_key, resource, source_id, target_id)
       VALUES ($1, $2, 'fortnox', 'account-1', 'salesInvoices', 'source-1', $3)`,
      [companyId, userId, invoiceId],
    )
    // The previous system's books: the sale, and the part paid there.
    const sale = await createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: DAY,
      description: 'Faktura',
      source_type: 'manual',
      lines: [
        { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { account_number: '2611', debit_amount: 0, credit_amount: 250 },
      ],
    })
    await pool.query(`UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2`, [sale.id, invoiceId])
    await createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: DAY,
      description: 'Inbetalning i tidigare system',
      source_type: 'manual',
      lines: [
        { account_number: '1930', debit_amount: 400, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 400 },
      ],
    })

    const read = async () => {
      const { data, error } = await supabase.from('invoices').select('*, customer:customers(*), items:invoice_items(*)').eq('id', invoiceId).single()
      if (error) throw error
      return data
    }
    const pay = async (client: typeof supabase, amount: number) =>
      settleInvoicePayment(client, companyId, userId, {
        invoice: (await read()) as never,
        paymentAmountInInvoiceCurrency: amount,
        paymentDate: DAY,
        accountingMethod: 'accrual',
        entityType: 'aktiebolag',
        settlementAccountNumber: '1930',
        paymentSource: 'manual',
        customLines: [
          { account_number: '1930', debit_amount: amount, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: amount },
        ],
      })

    expect(await pay(clientLosingFirstCommitAnswer(), 300)).toMatchObject({ ok: false })
    const refused = await pay(supabase, 300)
    expect(refused).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED' })
    const { details } = refused as { details: { journal_entry_id: string } }

    await expect(reverseEntry(supabase, companyId, userId, details.journal_entry_id)).rejects.toMatchObject({
      code: 'PAYMENT_STORNO_UNEXPLAINED_PAID',
      invoiceId,
      invoiceNumber,
      message: expect.stringContaining(`faktura ${invoiceNumber}`),
      messageEn: expect.stringContaining(`invoice ${invoiceNumber}`),
    })
    const { rows: stillPosted } = await pool.query<{ status: string }>(
      `SELECT status FROM public.journal_entries WHERE id = $1`,
      [details.journal_entry_id],
    )
    expect(stillPosted[0]!.status).toBe('posted')
    expect(await read()).toMatchObject({ status: 'partially_paid', paid_amount: 400, remaining_amount: 850 })

    const linked = await linkInvoiceToVoucher(supabase, userId, companyId, {
      invoiceId,
      journalEntryId: details.journal_entry_id,
    })
    expect(linked).toMatchObject({ ok: true })
    expect(await read()).toMatchObject({ status: 'partially_paid', paid_amount: 700, remaining_amount: 550 })

    await reverseEntry(supabase, companyId, userId, details.journal_entry_id)
    expect(await read()).toMatchObject({ status: 'partially_paid', paid_amount: 400, remaining_amount: 850 })
  })
})
