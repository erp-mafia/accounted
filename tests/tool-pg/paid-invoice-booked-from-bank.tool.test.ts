/**
 * A customer's payment booked from the bank side and never linked to its
 * invoice: "mark the invoice paid" is refused, and the refusal says what to do
 * instead. When the verifikat of the bank row is the payment, the way out is
 * to link the invoice to it. The refusal used to order a storno for every such
 * row, also when that verifikat was the only booking of the money (and, under
 * kontantmetoden, of the sale and its moms).
 *
 * Through the real MCP tools and the approval, over a real PostgREST and
 * Postgres: the advice is worth something only when the link it names goes
 * through.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { insertCashAccount, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import type { PendingOperation } from '@/types'
import { createToolPgClient } from './client'

const ISSUED = '2026-03-02'
const PAID = '2026-03-20'
const CUSTOMER = 'Nordbygg Fastigheter AB'

type Line = [account: string, debit: number, credit: number]
interface Refusal {
  code: string
  message: string
  remediation: { tool: string; description: string }
}

const supabase = createToolPgClient()

async function books(method: 'cash' | 'accrual') {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Snickeri AB', 'aktiebolag', $3, true)`,
    [userId, companyId, method],
  )
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, $4, 'swedish_business', 'SE')`,
    [customerId, userId, companyId, CUSTOMER],
  )

  const post = (sourceType: 'manual' | 'invoice_created', sourceId: string | undefined, date: string, lines: Line[]) =>
    createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: date,
      description: CUSTOMER,
      source_type: sourceType,
      source_id: sourceId,
      lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
    })

  /** A sent invoice of `total` kr incl. 25 % moms; under faktureringsmetoden its sale is on 1510. */
  async function invoice(total: number): Promise<string> {
    const id = randomUUID()
    const net = total / 1.25
    await pool.query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
          currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-04-01', 'sent', 'invoice', 'SEK', $7, $8, $9, 0, $9, 'standard_25', 25)`,
      [id, userId, companyId, customerId, `F-${id.slice(0, 8)}`, ISSUED, net, total - net, total],
    )
    if (method === 'accrual') {
      const sale = await post('invoice_created', id, ISSUED, [['1510', total, 0], ['3001', 0, net], ['2611', 0, total - net]])
      await pool.query(`UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2`, [sale.id, id])
    }
    return id
  }

  /** The bank row, booked from the bank side on a verifikat of its own. */
  async function bookedBankRow(amount: number, lines: Line[]) {
    const entry = await post('manual', undefined, PAID, lines)
    const id = randomUUID()
    await pool.query(
      `INSERT INTO public.transactions
         (id, company_id, user_id, currency, amount, date, description, cash_account_id, category, is_business, journal_entry_id)
       VALUES ($1, $2, $3, 'SEK', $4, $5, $6, $7, 'income_services', true, $8)`,
      [id, companyId, userId, amount, PAID, CUSTOMER.toUpperCase(), cashAccountId, entry.id],
    )
    return { id, entryId: entry.id, voucher: `${entry.voucher_series}${entry.voucher_number}` }
  }

  const run = <T>(name: string, args: Record<string, unknown>) =>
    tools.find((t) => t.name === name)!.execute(args, companyId, userId, supabase, { type: 'api_key', id: randomUUID(), label: 'Test' } as never) as Promise<T>

  async function markPaidRefusal(invoiceId: string): Promise<Refusal> {
    try {
      await run('gnubok_mark_invoice_as_paid', { invoice_id: invoiceId, payment_date: PAID })
    } catch (err) {
      return err as Refusal
    }
    throw new Error('not refused')
  }

  /** An operation of `type`, approved. */
  async function approve(type: string, params: Record<string, unknown>) {
    const { rows } = await pool.query<PendingOperation>(
      `INSERT INTO public.pending_operations (company_id, user_id, operation_type, status, title, params, preview_data, risk_level)
       VALUES ($1, $2, $3, 'pending', 'Test', $4, '{}', 'medium') RETURNING *`,
      [companyId, userId, type, JSON.stringify(params)],
    )
    return commitPendingOperation(supabase, userId, companyId, rows[0]!)
  }

  async function state(invoiceId: string) {
    const { rows } = await pool.query<{ status: string; remaining: string; entries: number }>(
      `SELECT i.status, i.remaining_amount AS remaining,
              (SELECT count(*)::int FROM public.journal_entries e WHERE e.company_id = i.company_id AND e.status <> 'draft') AS entries
         FROM public.invoices i WHERE i.id = $1`,
      [invoiceId],
    )
    return { status: rows[0]!.status, remaining: Number(rows[0]!.remaining), entries: rows[0]!.entries }
  }

  return { invoice, bookedBankRow, run, markPaidRefusal, approve, state }
}

