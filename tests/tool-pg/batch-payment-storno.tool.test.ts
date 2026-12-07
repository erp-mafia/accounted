/**
 * The storno of a samlingsverifikat over a real PostgREST and Postgres.
 * match_batch_allocate posts one payment verifikat for a bank row that pays
 * one or more invoices, with no source_id: the invoices it paid are named by
 * its payment rows only. Its storno must give each invoice back its share,
 * remove the payment rows and free the bank row, as the storno of a payment
 * verifikat of one invoice does (payment-sync.ts). Before, the invoice stayed
 * paid with a payment row on the reversed verifikat, and matching the bank row
 * again was refused by the consistency trigger, because the bank row now named
 * an invoice its old payment row did not.
 *
 * The storno itself is written as reverseEntry writes it (the balanced storno,
 * the original flipped to reversed, the bank row's pointer released); then the
 * payment hook's sync runs over PostgREST, as reverseEntry runs it.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { syncInvoiceStatusFromPaymentEntry } from '@/lib/bookkeeping/payment-sync'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Seeded = Awaited<ReturnType<typeof seedCompany>>

let arrivalSeq = 0

describe('the storno of a samlingsverifikat, over a real PostgREST', () => {
  const supabase = createToolPgClient()
  let s: Seeded
  let supplierId: string
  let customerId: string

  beforeAll(async () => {
    s = await seedCompany()
    supplierId = randomUUID()
    await getPool().query(
      `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country, default_payment_terms, default_currency)
       VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE', 30, 'SEK')`,
      [supplierId, s.userId, s.companyId],
    )
    customerId = randomUUID()
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country)
       VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
      [customerId, s.userId, s.companyId],
    )
  })

  async function supplierInvoice(total: number): Promise<string> {
    const id = randomUUID()
    const arrivalNumber = (Date.now() % 1_000_000) * 1000 + arrivalSeq++
    await getPool().query(
      `INSERT INTO public.supplier_invoices
         (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
          invoice_date, due_date, received_date, status, currency, subtotal, vat_amount, total,
          paid_amount, remaining_amount, vat_treatment, reverse_charge, is_credit_note, approved_at)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-03-01', '2099-12-31', '2026-03-01', 'approved', 'SEK',
               $7, 0, $7, 0, $7, 'standard_25', false, false, now())`,
      [id, s.userId, s.companyId, supplierId, arrivalNumber, `LF-${arrivalNumber}`, total],
    )
    return id
  }

  async function customerInvoice(total: number): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, currency,
          subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment)
       VALUES ($1, $2, $3, $4, $5, '2026-03-01', '2099-12-31', 'sent', 'SEK', $6, 0, $6, 0, $6, 'standard_25')`,
      [id, s.userId, s.companyId, customerId, `F-${id.slice(0, 8)}`, total],
    )
    return id
  }

  async function bankRow(amount: number): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.transactions (id, user_id, company_id, date, description, amount, currency, category)
       VALUES ($1, $2, $3, '2026-03-31', 'Betalning', $4, 'SEK', 'uncategorized')`,
      [id, s.userId, s.companyId, amount],
    )
    return id
  }

  async function matchBatch(txId: string, allocations: unknown[]): Promise<Record<string, unknown>> {
    return runAsServiceRole(async (pg) => {
      const { rows } = await pg.query<{ result: Record<string, unknown> }>(
        `SELECT public.match_batch_allocate(p_tx_id => $1, p_allocations => $2::jsonb, p_company_id => $3, p_user_id => $4) AS result`,
        [txId, JSON.stringify(allocations), s.companyId, s.userId],
      )
      return rows[0].result
    })
  }

  /** What reverseEntry writes before its hooks, then the payment hook's sync over PostgREST. */
  async function storno(entryId: string): Promise<void> {
    const pool = getPool()
    const { rows } = await pool.query<{ voucher_number: number }>(
      `SELECT COALESCE(MAX(voucher_number), 0) + 1 AS voucher_number FROM public.journal_entries
        WHERE company_id = $1 AND voucher_series = 'S'`,
      [s.companyId],
    )
    const stornoId = randomUUID()
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO public.journal_entries
           (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
            entry_date, description, source_type, status, reverses_id)
         VALUES ($1, $2, $3, $4, $5, 'S', '2026-03-31', 'Makulering', 'storno', 'draft', $6)`,
        [stornoId, s.userId, s.companyId, s.fiscalPeriodId, rows[0].voucher_number, entryId],
      )
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         SELECT $1, account_number, credit_amount, debit_amount FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
        [stornoId, entryId],
      )
      await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [stornoId])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    await pool.query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [entryId, stornoId])
    await pool.query(`UPDATE public.transactions SET journal_entry_id = NULL WHERE company_id = $1 AND journal_entry_id = $2`, [
      s.companyId,
      entryId,
    ])

    const { data: entry, error } = await supabase
      .from('journal_entries')
      .select('id, source_type, source_id')
      .eq('id', entryId)
      .single()
    expect(error).toBeNull()
    expect(entry).toMatchObject({ source_id: null })
    await syncInvoiceStatusFromPaymentEntry(supabase, s.companyId, entry!)
  }

  async function supplierState(id: string) {
    const { rows } = await getPool().query(
      `SELECT si.status, si.paid_amount::float8 AS paid, si.remaining_amount::float8 AS remaining, si.payment_journal_entry_id,
              (SELECT count(*)::int FROM public.supplier_invoice_payments p WHERE p.supplier_invoice_id = si.id) AS payment_rows
         FROM public.supplier_invoices si WHERE si.id = $1`,
      [id],
    )
    return rows[0]
  }

  async function customerState(id: string) {
    const { rows } = await getPool().query(
      `SELECT i.status, i.paid_amount::float8 AS paid, i.remaining_amount::float8 AS remaining,
              (SELECT count(*)::int FROM public.invoice_payments p WHERE p.invoice_id = i.id) AS payment_rows
         FROM public.invoices i WHERE i.id = $1`,
      [id],
    )
    return rows[0]
  }

  it('gives the supplier invoice back, and the bank row can be matched to another invoice', async () => {
    const paidByMistake = await supplierInvoice(1250)
    const meant = await supplierInvoice(1250)
    const txId = await bankRow(-1250)

    const first = await matchBatch(txId, [{ kind: 'supplier_invoice', supplier_invoice_id: paidByMistake, amount: 1250 }])
    expect(first).toMatchObject({ ok: true })
    expect(await supplierState(paidByMistake)).toMatchObject({ status: 'paid', payment_rows: 1 })

    await storno(first.journal_entry_id as string)

    expect(await supplierState(paidByMistake)).toEqual({
      status: 'approved',
      paid: 0,
      remaining: 1250,
      payment_journal_entry_id: null,
      payment_rows: 0,
    })
    const { rows: tx } = await getPool().query(
      `SELECT journal_entry_id, supplier_invoice_id FROM public.transactions WHERE id = $1`,
      [txId],
    )
    expect(tx[0]).toEqual({ journal_entry_id: null, supplier_invoice_id: null })

    const again = await matchBatch(txId, [{ kind: 'supplier_invoice', supplier_invoice_id: meant, amount: 1250 }])
    expect(again).toMatchObject({ ok: true })
    expect(await supplierState(meant)).toMatchObject({ status: 'paid', payment_rows: 1 })
    expect(await supplierState(paidByMistake)).toMatchObject({ status: 'approved', payment_rows: 0 })
  })

  it('gives every customer invoice of the batch back its own share', async () => {
    const whole = await customerInvoice(1000)
    const part = await customerInvoice(800)
    const txId = await bankRow(1300)

    const batch = await matchBatch(txId, [
      { kind: 'customer_invoice', invoice_id: whole, amount: 1000 },
      { kind: 'customer_invoice', invoice_id: part, amount: 300 },
    ])
    expect(batch).toMatchObject({ ok: true })
    expect(await customerState(part)).toMatchObject({ status: 'partially_paid', paid: 300, remaining: 500 })

    await storno(batch.journal_entry_id as string)

    expect(await customerState(whole)).toEqual({ status: 'sent', paid: 0, remaining: 1000, payment_rows: 0 })
    expect(await customerState(part)).toEqual({ status: 'sent', paid: 0, remaining: 800, payment_rows: 0 })
  })
})
