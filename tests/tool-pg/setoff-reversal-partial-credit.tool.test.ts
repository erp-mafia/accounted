/**
 * A storno of a kvittning on an invoice that was partly credited after the
 * set-off paid it, over a real PostgREST and Postgres: the set-off side of the
 * storno (syncCounterpartySetoffAfterReversal, reverse_counterparty_setoff)
 * gives the invoice back what the set-off paid, and the credit note still
 * takes its part off, unless its credit was paid back to the customer. What is
 * open is the one definition's answer (lib/bookkeeping/invoice-open-amount.ts):
 * the total less what is paid less the issued credit notes' credit not paid
 * back, the same as after the storno of a bank payment (payment-sync.ts).
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, describe, expect, it } from 'vitest'
import { syncCounterpartySetoffAfterReversal } from '@/lib/invoices/counterparty-setoff/reversal'
import { settleOriginalAfterPartialCredit } from '@/lib/bookkeeping/settle-original-after-credit'
import { insertPostedJournalEntry, NEVER_DUE, seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

/**
 * The set-off functions answer SETOFF_FORBIDDEN unless auth.role() is
 * service_role. Production's auth.role() reads the role PostgREST puts in
 * request.jwt.claims; this harness's image reads only request.jwt.claim.role,
 * which PostgREST no longer sets. So the client's RPC calls run as the
 * service role the pg harness sets up, and every read and write still goes
 * through PostgREST.
 */
function withServiceRoleRpc(client: SupabaseClient): SupabaseClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop !== 'rpc') return Reflect.get(target, prop, receiver)
      return async (fn: string, args: Record<string, unknown>) => {
        if (!/^[a-z_]+$/.test(fn)) throw new Error(`unexpected function name ${fn}`)
        const names = Object.keys(args)
        if (!names.every((name) => /^p_[a-z_]+$/.test(name))) throw new Error('unexpected argument name')
        const call = `SELECT public.${fn}(${names.map((name, i) => `${name} => $${i + 1}`).join(', ')}) AS result`
        const data = await runAsServiceRole(async (pg) => (await pg.query<{ result: unknown }>(call, Object.values(args))).rows[0].result)
        return { data, error: null }
      }
    },
  })
}

type Seeded = Awaited<ReturnType<typeof seedCompany>>

