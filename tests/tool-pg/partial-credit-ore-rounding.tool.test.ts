/**
 * An invoice with öresavrundning credited in parts or whole, over a real
 * PostgREST and Postgres. Ten hours at 79,98 kr and 25 % moms are 799,80 +
 * 199,95 = 999,75, asked for as 1 000: the verifikat puts 1 000 on 1510 and
 * the 0,25, without moms, on 3740. A credit of some of the hours takes back
 * their own net and moms to the öre, and whatever settles the rest takes the
 * 0,25, once. A credit of all of a paid invoice gives back what was paid. Paid
 * in part, the rest is what is left of the 1 000.
 *
 * Every step goes through the application's own doors: the invoice is issued,
 * credited, paid (the app, the API, the agent, a bank row), refunded and
 * stornoed by the code that does it for a customer. What it left is read
 * beside that code: the accounts are summed straight from journal_entry_lines,
 * the kundreskontra has to say what 1510 says after every step, and each
 * expected figure is worked out by hand in the comment beside it.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ userId: '', companyId: '' }))

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})
// The API key and the app's session: the owner of the seeded company.
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  return {
    ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
    createServiceClientNoCookies: () => createToolPgClient(),
    validateApiKey: async () => ({
      userId: session.userId,
      companyId: session.companyId,
      apiKeyId: null,
      apiKeyName: 'Nyckel',
      scopes: ['invoices:write'],
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      serviceAccount: null,
    }),
  }
})
vi.mock('@/lib/api/with-route-context', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet }
  return {
    ...(await importOriginal<typeof import('@/lib/api/with-route-context')>()),
    withRouteContext:
      (_operation: string, handler: (...args: unknown[]) => unknown) =>
      (request: Request, params: unknown) =>
        handler(
          request,
          { supabase: createToolPgClient(), companyId: session.companyId, user: { id: session.userId }, log: quiet, requestId: 'test' },
          params,
        ),
  }
})

import { POST as appMarkPaid } from '@/app/api/invoices/[id]/mark-paid/route'
import { POST as appMarkSent } from '@/app/api/invoices/[id]/mark-sent/route'
import { POST as v1Credit } from '@/app/api/v1/companies/[companyId]/invoices/[id]/credit/route'
import { POST as v1MarkPaid } from '@/app/api/v1/companies/[companyId]/invoices/[id]/mark-paid/route'
import { tools } from '@/extensions/general/mcp-server/server'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createCreditNoteDraft, creditInvoice, draftPartialCredit } from '@/lib/invoices/credit-invoice'
import { paidByCustomer, withPaymentOre } from '@/lib/invoices/paid-by-customer'
import { refundCreditNote, type RefundCreditNoteRow } from '@/lib/invoices/refund-credit-note'
import { sumOre } from '@/lib/money'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { generateARLedger } from '@/lib/reports/ar-ledger'
import type { PendingOperation } from '@/types'
import {
  insertAuthUser,
  insertCashAccount,
  insertCompany,
  insertCompanyMember,
  insertFiscalPeriod,
  insertPostedJournalEntry,
  insertTransaction,
} from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientHeldAt } from './lost-answer'
import { serviceRpcOnPg } from './service-rpc'

const supabase = createToolPgClient()
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }
const log = { debug() {}, info() {}, warn() {}, error() {}, child: () => log } as never
// A credit note is dated the day it is made, so the books are of this year.
const TODAY = todayIsoStockholm()

interface Company {
  userId: string
  companyId: string
  fiscalPeriodId: string
  customerId: string
  bank: string
}

async function company(method: 'accrual' | 'cash' = 'accrual'): Promise<Company> {
  const pool = getPool()
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId, name: 'Säljaren AB' })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const year = TODAY.slice(0, 4)
  const fiscalPeriodId = await insertFiscalPeriod({ userId, companyId, name: year, periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` })
  await pool.query(
    `INSERT INTO public.company_settings
       (user_id, company_id, entity_type, accounting_method, company_name, org_number, vat_registered, vat_number,
        address_line1, postal_code, city, bankgiro, ore_rounding)
     VALUES ($1, $2, 'aktiebolag', $3, 'Säljaren AB', '5566778899', true, 'SE556677889901',
             'Storgatan 1', '111 22', 'Stockholm', '5050-1055', true)`,
    [userId, companyId, method],
  )
  await pool.query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     SELECT $1, $2, n, name, c, t, b FROM (VALUES
       ('1930', 'Företagskonto', 1, 'asset', 'debit'),
       ('1510', 'Kundfordringar', 1, 'asset', 'debit'),
       ('2611', 'Utgående moms 25 %', 2, 'liability', 'credit'),
       ('2621', 'Utgående moms 12 %', 2, 'liability', 'credit'),
       ('2631', 'Utgående moms 6 %', 2, 'liability', 'credit'),
       ('3001', 'Försäljning 25 %', 3, 'revenue', 'credit'),
       ('3002', 'Försäljning 12 %', 3, 'revenue', 'credit'),
       ('3003', 'Försäljning 6 %', 3, 'revenue', 'credit'),
       ('3740', 'Öres- och kronutjämning', 3, 'revenue', 'credit')) AS a(n, name, c, t, b)`,
    [userId, companyId],
  )
  const bank = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, address_line1, postal_code, city)
     VALUES ($1, $2, $3, 'Kunden AB', 'swedish_business', 'Lillgatan 2', '333 44', 'Malmö')`,
    [customerId, userId, companyId],
  )
  Object.assign(session, { userId, companyId })
  return { userId, companyId, fiscalPeriodId, customerId, bank }
}

interface Sale {
  net: number
  vat: number
  total: number
  rows: Array<{ quantity: number; price: number; net: number; rate: number; vat: number }>
}

const HOURS = { quantity: 10, price: 79.98, net: 799.8, rate: 25, vat: 199.95 }
/** 999,75, asked for as 1 000. */
const TEN_HOURS: Sale = { net: 799.8, vat: 199.95, total: 999.75, rows: [HOURS] }
/** Material of 240,32 + 60,08 = 300,40 and work of 560 + 140 = 700: 1 000,40, asked for as 1 000. */
const ROUNDED_DOWN: Sale = {
  net: 800.32,
  vat: 200.08,
  total: 1000.4,
  rows: [
    { quantity: 1, price: 240.32, net: 240.32, rate: 25, vat: 60.08 },
    { quantity: 1, price: 560, net: 560, rate: 25, vat: 140 },
  ],
}
/** 799,80 + 199,95, 99,99 + 12,00 and 104,93 + 6,30: 1 222,97, asked for as 1 223. */
const THREE_RATES: Sale = {
  net: 1004.72,
  vat: 218.25,
  total: 1222.97,
  rows: [
    HOURS,
    { quantity: 3, price: 33.33, net: 99.99, rate: 12, vat: 12 },
    { quantity: 7, price: 14.99, net: 104.93, rate: 6, vat: 6.3 },
  ],
}
/** Work of 1 305,90 + 326,48 and material of 298,50 + 74,63: 2 005,51, asked for as 2 006. */
const WORK_AND_MATERIAL: Sale = {
  net: 1604.4,
  vat: 401.11,
  total: 2005.51,
  rows: [
    { quantity: 2, price: 652.95, net: 1305.9, rate: 25, vat: 326.48 },
    { quantity: 2, price: 149.25, net: 298.5, rate: 25, vat: 74.63 },
  ],
}
/** The work at 1 305,72 + 326,43: 2 005,28, asked for as 2 005. */
const CHEAPER_WORK: Sale = {
  net: 1604.22,
  vat: 401.06,
  total: 2005.28,
  rows: [{ quantity: 2, price: 652.86, net: 1305.72, rate: 25, vat: 326.43 }, WORK_AND_MATERIAL.rows[1]!],
}
/** 400,40 + 100,10: 500,50, asked for as 501. */
const FIVE_HOURS: Sale = { net: 400.4, vat: 100.1, total: 500.5, rows: [{ quantity: 5, price: 80.08, net: 400.4, rate: 25, vat: 100.1 }] }
/** 800 + 200: nothing to round. */
const WHOLE_KRONOR: Sale = { net: 800, vat: 200, total: 1000, rows: [{ quantity: 10, price: 80, net: 800, rate: 25, vat: 200 }] }