const SALE_AT_PAYMENT: Line[] = [['1930', 12500, 0], ['3001', 0, 10000], ['2611', 0, 2500]]

describe('an invoice whose payment is already booked from the bank', () => {
  it.each([
    ['kontantmetoden, booked as the sale', 'cash', SALE_AT_PAYMENT],
    ['faktureringsmetoden, booked against 1510', 'accrual', [['1930', 12500, 0], ['1510', 0, 12500]]],
  ] as Array<[string, 'cash' | 'accrual', Line[]]>)('is linked to that verifikat, never reversed: %s', async (_name, method, lines) => {
    const b = await books(method)
    const invoiceId = await b.invoice(12500)
    const row = await b.bookedBankRow(12500, lines)
    const before = await b.state(invoiceId)

    const refusal = await b.markPaidRefusal(invoiceId)
    expect(refusal.code).toBe('INVOICE_PAID_LIKELY_DUPLICATE')
    expect(refusal.remediation.tool).toBe('gnubok_link_invoice_to_voucher')
    expect(refusal.message).toContain(row.voucher)
    expect(refusal.message).toContain(row.entryId)
    expect(refusal.message).toContain('do not reverse')

    // A proposal staged before the row was booked gets the same answer at approval.
    const approval = await b.approve('mark_invoice_paid', { invoice_id: invoiceId, payment_date: PAID })
    expect(approval).toMatchObject({ status: 'rejected', http_status: 409 })
    expect(JSON.stringify(approval)).toContain(`verifikat ${row.voucher}`)
    expect(await b.state(invoiceId)).toEqual(before)

    // The way out it names goes through: paid, and no new verifikat.
    await b.run('gnubok_link_invoice_to_voucher', { invoice_id: invoiceId, journal_entry_id: row.entryId })
    expect(await b.approve('link_invoice_voucher', { invoice_id: invoiceId, journal_entry_id: row.entryId })).toMatchObject({ status: 'committed' })
    expect(await b.state(invoiceId)).toEqual({ status: 'paid', remaining: 0, entries: before.entries })
  })

  it('one bank row for several invoices: the refusal names this invoice\'s share, and the link takes it', async () => {
    const b = await books('accrual')
    const [first, second] = [await b.invoice(12500), await b.invoice(100)]
    const row = await b.bookedBankRow(12600, [['1930', 12600, 0], ['1510', 0, 12600]])

    const refusal = await b.markPaidRefusal(first)
    expect(refusal.remediation.tool).toBe('gnubok_link_invoice_to_voucher')
    expect(refusal.message).toContain('amount 12500')
    for (const [id, amount] of [[first, 12500], [second, 100]] as const) {
      expect(await b.approve('link_invoice_voucher', { invoice_id: id, journal_entry_id: row.entryId, amount })).toMatchObject({ status: 'committed' })
      expect(await b.state(id)).toMatchObject({ status: 'paid', remaining: 0 })
    }
  })

  it('a sale booked twice keeps the advice to correct it', async () => {
    const b = await books('accrual')
    const invoiceId = await b.invoice(12500)
    await b.bookedBankRow(12500, SALE_AT_PAYMENT)

    const refusal = await b.markPaidRefusal(invoiceId)
    expect(refusal.code).toBe('INVOICE_PAID_LIKELY_DUPLICATE')
    expect(refusal.remediation.tool).toBe('gnubok_reverse_journal_entry')
    const approval = await b.approve('mark_invoice_paid', { invoice_id: invoiceId, payment_date: PAID })
    expect(approval).toMatchObject({ status: 'rejected', http_status: 409 })
    expect(JSON.stringify(approval)).toContain('storno')
  })
})
