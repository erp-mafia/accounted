/**
 * A supplier's credit note for no whole registered invoice, registered on its
 * own by an agent: gnubok_credit_supplier_invoice with the inbox item alone,
 * one approval, and the leverantörsreskontra holds the credit below zero with
 * the verifikat the proposal showed. gnubok_set_off_supplier_credit then sets
 * it off against the supplier's invoice, and the reskontra still adds up to
 * 2440.
 *
 * Through the real MCP tools and the approvals, over a real PostgREST and
 * Postgres.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { whenInitialized } from '@/lib/initialized'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { NEVER_DUE, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import type { PendingOperation } from '@/types'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const SUPPLIER_NAME = 'Dryck och Back AB'

interface Staged {
  staged: boolean
  operation_id: string
  preview: Record<string, unknown> & { journal_entry: { lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }> } }
  next?: { tool?: string; args?: Record<string, unknown> }
}

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

async function books() {
  const c = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
    [c.userId, c.companyId],
  )
  const supplierId = randomUUID()
  await pool.query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country, default_expense_account)
     VALUES ($1, $2, $3, $4, 'swedish_business', 'SE', '4010')`,
    [supplierId, c.userId, c.companyId, SUPPLIER_NAME],
  )
  for (const [number, name, cls, type, normal] of [
    ['2440', 'Leverantörsskulder', 2, 'liability', 'credit'],
    ['2641', 'Ingående moms', 2, 'asset', 'debit'],
    ['4010', 'Inköp av varor', 4, 'expense', 'debit'],
  ] as const) {
    await pool.query(
      `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [c.userId, c.companyId, number, name, cls, type, normal],
    )
  }

  async function file(): Promise<string> {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type)
       VALUES ($1, $2, $3, $4, 'kreditfaktura.pdf', $5, 'application/pdf')`,
      [id, c.companyId, c.userId, `${c.companyId}/${id}.pdf`, `sha-${id}`],
    )
    return id
  }

  /** The supplier's invoice 10234 of 12 500 kr, booked. */
  async function invoice(): Promise<string> {
    const id = randomUUID()
    const registration = await createJournalEntry(supabase, c.companyId, c.userId, {
      fiscal_period_id: c.fiscalPeriodId,
      entry_date: '2026-03-02',
      description: 'Leverantörsfaktura 10234',
      source_type: 'supplier_invoice_registered',
      source_id: id,
      lines: [
        { account_number: '4010', debit_amount: 10000, credit_amount: 0 },
        { account_number: '2641', debit_amount: 2500, credit_amount: 0 },
        { account_number: '2440', debit_amount: 0, credit_amount: 12500 },
      ],
    })
    await pool.query(
      `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
         invoice_date, due_date, status, currency, subtotal, vat_amount, total, remaining_amount, registration_journal_entry_id)
       VALUES ($1, $2, $3, $4, 1, '10234', '2026-03-02', $5, 'registered', 'SEK', 10000, 2500, 12500, 12500, $6)`,
      [id, c.userId, c.companyId, supplierId, NEVER_DUE, registration.id],
    )
    await pool.query(
      `INSERT INTO public.supplier_invoice_items
         (supplier_invoice_id, description, quantity, unit, unit_price, line_total, account_number, vat_rate, vat_amount, sort_order)
       VALUES ($1, 'Varor', 1, 'st', 10000, 10000, '4010', 0.25, 2500, 0)`,
      [id],
    )
    return id
  }

  /** A credit note of 1 250 kr, or of another net and its moms, printed above zero as credit notes are. */
  async function creditNote(creditedInvoiceNumber?: string, net = 1000): Promise<{ itemId: string; documentId: string }> {
    const itemId = randomUUID()
    const documentId = await file()
    await pool.query(
      `INSERT INTO public.invoice_inbox_items (id, company_id, user_id, document_id, status, source, extracted_data, matched_supplier_id)
       VALUES ($1, $2, $3, $4, 'received', 'email', $5, $6)`,
      [
        itemId,
        c.companyId,
        c.userId,
        documentId,
        JSON.stringify({
          documentKind: 'credit_note',
          supplier: { name: SUPPLIER_NAME },
          invoice: { invoiceNumber: 'K-778', invoiceDate: '2026-03-18', currency: 'SEK', creditedInvoiceNumber },
          totals: { subtotal: net, vatAmount: net / 4, total: net + net / 4 },
          lineItems: [{ description: 'Returbackar', quantity: 10, unitPrice: net / 10, lineTotal: net, vatRate: 25 }],
        }),
        supplierId,
      ],
    )
    return { itemId, documentId }
  }

  const run = (name: string, args: Record<string, unknown>) =>
    tools
      .find((tool) => tool.name === name)!
      .execute(args, c.companyId, c.userId, supabase, { type: 'api_key', id: randomUUID(), label: 'Test' } as never) as Promise<Staged>

  async function approve(operationId: string) {
    const { rows } = await pool.query<PendingOperation>('SELECT * FROM public.pending_operations WHERE id = $1', [operationId])
    return commitPendingOperation(supabase, c.userId, c.companyId, rows[0]!)
  }

  async function supplierInvoices() {
    const { rows } = await pool.query<{
      id: string
      number: string
      status: string
      total: string
      remaining: string
      credit_note: boolean
      date: string
      entry: string | null
      document: string | null
    }>(
      `SELECT id::text AS id, supplier_invoice_number AS number, status, total, remaining_amount AS remaining, is_credit_note AS credit_note,
              invoice_date::text AS date, registration_journal_entry_id::text AS entry, document_id::text AS document
         FROM public.supplier_invoices WHERE company_id = $1 ORDER BY supplier_invoice_number`,
      [c.companyId],
    )
    return rows.map((row) => ({ ...row, total: Number(row.total), remaining: Number(row.remaining) }))
  }

  async function postedRows(entryId: string) {
    const { rows } = await pool.query<{ account_number: string; debit: string; credit: string }>(
      `SELECT account_number, debit_amount AS debit, credit_amount AS credit
         FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY account_number`,
      [entryId],
    )
    return rows.map((row) => [row.account_number, Number(row.debit), Number(row.credit)])
  }

  async function verifikatDated(date: string): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id::text AS id FROM public.journal_entries WHERE company_id = $1 AND entry_date = $2 AND status <> 'draft'`,
      [c.companyId, date],
    )
    return rows.map((row) => row.id)
  }

  /** 2440 in the books, and what the leverantörsreskontra says is owed. */
  async function owed() {
    const { rows } = await pool.query<{ account: string; register: string }>(
      `SELECT (SELECT coalesce(sum(l.credit_amount - l.debit_amount), 0)
                 FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
                WHERE e.company_id = $1 AND e.status = 'posted' AND l.account_number = '2440') AS account,
              (SELECT coalesce(sum(remaining_amount), 0) FROM public.supplier_invoices WHERE company_id = $1) AS register`,
      [c.companyId],
    )
    return { account: Number(rows[0]!.account), register: Number(rows[0]!.register) }
  }

  return { invoice, creditNote, run, approve, supplierInvoices, postedRows, verifikatDated, owed }
}

describe('a supplier credit note registered on its own by an agent', () => {
  it('a part of an invoice: registered, booked as shown, and set off against the invoice once', async () => {
    const b = await books()
    const invoiceId = await b.invoice()
    const { itemId, documentId } = await b.creditNote('10234')

    const staged = await b.run('gnubok_credit_supplier_invoice', { inbox_item_id: itemId })
    expect(staged.staged).toBe(true)
    expect(await b.supplierInvoices()).toHaveLength(1)

    expect(await b.approve(staged.operation_id)).toMatchObject({ status: 'committed' })
    const [invoice, credit] = await b.supplierInvoices()
    expect(invoice).toMatchObject({ id: invoiceId, status: 'registered', remaining: 12500 })
    expect(credit).toMatchObject({
      number: 'K-778',
      status: 'registered',
      total: -1250,
      remaining: -1250,
      credit_note: false,
      date: '2026-03-18',
      document: documentId,
    })

    // Leverantörsskulder down by the total, the cost and the ingående moms with it.
    const posted = await b.postedRows(credit!.entry!)
    expect(posted).toEqual([['2440', 1250, 0], ['2641', 0, 250], ['4010', 0, 1000]])
    const shown = staged.preview.journal_entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
    expect([...shown].sort((x, y) => String(x[0]).localeCompare(String(y[0])))).toEqual(posted)
    expect(await b.owed()).toEqual({ account: 11250, register: 11250 })

    const setOff = (amount: number) =>
      b.run('gnubok_set_off_supplier_credit', {
        supplier_invoice_id: credit!.id,
        allocations: [{ supplier_invoice_id: invoiceId, amount }],
        setoff_date: '2026-03-20',
      })
    await expect(setOff(1250.5)).rejects.toMatchObject({ code: 'SETOFF_AMOUNT_EXCEEDS_REMAINING' })
    // Two proposals the credit has room for both of, each saying what it leaves.
    const first = await setOff(500)
    const second = await setOff(750)
    expect(second.preview).toMatchObject({ amount: 750, credit_remaining_after: 500, invoices: [{ amount: 750, remaining_after: 11750 }] })
    expect((await b.supplierInvoices()).map((row) => row.remaining)).toEqual([12500, -1250])

    expect(await b.approve(second.operation_id)).toMatchObject({ status: 'committed' })
    const settled = [
      { id: invoiceId, status: 'partially_paid', remaining: 11750 },
      { id: credit!.id, status: 'partially_paid', remaining: -500 },
    ]
    expect(await b.supplierInvoices()).toMatchObject(settled)
    const [entryId] = await b.verifikatDated('2026-03-20')
    const rows = second.preview.journal_entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
    expect(rows).toEqual([['2440', 750, 0], ['2440', 0, 750]])
    expect((await b.postedRows(entryId!)).sort()).toEqual([...rows].sort())
    expect(await b.owed()).toEqual({ account: 11250, register: 11250 })

    // The first one said that 750 would be left of the credit.
    expect(await b.approve(first.operation_id)).toMatchObject({ status: 'rejected' })
    expect(await b.supplierInvoices()).toMatchObject(settled)
    expect(await b.verifikatDated('2026-03-20')).toEqual([entryId])

    const rest = await setOff(500)
    expect(await b.approve(rest.operation_id)).toMatchObject({ status: 'committed' })
    expect(await b.supplierInvoices()).toMatchObject([
      { id: invoiceId, status: 'partially_paid', remaining: 11250 },
      { id: credit!.id, status: 'paid', remaining: 0 },
    ])
    expect(await b.verifikatDated('2026-03-20')).toHaveLength(2)
    expect(await b.owed()).toEqual({ account: 11250, register: 11250 })
  })

  it('two proposals for the same credit note: it is registered and booked once', async () => {
    const b = await books()
    const { itemId } = await b.creditNote()
    const first = await b.run('gnubok_credit_supplier_invoice', { inbox_item_id: itemId })
    const second = await b.run('gnubok_credit_supplier_invoice', { inbox_item_id: itemId, notes: 'Returbackar' })

    expect(await b.approve(second.operation_id)).toMatchObject({ status: 'committed' })
    await b.approve(first.operation_id)
    expect(await b.supplierInvoices()).toHaveLength(1)
    expect(await b.owed()).toEqual({ account: -1250, register: -1250 })

    await expect(b.run('gnubok_credit_supplier_invoice', { inbox_item_id: itemId })).rejects.toMatchObject({ code: 'INBOX_ITEM_ALREADY_CONVERTED' })
    // The same credit note mailed in once more: its number is registered.
    const { itemId: again } = await b.creditNote()
    await expect(b.run('gnubok_credit_supplier_invoice', { inbox_item_id: again })).rejects.toMatchObject({ code: 'SI_CREATE_DUPLICATE_INVOICE_NUMBER' })
  })

  it('a credit note whose invoice Kreditera credited already is not registered as well', async () => {
    const b = await books()
    const invoiceId = await b.invoice()
    const whole = await b.run('gnubok_credit_supplier_invoice', { supplier_invoice_id: invoiceId, credit_date: '2026-03-10' })
    expect(await b.approve(whole.operation_id)).toMatchObject({ status: 'committed' })

    const { itemId } = await b.creditNote('10234')
    expect(await b.run('gnubok_credit_supplier_invoice', { inbox_item_id: itemId })).toMatchObject({ staged: false })
    expect(await b.owed()).toEqual({ account: 0, register: 0 })
  })

  it('the invoice of its amount is credited while the proposal waits: the approval does not credit it once more', async () => {
    const b = await books()
    const invoiceId = await b.invoice()
    const { itemId } = await b.creditNote(undefined, 10000)
    const waiting = await b.run('gnubok_credit_supplier_invoice', { inbox_item_id: itemId })
    expect(waiting.staged).toBe(true)

    const whole = await b.run('gnubok_credit_supplier_invoice', { supplier_invoice_id: invoiceId, credit_date: '2026-03-10' })
    expect(await b.approve(whole.operation_id)).toMatchObject({ status: 'committed' })

    expect(await b.approve(waiting.operation_id)).not.toMatchObject({ status: 'committed' })
    expect(await b.supplierInvoices()).toHaveLength(2)
    expect(await b.owed()).toEqual({ account: 0, register: 0 })
  })

  it('a verifikat by hand for it is not proposed: the answer names the tool that also registers it', async () => {
    const b = await books()
    const { itemId } = await b.creditNote()
    const answer = await b.run('gnubok_create_voucher', {
      entry_date: '2026-03-18',
      description: 'Kreditfaktura K-778',
      inbox_item_id: itemId,
      lines: [
        { account_number: '2440', debit_amount: 1250 },
        { account_number: '4010', credit_amount: 1000 },
        { account_number: '2641', credit_amount: 250 },
      ],
    })
    expect(answer).toMatchObject({ staged: false, next: { tool: 'gnubok_credit_supplier_invoice', args: { inbox_item_id: itemId } } })
  })
})
