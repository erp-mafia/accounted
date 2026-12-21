/**
 * The storno of a payment verifikat the invoice never counted. A part payment
 * is booked and linked; the next one is posted but its answer is lost, so no
 * payment row names it. Its storno is the way out the payment door names, and
 * it must leave the first payment standing: the money is in the bank, its
 * verifikat and its payment row stand, and the kundreskontra agrees with 1510.
 *
 * The same when the payment stopped one step later: its row is written and
 * the invoice never counted it.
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
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'

/** The database posts the next verifikat; its answer never arrives, and the connection stays down: nothing after it is sent, so no read-back finds it posted. */
function clientLosingFirstCommitAnswer() {
  let lost = false
  return createToolPgClient({
    beforeRequest: async () => {
      if (lost) throw new TypeError('fetch failed')
    },
    afterResponse: async (method, url) => {
      if (lost || method !== 'POST' || !url.includes('/rpc/commit_journal_entry')) return
      lost = true
      throw new TypeError('fetch failed')
    },
  })
}

/** The process stops once the payment row is written: nothing after it happens. */
function clientStoppingAfterPaymentRow() {
  let stopped = false
  return createToolPgClient({
    beforeRequest: async () => {
      if (stopped) throw new TypeError('fetch failed')
    },
    afterResponse: async (method, url) => {
      if (method === 'POST' && url.includes('/invoice_payments')) stopped = true
    },
  })
}

describe('the storno of a part payment the invoice never counted', () => {
  it.each([
    ['no payment row names it', clientLosingFirstCommitAnswer],
    ['its payment row was never counted', clientStoppingAfterPaymentRow],
  ])('leaves the part payment that stands: %s', async (_how, failingClient) => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const pool = getPool()
    const supabase = createToolPgClient()
    await pool.query(
      `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
       VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
      [userId, companyId],
    )
    const [customerId, invoiceId] = [randomUUID(), randomUUID()]
    await pool.query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
      [customerId, userId, companyId],
    )
    await pool.query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
          currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate)
       VALUES ($1, $2, $3, $4, $5, $6, '2099-12-31', 'sent', 'invoice', 'SEK', 1000, 250, 1250, 0, 1250, 'standard_25', 25)`,
      [invoiceId, userId, companyId, customerId, `F-${invoiceId.slice(0, 8)}`, DAY],
    )
    const sale = await createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: DAY,
      description: 'Faktura',
      source_type: 'invoice_created',
      source_id: invoiceId,
      lines: [
        { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { account_number: '2611', debit_amount: 0, credit_amount: 250 },
      ],
    })
    await pool.query(`UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2`, [sale.id, invoiceId])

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
    /** What the customer owes on 1510, as the ledger has it. */
    const receivable = async () => {
      const { rows } = await pool.query<{ open: string }>(
        `SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0) AS open
           FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
          WHERE e.company_id = $1 AND l.account_number = '1510' AND e.status IN ('posted', 'reversed')`,
        [companyId],
      )
      return Number(rows[0]!.open)
    }

    expect(await pay(supabase, 500)).toMatchObject({ ok: true })
    expect(await pay(failingClient(), 300)).toMatchObject({ ok: false })
    expect(await receivable()).toBe(450)
    const refused = await pay(supabase, 300)
    expect(refused).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED' })

    const { details } = refused as { details: { journal_entry_id: string } }
    await reverseEntry(supabase, companyId, userId, details.journal_entry_id)

    expect(await receivable()).toBe(750)
    expect(await read()).toMatchObject({ status: 'partially_paid', paid_amount: 500, remaining_amount: 750 })
    expect(await pay(supabase, 750)).toMatchObject({ ok: true })
    expect(await receivable()).toBe(0)
    expect(await read()).toMatchObject({ status: 'paid', paid_amount: 1250, remaining_amount: 0 })
  })
})
