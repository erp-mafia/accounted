/**
 * The storno of a payment on a customer invoice credited in full since, under
 * faktureringsmetoden. What the customer has tillgodo is what is still paid
 * on the invoice, so the refund of the credit note follows the storno: 1510
 * holds no credit for money the books no longer say came in.
 *
 * Over a real PostgREST and Postgres, through the application's own doors.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { refundCreditNote, type RefundCreditNoteRow } from '@/lib/invoices/refund-credit-note'
import { settleInvoicePayment, type InvoiceWithCustomerName } from '@/lib/invoices/settle-invoice-payment'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'

/** A booked invoice of 1 250 kr with its payments, then credited in full. */
async function paidAndCredited(amounts: readonly number[]) {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  const supabase = createToolPgClient()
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
  const issue = async (sign: 1 | -1, original: string | null) => {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
          currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate, credited_invoice_id)
       VALUES ($1, $2, $3, $4, $5, $6, '2099-12-31', 'sent', 'invoice', 'SEK', $7, $8, $9, 0, $10, 'standard_25', 25, $11)`,
      [id, userId, companyId, customerId, `F-${id.slice(0, 8)}`, DAY, 1000 * sign, 250 * sign, 1250 * sign, Math.max(0, 1250 * sign), original],
    )
    const line = (account_number: string, debit: number) =>
      ({ account_number, debit_amount: Math.max(debit, 0), credit_amount: Math.max(-debit, 0) })
    const entry = await createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: DAY,
      description: sign === 1 ? 'Kundfaktura' : 'Kreditfaktura',
      source_type: sign === 1 ? 'invoice_created' : 'credit_note',
      source_id: id,
      lines: [line('1510', 1250 * sign), line('3001', -1000 * sign), line('2611', -250 * sign)],
    })
    await pool.query(`UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2`, [entry.id, id])
    return id
  }
  const read = async (id: string) => {
    const { data, error } = await supabase.from('invoices').select('*, customer:customers(*), items:invoice_items(*)').eq('id', id).single()
    if (error) throw error
    return data
  }

  const originalId = await issue(1, null)
  const payments: string[] = []
  for (const amount of amounts) {
    const paid = await settleInvoicePayment(supabase, companyId, userId, {
      invoice: (await read(originalId)) as unknown as InvoiceWithCustomerName,
      paymentAmountInInvoiceCurrency: amount,
      paymentDate: DAY,
      accountingMethod: 'accrual',
      entityType: 'aktiebolag',
      customLines: [
        { account_number: '1930', debit_amount: amount, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: amount },
      ],
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
    })
    if (!paid.ok) throw new Error(paid.code)
    payments.push(paid.journalEntryId!)
  }
  const creditNoteId = await issue(-1, originalId)
  await pool.query(`UPDATE public.invoices SET status = 'credited', remaining_amount = 0 WHERE id = $1`, [originalId])

  return {
    payments,
    original: () => read(originalId),
    reverse: (entryId: string) => reverseEntry(supabase, companyId, userId, entryId),
    refund: async (dryRun = false) =>
      refundCreditNote(supabase, companyId, userId, {
        creditNote: (await read(creditNoteId)) as unknown as RefundCreditNoteRow,
        refundDate: DAY,
        settlementAccountNumber: '1930',
        dryRun,
      }),
    /** What the customers owe, as the ledger has it. */
    receivable: async () => {
      const { rows } = await pool.query<{ open: string }>(
        `SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0) AS open
           FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
          WHERE e.company_id = $1 AND l.account_number = '1510' AND e.status IN ('posted', 'reversed')`,
        [companyId],
      )
      return Number(rows[0]!.open)
    },
  }
}

describe('the storno of a payment on a customer invoice credited since', () => {
  it('leaves nothing to refund when the whole payment is reversed', async () => {
    const c = await paidAndCredited([1250])
    expect(await c.refund(true)).toMatchObject({ ok: true, amount: 1250 })

    await c.reverse(c.payments[0]!)

    expect(await c.receivable()).toBe(0)
    expect(await c.original()).toMatchObject({ status: 'credited', paid_amount: 0, remaining_amount: 0, paid_at: null })
    for (const dryRun of [true, false]) expect(await c.refund(dryRun)).toMatchObject({ ok: false, code: 'CREDIT_NOTE_REFUND_NOTHING_OWED' })
    expect(await c.receivable()).toBe(0)
  })

  it('leaves the other payment to refund when one of two is reversed', async () => {
    const c = await paidAndCredited([500, 750])

    await c.reverse(c.payments[1]!)

    expect(await c.receivable()).toBe(-500)
    expect(await c.original()).toMatchObject({ status: 'credited', paid_amount: 500, remaining_amount: 0 })
    expect(await c.refund()).toMatchObject({ ok: true, amount: 500 })
    expect(await c.receivable()).toBe(0)
  })
})
