/**
 * One refund of a kreditfaktura, one verifikat, also when the answer to its
 * booking is lost. The engine posts in one database call: without its answer
 * the refund's verifikat stands and the credit note still reads as owed, so a
 * second try paid the customer twice in the books. The door finds the standing
 * verifikat and refuses; a person links or reverses it (BFL 5 kap 5 §).
 *
 * The same when the refund stops one step later: its payment row is written
 * and the credit note's paid_amount never counted it.
 *
 * Over a real PostgREST and Postgres. The test loses the answer, as a timeout
 * does; the database has carried the call out.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { refundCreditNote, type RefundCreditNoteParams, type RefundCreditNoteRow } from '@/lib/invoices/refund-credit-note'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'

/** The database posts the first verifikat; its answer never arrives, and the connection stays down: nothing after it is sent, so no read-back finds it posted. */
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

/** A paid invoice of 1 250 kr credited in full, the credit booked as `creditType`. */
async function creditedInvoice(creditType: 'credit_note' | 'invoice_paid') {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  const supabase = createToolPgClient()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const [customerId, originalId, creditNoteId] = [randomUUID(), randomUUID(), randomUUID()]
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
    [customerId, userId, companyId],
  )
  const insertInvoice = (id: string, prefix: string, status: string, sign: 1 | -1, paid: number, original: string | null) =>
    pool.query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
          currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate, credited_invoice_id)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-04-09', $7, 'invoice', 'SEK', $8, $9, $10, $11, 0, 'standard_25', 25, $12)`,
      [id, userId, companyId, customerId, `${prefix}-${id.slice(0, 8)}`, DAY, status, 1000 * sign, 250 * sign, 1250 * sign, paid, original],
    )
  await insertInvoice(originalId, 'F', 'credited', 1, 1250, null)
  await insertInvoice(creditNoteId, 'KR', 'sent', -1, 0, originalId)
  const credit = await createJournalEntry(supabase, companyId, userId, {
    fiscal_period_id: fiscalPeriodId,
    entry_date: DAY,
    description: 'Kreditfaktura',
    source_type: creditType,
    source_id: creditNoteId,
    lines: [
      { account_number: '3001', debit_amount: 1000, credit_amount: 0 },
      { account_number: '2611', debit_amount: 250, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 1250 },
    ],
  })
  await pool.query(`UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2`, [credit.id, creditNoteId])

  const refund = async (client: typeof supabase, options: Partial<Pick<RefundCreditNoteParams, 'force' | 'dryRun' | 'customLines'>> = {}) => {
    const { data, error } = await supabase.from('invoices').select('*, customer:customers(name)').eq('id', creditNoteId).single()
    if (error) throw error
    return refundCreditNote(client, companyId, userId, {
      creditNote: data as unknown as RefundCreditNoteRow,
      refundDate: DAY,
      settlementAccountNumber: '1930',
      ...options,
    })
  }
  /** The refunds that stand, and what 1510 and the bank hold for the credit note. */
  const books = async () => {
    const { rows } = await pool.query<{ refunds: string[] | null; receivable: string; bank: string }>(
      `SELECT array_agg(DISTINCT e.id::text) FILTER (WHERE e.status = 'posted' AND e.source_type = 'invoice_paid' AND e.id <> $3) AS refunds,
              coalesce(sum(l.debit_amount - l.credit_amount) FILTER (WHERE l.account_number = '1510'), 0) AS receivable,
              coalesce(sum(l.debit_amount - l.credit_amount) FILTER (WHERE l.account_number = '1930'), 0) AS bank
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND (e.source_id = $2 OR e.source_type = 'storno') AND e.status IN ('posted', 'reversed')`,
      [companyId, creditNoteId, credit.id],
    )
    return { refunds: rows[0]!.refunds ?? [], receivable: Number(rows[0]!.receivable), bank: Number(rows[0]!.bank) }
  }
  return { refund, books, supabase, companyId, userId }
}

describe('the refund of a kreditfaktura that the credit note never counted', () => {
  it.each([
    ['its verifikat was never linked', clientLosingFirstCommitAnswer],
    ['it stopped after its payment row', clientStoppingAfterPaymentRow],
  ])('is booked once, until a person has reversed it: %s', async (_how, failingClient) => {
    const credit = await creditedInvoice('credit_note')
    expect(await credit.refund(failingClient())).toMatchObject({ ok: false })
    const after = await credit.books()
    expect(after).toMatchObject({ receivable: 0, bank: -1250 })
    expect(after.refunds).toHaveLength(1)

    const again = await credit.refund(credit.supabase)
    const forced = await credit.refund(credit.supabase, { force: true })
    const preview = await credit.refund(credit.supabase, { dryRun: true })
    expect(await credit.books()).toEqual(after)
    for (const answer of [again, forced, preview]) {
      expect(answer).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: after.refunds[0] } })
    }

    // The way out the answer names: a storno, then the refund is booked once.
    await reverseEntry(credit.supabase, credit.companyId, credit.userId, after.refunds[0]!)
    expect(await credit.refund(credit.supabase)).toMatchObject({ ok: true, amount: 1250, owedAfter: 0 })
    expect(await credit.books()).toMatchObject({ receivable: 0, bank: -1250 })
  })

  it('takes nothing from an earlier part refund when it is reversed', async () => {
    const credit = await creditedInvoice('credit_note')
    const part = (amount: number) => ({
      customLines: [
        { account_number: '1510', debit_amount: amount, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: amount },
      ],
    })
    expect(await credit.refund(credit.supabase, part(500))).toMatchObject({ ok: true, owedAfter: 750 })
    const [first] = (await credit.books()).refunds
    expect(await credit.refund(clientStoppingAfterPaymentRow(), part(300))).toMatchObject({ ok: false })
    const stopped = (await credit.books()).refunds.find((id) => id !== first)!

    const refused = await credit.refund(credit.supabase)
    expect(refused).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: stopped } })
    await reverseEntry(credit.supabase, credit.companyId, credit.userId, stopped)

    expect(await credit.books()).toMatchObject({ refunds: [first], receivable: -750, bank: -500 })
    expect(await credit.refund(credit.supabase, { dryRun: true })).toMatchObject({ ok: true, amount: 750, owedAfter: 0 })
  })

  it('is not confused with the credit note\'s own verifikat, also when that was posted as invoice_paid', async () => {
    const credit = await creditedInvoice('invoice_paid')
    expect(await credit.refund(credit.supabase)).toMatchObject({ ok: true, amount: 1250, owedAfter: 0 })
    expect(await credit.books()).toMatchObject({ receivable: 0, bank: -1250 })
  })
})