describe('a set-off undone after a partial credit, over a real PostgREST', () => {
  const supabase = withServiceRoleRpc(createToolPgClient())
  let s: Seeded
  let customerId: string
  let supplierId: string

  beforeAll(async () => {
    s = await seedCompany()
    const pool = getPool()
    const partyId = randomUUID()
    await pool.query(
      `INSERT INTO public.parties (id, company_id, user_id, display_name, org_number, kind, status)
       VALUES ($1, $2, $3, 'Motpart AB', '5566778899', 'company', 'confirmed')`,
      [partyId, s.companyId, s.userId],
    )
    customerId = randomUUID()
    await pool.query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, org_number, party_id)
       VALUES ($1, $2, $3, 'Motpart AB', 'swedish_business', '556677-8899', $4)`,
      [customerId, s.userId, s.companyId, partyId],
    )
    supplierId = randomUUID()
    await pool.query(
      `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, org_number, party_id)
       VALUES ($1, $2, $3, 'Motpart AB', 'swedish_business', '5566778899', $4)`,
      [supplierId, s.userId, s.companyId, partyId],
    )
  })

  /** An issued invoice of 12 500 (10 000 + 25 % moms) with its verifikat, nothing paid. */
  async function bookedInvoice(): Promise<{ id: string; number: string; entryId: string }> {
    const id = randomUUID()
    const number = `F-${id.slice(0, 8)}`
    const entryId = await insertPostedJournalEntry({
      userId: s.userId,
      companyId: s.companyId,
      fiscalPeriodId: s.fiscalPeriodId,
      entryDate: '2026-11-02',
      description: 'Kundfaktura',
      sourceType: 'invoice_created',
      sourceId: id,
      lines: [
        { accountNumber: '1510', debitAmount: 12500, creditAmount: 0 },
        { accountNumber: '3001', debitAmount: 0, creditAmount: 10000 },
        { accountNumber: '2611', debitAmount: 0, creditAmount: 2500 },
      ],
    })
    await getPool().query(
      `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status,
         document_type, currency, subtotal, vat_amount, total, vat_treatment, vat_rate, paid_amount, remaining_amount, journal_entry_id)
       VALUES ($1, $2, $3, $4, $5, '2026-11-02', '${NEVER_DUE}', 'sent', 'invoice', 'SEK', 10000, 2500, 12500, 'standard_25', 25, 0, 12500, $6)`,
      [id, s.userId, s.companyId, customerId, number, entryId],
    )
    return { id, number, entryId }
  }

  /** A registered supplier invoice of the same party, 20 000, with its verifikat. */
  async function registeredSupplierInvoice(): Promise<string> {
    const id = randomUUID()
    const entryId = await insertPostedJournalEntry({
      userId: s.userId,
      companyId: s.companyId,
      fiscalPeriodId: s.fiscalPeriodId,
      entryDate: '2026-11-03',
      description: 'Leverantörsfaktura',
      sourceType: 'supplier_invoice_registered',
      sourceId: id,
      lines: [
        { accountNumber: '4010', debitAmount: 16000, creditAmount: 0 },
        { accountNumber: '2641', debitAmount: 4000, creditAmount: 0 },
        { accountNumber: '2440', debitAmount: 0, creditAmount: 20000 },
      ],
    })
    await getPool().query(
      `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
         invoice_date, due_date, status, currency, subtotal, vat_amount, total, remaining_amount, registration_journal_entry_id)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-11-03', '2026-12-31', 'registered', 'SEK', 16000, 4000, 20000, 20000, $7)`,
      [id, s.userId, s.companyId, supplierId, Math.floor(Math.random() * 2_000_000_000) + 1, `LF-${id.slice(0, 6)}`, entryId],
    )
    return id
  }

  /** The kvittning of `amount` between the two, as the doors book it. */
  async function setOff(invoiceId: string, supplierInvoiceId: string, amount: number): Promise<string> {
    const { data, error } = await supabase.rpc('book_counterparty_setoff', {
      p_company_id: s.companyId,
      p_setoff_id: randomUUID(),
      p_invoice_id: invoiceId,
      p_supplier_invoice_id: supplierInvoiceId,
      p_amount: amount,
      p_setoff_date: '2026-11-10',
      p_user_id: s.userId,
    })
    expect(error).toBeNull()
    expect(data).toMatchObject({ ok: true })
    return (data as { journal_entry_id: string }).journal_entry_id
  }

  /** A partial credit of 2 500 (2 000 + 500 moms), issued with its verifikat, and the original settled as the credit leaves it. */
  async function creditPart(original: { id: string; number: string }): Promise<{ creditNoteId: string; entryId: string }> {
    const id = randomUUID()
    const entryId = await insertPostedJournalEntry({
      userId: s.userId,
      companyId: s.companyId,
      fiscalPeriodId: s.fiscalPeriodId,
      entryDate: '2026-11-20',
      description: 'Kreditfaktura',
      sourceType: 'credit_note',
      sourceId: id,
      lines: [
        { accountNumber: '3001', debitAmount: 2000, creditAmount: 0 },
        { accountNumber: '2611', debitAmount: 500, creditAmount: 0 },
        { accountNumber: '1510', debitAmount: 0, creditAmount: 2500 },
      ],
    })
    await getPool().query(
      `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status,
         document_type, currency, subtotal, vat_amount, total, vat_treatment, vat_rate, credited_invoice_id, creation_complete, journal_entry_id)
       VALUES ($1, $2, $3, $4, $5, '2026-11-20', '2026-11-20', 'sent', 'invoice', 'SEK', -2000, -500, -2500, 'standard_25', 25, $6, true, $7)`,
      [id, s.userId, s.companyId, customerId, `KR-${original.number}-1`, original.id, entryId],
    )
    expect(await settleOriginalAfterPartialCredit(supabase, s.companyId, original.id)).toMatchObject({ moved: true, error: null })
    return { creditNoteId: id, entryId }
  }

  /**
   * The 2 500 of a credit note paid back to the customer, as the refund door
   * (lib/invoices/refund-credit-note.ts) leaves it: a payment verifikat on the
   * credit note (Dr 1510 / Cr 1930), its payment row, negative like the
   * credit note's total, and the credit note's paid_amount moved by it.
   */
  async function refund(creditNoteId: string): Promise<string> {
    const entryId = await insertPostedJournalEntry({
      userId: s.userId,
      companyId: s.companyId,
      fiscalPeriodId: s.fiscalPeriodId,
      entryDate: '2026-11-22',
      description: 'Återbetalning kreditfaktura',
      sourceType: 'invoice_paid',
      sourceId: creditNoteId,
      lines: [
        { accountNumber: '1510', debitAmount: 2500, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: 2500 },
      ],
    })
    await getPool().query(
      `INSERT INTO public.invoice_payments (user_id, company_id, invoice_id, payment_date, amount, currency, journal_entry_id)
       VALUES ($1, $2, $3, '2026-11-22', -2500, 'SEK', $4)`,
      [s.userId, s.companyId, creditNoteId, entryId],
    )
    await getPool().query(
      `UPDATE public.invoices SET paid_amount = -2500, paid_at = '2026-11-22T12:00:00Z' WHERE id = $1`,
      [creditNoteId],
    )
    return entryId
  }

  /** The storno of a posted verifikat, as reverseEntry() leaves it. */
  async function storno(entryId: string): Promise<string> {
    const client = await getPool().connect()
    const id = randomUUID()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO public.journal_entries (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
           entry_date, description, source_type, reverses_id, status)
         VALUES ($1, $2, $3, $4, 0, 'A', '2026-11-25', 'Storno', 'storno', $5, 'draft')`,
        [id, s.userId, s.companyId, s.fiscalPeriodId, entryId],
      )
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
         SELECT $1, account_number, credit_amount, debit_amount, currency, sort_order
           FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
        [id, entryId],
      )
      await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
      await client.query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [entryId, id])
      await client.query('COMMIT')
      return id
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }

  async function stored(invoiceId: string) {
    const { rows } = await getPool().query<{ status: string; paid_amount: string; remaining_amount: string }>(
      `SELECT status, paid_amount, remaining_amount FROM public.invoices WHERE id = $1`,
      [invoiceId],
    )
    return { status: rows[0].status, paid: Number(rows[0].paid_amount), remaining: Number(rows[0].remaining_amount) }
  }

  async function balance1510(entryIds: string[]): Promise<number> {
    const { rows } = await getPool().query<{ balance: string }>(
      `SELECT COALESCE(sum(debit_amount - credit_amount), 0) AS balance
         FROM public.journal_entry_lines WHERE journal_entry_id = ANY($1::uuid[]) AND account_number = '1510'`,
      [entryIds],
    )
    return Number(rows[0].balance)
  }

  async function setoffStatus(entryId: string): Promise<string> {
    const { rows } = await getPool().query<{ status: string }>(
      `SELECT status FROM public.counterparty_setoffs WHERE journal_entry_id = $1`,
      [entryId],
    )
    return rows[0].status
  }

  it('a set-off that paid the invoice, a partial credit, the set-off undone: the invoice asks for what the credit note left', async () => {
    const original = await bookedInvoice()
    const supplierInvoiceId = await registeredSupplierInvoice()
    const setoffEntryId = await setOff(original.id, supplierInvoiceId, 12500)
    expect(await stored(original.id)).toEqual({ status: 'paid', paid: 12500, remaining: 0 })

    // Credited in part once paid: nothing is open, 2 500 is the customer's to get back.
    const { entryId: creditEntryId } = await creditPart(original)
    expect(await stored(original.id)).toEqual({ status: 'paid', paid: 12500, remaining: 0 })

    const stornoId = await storno(setoffEntryId)
    await syncCounterpartySetoffAfterReversal(supabase, s.companyId, s.userId, setoffEntryId, { id: stornoId })
    expect(await setoffStatus(setoffEntryId)).toBe('reversed')

    // 12 500 less the 2 500 the credit note took off; 1510 says the same.
    expect(await stored(original.id)).toEqual({ status: 'sent', paid: 0, remaining: 10000 })
    expect(await balance1510([original.entryId, setoffEntryId, creditEntryId, stornoId])).toBe(10000)
  })

  it('a set-off that paid the invoice, a partial credit paid back to the customer, the set-off undone: the invoice asks for all of it', async () => {
    const original = await bookedInvoice()
    const supplierInvoiceId = await registeredSupplierInvoice()
    const setoffEntryId = await setOff(original.id, supplierInvoiceId, 12500)
    const credit = await creditPart(original)
    // The customer gets the 2 500 back.
    const refundEntryId = await refund(credit.creditNoteId)
    expect(await stored(original.id)).toEqual({ status: 'paid', paid: 12500, remaining: 0 })

    const stornoId = await storno(setoffEntryId)
    await syncCounterpartySetoffAfterReversal(supabase, s.companyId, s.userId, setoffEntryId, { id: stornoId })
    expect(await setoffStatus(setoffEntryId)).toBe('reversed')

    // The credit note took 2 500 off and the refund paid it out: nothing was
    // paid for the 12 500, and 1510 says the same.
    expect(await stored(original.id)).toEqual({ status: 'sent', paid: 0, remaining: 12500 })
    expect(await balance1510([original.entryId, setoffEntryId, credit.entryId, refundEntryId, stornoId])).toBe(12500)
  })

  it('a set-off and a bank payment, a partial credit, the set-off undone: the payment and the credit note still settle it', async () => {
    const original = await bookedInvoice()
    const supplierInvoiceId = await registeredSupplierInvoice()
    const setoffEntryId = await setOff(original.id, supplierInvoiceId, 2500)
    expect(await stored(original.id)).toEqual({ status: 'partially_paid', paid: 2500, remaining: 10000 })

    // The customer pays the 10 000 left at the bank.
    const paymentEntryId = await insertPostedJournalEntry({
      userId: s.userId,
      companyId: s.companyId,
      fiscalPeriodId: s.fiscalPeriodId,
      entryDate: '2026-11-12',
      description: 'Inbetalning kundfaktura',
      sourceType: 'invoice_paid',
      sourceId: original.id,
      lines: [
        { accountNumber: '1930', debitAmount: 10000, creditAmount: 0 },
        { accountNumber: '1510', debitAmount: 0, creditAmount: 10000 },
      ],
    })
    await getPool().query(
      `INSERT INTO public.invoice_payments (user_id, company_id, invoice_id, payment_date, amount, currency, journal_entry_id)
       VALUES ($1, $2, $3, '2026-11-12', 10000, 'SEK', $4)`,
      [s.userId, s.companyId, original.id, paymentEntryId],
    )
    await getPool().query(
      `UPDATE public.invoices SET status = 'paid', paid_amount = 12500, remaining_amount = 0, paid_at = '2026-11-12T12:00:00Z' WHERE id = $1`,
      [original.id],
    )

    const { entryId: creditEntryId } = await creditPart(original)
    expect(await stored(original.id)).toEqual({ status: 'paid', paid: 12500, remaining: 0 })

    const stornoId = await storno(setoffEntryId)
    await syncCounterpartySetoffAfterReversal(supabase, s.companyId, s.userId, setoffEntryId, { id: stornoId })
    expect(await setoffStatus(setoffEntryId)).toBe('reversed')

    // 12 500 less 10 000 paid less 2 500 credited: nothing is open.
    expect(await stored(original.id)).toEqual({ status: 'paid', paid: 10000, remaining: 0 })
    expect(await balance1510([original.entryId, setoffEntryId, paymentEntryId, creditEntryId, stornoId])).toBe(0)
  })
})
