/**
 * A supplier invoice the owner paid privately, marked as paid by an agent:
 * one proposal (gnubok_mark_supplier_invoice_as_paid), one approval, and the
 * invoice is paid, the debt is on the owner's account (2893) and the payment
 * verifikat is not listed as missing underlag. Before the tool an agent
 * proposed a manual verifikat and then a link to it.
 *
 * Through the real MCP tool and the approval, over a real PostgREST and
 * Postgres.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { listAllMissingUnderlagIds } from '@/lib/bookkeeping/missing-underlag'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { insertCashAccount, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import type { PendingOperation } from '@/types'
import { createToolPgClient } from './client'

const INVOICED = '2026-03-02'
const PAID = '2026-03-20'
const supabase = createToolPgClient()

interface Staged {
  operation_id: string
  preview: Record<string, unknown> & { journal_entry: { lines: Array<Record<string, unknown>> } }
}

async function books(method: 'cash' | 'accrual', { defers = false }: { defers?: boolean } = {}) {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings
       (user_id, company_id, company_name, entity_type, accounting_method, vat_registered, defer_invoice_booking)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', $3, true, $4)`,
    [userId, companyId, method, defers],
  )
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const supplierId = randomUUID()
  await pool.query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country)
     VALUES ($1, $2, $3, 'Kontorsbolaget AB', 'swedish_business', 'SE')`,
    [supplierId, userId, companyId],
  )

  /** 1250 kr with its PDF; under faktureringsmetoden booked on 2440, the PDF on that verifikat, unless the company defers that. */
  async function invoice(): Promise<{ id: string; documentId: string }> {
    const id = randomUUID()
    const documentId = randomUUID()
    await pool.query(
      `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type)
       VALUES ($1, $2, $3, $4, 'faktura.pdf', $5, 'application/pdf')`,
      [documentId, companyId, userId, `${companyId}/${documentId}.pdf`, `sha-${documentId}`],
    )
    await pool.query(
      `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
         invoice_date, due_date, status, currency, subtotal, vat_amount, total, remaining_amount, document_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-04-01', 'registered', 'SEK', 1000, 250, 1250, 1250, $8)`,
      [id, userId, companyId, supplierId, Math.floor(Math.random() * 2_000_000_000) + 1, `LF-${id.slice(0, 6)}`, INVOICED, documentId],
    )
    await pool.query(
      `INSERT INTO public.supplier_invoice_items
         (supplier_invoice_id, description, quantity, unit, unit_price, line_total, account_number, vat_rate, vat_amount, sort_order)
       VALUES ($1, 'Varor', 1, 'st', 1000, 1000, '4010', 0.25, 250, 0)`,
      [id],
    )
    if (method === 'accrual' && !defers) {
      const registration = await createJournalEntry(supabase, companyId, userId, {
        fiscal_period_id: fiscalPeriodId,
        entry_date: INVOICED,
        description: 'Leverantörsfaktura',
        source_type: 'supplier_invoice_registered',
        source_id: id,
        lines: [
          { account_number: '4010', debit_amount: 1000, credit_amount: 0 },
          { account_number: '2641', debit_amount: 250, credit_amount: 0 },
          { account_number: '2440', debit_amount: 0, credit_amount: 1250 },
        ],
      })
      await pool.query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $1 WHERE id = $2`, [registration.id, id])
      await pool.query(`UPDATE public.document_attachments SET journal_entry_id = $1 WHERE id = $2`, [registration.id, documentId])
    }
    return { id, documentId }
  }

  const stage = (args: Record<string, unknown>) =>
    tools
      .find((tool) => tool.name === 'gnubok_mark_supplier_invoice_as_paid')!
      .execute(args, companyId, userId, supabase, { type: 'api_key', id: randomUUID(), label: 'Test' } as never) as Promise<Staged>

  async function approve(operationId: string) {
    const { rows } = await pool.query<PendingOperation>('SELECT * FROM public.pending_operations WHERE id = $1', [operationId])
    return commitPendingOperation(supabase, userId, companyId, rows[0]!)
  }

  /** The payment typed as a verifikat of its own, linked to nothing: an agent's way before the tool. */
  const handBooked = () =>
    createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: PAID,
      description: 'Kontorsbolaget AB, betald privat',
      source_type: 'manual',
      lines: [
        ...(method === 'accrual'
          ? [{ account_number: '2440', debit_amount: 1250, credit_amount: 0 }]
          : [
              { account_number: '4010', debit_amount: 1000, credit_amount: 0 },
              { account_number: '2641', debit_amount: 250, credit_amount: 0 },
            ]),
        { account_number: '2893', debit_amount: 0, credit_amount: 1250 },
      ],
    })

  const moveRow = (invoiceId: string, account: string) =>
    pool.query(`UPDATE public.supplier_invoice_items SET account_number = $1 WHERE supplier_invoice_id = $2`, [account, invoiceId])

  async function bankRow(amount: number) {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO public.transactions (id, company_id, user_id, currency, amount, date, description, cash_account_id, category, is_business)
       VALUES ($1, $2, $3, 'SEK', $4, $5, 'KONTORSBOLAGET AB', $6, 'uncategorized', true)`,
      [id, companyId, userId, amount, PAID, cashAccountId],
    )
    return id
  }

  async function state(invoiceId: string) {
    const { rows } = await pool.query<{ status: string; remaining: string; payment: string | null; entries: number }>(
      `SELECT i.status, i.remaining_amount AS remaining, i.payment_journal_entry_id AS payment,
              (SELECT count(*)::int FROM public.journal_entries e WHERE e.company_id = i.company_id AND e.status <> 'draft') AS entries
         FROM public.supplier_invoices i WHERE i.id = $1`,
      [invoiceId],
    )
    const row = rows[0]!
    return { status: row.status, remaining: Number(row.remaining), payment: row.payment, entries: row.entries }
  }

  async function postedRows(entryId: string) {
    const { rows } = await pool.query<{ account_number: string; debit: string; credit: string }>(
      `SELECT account_number, debit_amount AS debit, credit_amount AS credit
         FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY account_number`,
      [entryId],
    )
    return rows.map((r) => [r.account_number, Number(r.debit), Number(r.credit)])
  }

  const missingUnderlag = () => listAllMissingUnderlagIds(supabase, companyId, {})

  return { invoice, stage, approve, handBooked, moveRow, bankRow, state, postedRows, missingUnderlag }
}

