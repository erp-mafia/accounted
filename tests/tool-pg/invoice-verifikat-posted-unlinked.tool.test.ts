/**
 * One sale, one verifikat, also when the answer to its booking is lost.
 *
 * The engine posts in one database call. When its answer never arrives, the
 * verifikat stands in the books and the invoice does not name it. Every door
 * that books the invoice afterwards must find it: a second one would count
 * the sale, its utgående moms and the money twice. Posted verifikat are never
 * changed or deleted (BFL 5 kap 5 §), so the door refuses and a person links
 * or reverses.
 *
 * Over a real PostgREST and Postgres, through the application's own doors.
 * The test loses the answer, as a timeout does; the database has carried the
 * call out.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { reverseEntry } from '@/lib/bookkeeping/engine'
import { bookInvoice } from '@/lib/invoices/book-service'
import { markInvoiceSentAndBook, type IssuableInvoice } from '@/lib/invoices/issue-and-book-invoice'
import { settleInvoicePayment } from '@/lib/invoices/settle-invoice-payment'
import type { CompanySettings } from '@/types'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'
const log = { debug() {}, info() {}, warn() {}, error() {}, child: () => log } as never
const isCommit = (method: string, url: string) => method === 'POST' && url.includes('/rpc/commit_journal_entry')

/** The database posts the first verifikat; its answer never arrives, and the connection stays down: nothing after it is sent, so no read-back finds it posted. */
function clientLosingFirstCommitAnswer() {
  let lost = false
  return createToolPgClient({
    beforeRequest: async () => {
      if (lost) throw new TypeError('fetch failed')
    },
    afterResponse: async (method, url) => {
      if (lost || !isCommit(method, url)) return
      lost = true
      throw new TypeError('fetch failed')
    },
  })
}