/** The invoice and its rows as the app stores them; `entryId`: issued before, by that verifikat. */
async function stored(c: Company, sale: Sale, entryId: string | null = null): Promise<{ id: string; rows: string[] }> {
  const pool = getPool()
  const id = randomUUID()
  await pool.query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, document_type, invoice_date, due_date, currency,
        subtotal, subtotal_sek, vat_amount, vat_amount_sek, total, total_sek, vat_treatment, vat_rate,
        status, paid_amount, remaining_amount, journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, 'invoice', $6::date, $6::date + 30, 'SEK', $7, $7, $8, $8, $9, $9, 'standard_25', $10, $11, 0, $9, $12)`,
    [
      id, c.userId, c.companyId, c.customerId, `F-${id.slice(0, 8)}`, TODAY,
      sale.net, sale.vat, sale.total, sale.rows.length === 1 ? 25 : null, entryId ? 'sent' : 'draft', entryId,
    ],
  )
  const rows: string[] = []
  for (const [i, row] of sale.rows.entries()) {
    const rowId = randomUUID()
    rows.push(rowId)
    await pool.query(
      `INSERT INTO public.invoice_items (id, invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount)
       VALUES ($1, $2, $3, 'Arbete', $4, 'st', $5, $6, $7, $8)`,
      [rowId, id, i, row.quantity, row.price, row.net, row.rate, row.vat],
    )
  }
  return { id, rows }
}

/** The agent proposes with the MCP tool and a person approves it in the app. */
async function proposeAndApprove(c: Company, name: string, args: Record<string, unknown>) {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`no MCP tool named ${name}`)
  const staged = (await tool.execute(args, c.companyId, c.userId, supabase as never, actor)) as Record<string, unknown>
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

/** An invoice of `sale`, issued today. */
async function issued(c: Company, sale: Sale) {
  const invoice = await stored(c, sale)
  await proposeAndApprove(c, 'gnubok_mark_invoice_as_sent', { invoice_id: invoice.id })
  return invoice
}

/** Ten hours issued at their exact 999,75, as before the rounding was booked at issue. */
async function issuedExact(c: Company) {
  const entryId = await insertPostedJournalEntry({
    userId: c.userId,
    companyId: c.companyId,
    fiscalPeriodId: c.fiscalPeriodId,
    entryDate: TODAY,
    description: 'Kundfaktura',
    sourceType: 'invoice_created',
    lines: [
      { accountNumber: '1510', debitAmount: 999.75, creditAmount: 0 },
      { accountNumber: '3001', debitAmount: 0, creditAmount: 799.8 },
      { accountNumber: '2611', debitAmount: 0, creditAmount: 199.95 },
    ],
  })
  return stored(c, TEN_HOURS, entryId)
}

/** issuedExact, marked as sent from here: the customer's copy is known to ask for 1 000. */
async function sentExact(c: Company) {
  const invoice = await issuedExact(c)
  await getPool().query(
    `INSERT INTO public.invoice_deliveries (company_id, user_id, invoice_id, channel, status, sent_at)
     VALUES ($1, $2, $3, 'manual', 'marked_sent', now())`,
    [c.companyId, c.userId, invoice.id],
  )
  return invoice
}

type CreditedLines = Array<[row: string, quantity: number]>
const asked = (lines: CreditedLines) => ({ lines: lines.map(([line_id, quantity]) => ({ line_id, quantity })) })

/** A credit of some of the invoice's rows, made and issued in one, as the API does it. */
async function credit(c: Company, invoiceId: string, lines: CreditedLines): Promise<string> {
  const result = await creditInvoice({ supabase, companyId: c.companyId, userId: c.userId, log }, invoiceId, asked(lines))
  if (!result.ok || !('creditNoteId' in result)) throw new Error(JSON.stringify(result))
  return result.creditNoteId
}

/** Its draft alone, as the app's credit page makes it before it sends it or marks it sent. */
async function draft(c: Company, invoiceId: string, lines: CreditedLines, client = supabase): Promise<string> {
  const result = await draftPartialCredit({ supabase: client, companyId: c.companyId, userId: c.userId, log }, invoiceId, asked(lines))
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result.creditNote.id
}

/** A draft marked as sent in the app, which issues it. */
async function markSent(id: string) {
  const response = await appMarkSent(new Request(`http://localhost/api/invoices/${id}/mark-sent`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
}

