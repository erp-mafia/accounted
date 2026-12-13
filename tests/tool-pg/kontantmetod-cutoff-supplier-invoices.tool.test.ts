/**
 * The kontantmetod year end over supplier invoices whose stored figures are
 * wrong, over a real PostgREST and Postgres: payment rows that add up to twice
 * the invoice, a row that sits on 2440 itself, a foreign invoice without a rate.
 *
 * BFL 5 kap. 2 §, tredje stycket: at the end of the year every skuld still
 * unpaid is booked. A paid invoice is no skuld, so carrying it books its cost
 * and its ingående moms a second time. One whose cost account nobody can tell
 * is still a skuld: it is named and the year end waits for it, while the other
 * invoices are carried.
 *
 * Every step goes through the agent's own doors: the MCP tool proposes
 * (tools[].execute) and a person's approval books (commitPendingOperation).
 * The accounts are summed straight from journal_entry_lines, and each expected
 * figure is worked out by hand in the comment beside it, never from the code
 * that builds the verifikat.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'
import {
  insertAuthUser,
  insertCompany,
  insertCompanyMember,
  insertFiscalPeriod,
  insertPostedJournalEntry,
} from '@/tests/pg/fixtures'
import { getClient, getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createServiceClient: () => createToolPgClient() }
})

const supabase = createToolPgClient()
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }
// The cut-off is made once the year has ended, so the books are last year's.
const YEAR = Number(todayIsoStockholm().slice(0, 4)) - 1

interface Company {
  userId: string
  companyId: string
  /** Last year, ended and open: the one closed here. */
  yearId: string
  supplierId: string
}