async function draftInvoice(method: 'accrual' | 'cash') {
  const { userId, companyId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', $3, true)`,
    [userId, companyId, method],
  )
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
    [customerId, userId, companyId],
  )
  const invoiceId = randomUUID()
  await pool.query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
        currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate)
     VALUES ($1, $2, $3, $4, $5, $6, '2026-04-09', 'draft', 'invoice', 'SEK', 1000, 250, 1250, 0, 1250, 'standard_25', 25)`,
    [invoiceId, userId, companyId, customerId, `F-${invoiceId.slice(0, 8)}`, DAY],
  )
  await pool.query(
    `INSERT INTO public.invoice_items (invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount)
     VALUES ($1, 0, 'Konsulttimme', 1, 'st', 1000, 1000, 25, 250)`,
    [invoiceId],
  )
  const supabase = createToolPgClient()
  const read = async () => {
    const { data, error } = await supabase
      .from('invoices')
      .select('*, customer:customers(*), items:invoice_items(*)')
      .eq('id', invoiceId)
      .single()
    if (error) throw error
    return data as IssuableInvoice
  }
  const settings = { accounting_method: method, entity_type: 'aktiebolag', vat_registered: true } as CompanySettings
  const issue = async (client: typeof supabase, paidAtIssue: { settlementAccountNumber: string } | null) =>
    markInvoiceSentAndBook({ supabase: client, companyId, userId, invoice: await read(), settings, log, paidAtIssue })
  const pay = async () => {
    const invoice = await read()
    return settleInvoicePayment(supabase, companyId, userId, {
      invoice,
      paymentAmountInInvoiceCurrency: 1250,
      paymentDate: DAY,
      accountingMethod: method,
      entityType: 'aktiebolag',
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
    })
  }
  const book = () => bookInvoice({ supabase, companyId, userId, log }, invoiceId)
  /** What the books hold for the invoice: the verifikat that stand, and utgående moms as the momsdeklaration sums it. */
  const books = async () => {
    const { rows } = await pool.query<{ entries: string[] | null; output_vat: string }>(
      `SELECT array_agg(DISTINCT e.source_type || ':' || e.id) FILTER (WHERE e.status = 'posted' AND e.source_type <> 'storno') AS entries,
              coalesce(sum(l.credit_amount - l.debit_amount) FILTER (WHERE l.account_number LIKE '261%'), 0) AS output_vat
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND e.source_id = $2 AND e.status IN ('posted', 'reversed')`,
      [companyId, invoiceId],
    )
    return { verifikat: (rows[0]!.entries ?? []).map((entry) => entry.split(':')[0]), outputVat: Number(rows[0]!.output_vat) }
  }
  return { issue, pay, book, books, read, supabase }
}

describe('a kontantfaktura whose cash verifikat was posted and never linked', () => {
  it.each(['accrual', 'cash'] as const)('is paid a second time by no door (%s)', async (method) => {
    const sale = await draftInvoice(method)

    const issued = await sale.issue(clientLosingFirstCommitAnswer(), { settlementAccountNumber: '1930' })
    expect(await sale.books()).toEqual({ verifikat: ['invoice_cash_payment'], outputVat: 250 })
    expect(await sale.read()).toMatchObject({ status: 'sent', journal_entry_id: null })
    // The invoice is issued, so no answer calls it a draft.
    expect(issued).toMatchObject({ ok: false, errorCode: 'VOUCHER_POSTED_NOT_LINKED' })

    const paid = await sale.pay()
    expect(await sale.books()).toEqual({ verifikat: ['invoice_cash_payment'], outputVat: 250 })
    expect(paid).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED' })
  })

  it('has its sale booked a second time by Bokför neither', async () => {
    const sale = await draftInvoice('accrual')
    await sale.issue(clientLosingFirstCommitAnswer(), { settlementAccountNumber: '1930' })

    const booked = await sale.book()
    expect(await sale.books()).toEqual({ verifikat: ['invoice_cash_payment'], outputVat: 250 })
    expect(booked).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED' })
  })
})

describe('a verifikat that lands after its invoice was put back to draft', () => {
  /**
   * The commit leaves the client and gives no answer; it reaches the database
   * when `land` is called. `cleanup` says whether the engine's own cancel of
   * its draft verifikat goes through in between.
   */
  function slowCommit(cleanup: 'works' | 'fails') {
    let held = false
    return createToolPgClient({
      beforeRequest: async (method, url) => {
        const commit = isCommit(method, url)
        const cancel = held && cleanup === 'fails' && method === 'PATCH' && url.includes('/journal_entries?')
        held ||= commit
        if (commit || cancel) throw new TypeError('fetch failed')
      },
    })
  }

  async function land(sale: Awaited<ReturnType<typeof draftInvoice>>) {
    const invoice = await sale.read()
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.journal_entries WHERE source_id = $1 AND status IN ('draft', 'cancelled')`,
      [invoice.id],
    )
    return sale.supabase.rpc('commit_journal_entry', { p_company_id: invoice.company_id, p_entry_id: rows[0]!.id })
  }

  it('cannot land once the engine has cancelled its draft verifikat', async () => {
    const sale = await draftInvoice('accrual')
    await sale.issue(slowCommit('works'), null)
    expect(await sale.read()).toMatchObject({ status: 'draft' })

    const { error } = await land(sale)
    expect(error?.message).toContain('Draft journal entry not found')
    expect((await sale.books()).verifikat).toEqual([])
  })

  it.each([
    ['an ordinary issue', null, 'invoice_created'],
    ['a kontantfaktura', { settlementAccountNumber: '1930' }, 'invoice_cash_payment'],
  ])('stops %s from booking it again, until a person has reversed it', async (_label, paidAtIssue, verifikat) => {
    const sale = await draftInvoice('accrual')
    await sale.issue(slowCommit('fails'), paidAtIssue)
    expect(await sale.read()).toMatchObject({ status: 'draft' })
    expect((await land(sale)).error).toBeNull()

    const again = await sale.issue(sale.supabase, paidAtIssue)
    expect(await sale.books()).toEqual({ verifikat: [verifikat], outputVat: 250 })
    expect(again).toMatchObject({ ok: false, errorCode: 'VOUCHER_POSTED_NOT_LINKED' })
    expect(await sale.read()).toMatchObject({ status: 'draft' })

    // The way out the answer names: a storno, then the issue books it once.
    const invoice = await sale.read()
    const { rows: [standing] } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.journal_entries WHERE source_id = $1 AND status = 'posted'`,
      [invoice.id],
    )
    expect(again).toMatchObject({ details: { journal_entry_id: standing!.id } })
    await reverseEntry(sale.supabase, invoice.company_id, invoice.user_id, standing!.id)
    expect(await sale.issue(sale.supabase, paidAtIssue)).toMatchObject({ ok: true })
    expect(await sale.books()).toEqual({ verifikat: [verifikat], outputVat: 250 })
  })
})
