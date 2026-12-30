/**
 * Two part payments of one invoice, at the same moment.
 *
 * Each reads the invoice, works out what is left and writes that down. A part
 * payment leaves the invoice open, so a check on its status let the second
 * write over the first: both verifikat stood, and the invoice said that only
 * one of them had been paid. The supplier was then paid the "rest" again, and
 * a customer reminded of money already sent.
 *
 * Over a real PostgREST and Postgres, through the application's own doors. The
 * first payment is held after it has read the invoice, and the second runs from
 * start to end meanwhile.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { bookSupplierBankMatch } from '@/lib/invoices/book-supplier-bank-match'
import { createLogger } from '@/lib/logger'
import { linkTransactionToJournalEntry } from '@/lib/transactions/link-journal-entry'
import type { SupplierInvoice } from '@/types'
import { insertCashAccount, insertTransaction, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientHeldAt } from './lost-answer'

const DAY = '2026-03-10'
const supabase = createToolPgClient()
type Client = typeof supabase
type Row = [account: string, debit: number, credit: number]

async function company() {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const post = async (sourceType: string, sourceId: string | null, lines: Row[]) =>
    (
      await createJournalEntry(supabase, companyId, userId, {
        fiscal_period_id: fiscalPeriodId,
        entry_date: DAY,
        description: 'Underlag',
        source_type: sourceType as never,
        ...(sourceId ? { source_id: sourceId } : {}),
        lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
      })
    ).id
  const bankRow = (amount: number) =>
    insertTransaction({ companyId, userId, amount, date: DAY, description: 'Betalning', cashAccountId })
  const balance = async (account: string) => {
    const { rows } = await pool.query<{ balance: string }>(
      `SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0) AS balance
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND l.account_number = $2 AND e.status IN ('posted', 'reversed')`,
      [companyId, account],
    )
    return Number(rows[0]!.balance)
  }
  const one = async (sql: string, id: string) => (await pool.query(sql, [id])).rows[0]
  const left = async (table: 'invoices' | 'supplier_invoices', id: string) => {
    const row = await one(`SELECT status, paid_amount, remaining_amount FROM public.${table} WHERE id = $1`, id)
    return { status: row.status, paid: Number(row.paid_amount), left: Number(row.remaining_amount) }
  }
  const bookedOn = async (rowId: string) => (await one(`SELECT journal_entry_id FROM public.transactions WHERE id = $1`, rowId)).journal_entry_id
  return { pool, userId, companyId, post, bankRow, balance, left, bookedOn }
}

describe('two part payments of one invoice at the same moment', () => {
  it('a supplier invoice matched to two bank rows keeps both amounts', async () => {
    const c = await company()
    const [supplierId, id] = [randomUUID(), randomUUID()]
    await c.pool.query(
      `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country) VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE')`,
      [supplierId, c.userId, c.companyId],
    )
    await c.pool.query(
      `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
         invoice_date, due_date, status, currency, subtotal, vat_amount, total, remaining_amount)
       VALUES ($1, $2, $3, $4, 1, 'LF-1', $5, '2099-12-31', 'registered', 'SEK', 1000, 250, 1250, 1250)`,
      [id, c.userId, c.companyId, supplierId, DAY],
    )
    const registration = await c.post('supplier_invoice_registered', id, [['4010', 1000, 0], ['2641', 250, 0], ['2440', 0, 1250]])
    await c.pool.query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $1 WHERE id = $2`, [registration, id])

    const match = async (rowId: string, client: Client = supabase) => {
      const [invoice, transaction] = await Promise.all([
        supabase.from('supplier_invoices').select('*, supplier:suppliers(*), items:supplier_invoice_items(*)').eq('id', id).single(),
        supabase.from('transactions').select('*').eq('id', rowId).single(),
      ])
      return bookSupplierBankMatch(client, {
        transaction: transaction.data,
        invoice: invoice.data as SupplierInvoice,
        userId: c.userId,
        companyId: c.companyId,
        log: createLogger('test/part-payments'),
        match: { action: 'matched', method: 'manual_confirm', confidence: 1 },
        linkBasis: { basis: 'user_confirmed' },
      })
    }
    const [first, second] = [await c.bankRow(-400), await c.bankRow(-600)]
    // Before its verifikat posts: once it stands, the second match finds it
    // and is refused (VOUCHER_POSTED_NOT_LINKED).
    const held = clientHeldAt((method, url) => method === 'POST' && url.includes('/rpc/commit_journal_entry'))
    const firstMatch = match(first, held.client)
    await held.reached
    expect(await match(second)).toMatchObject({ ok: true })
    held.release()

    // The one that came second writes nothing over the other: its verifikat
    // is cancelled, its bank row is free, and it says to match again.
    expect(await firstMatch).toEqual({ ok: false, code: 'MATCH_SI_INVOICE_CHANGED' })
    expect(await c.left('supplier_invoices', id)).toEqual({ status: 'partially_paid', paid: 600, left: 650 })
    expect(await c.balance('2440')).toBe(-650)
    expect(await c.bookedOn(first)).toBeNull()

    expect(await match(first)).toMatchObject({ ok: true })
    expect(await c.left('supplier_invoices', id)).toEqual({ status: 'partially_paid', paid: 1000, left: 250 })
    expect(await c.balance('2440')).toBe(-250)
  })

  it('a customer invoice linked to two booked payments keeps both amounts', async () => {
    const c = await company()
    const [customerId, id] = [randomUUID(), randomUUID()]
    await c.pool.query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
      [customerId, c.userId, c.companyId],
    )
    await c.pool.query(
      `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
         currency, subtotal, vat_amount, total, remaining_amount, vat_treatment, vat_rate)
       VALUES ($1, $2, $3, $4, 'F-1', $5, '2026-04-09', 'sent', 'invoice', 'SEK', 1000, 250, 1250, 1250, 'standard_25', 25)`,
      [id, c.userId, c.companyId, customerId, DAY],
    )
    const sale = await c.post('invoice_created', id, [['1510', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]])
    await c.pool.query(`UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2`, [sale, id])

    const payment = async (amount: number) => ({
      transactionId: await c.bankRow(amount),
      journalEntryId: await c.post('manual', null, [['1930', amount, 0], ['1510', 0, amount]]),
      invoiceId: id,
    })
    const link = (params: Awaited<ReturnType<typeof payment>>, client: Client = supabase) =>
      linkTransactionToJournalEntry(client, c.userId, c.companyId, params)
    const [first, second] = [await payment(400), await payment(600)]
    const held = clientHeldAt((method, url) => method === 'PATCH' && url.includes('/invoices?'))
    const firstLink = link(first, held.client)
    await held.reached
    expect(await link(second)).toMatchObject({ ok: true })
    held.release()

    expect(await firstLink).toEqual({ ok: false, code: 'LINK_TX_INVOICE_RACE' })
    expect(await c.left('invoices', id)).toEqual({ status: 'partially_paid', paid: 600, left: 650 })
    expect(await c.bookedOn(first.transactionId)).toBeNull()

    expect(await link(first)).toMatchObject({ ok: true })
    expect(await c.left('invoices', id)).toEqual({ status: 'partially_paid', paid: 1000, left: 250 })
    expect(await c.balance('1510')).toBe(250)
  })
})