async function cashCompany(): Promise<Company> {
  const pool = getPool()
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId, name: 'Köparen AB' })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const [yearId] = await Promise.all([YEAR, YEAR + 1].map((year) =>
    insertFiscalPeriod({ userId, companyId, name: String(year), periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` })))
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, company_name, vat_registered)
     VALUES ($1, $2, 'aktiebolag', 'cash', 'Köparen AB', true)`,
    [userId, companyId],
  )
  await pool.query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     SELECT $1, $2, n, name, c, t, b FROM (VALUES
       ('1930', 'Företagskonto', 1, 'asset', 'debit'),
       ('2440', 'Leverantörsskulder', 2, 'liability', 'credit'),
       ('2641', 'Debiterad ingående moms', 2, 'liability', 'credit'),
       ('6110', 'Kontorsmateriel', 6, 'expense', 'debit')) AS a(n, name, c, t, b)`,
    [userId, companyId],
  )
  const supplierId = randomUUID()
  await pool.query(
    `INSERT INTO public.suppliers
       (id, user_id, company_id, name, supplier_type, country, default_payment_terms, default_currency)
     VALUES ($1, $2, $3, 'Leverantören AB', 'swedish_business', 'SE', 30, 'SEK')`,
    [supplierId, userId, companyId],
  )
  return { userId, companyId, yearId: yearId!, supplierId }
}

let arrival = 1

/** A supplier invoice of one row, dated in November of the year that is closed. */
async function supplierInvoice(
  c: Company,
  number: string,
  figures: { net: number; vat: number; account?: string; currency?: string; paidAt?: string },
): Promise<{ id: string; itemId: string }> {
  const id = randomUUID()
  const itemId = randomUUID()
  const total = figures.net + figures.vat
  const account = figures.account ?? '6110'
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.supplier_invoices
         (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
          invoice_date, due_date, received_date, status, currency, exchange_rate,
          subtotal, vat_amount, total, paid_amount, remaining_amount, paid_at, vat_treatment, reverse_charge, is_credit_note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $9, $10, NULL,
               $11, $12, $13, $14, $15, $16, 'standard_25', false, false)`,
      [
        id, c.userId, c.companyId, c.supplierId, arrival++, number, `${YEAR}-11-20`, `${YEAR}-12-20`,
        figures.paidAt ? 'paid' : 'registered', figures.currency ?? 'SEK',
        figures.net, figures.vat, total, figures.paidAt ? total : 0, figures.paidAt ? 0 : total, figures.paidAt ?? null,
      ],
    )
    // A row on 2440 can only be one stored before the constraint that refuses
    // it: the constraint steps aside for this insert and comes back NOT VALID.
    const constraint = 'supplier_invoice_items_not_payable_account'
    const definition = account.startsWith('244')
      ? (await client.query<{ def: string }>(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
            WHERE conname = $1 AND conrelid = 'public.supplier_invoice_items'::regclass`,
          [constraint],
        )).rows[0]!.def
      : null
    if (definition) await client.query(`ALTER TABLE public.supplier_invoice_items DROP CONSTRAINT ${constraint}`)
    await client.query(
      `INSERT INTO public.supplier_invoice_items
         (id, supplier_invoice_id, sort_order, description, quantity, unit, unit_price, line_total, account_number, vat_rate, vat_amount)
       VALUES ($1, $2, 0, 'Pärmar', 1, 'st', $3, $3, $4, $5, $6)`,
      [itemId, id, figures.net, account, figures.vat / figures.net, figures.vat],
    )
    if (definition) {
      await client.query(
        `ALTER TABLE public.supplier_invoice_items ADD CONSTRAINT ${constraint} ${definition.replace(/ NOT VALID$/, '')} NOT VALID`,
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
  return { id, itemId }
}

async function paymentRow(c: Company, invoiceId: string, date: string, amount: number, entryId: string | null) {
  await getPool().query(
    `INSERT INTO public.supplier_invoice_payments
       (user_id, company_id, supplier_invoice_id, payment_date, amount, currency, journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, 'SEK', $6)`,
    [c.userId, c.companyId, invoiceId, date, amount, entryId],
  )
}

async function call(c: Company, name: string, args: Record<string, unknown>) {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`no MCP tool named ${name}`)
  return (await tool.execute(args, c.companyId, c.userId, supabase as never, actor)) as Record<string, unknown>
}

/** A person approves in the app what the agent staged. */
async function approve(c: Company, staged: Record<string, unknown>) {
  const operationId = (staged.operation_id ?? staged.pending_operation_id) as string
  expect(operationId, JSON.stringify(staged)).toBeTruthy()
  const { data, error } = await supabase.from('pending_operations').select('*').eq('id', operationId).single()
  if (error) throw error
  const result = await commitPendingOperation(supabase as never, c.userId, c.companyId, data as PendingOperation, {
    commitMethod: 'user_accept',
    actor: { type: 'user', label: 'test' },
  })
  expect(result.status, JSON.stringify(result)).toBe('committed')
}

interface CutoffPreview {
  entries: Array<{ reference: string }>
  manual: { not_carriable: Array<{ reference: string; reason: string }> }
  compliance_warning?: string
}

async function stageCutoff(c: Company) {
  const staged = await call(c, 'gnubok_post_kontantmetod_cutoff', { fiscal_period_id: c.yearId })
  const preview = staged.preview as CutoffPreview
  return { staged, preview, carried: preview.entries.map((entry) => entry.reference) }
}

/** What the year-end readiness says of the cut-off: what blocks, and every warning. */
async function readiness(c: Company) {
  const result = await call(c, 'gnubok_year_end_readiness', { fiscal_period_id: c.yearId })
  const blockers = result.blockers as Array<{ kind: string; message: string }>
  return {
    cutoff: blockers.filter((b) => b.kind === 'kontantmetod_cutoff_required').map((b) => b.message),
    warnings: result.warnings as string[],
  }
}

/** Debit less credit per account over the company's posted verifikat; accounts at zero are left out. */
async function ledger(c: Company): Promise<Record<string, number>> {
  const { rows } = await getPool().query<{ account_number: string; balance: string }>(
    `SELECT l.account_number, sum(l.debit_amount - l.credit_amount)::text AS balance
       FROM public.journal_entry_lines l
       JOIN public.journal_entries e ON e.id = l.journal_entry_id
      WHERE e.company_id = $1 AND e.status = 'posted'
      GROUP BY l.account_number
     HAVING sum(l.debit_amount - l.credit_amount) <> 0`,
    [c.companyId],
  )
  return Object.fromEntries(rows.map((r) => [r.account_number, Number(r.balance)]))
}

describe('kontantmetod year end: supplier invoices with wrong stored figures', () => {
  it('does not book the cost and the moms of a paid invoice again because an old payment row was left on it', async () => {
    const c = await cashCompany()
    // Paid once, on 2 December: 400 + 100 moms. The row of 28 November is what
    // was left when the verifikat of a first registration was deleted.
    const paid = await supplierInvoice(c, 'L-1', { net: 400, vat: 100, paidAt: `${YEAR}-12-02T09:00:00Z` })
    await paymentRow(c, paid.id, `${YEAR}-11-28`, 500, null)
    await paymentRow(c, paid.id, `${YEAR}-12-02`, 500, await insertPostedJournalEntry({
      userId: c.userId,
      companyId: c.companyId,
      fiscalPeriodId: c.yearId,
      entryDate: `${YEAR}-12-02`,
      description: 'Leverantörsfaktura L-1, betalning',
      sourceType: 'supplier_invoice_cash_payment',
      sourceId: paid.id,
      lines: [
        { accountNumber: '6110', debitAmount: 400, creditAmount: 0 },
        { accountNumber: '2641', debitAmount: 100, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: 500 },
      ],
    }))
    // Open on the last day: 800 + 200 moms.
    await supplierInvoice(c, 'L-2', { net: 800, vat: 200 })

    const { staged, preview, carried } = await stageCutoff(c)
    expect(carried).toEqual(['L-2'])
    expect(preview.compliance_warning).toMatch(/1 faktura var betald med mer än sitt belopp .*: L-1\./)
    await approve(c, staged)

    // 6110: 400 paid and 800 owed. 2641: 100 and 200. 2440: the 1 000 of L-2.
    expect(await ledger(c)).toEqual({ 1930: -500, 2440: -1000, 2641: 300, 6110: 1200 })
    const after = await readiness(c)
    expect(after.cutoff).toEqual([])
    expect(after.warnings).toContainEqual(expect.stringMatching(/^1 faktura var betald med mer än sitt belopp .*: L-1\./))
  })

  it('names an unpaid invoice with a row on 2440, carries the others, and carries it once the row has its cost account', async () => {
    const c = await cashCompany()
    await supplierInvoice(c, 'L-2', { net: 800, vat: 200 })
    const onPayable = await supplierInvoice(c, 'L-3', { net: 300, vat: 0, account: '2440' })

    expect((await readiness(c)).cutoff).toEqual([
      expect.stringMatching(/^1 fakturor var obetalda vid periodens slut och ska årsomföras/),
      expect.stringMatching(/^1 faktura som var obetald vid periodens slut kan inte årsomföras: L-3 \(.*2440.*\)\./),
    ])
    const first = await stageCutoff(c)
    expect(first.carried).toEqual(['L-2'])
    expect(first.preview.manual.not_carriable).toEqual([expect.objectContaining({ reference: 'L-3' })])
    expect(first.preview.compliance_warning).toMatch(/kan inte årsomföras: L-3 \(/)
    await approve(c, first.staged)
    // L-2 alone: 800 on 6110, 200 on 2641, 1 000 owed.
    expect(await ledger(c)).toEqual({ 2440: -1000, 2641: 200, 6110: 800 })

    // The 300 kr still owed are not forgotten: the year end waits for them.
    expect((await readiness(c)).cutoff).toEqual([expect.stringMatching(/kan inte årsomföras: L-3 \(/)])
    await expect(stageCutoff(c)).rejects.toMatchObject({ code: 'KONTANTMETOD_CUTOFF_INVOICE_NOT_CARRIABLE' })

    await approve(c, await call(c, 'gnubok_update_supplier_invoice_item_account', {
      supplier_invoice_id: onPayable.id,
      supplier_invoice_item_id: onPayable.itemId,
      account_number: '6110',
    }))
    const second = await stageCutoff(c)
    expect(second.carried).toEqual(['L-3'])
    await approve(c, second.staged)
    // And L-3 with no moms: 300 more on 6110, 300 more owed.
    expect(await ledger(c)).toEqual({ 2440: -1300, 2641: 200, 6110: 1100 })
    expect((await readiness(c)).cutoff).toEqual([])
  })

  it('asks for no exchange rate on a foreign invoice that was paid before the year end, and names one that is open', async () => {
    const c = await cashCompany()
    await supplierInvoice(c, 'L-2', { net: 800, vat: 200 })
    await supplierInvoice(c, 'L-4', { net: 90, vat: 0, currency: 'USD', paidAt: `${YEAR}-12-02T09:00:00Z` })
    const paidOnly = await stageCutoff(c)
    expect(paidOnly.carried).toEqual(['L-2'])
    expect(paidOnly.preview.manual.not_carriable).toEqual([])

    await supplierInvoice(c, 'L-5', { net: 70, vat: 0, currency: 'USD' })
    const open = await stageCutoff(c)
    expect(open.carried).toEqual(['L-2'])
    expect(open.preview.manual.not_carriable).toEqual([
      expect.objectContaining({ reference: 'L-5', reason: expect.stringContaining('växelkurs') }),
    ])
  })
})
