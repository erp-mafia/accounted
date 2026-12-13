/**
 * gnubok_match_ready_supplier_payments end to end over a real PostgREST and
 * Postgres: the staging selects Att bokföra's ready supplier matches
 * (lib/invoices/ready-supplier-payments.ts) from open_bank_rows, the proposal
 * pins the pairs, and the approval (commitPendingOperation, the one every
 * approval path calls) books each through the row's own match door. The
 * mocked tests vouch for the selection and the calls, not for the view's
 * columns, the embeds, the CHECK accepting the type or the verifikat the
 * engine writes.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'
import { insertCashAccount, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const matchReady = tools.find((t) => t.name === 'gnubok_match_ready_supplier_payments')!
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }

type Seeded = Awaited<ReturnType<typeof seedCompany>> & { supplierId: string; cashAccountId: string }

async function accrualCompany(): Promise<Seeded> {
  const s = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method) VALUES ($1, $2, 'accrual')`,
    [s.userId, s.companyId],
  )
  await pool.query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     SELECT $1, $2, n, 'Konto ' || n, c, t, b FROM (VALUES
       ('1930', 1, 'asset', 'debit'), ('2440', 2, 'liability', 'credit'),
       ('2641', 2, 'asset', 'debit'), ('4010', 4, 'expense', 'debit')) AS a(n, c, t, b)`,
    [s.userId, s.companyId],
  )
  const cashAccountId = await insertCashAccount({ companyId: s.companyId, ledgerAccount: '1930', isPrimary: true })
  const supplierId = randomUUID()
  await pool.query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country)
     VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE')`,
    [supplierId, s.userId, s.companyId],
  )
  return { ...s, supplierId, cashAccountId }
}

/** A registered supplier invoice of `total` (80 % cost, 20 % moms) with its verifikat. */
async function registeredInvoice(s: Seeded, total: number, date: string): Promise<string> {
  const id = randomUUID()
  const vat = total / 5
  const entryId = await insertPostedJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.fiscalPeriodId,
    entryDate: date,
    description: 'Leverantörsfaktura',
    sourceType: 'supplier_invoice_registered',
    sourceId: id,
    lines: [
      { accountNumber: '4010', debitAmount: total - vat, creditAmount: 0 },
      { accountNumber: '2641', debitAmount: vat, creditAmount: 0 },
      { accountNumber: '2440', debitAmount: 0, creditAmount: total },
    ],
  })
  await getPool().query(
    `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
       invoice_date, due_date, status, currency, subtotal, vat_amount, total, remaining_amount, registration_journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-31', 'registered', 'SEK', $8, $9, $10, $10, $11)`,
    [id, s.userId, s.companyId, s.supplierId, Math.floor(Math.random() * 2_000_000_000) + 1, `LF-${id.slice(0, 6)}`, date, total - vat, vat, total, entryId],
  )
  return id
}

