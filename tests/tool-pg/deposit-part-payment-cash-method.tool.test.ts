/**
 * Kontantmetoden: one deposit pays one invoice whole and another in part, with
 * CASH_PARTIAL_PAYMENTS_ENABLED set.
 *
 * Over a real PostgREST and Postgres, through the application's own doors: the
 * pooled match and "Markera som betald" must agree on what an installment has
 * booked, whichever of them took the one before, and a storno must give back
 * what the installment took. The figures are worked out by hand.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { reverseEntry } from '@/lib/bookkeeping/engine'
import { createLogger } from '@/lib/logger'
import { settleInvoicePayment, type SettleInvoicePaymentParams } from '@/lib/invoices/settle-invoice-payment'
import { matchTransactionBatch } from '@/lib/transactions/match-batch'
import { insertCashAccount, insertTransaction, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'

// match_batch_allocate asks who calls it (auth.uid()).
beforeAll(installClaimsAuthUid)

async function company() {
  const { userId, companyId } = await seedCompany()
  const supabase = createToolPgClient({ actingUserId: userId })
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'cash', true)`,
    [userId, companyId],
  )
  await pool.query(`SELECT public.seed_chart_of_accounts($1::uuid, 'aktiebolag')`, [companyId])
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
    [customerId, userId, companyId],
  )
  let number = 100
  /** An issued, unbooked invoice of net + 25 % moms. */
  const invoice = async (net: number, vat: number) => {
    const id = randomUUID()
    const total = Math.round((net + vat) * 100) / 100
    await pool.query(
      `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
         currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate)
       VALUES ($1, $2, $3, $4, $5, '2026-03-01', '2026-03-31', 'sent', 'invoice', 'SEK', $6, $7, $8, 0, $8, 'standard_25', 25)`,
      [id, userId, companyId, customerId, String(++number), net, vat, total],
    )
    await pool.query(
      `INSERT INTO public.invoice_items (invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount)
       VALUES ($1, 0, 'Arbete', 1, 'st', $2, $2, 25, $3)`,
      [id, net, vat],
    )
    return id
  }
  const c = { userId, companyId }
  /** One bank row on DAY that pays these invoices these amounts. */
  const deposit = async (pays: Array<[invoiceId: string, amount: number]>) => {
    const amount = Math.round(pays.reduce((sum, [, paid]) => sum + paid, 0) * 100) / 100
    const txId = await insertTransaction({ companyId, userId, amount, date: DAY, description: 'Bankgiro', cashAccountId })
    const allocations = pays.map(([invoice_id, paid]) => ({ kind: 'customer_invoice' as const, invoice_id, amount: paid }))
    return matchTransactionBatch({ ...c, supabase, log: createLogger('test/deposit') }, txId, { allocations })
  }
  const booked = async (pays: Parameters<typeof deposit>[0]) => {
    const outcome = await deposit(pays)
    if (!outcome.ok || outcome.dryRun) throw new Error(JSON.stringify(outcome))
    return outcome.data.journal_entry_id
  }
  const markPaid = async (id: string, amount: number) => {
    const { data, error } = await supabase.from('invoices').select('*, customer:customers(*), items:invoice_items(*)').eq('id', id).single()
    if (error) throw error
    return settleInvoicePayment(supabase, companyId, userId, {
      invoice: data as SettleInvoicePaymentParams['invoice'],
      paymentAmountInInvoiceCurrency: amount,
      paymentDate: DAY,
      accountingMethod: 'cash',
      entityType: 'aktiebolag',
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
    })
  }
  /** Credit less debit per account over every verifikat of the company. */
  const ledger = async () => {
    const { rows } = await pool.query<{ account: string; net: string }>(
      `SELECT l.account_number AS account, sum(l.credit_amount - l.debit_amount)::text AS net
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND e.status IN ('posted', 'reversed')
        GROUP BY l.account_number HAVING sum(l.credit_amount - l.debit_amount) <> 0`,
      [companyId],
    )
    return Object.fromEntries(rows.map((row) => [row.account, Number(row.net)]))
  }
  const state = async (id: string) => {
    const { rows } = await pool.query(`SELECT status, paid_amount, remaining_amount FROM public.invoices WHERE id = $1`, [id])
    return { status: rows[0].status, paid: Number(rows[0].paid_amount), left: Number(rows[0].remaining_amount) }
  }
  const reverse = (entryId: string) => reverseEntry(supabase, companyId, userId, entryId)
  return { ...c, invoice, deposit, booked, markPaid, ledger, state, reverse }
}