describe('a supplier invoice the owner paid privately, marked as paid by an agent', () => {
  it.each([
    ['faktureringsmetoden: 2440 against 2893', 'accrual', [['2440', 1250, 0], ['2893', 0, 1250]]],
    ['kontantmetoden: the cost and the moms against 2893', 'cash', [['2641', 250, 0], ['2893', 0, 1250], ['4010', 1000, 0]]],
  ] as const)('%s, in one proposal', async (_name, method, expected) => {
    const b = await books(method)
    const invoice = await b.invoice()
    const before = await b.state(invoice.id)

    const staged = await b.stage({ supplier_invoice_id: invoice.id, payment_date: PAID, payment_account: '2893' })
    expect(staged.preview).toMatchObject({ payment_amount: 1250, payment_account: '2893', will_be_fully_paid: true })
    expect(await b.state(invoice.id)).toEqual(before)

    expect(await b.approve(staged.operation_id)).toMatchObject({ status: 'committed' })
    const after = await b.state(invoice.id)
    expect(after).toMatchObject({ status: 'paid', remaining: 0, entries: before.entries + 1 })

    // What was posted is what the proposal showed.
    const posted = await b.postedRows(after.payment!)
    expect(posted).toEqual(expected)
    const shown = staged.preview.journal_entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
    expect([...shown].sort((x, y) => String(x[0]).localeCompare(String(y[0])))).toEqual(posted)

    expect(await b.missingUnderlag()).not.toContain(after.payment)
  })

  it('a bank row that may be the payment is named, and nothing is proposed', async () => {
    const b = await books('accrual')
    const invoice = await b.invoice()
    const transactionId = await b.bankRow(-1250)
    await expect(b.stage({ supplier_invoice_id: invoice.id, payment_date: PAID, payment_account: '2893' })).rejects.toMatchObject({
      code: 'SI_PAID_LIKELY_DUPLICATE',
      details: { candidates: [expect.objectContaining({ id: transactionId })] },
    })
  })

  it('the owner confirms that the bank row is another payment: the approver reads which row, and the approval books', async () => {
    const b = await books('accrual')
    const invoice = await b.invoice()
    await b.bankRow(-1250)
    const staged = await b.stage({ supplier_invoice_id: invoice.id, payment_date: PAID, payment_account: '2893', force: true })
    expect(staged.preview.compliance_warning).toContain(`bankraden ${PAID} KONTORSBOLAGET AB`)
    expect(await b.approve(staged.operation_id)).toMatchObject({ status: 'committed' })
    expect(await b.state(invoice.id)).toMatchObject({ status: 'paid', remaining: 0 })
  })

  it.each(['accrual', 'cash'] as const)('%s: a verifikat already typed for the payment is named, and nothing is proposed', async (method) => {
    const b = await books(method)
    const invoice = await b.invoice()
    const args = { supplier_invoice_id: invoice.id, payment_date: PAID, payment_account: '2893' }
    const staged = await b.stage(args)
    const typed = await b.handBooked()
    await expect(b.stage(args)).rejects.toMatchObject({
      code: 'SI_PAID_LIKELY_BOOKED',
      details: { vouchers: [expect.objectContaining({ journal_entry_id: typed.id })] },
    })
    // A proposal from before the verifikat is refused at its approval.
    const before = await b.state(invoice.id)
    expect(await b.approve(staged.operation_id)).toMatchObject({ status: 'rejected' })
    expect(await b.state(invoice.id)).toEqual(before)
  })

  it('a row moved to another account since the proposal: nothing is booked', async () => {
    const b = await books('cash')
    const invoice = await b.invoice()
    const staged = await b.stage({ supplier_invoice_id: invoice.id, payment_date: PAID, payment_account: '2893' })
    await b.moveRow(invoice.id, '5410')
    const before = await b.state(invoice.id)
    expect(await b.approve(staged.operation_id)).toMatchObject({ status: 'rejected' })
    expect(await b.state(invoice.id)).toEqual(before)
  })

  it('two part payments proposed at once: the second is proposed again on what is left', async () => {
    const b = await books('accrual')
    const invoice = await b.invoice()
    const half = { supplier_invoice_id: invoice.id, payment_account: '2893', amount: 625 }
    const first = await b.stage({ ...half, payment_date: PAID })
    const stale = await b.stage({ ...half, payment_date: '2026-03-21' })
    expect(await b.approve(first.operation_id)).toMatchObject({ status: 'committed' })
    expect(await b.state(invoice.id)).toMatchObject({ status: 'partially_paid', remaining: 625 })
    expect(await b.approve(stale.operation_id)).toMatchObject({ status: 'rejected' })
    expect(await b.state(invoice.id)).toMatchObject({ status: 'partially_paid', remaining: 625 })

    const second = await b.stage({ ...half, payment_date: '2026-03-21' })
    expect(await b.approve(second.operation_id)).toMatchObject({ status: 'committed' })
    expect(await b.state(invoice.id)).toMatchObject({ status: 'paid', remaining: 0 })
  })

  it('a company that books its invoices later: one proposal shows and books both verifikat', async () => {
    const b = await books('accrual', { defers: true })
    const invoice = await b.invoice()
    const before = await b.state(invoice.id)
    const staged = await b.stage({ supplier_invoice_id: invoice.id, payment_date: PAID, payment_account: '2893' })
    expect(staged.preview).toMatchObject({ books_registration_first: true, registration_entry: { entry_date: INVOICED } })
    expect(await b.approve(staged.operation_id)).toMatchObject({ status: 'committed' })
    const after = await b.state(invoice.id)
    expect(after).toMatchObject({ status: 'paid', remaining: 0, entries: before.entries + 2 })
    expect(await b.postedRows(after.payment!)).toEqual([['2440', 1250, 0], ['2893', 0, 1250]])
  })

  it('two proposals of the same payment: the second approval books nothing', async () => {
    const b = await books('accrual')
    const invoice = await b.invoice()
    const args = { supplier_invoice_id: invoice.id, payment_date: PAID, payment_account: '2893' }
    const first = await b.stage(args)
    const second = await b.stage(args)
    expect(await b.approve(first.operation_id)).toMatchObject({ status: 'committed' })
    const paid = await b.state(invoice.id)
    expect(await b.approve(second.operation_id)).toMatchObject({ status: 'rejected' })
    expect(await b.state(invoice.id)).toEqual(paid)
  })
})