/** An outgoing bank row on 1930 that Accounted suggested for `invoiceId`. */
async function suggestedRow(s: Seeded, amount: number, date: string, invoiceId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.transactions (id, company_id, user_id, currency, amount, date, description, cash_account_id,
       category, potential_supplier_invoice_id, potential_match_confidence)
     VALUES ($1, $2, $3, 'SEK', $4, $5, 'Leverantör AB', $6, 'uncategorized', $7, 0.95)`,
    [id, s.companyId, s.userId, amount, date, s.cashAccountId, invoiceId],
  )
  return id
}

async function operation(id: string): Promise<PendingOperation> {
  const { data, error } = await supabase.from('pending_operations').select('*').eq('id', id).single()
  if (error) throw error
  return data as PendingOperation
}

async function stage(s: Seeded, args: Record<string, unknown> = {}) {
  return (await matchReady.execute(args, s.companyId, s.userId, supabase as never, actor)) as Record<string, unknown>
}

describe('gnubok_match_ready_supplier_payments over a real PostgREST', () => {
  let s: Seeded
  let paidExactly: { invoice: string; row: string }[]
  let partPayment: { invoice: string; row: string }

  beforeAll(async () => {
    s = await accrualCompany()
    paidExactly = []
    for (const [total, date] of [[1250, '2026-11-03'], [5000, '2026-11-05']] as const) {
      const invoice = await registeredInvoice(s, total, '2026-10-20')
      paidExactly.push({ invoice, row: await suggestedRow(s, -total, date, invoice) })
    }
    const invoice = await registeredInvoice(s, 2000, '2026-10-21')
    partPayment = { invoice, row: await suggestedRow(s, -1500, '2026-11-04', invoice) }
  })

  it('stages the exact pairs as one medium proposal and books them at the approval', async () => {
    const staged = await stage(s)
    const operationId = (staged.operation_id ?? staged.pending_operation_id) as string
    expect(operationId, JSON.stringify(staged)).toBeTruthy()

    const op = await operation(operationId)
    expect(op).toMatchObject({ operation_type: 'match_ready_supplier_payments', status: 'pending', risk_level: 'medium' })
    expect(op.params).toMatchObject({
      matches: paidExactly.map((p) => ({ transaction_id: p.row, supplier_invoice_id: p.invoice })),
    })
    const preview = op.preview_data as { match_count: number; payments: { transaction_id: string; outcome: string; code: string | null }[] }
    expect(preview.match_count).toBe(2)
    expect(preview.payments.find((p) => p.transaction_id === partPayment.row)).toMatchObject({
      outcome: 'left_out',
      code: 'amount_differs',
    })

    const result = await commitPendingOperation(supabase as never, s.userId, s.companyId, op, { commitMethod: 'user_accept' })
    expect(result.status, JSON.stringify(result)).toBe('committed')

    const pool = getPool()
    for (const pair of paidExactly) {
      const { rows: [invoice] } = await pool.query<{ status: string; remaining_amount: string }>(
        `SELECT status, remaining_amount FROM public.supplier_invoices WHERE id = $1`,
        [pair.invoice],
      )
      expect(invoice).toMatchObject({ status: 'paid' })
      expect(Number(invoice.remaining_amount)).toBe(0)

      const { rows: [row] } = await pool.query<{ supplier_invoice_id: string | null; journal_entry_id: string | null }>(
        `SELECT supplier_invoice_id, journal_entry_id FROM public.transactions WHERE id = $1`,
        [pair.row],
      )
      expect(row.supplier_invoice_id).toBe(pair.invoice)
      expect(row.journal_entry_id).toBeTruthy()

      const { rows: lines } = await pool.query<{ account_number: string; debit_amount: string; credit_amount: string }>(
        `SELECT l.account_number, l.debit_amount, l.credit_amount
           FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
          WHERE e.id = $1 AND e.status = 'posted' ORDER BY l.account_number`,
        [row.journal_entry_id],
      )
      const total = lines.reduce((sum, l) => sum + Number(l.debit_amount), 0)
      expect(lines.map((l) => [l.account_number, Number(l.debit_amount), Number(l.credit_amount)])).toEqual([
        ['1930', 0, total],
        ['2440', total, 0],
      ])
    }

    const { rows: [left] } = await pool.query<{ supplier_invoice_id: string | null; journal_entry_id: string | null }>(
      `SELECT supplier_invoice_id, journal_entry_id FROM public.transactions WHERE id = $1`,
      [partPayment.row],
    )
    expect(left).toEqual({ supplier_invoice_id: null, journal_entry_id: null })
  })

  it('answers SUPPLIER_READY_PAYMENTS_NONE once nothing is ready', async () => {
    await expect(stage(s)).rejects.toMatchObject({ code: 'SUPPLIER_READY_PAYMENTS_NONE' })
    const { rows } = await getPool().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.pending_operations
        WHERE company_id = $1 AND operation_type = 'match_ready_supplier_payments' AND status = 'pending'`,
      [s.companyId],
    )
    expect(rows[0].n).toBe(0)
  })
})