/** What the credit note owes the customer paid back from the bank: the kronor that left it. */
async function refund(c: Company, creditNoteId: string): Promise<number> {
  const { data, error } = await supabase.from('invoices').select('*, customer:customers(name)').eq('id', creditNoteId).single()
  if (error) throw error
  const result = await refundCreditNote(supabase, c.companyId, c.userId, {
    creditNote: data as unknown as RefundCreditNoteRow,
    refundDate: TODAY,
    settlementAccountNumber: '1930',
  })
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result.amount
}

/** A bank row of `amount` in. */
const bankRow = (c: Company, amount: number) =>
  insertTransaction({
    companyId: c.companyId,
    userId: c.userId,
    amount,
    date: TODAY,
    description: 'Inbetalning Kunden AB',
    cashAccountId: c.bank,
  })

/** A bank row of `amount` in, matched to the invoice. */
async function payByBank(c: Company, invoiceId: string, amount: number) {
  await proposeAndApprove(c, 'gnubok_match_transaction_to_invoice', { transaction_id: await bankRow(c, amount), invoice_id: invoiceId })
}

/** One bank row that pays several invoices, booked in one verifikat. */
async function payTogether(c: Company, parts: Array<[invoiceId: string, amount: number]>) {
  const { data, error } = await serviceRpcOnPg('match_batch_allocate').rpc('match_batch_allocate', {
    p_tx_id: await bankRow(c, sumOre(parts.map(([, amount]) => amount))),
    p_allocations: JSON.stringify(parts.map(([invoice_id, amount]) => ({ kind: 'customer_invoice', invoice_id, amount }))),
    p_company_id: c.companyId,
    p_user_id: c.userId,
  })
  expect(error).toBeNull()
  expect(data).toMatchObject({ ok: true })
}