describe('kontantmetoden: a deposit that pays one invoice in part', () => {
  beforeEach(() => vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '1'))
  afterEach(() => vi.unstubAllEnvs())

  it('books the share, and the rest in the next deposit', async () => {
    const c = await company()
    const [whole, part, next] = [await c.invoice(800, 200), await c.invoice(800, 200), await c.invoice(400, 100)]
    await c.booked([[whole, 1000], [part, 400]])
    expect(await c.ledger()).toEqual({ '1930': -1400, '3001': 1120, '2611': 280 })
    expect(await c.state(part)).toEqual({ status: 'partially_paid', paid: 400, left: 600 })

    await c.booked([[part, 600], [next, 500]])
    // Three invoices, 2 000 + 500 moms between them: nothing twice, nothing lost.
    expect(await c.ledger()).toEqual({ '1930': -2500, '3001': 2000, '2611': 500 })
    expect(await c.state(part)).toEqual({ status: 'paid', paid: 1000, left: 0 })
  })

  it('goes with "Markera som betald" in either order', async () => {
    const c = await company()
    const [whole, depositFirst, markedFirst] = [await c.invoice(800, 200), await c.invoice(800, 200), await c.invoice(800, 200)]
    await c.booked([[whole, 1000], [depositFirst, 400]])
    expect(await c.markPaid(depositFirst, 600)).toMatchObject({ ok: true, newStatus: 'paid' })
    expect(await c.ledger()).toEqual({ '1930': -2000, '3001': 1600, '2611': 400 })

    expect(await c.markPaid(markedFirst, 250)).toMatchObject({ ok: true, newStatus: 'partially_paid' })
    await c.booked([[markedFirst, 750]])
    expect(await c.ledger()).toEqual({ '1930': -3000, '3001': 2400, '2611': 600 })
    expect(await c.state(markedFirst)).toEqual({ status: 'paid', paid: 1000, left: 0 })
  })

  it('keeps the öre until the last deposit', async () => {
    const c = await company()
    const id = await c.invoice(799.8, 199.95)
    await c.booked([[id, 400]])
    expect(await c.ledger()).toEqual({ '1930': -400, '3001': 320, '2611': 80 })
    await c.booked([[id, 600]])
    expect(await c.ledger()).toEqual({ '1930': -1000, '3001': 799.8, '2611': 199.95, '3740': 0.25 })
    expect(await c.state(id)).toEqual({ status: 'paid', paid: 999.75, left: 0 })
  })

  it('takes the payment again after a storno of the deposit', async () => {
    const c = await company()
    const [whole, part] = [await c.invoice(800, 200), await c.invoice(800, 200)]
    await c.reverse(await c.booked([[whole, 1000], [part, 400]]))
    expect(await c.ledger()).toEqual({})
    expect(await c.state(part)).toMatchObject({ paid: 0, left: 1000 })
    await c.booked([[whole, 1000], [part, 300]])
    expect(await c.ledger()).toEqual({ '1930': -1300, '3001': 1040, '2611': 260 })
  })

  it('refuses it as before while the switch is off', async () => {
    vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '')
    const c = await company()
    const [whole, part] = [await c.invoice(800, 200), await c.invoice(800, 200)]
    expect(await c.deposit([[whole, 1000], [part, 400]])).toMatchObject({
      ok: false,
      code: 'BATCH_CASH_METHOD_UNBOOKED_INVOICE',
      details: { unsupported: 'partial_payment', invoice_id: part },
    })
    expect(await c.ledger()).toEqual({})
  })
})