/** The rest of the invoice paid, no figure given: the door says itself what is left. */
const PAY_THE_REST: Record<string, (c: Company, invoiceId: string) => Promise<void>> = {
  'in the app': async (_c, id) => {
    const response = await appMarkPaid(new Request(`http://localhost/api/invoices/${id}/mark-paid`, { method: 'POST' }), {
      params: Promise.resolve({ id }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
  },
  'over the API': async (c, id) => {
    const response = await v1MarkPaid(
      new Request(`http://localhost/api/v1/companies/${c.companyId}/invoices/${id}/mark-paid`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': randomUUID() },
      }),
      { params: Promise.resolve({ companyId: c.companyId, id }) },
    )
    expect(response.status, await response.clone().text()).toBe(200)
  },
  'by the agent': (c, id) => proposeAndApprove(c, 'gnubok_mark_invoice_as_paid', { invoice_id: id }),
}

/** Debit less credit per account over the company's verifikat, stornoed ones with their storno; accounts at zero are left out. */
async function ledger(c: Company): Promise<Record<string, number>> {
  const { rows } = await getPool().query<{ account_number: string; balance: string }>(
    `SELECT l.account_number, sum(l.debit_amount - l.credit_amount)::text AS balance
       FROM public.journal_entry_lines l
       JOIN public.journal_entries e ON e.id = l.journal_entry_id
      WHERE e.company_id = $1 AND e.status IN ('posted', 'reversed')
      GROUP BY l.account_number
     HAVING sum(l.debit_amount - l.credit_amount) <> 0`,
    [c.companyId],
  )
  return Object.fromEntries(rows.map((r) => [r.account_number, Number(r.balance)]))
}

/** What the customer owes, 1510 beside the kundreskontra: below zero, what they are owed. */
async function owed(c: Company) {
  const report = await generateARLedger(supabase, c.companyId)
  return { ledger: (await ledger(c))['1510'] ?? 0, reskontra: report.total_outstanding || 0 }
}
const both = (amount: number) => ({ ledger: amount, reskontra: amount })

/** The lines of the verifikat a document names: [account, debit, credit]. */
async function voucherOf(invoiceId: string): Promise<Array<[string, number, number]>> {
  const { rows } = await getPool().query<{ account_number: string; debit_amount: string; credit_amount: string }>(
    `SELECT l.account_number, l.debit_amount::text, l.credit_amount::text
       FROM public.journal_entry_lines l JOIN public.invoices i ON i.journal_entry_id = l.journal_entry_id
      WHERE i.id = $1 ORDER BY l.account_number`,
    [invoiceId],
  )
  return rows.map((r) => [r.account_number, Number(r.debit_amount), Number(r.credit_amount)])
}

async function invoice(id: string) {
  const { rows } = await getPool().query<{ status: string; total: string; remaining: string; ore: string | null }>(
    'SELECT status, total::text, remaining_amount::text AS remaining, credited_ore_rounding::text AS ore FROM public.invoices WHERE id = $1',
    [id],
  )
  const row = rows[0]!
  return { status: row.status, total: Number(row.total), remaining: Number(row.remaining), ore: row.ore === null ? null : Number(row.ore) }
}

/** What the invoice page, the PDF and the betalningsbekräftelse say the customer has paid. */
async function statedAsPaid(c: Company, id: string): Promise<number> {
  const { data, error } = await supabase.from('invoices').select('id, status, document_type, total, paid_amount').eq('id', id).single()
  if (error) throw error
  return paidByCustomer(await withPaymentOre(supabase, c.companyId, data), data.total)
}

/** The payment verifikat of the invoice, stornoed. */
async function reversePayment(c: Company, invoiceId: string) {
  const { rows } = await getPool().query<{ journal_entry_id: string }>(
    'SELECT journal_entry_id FROM public.invoice_payments WHERE invoice_id = $1',
    [invoiceId],
  )
  expect(rows).toHaveLength(1)
  await reverseEntry(supabase, c.companyId, c.userId, rows[0]!.journal_entry_id)
}

describe('an unpaid invoice with öresavrundning, credited in parts', () => {
  it('three hours and then the other seven: 299,93 and 700,07 are the 1 000 asked for', async () => {
    const c = await company()
    const { id, rows } = await issued(c, TEN_HOURS)
    expect(await voucherOf(id)).toEqual([['1510', 1000, 0], ['2611', 0, 199.95], ['3001', 0, 799.8], ['3740', 0, 0.25]])
    expect(await owed(c)).toEqual(both(1000))

    // 3 x 79,98 = 239,94, and 25 % of it 59,985: 59,99.
    const first = await credit(c, id, [[rows[0]!, 3]])
    expect(await voucherOf(first)).toEqual([['1510', 0, 299.93], ['2611', 59.99, 0], ['3001', 239.94, 0]])
    expect(await invoice(first)).toMatchObject({ total: -299.93, ore: null })
    expect(await invoice(id)).toMatchObject({ status: 'sent', remaining: 699.82 })
    // 1 000 - 299,93. The moms and the sale left are those of seven hours.
    expect(await owed(c)).toEqual(both(700.07))
    expect(await ledger(c)).toEqual({ '1510': 700.07, '2611': -139.96, '3001': -559.86, '3740': -0.25 })

    // What is left of the row: 799,80 - 239,94 and 199,95 - 59,99.
    const last = await credit(c, id, [[rows[0]!, 7]])
    expect(await voucherOf(last)).toEqual([['1510', 0, 700.07], ['2611', 139.96, 0], ['3001', 559.86, 0], ['3740', 0.25, 0]])
    expect(await invoice(last)).toMatchObject({ total: -699.82, ore: -0.25 })
    expect(await invoice(id)).toMatchObject({ status: 'credited', remaining: 0 })
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })

  it('all of it in one partial credit: every account at zero', async () => {
    const c = await company()
    const { id, rows } = await issued(c, TEN_HOURS)
    const note = await credit(c, id, [[rows[0]!, 10]])
    expect(await invoice(note)).toMatchObject({ total: -999.75, ore: -0.25 })
    expect(await ledger(c)).toEqual({})
    expect(await owed(c)).toEqual(both(0))
  })

  it('rounded down, the last credit of whole kronor: 300,40 and 699,60', async () => {
    const c = await company()
    const { id, rows } = await issued(c, ROUNDED_DOWN)
    await credit(c, id, [[rows[0]!, 1]])
    // 1 000 - 300,40.
    expect(await owed(c)).toEqual(both(699.6))
    const last = await credit(c, id, [[rows[1]!, 1]])
    expect(await voucherOf(last)).toEqual([['1510', 0, 699.6], ['2611', 140, 0], ['3001', 560, 0], ['3740', 0, 0.4]])
    expect(await ledger(c)).toEqual({})
  })

  it('three VAT rates: each account of sale and moms gives back its own rows, then nothing is left', async () => {
    const c = await company()
    const { id, rows } = await issued(c, THREE_RATES)
    // 319,92 + 79,98, 33,33 + 4,00 (3,9996) and 29,98 + 1,80 (1,7988): 469,01.
    const first = await credit(c, id, [[rows[0]!, 4], [rows[1]!, 1], [rows[2]!, 2]])
    expect(await voucherOf(first)).toEqual([
      ['1510', 0, 469.01],
      ['2611', 79.98, 0], ['2621', 4, 0], ['2631', 1.8, 0],
      ['3001', 319.92, 0], ['3002', 33.33, 0], ['3003', 29.98, 0],
    ])
    // 1 223 - 469,01.
    expect(await owed(c)).toEqual(both(753.99))
    await credit(c, id, [[rows[0]!, 6], [rows[1]!, 2], [rows[2]!, 5]])
    expect(await ledger(c)).toEqual({})
    expect(await owed(c)).toEqual(both(0))
  })

  it('without öre nothing changes: 300 and 700 of 1 000, and no 3740 anywhere', async () => {
    const c = await company()
    const { id, rows } = await issued(c, WHOLE_KRONOR)
    const first = await credit(c, id, [[rows[0]!, 3]])
    expect(await owed(c)).toEqual(both(700))
    const last = await credit(c, id, [[rows[0]!, 7]])
    expect(await voucherOf(last)).toEqual([['1510', 0, 700], ['2611', 140, 0], ['3001', 560, 0]])
    expect([await invoice(first), await invoice(last)]).toMatchObject([{ total: -300, ore: null }, { total: -700, ore: null }])
    expect(await ledger(c)).toEqual({})
  })

  it('issued at the exact total, before the rounding was booked at issue: 299,93 and 699,82', async () => {
    const c = await company()
    const { id, rows } = await issuedExact(c)
    await credit(c, id, [[rows[0]!, 3]])
    expect(await owed(c)).toEqual(both(699.82))
    await credit(c, id, [[rows[0]!, 7]])
    expect(await ledger(c)).toEqual({})
    expect(await owed(c)).toEqual(both(0))
  })

  it('over the API: the answers and their amounts to pay', async () => {
    const c = await company()
    const { id, rows } = await issued(c, TEN_HOURS)
    const over = async (quantity: number) => {
      const response = await v1Credit(
        new Request(`http://localhost/api/v1/companies/${c.companyId}/invoices/${id}/credit`, {
          method: 'POST',
          headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': randomUUID(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ lines: [{ line_id: rows[0], quantity }] }),
        }),
        { params: Promise.resolve({ companyId: c.companyId, id }) },
      )
      expect(response.status, await response.clone().text()).toBe(201)
      return ((await response.json()) as { data: Record<string, unknown> }).data
    }
    expect(await over(3)).toMatchObject({ total: -299.93, credited_ore_rounding: null, ore_rounding_amount: 0, amount_to_pay: -299.93 })
    expect(await over(7)).toMatchObject({ total: -699.82, credited_ore_rounding: -0.25, ore_rounding_amount: -0.25, amount_to_pay: -700.07 })
    expect(await ledger(c)).toEqual({})
  })
})

describe('two partial credits of one invoice at the same moment', () => {
  /** A client that stops before the first request `at` names once the credit note's rows are being written. */
  function heldAfterRows(at: (method: string, path: string) => boolean) {
    let writing = false
    return clientHeldAt((method, url) => {
      const path = new URL(url).pathname
      if (method === 'POST' && path === '/invoice_items') writing = true
      return writing && at(method, path)
    })
  }

  it('one of them takes the rounding back, not both', async () => {
    const c = await company()
    const { id, rows } = await issued(c, ROUNDED_DOWN)

    // Both see the other being written, so each is the last of the invoice to itself.
    const material = heldAfterRows((method, path) => method === 'GET' && path === '/invoices')
    const materialDraft = draft(c, id, [[rows[0]!, 1]], material.client)
    await material.reached
    const work = heldAfterRows((method, path) => method === 'PATCH' && path === '/invoices')
    const workDraft = draft(c, id, [[rows[1]!, 1]], work.client)
    await work.reached
    material.release()
    const first = await materialDraft
    expect(await invoice(first)).toMatchObject({ status: 'draft', ore: 0.4 })
    work.release()
    const second = await workDraft
    expect(await invoice(second)).toMatchObject({ status: 'draft', ore: null })

    await markSent(first)
    await markSent(second)
    // 300,40 less the 0,40, and the exact 700: 300 + 700 = 1 000.
    expect(await invoice(first)).toMatchObject({ status: 'sent', total: -300.4, ore: 0.4 })
    expect(await invoice(second)).toMatchObject({ status: 'sent', total: -700, ore: null })
    expect(await invoice(id)).toMatchObject({ status: 'credited', remaining: 0 })
    expect(await ledger(c)).toEqual({})
    expect(await owed(c)).toEqual(both(0))
  })
})

describe('the rest of a partly credited invoice with öresavrundning, paid', () => {
  // Seven hours are left: 559,86 + 139,96 = 699,82, which is what the invoice
  // asks for now, and 700,07 on 1510. Whatever is paid, 1510 ends at zero and
  // the gap is on 3740.
  const SEVEN_HOURS = { '2611': -139.96, '3001': -559.86 }

  async function threeHoursCredited() {
    const c = await company()
    const { id, rows } = await issued(c, TEN_HOURS)
    await credit(c, id, [[rows[0]!, 3]])
    return { c, id, rows }
  }

  it.each(Object.keys(PAY_THE_REST))('%s', async (door) => {
    const { c, id } = await threeHoursCredited()
    await PAY_THE_REST[door]!(c, id)
    expect(await owed(c)).toEqual(both(0))
    // 699,82 in, and 3740 gives back the 0,25 the issue put there.
    expect(await ledger(c)).toEqual({ '1930': 699.82, ...SEVEN_HOURS })
    expect(await invoice(id)).toMatchObject({ status: 'paid', remaining: 0 })
  })

  it.each([
    [700.07, -0.25],
    [700, -0.18],
    [699.82, undefined],
  ])('a bank row of %d', async (amount, ore) => {
    const { c, id } = await threeHoursCredited()
    await payByBank(c, id, amount)
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({ '1930': amount, ...SEVEN_HOURS, ...(ore === undefined ? {} : { '3740': ore }) })
    expect(await invoice(id)).toMatchObject({ status: 'paid', remaining: 0 })
    expect(await statedAsPaid(c, id)).toBe(amount)
  })

  it.each([
    // 2 006 and 2 005 asked for, less the 373,13 of the material.
    ['up', WORK_AND_MATERIAL, 1632.87],
    ['down', CHEAPER_WORK, 1631.87],
  ])('the material credited, rounded %s: the invoice says what the bank row says', async (_way, sale, amount) => {
    const c = await company()
    const { id, rows } = await issued(c, sale)
    await credit(c, id, [[rows[1]!, 2]])
    await payByBank(c, id, amount)
    expect(await owed(c)).toEqual(both(0))
    expect((await ledger(c))['1930']).toBe(amount)
    expect(await statedAsPaid(c, id)).toBe(amount)
  })

  it('200 first: 500,07 is left, then nothing', async () => {
    const { c, id } = await threeHoursCredited()
    await payByBank(c, id, 200)
    expect(await invoice(id)).toMatchObject({ status: 'partially_paid', remaining: 499.82 })
    expect(await owed(c)).toEqual(both(500.07))
    await payByBank(c, id, 500)
    expect(await invoice(id)).toMatchObject({ status: 'paid', remaining: 0 })
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({ '1930': 700, ...SEVEN_HOURS, '3740': -0.18 })
  })

  it.each([
    // 0,25 on 3740 since the issue, less what the payment took of it.
    [700.07, -0.25],
    [700, -0.18],
    [699.82, null],
  ])('%d paid and then credited too: that goes back, and every account ends at zero', async (amount, ore) => {
    const { c, id, rows } = await threeHoursCredited()
    await payByBank(c, id, amount)
    const last = await credit(c, id, [[rows[0]!, 7]])
    expect(await invoice(last)).toMatchObject({ total: -699.82, ore })
    expect(await owed(c)).toEqual(both(-amount))
    expect(await refund(c, last)).toBe(amount)
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })

  it('paid in one verifikat with another invoice, then credited too: only its own öre count', async () => {
    const { c, id, rows } = await threeHoursCredited()
    const other = await issued(c, TEN_HOURS)
    // Both at their exact amounts: the verifikat takes 0,25 off 3740 for each.
    await payTogether(c, [[id, 699.82], [other.id, 999.75]])
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({ '1930': 1699.57, '2611': -339.91, '3001': -1359.66 })
    const last = await credit(c, id, [[rows[0]!, 7]])
    expect(await invoice(last)).toMatchObject({ total: -699.82, ore: null })
    expect(await refund(c, last)).toBe(699.82)
    expect(await owed(c)).toEqual(both(0))
    // The other invoice, sold and paid.
    expect(await ledger(c)).toEqual({ '1930': 999.75, '2611': -199.95, '3001': -799.8 })
  })

  it('the payment stornoed while the draft of the last credit lay unsent: the draft takes the 0,25 after all', async () => {
    const { c, id, rows } = await threeHoursCredited()
    await payByBank(c, id, 699.82)
    const last = await draft(c, id, [[rows[0]!, 7]])
    expect(await invoice(last)).toMatchObject({ status: 'draft', total: -699.82, ore: null })
    await reversePayment(c, id)
    await markSent(last)
    expect(await invoice(last)).toMatchObject({ status: 'sent', total: -699.82, ore: -0.25 })
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })
})

describe('the rest of an invoice with öresavrundning paid in part: together the whole kronor it asked for', () => {
  const SOLD = { '2611': -199.95, '3001': -799.8 }
  // 400 comes first. What 1510 has then is the open amount, and the 0,25 when the issue booked them there.
  const CASES: Array<[name: string, issue: (c: Company) => Promise<{ id: string }>, open: number, on1510: number, settled: Record<string, number>]> = [
    ['999,75 issued at 1 000', (c) => issued(c, TEN_HOURS), 599.75, 600, { ...SOLD, '3740': -0.25 }],
    ['1 000,40 issued at 1 000', (c) => issued(c, ROUNDED_DOWN), 600.4, 600, { '2611': -200.08, '3001': -800.32, '3740': 0.4 }],
    ['999,75 issued at the exact total', sentExact, 599.75, 599.75, { ...SOLD, '3740': -0.25 }],
  ]

  async function fourHundredPaid(issue: (typeof CASES)[number][1]) {
    const c = await company()
    const { id } = await issue(c)
    await payByBank(c, id, 400)
    return { c, id }
  }

  describe.each(CASES)('%s', (_name, issue, open, on1510, settled) => {
    it.each(Object.keys(PAY_THE_REST))('marked as paid %s', async (door) => {
      const { c, id } = await fourHundredPaid(issue)
      expect(await invoice(id)).toMatchObject({ status: 'partially_paid', remaining: open })
      expect(await owed(c)).toEqual(both(on1510))
      await PAY_THE_REST[door]!(c, id)
      expect(await invoice(id)).toMatchObject({ status: 'paid', remaining: 0 })
      expect(await owed(c)).toEqual(both(0))
      expect(await ledger(c)).toEqual({ '1930': 1000, ...settled })
    })

    it('a bank row of the 600 that is asked for', async () => {
      const { c, id } = await fourHundredPaid(issue)
      await payByBank(c, id, 600)
      expect(await invoice(id)).toMatchObject({ status: 'paid', remaining: 0 })
      expect(await owed(c)).toEqual(both(0))
      expect(await ledger(c)).toEqual({ '1930': 1000, ...settled })
    })
  })
})

describe('a part payment that came while the draft of a partial credit lay unsent', () => {
  // Three hours, 299,93, of the 1 000 on 1510.
  async function draftedThenPaid(amount: number) {
    const c = await company()
    const { id, rows } = await issued(c, TEN_HOURS)
    const note = await draft(c, id, [[rows[0]!, 3]])
    await payByBank(c, id, amount)
    await markSent(note)
    return { c, id, rows, note }
  }

  it('of the rest to the öre: the credit note settles the invoice and takes the 0,25', async () => {
    const { c, id, rows, note } = await draftedThenPaid(699.82)
    // 1 000 - 699,82 = 300,18.
    expect(await invoice(note)).toMatchObject({ total: -299.93, ore: -0.25 })
    expect(await voucherOf(note)).toEqual([['1510', 0, 300.18], ['2611', 59.99, 0], ['3001', 239.94, 0], ['3740', 0.25, 0]])
    expect(await invoice(id)).toMatchObject({ status: 'paid', remaining: 0 })
    expect(await owed(c)).toEqual(both(0))
    // Credited too, the seven hours paid for go back as they were paid.
    expect(await refund(c, await credit(c, id, [[rows[0]!, 7]]))).toBe(699.82)
    expect(await ledger(c)).toEqual({})
  })

  it('of more than the rest: 100,18 of the 800 goes back, and 699,82 with the last credit', async () => {
    const { c, id, rows, note } = await draftedThenPaid(800)
    // 1 000 - 800 - 300,18.
    expect(await owed(c)).toEqual(both(-100.18))
    expect(await refund(c, note)).toBe(100.18)
    expect(await owed(c)).toEqual(both(0))
    expect(await refund(c, await credit(c, id, [[rows[0]!, 7]]))).toBe(699.82)
    expect(await ledger(c)).toEqual({})
  })

  it('of less: the credit is exact, and what settles the rest takes the 0,25', async () => {
    const { c, id, note } = await draftedThenPaid(500)
    expect(await invoice(note)).toMatchObject({ total: -299.93, ore: null })
    expect(await invoice(id)).toMatchObject({ status: 'partially_paid', remaining: 199.82 })
    expect(await owed(c)).toEqual(both(200.07))
    await payByBank(c, id, 199.82)
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({ '1930': 699.82, '2611': -139.96, '3001': -559.86 })
  })
})

describe('a paid invoice with öresavrundning, credited in parts', () => {
  async function paidThousand(method: 'accrual' | 'cash' = 'accrual', received = 1000) {
    const c = await company(method)
    const { id, rows } = await issued(c, TEN_HOURS)
    await payByBank(c, id, received)
    return { c, id, hours: (quantity: number) => credit(c, id, [[rows[0]!, quantity]]) }
  }

  it('refunded after each credit: 299,93 and 700,07 are the 1 000 that came in', async () => {
    const { c, id, hours } = await paidThousand()
    const first = await hours(3)
    expect(await owed(c)).toEqual(both(-299.93))
    expect(await refund(c, first)).toBe(299.93)
    expect(await owed(c)).toEqual(both(0))
    const last = await hours(7)
    expect(await owed(c)).toEqual(both(-700.07))
    expect(await refund(c, last)).toBe(700.07)
    expect(await invoice(id)).toMatchObject({ status: 'credited', remaining: 0 })
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })

  it('refunded once both are made, the last one first: the same', async () => {
    const { c, hours } = await paidThousand()
    const [first, last] = [await hours(3), await hours(7)]
    expect(await owed(c)).toEqual(both(-1000))
    expect(await refund(c, last)).toBe(700.07)
    expect(await owed(c)).toEqual(both(-299.93))
    expect(await refund(c, first)).toBe(299.93)
    expect(await ledger(c)).toEqual({})
  })

  it('the payment stornoed after a credit: the rest is open again, and a new payment settles it', async () => {
    const { c, id, hours } = await paidThousand()
    await hours(3)
    await reversePayment(c, id)
    expect(await invoice(id)).toMatchObject({ remaining: 699.82 })
    expect(await owed(c)).toEqual(both(700.07))
    await payByBank(c, id, 700)
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({ '1930': 700, '2611': -139.96, '3001': -559.86, '3740': -0.18 })
  })

  it('the payment stornoed after the credit was paid back: all of it is open again', async () => {
    const { c, id, hours } = await paidThousand()
    await refund(c, await hours(3))
    await reversePayment(c, id)
    expect(await owed(c)).toEqual(both(1000))
    await payByBank(c, id, 1000)
    expect(await owed(c)).toEqual(both(0))
  })

  it.each(['accrual', 'cash'] as const)('paid with the exact 999,75 (%s): 299,93 and 699,82 back, and no öre', async (method) => {
    const { c, hours } = await paidThousand(method, 999.75)
    expect(await ledger(c)).toEqual({ '1930': 999.75, '2611': -199.95, '3001': -799.8 })
    expect(await refund(c, await hours(3))).toBe(299.93)
    const last = await hours(7)
    expect(await invoice(last)).toMatchObject({ total: -699.82, ore: null })
    expect(await refund(c, last)).toBe(699.82)
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })

  it('all of it in one partial credit after the exact 999,75: 999,75 goes back', async () => {
    const { c, hours } = await paidThousand('accrual', 999.75)
    const note = await hours(10)
    expect(await voucherOf(note)).toEqual([['1510', 0, 999.75], ['2611', 199.95, 0], ['3001', 799.8, 0]])
    expect(await refund(c, note)).toBe(999.75)
    expect(await ledger(c)).toEqual({})
  })

  it.each([true, false])('issued at the exact total and paid with 1 000, the rounding on: %s: the last credit takes back the 0,25 the payment booked', async (rounding) => {
    const c = await company()
    await getPool().query('UPDATE public.company_settings SET ore_rounding = $2 WHERE company_id = $1', [c.companyId, rounding])
    const { id, rows } = await issuedExact(c)
    await payByBank(c, id, 1000)
    expect(await ledger(c)).toEqual({ '1930': 1000, '2611': -199.95, '3001': -799.8, '3740': -0.25 })
    expect(await refund(c, await credit(c, id, [[rows[0]!, 3]]))).toBe(299.93)
    expect(await refund(c, await credit(c, id, [[rows[0]!, 7]]))).toBe(700.07)
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })

  it('500,50 asked for as 501 and paid with 500: 200,20 and 299,80 back', async () => {
    const c = await company()
    const { id, rows } = await issued(c, FIVE_HOURS)
    await payByBank(c, id, 500)
    // 0,50 up at the issue and 1,00 down at the payment.
    expect(await ledger(c)).toEqual({ '1930': 500, '2611': -100.1, '3001': -400.4, '3740': 0.5 })
    // 2 x 80,08 = 160,16, and 40,04.
    expect(await refund(c, await credit(c, id, [[rows[0]!, 2]]))).toBe(200.2)
    // 240,24 + 60,06 = 300,30, less the 0,50 the customer never paid.
    const last = await credit(c, id, [[rows[0]!, 3]])
    expect(await invoice(last)).toMatchObject({ total: -300.3, ore: 0.5 })
    expect(await refund(c, last)).toBe(299.8)
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })

  it('kontantmetoden, the rounding booked by the payment: the last credit takes it back', async () => {
    const { c, hours } = await paidThousand('cash')
    expect(await ledger(c)).toEqual({ '1930': 1000, '2611': -199.95, '3001': -799.8, '3740': -0.25 })
    expect(await refund(c, await hours(3))).toBe(299.93)
    const last = await hours(7)
    expect(await voucherOf(last)).toEqual([['1510', 0, 700.07], ['2611', 139.96, 0], ['3001', 559.86, 0], ['3740', 0.25, 0]])
    expect(await refund(c, last)).toBe(700.07)
    expect(await ledger(c)).toEqual({})
  })
})

describe('an invoice with öresavrundning, credited whole', () => {
  /** All of the invoice, made and issued in one, as the API and the agent do it. */
  async function creditAll(c: Company, invoiceId: string): Promise<string> {
    const result = await creditInvoice({ supabase, companyId: c.companyId, userId: c.userId, log }, invoiceId, {})
    if (!result.ok || !('creditNoteId' in result)) throw new Error(JSON.stringify(result))
    return result.creditNoteId
  }

  /** Its draft alone, as the app's credit page makes it. */
  async function draftAll(c: Company, invoiceId: string): Promise<string> {
    const { data, error } = await supabase.from('invoices').select('*, items:invoice_items(*)').eq('id', invoiceId).single()
    if (error) throw error
    const result = await createCreditNoteDraft(supabase, c.companyId, c.userId, data as never, {}, log)
    if (!result.ok) throw new Error(JSON.stringify(result))
    return result.creditNote.id
  }

  // `ore`: what 3740 still holds of the rounding once the invoice is paid,
  // with the other sign. The credit note prints and books its total and that.
  it.each([
    ['asked for 1 000 and paid with it', 'accrual', TEN_HOURS, 1000, -0.25],
    // The payment took the 0,25 back off 3740: the credit note does not again.
    ['asked for 1 000 and paid with the exact 999,75', 'accrual', TEN_HOURS, 999.75, 0],
    ['1 000,40 asked for as 1 000 and paid with it', 'accrual', ROUNDED_DOWN, 1000, 0.4],
    ['1 000,40 asked for as 1 000 and paid to the öre', 'accrual', ROUNDED_DOWN, 1000.4, 0],
    // 0,50 up at the issue and 1,00 down at the payment.
    ['500,50 asked for as 501 and paid with 500', 'accrual', FIVE_HOURS, 500, 0.5],
    ['kontantmetoden, paid with 1 000', 'cash', TEN_HOURS, 1000, -0.25],
    ['kontantmetoden, paid with the exact 999,75', 'cash', TEN_HOURS, 999.75, 0],
  ] as const)('%s (%s): that goes back, and every account ends at zero', async (_label, method, sale, paid, ore) => {
    const c = await company(method)
    const { id } = await issued(c, sale)
    await payByBank(c, id, paid)
    const note = await creditAll(c, id)
    expect(await invoice(note)).toMatchObject({ status: 'sent', total: -sale.total, ore })
    expect(sumOre([sale.total, -ore])).toBe(paid)
    expect(await owed(c)).toEqual(both(-paid))
    expect(await refund(c, note)).toBe(paid)
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })

  it('without öresavrundning and paid in whole kronor: the document says the 1 000 its verifikat books', async () => {
    const c = await company()
    await getPool().query('UPDATE public.company_settings SET ore_rounding = false WHERE company_id = $1', [c.companyId])
    const { id } = await issuedExact(c)
    await getPool().query('UPDATE public.invoices SET ore_rounding = false WHERE id = $1', [id])
    await payByBank(c, id, 1000)
    const note = await creditAll(c, id)
    expect(await invoice(note)).toMatchObject({ total: -999.75, ore: -0.25 })
    expect(await voucherOf(note)).toEqual([['1510', 0, 1000], ['2611', 199.95, 0], ['3001', 799.8, 0], ['3740', 0.25, 0]])
    expect(await refund(c, note)).toBe(1000)
    expect(await ledger(c)).toEqual({})
  })

  it('unpaid: the mirror of the invoice, as before, with no figure of its own', async () => {
    const c = await company()
    const { id } = await issued(c, TEN_HOURS)
    const note = await creditAll(c, id)
    expect(await invoice(note)).toMatchObject({ total: -999.75, ore: null })
    expect(await voucherOf(note)).toEqual([['1510', 0, 1000], ['2611', 199.95, 0], ['3001', 799.8, 0], ['3740', 0.25, 0]])
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })

  it('paid to the öre in one verifikat with another invoice: only its own 0,25 counts', async () => {
    const c = await company()
    const [{ id }, other] = [await issued(c, TEN_HOURS), await issued(c, TEN_HOURS)]
    await payTogether(c, [[id, 999.75], [other.id, 999.75]])
    const note = await creditAll(c, id)
    expect(await invoice(note)).toMatchObject({ total: -999.75, ore: 0 })
    expect(await refund(c, note)).toBe(999.75)
    // The other invoice, sold and paid.
    expect(await ledger(c)).toEqual({ '1930': 999.75, '2611': -199.95, '3001': -799.8 })
    expect(await owed(c)).toEqual(both(0))
  })

  // Paid what was asked, but 3740 does not say so: the payment beside another
  // invoice's leaves the second one to book the 0,25 again.
  it('500 in a deposit with another invoice and 500 alone: the 1 000 that was paid goes back', async () => {
    const c = await company()
    const [{ id }, other] = [await issued(c, TEN_HOURS), await issued(c, TEN_HOURS)]
    await payTogether(c, [[id, 500], [other.id, 999.75]])
    await payByBank(c, id, 500)
    const note = await creditAll(c, id)
    expect(await invoice(note)).toMatchObject({ total: -999.75, ore: null })
    expect(await refund(c, note)).toBe(1000)
  })

  it('a provider kept a fee of the 1 000: the 1 000 goes back, not less', async () => {
    const c = await company()
    const { id } = await issued(c, TEN_HOURS)
    const response = await v1MarkPaid(
      new Request(`http://localhost/api/v1/companies/${c.companyId}/invoices/${id}/mark-paid`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': randomUUID(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payment_date: TODAY,
          lines: [
            { account_number: '1930', debit_amount: 985 },
            { account_number: '6570', debit_amount: 14.75 },
            { account_number: '3740', debit_amount: 0.25 },
            { account_number: '1510', credit_amount: 1000 },
          ],
        }),
      }),
      { params: Promise.resolve({ companyId: c.companyId, id }) },
    )
    expect(response.status, await response.clone().text()).toBe(200)
    const note = await creditAll(c, id)
    expect(await invoice(note)).toMatchObject({ total: -999.75, ore: null })
    expect(await refund(c, note)).toBe(1000)
  })

  it('over the API: the amount to pay is what goes back', async () => {
    const c = await company()
    const { id } = await issued(c, TEN_HOURS)
    await payByBank(c, id, 999.75)
    const response = await v1Credit(
      new Request(`http://localhost/api/v1/companies/${c.companyId}/invoices/${id}/credit`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': randomUUID() },
      }),
      { params: Promise.resolve({ companyId: c.companyId, id }) },
    )
    expect(response.status, await response.clone().text()).toBe(201)
    expect(((await response.json()) as { data: unknown }).data).toMatchObject({
      total: -999.75,
      credited_ore_rounding: 0,
      ore_rounding_amount: 0,
      amount_to_pay: -999.75,
    })
  })

  it('the payment stornoed while the draft lay unsent: the credit note of an unpaid invoice after all', async () => {
    const c = await company()
    const { id } = await issued(c, TEN_HOURS)
    await payByBank(c, id, 999.75)
    const note = await draftAll(c, id)
    expect(await invoice(note)).toMatchObject({ status: 'draft', total: -999.75, ore: 0 })
    await reversePayment(c, id)
    await markSent(note)
    expect(await invoice(note)).toMatchObject({ status: 'sent', total: -999.75, ore: null })
    expect(await owed(c)).toEqual(both(0))
    expect(await ledger(c)).toEqual({})
  })
})
