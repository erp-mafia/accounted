/**
 * A draft imported with its "Att betala" already rounded to whole kronor,
 * issued under faktureringsmetoden, paid and credited, over a real PostgREST
 * and Postgres.
 *
 * Other systems round an invoice's "Att betala" and keep the öre on the rows,
 * so an import stores a total of 11 078 over rows that add up to 11 077.50.
 * The verifikat has to carry both: 1510 at what the customer owes, the sale
 * and the moms at what the rows say, and the half krona on 3740
 * Öres- och kronutjämning, where the source system itself books it.
 *
 * Every step goes through the agent's own doors: the MCP tool proposes
 * (tools[].execute) and a person's approval books (commitPendingOperation).
 * The accounts are summed straight from journal_entry_lines, and each expected
 * figure is worked out by hand from the rows in the comment beside it, never
 * from the code that builds the verifikat.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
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

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createServiceClient: () => createToolPgClient() }
})

const supabase = createToolPgClient()
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }
// A credit note is dated the day it is made, so the books are of this year.
const TODAY = todayIsoStockholm()

interface Company {
  userId: string
  companyId: string
  fiscalPeriodId: string
  customerId: string
  bank: string
}

/** A company on faktureringsmetoden, its own öresavrundning setting on or off. */
async function accrualCompany(oreRounding: boolean): Promise<Company> {
  const pool = getPool()
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId, name: 'Säljaren AB' })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const year = TODAY.slice(0, 4)
  const fiscalPeriodId = await insertFiscalPeriod({
    userId,
    companyId,
    name: year,
    periodStart: `${year}-01-01`,
    periodEnd: `${year}-12-31`,
  })
  await pool.query(
    `INSERT INTO public.company_settings
       (user_id, company_id, entity_type, accounting_method, company_name, org_number, vat_registered, vat_number,
        address_line1, postal_code, city, bankgiro, ore_rounding)
     VALUES ($1, $2, 'aktiebolag', 'accrual', 'Säljaren AB', '5566778899', true, 'SE556677889901',
             'Storgatan 1', '111 22', 'Stockholm', '5050-1055', $3)`,
    [userId, companyId, oreRounding],
  )
  await pool.query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     SELECT $1, $2, n, name, c, t, b FROM (VALUES
       ('1930', 'Företagskonto', 1, 'asset', 'debit'),
       ('1510', 'Kundfordringar', 1, 'asset', 'debit'),
       ('2611', 'Utgående moms 25 %', 2, 'liability', 'credit'),
       ('3001', 'Försäljning 25 %', 3, 'revenue', 'credit'),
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
  return { userId, companyId, fiscalPeriodId, customerId, bank }
}

/**
 * An invoice as the import stores it: the header keeps the source's rounded
 * total and its exact moms, so the header's net is what is left between them.
 * The rows are a heading at 0 kr and one priced row at 25 %.
 */
async function importedInvoice(
  c: Company,
  figures: { net: number; vat: number; total: number },
  issued?: { entryId: string },
): Promise<string> {
  const pool = getPool()
  const id = randomUUID()
  await pool.query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, document_type, invoice_date, due_date, currency,
        subtotal, subtotal_sek, vat_amount, vat_amount_sek, total, total_sek, vat_treatment, vat_rate,
        status, paid_amount, remaining_amount, journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, 'invoice', $6::date, $6::date + 30, 'SEK',
             $7::numeric - $8::numeric, $7::numeric - $8::numeric, $8, $8, $7, $7, 'standard_25', 25,
             $9, 0, $7, $10)`,
    [
      id, c.userId, c.companyId, c.customerId, `F-${id.slice(0, 8)}`, TODAY,
      figures.total, figures.vat, issued ? 'sent' : 'draft', issued?.entryId ?? null,
    ],
  )
  await pool.query(
    `INSERT INTO public.invoice_items
       (invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount)
     VALUES ($1, 0, 'Arbete enligt avtal', 1, 'st', 0, 0, 25, 0),
            ($1, 1, 'Månadsarvode', 1, 'st', $2, $2, 25, $3)`,
    [id, figures.net, figures.vat],
  )
  return id
}

/** An invoice the source system had issued, with the verifikat that system booked. */
async function issuedInSource(
  c: Company,
  figures: { net: number; vat: number; total: number },
  lines: Array<[account: string, debit: number, credit: number]>,
): Promise<string> {
  const entryId = await insertPostedJournalEntry({
    userId: c.userId,
    companyId: c.companyId,
    fiscalPeriodId: c.fiscalPeriodId,
    entryDate: TODAY,
    description: 'Kundfaktura',
    sourceType: 'invoice_created',
    lines: lines.map(([accountNumber, debitAmount, creditAmount]) => ({ accountNumber, debitAmount, creditAmount })),
  })
  return importedInvoice(c, figures, { entryId })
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
  return commitPendingOperation(supabase as never, c.userId, c.companyId, data as PendingOperation, {
    commitMethod: 'user_accept',
    actor: { type: 'user', label: 'test' },
  })
}

async function issue(c: Company, invoiceId: string) {
  return proposeAndApprove(c, 'gnubok_mark_invoice_as_sent', { invoice_id: invoiceId })
}

/** A bank row of `amount` in, matched to the invoice. */
async function payByBank(c: Company, invoiceId: string, amount: number) {
  const transactionId = await insertTransaction({
    companyId: c.companyId,
    userId: c.userId,
    amount,
    date: TODAY,
    description: 'Inbetalning Kunden AB',
    cashAccountId: c.bank,
  })
  const result = await proposeAndApprove(c, 'gnubok_match_transaction_to_invoice', {
    transaction_id: transactionId,
    invoice_id: invoiceId,
  })
  expect(result.status, JSON.stringify(result)).toBe('committed')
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

/** The lines of one verifikat: [account, debit, credit]. */
async function voucherLines(entryId: string): Promise<Array<[string, number, number]>> {
  const { rows } = await getPool().query<{ account_number: string; debit_amount: string; credit_amount: string }>(
    `SELECT account_number, debit_amount::text, credit_amount::text
       FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY account_number, debit_amount DESC`,
    [entryId],
  )
  return rows.map((r) => [r.account_number, Number(r.debit_amount), Number(r.credit_amount)])
}

async function invoice(id: string) {
  const { rows } = await getPool().query<{
    status: string
    total: string
    paid_amount: string
    remaining_amount: string
    journal_entry_id: string | null
  }>(
    'SELECT status, total::text, paid_amount::text, remaining_amount::text, journal_entry_id FROM public.invoices WHERE id = $1',
    [id],
  )
  const row = rows[0]
  return {
    status: row.status,
    total: Number(row.total),
    paid: Number(row.paid_amount),
    remaining: Number(row.remaining_amount),
    entryId: row.journal_entry_id,
  }
}

// 8 862 net, 25 % moms 2 215.50: 11 077.50, and the source asks for 11 078.
const ROUNDED_UP = { net: 8862, vat: 2215.5, total: 11078 }
// 8 125 net, 25 % moms 2 031.25: 10 156.25, and the source asks for 10 156.
const ROUNDED_DOWN = { net: 8125, vat: 2031.25, total: 10156 }

describe('a draft whose total the source system rounded to whole kronor, issued under faktureringsmetoden', () => {
  it.each([true, false])('books the claim at the total and the öre on 3740 (öresavrundning %s in the company)', async (oreRounding) => {
    const c = await accrualCompany(oreRounding)

    const up = await importedInvoice(c, ROUNDED_UP)
    const issuedUp = await issue(c, up)
    expect(issuedUp.status, JSON.stringify(issuedUp)).toBe('committed')
    const sentUp = await invoice(up)
    expect(sentUp).toMatchObject({ status: 'sent', total: 11078, remaining: 11078 })
    // 11 078 = 8 862 + 2 215.50 + 0.50, with one line on 3740.
    expect(await voucherLines(sentUp.entryId!)).toEqual([
      ['1510', 11078, 0],
      ['2611', 0, 2215.5],
      ['3001', 0, 8862],
      ['3740', 0, 0.5],
    ])

    const down = await importedInvoice(c, ROUNDED_DOWN)
    const issuedDown = await issue(c, down)
    expect(issuedDown.status, JSON.stringify(issuedDown)).toBe('committed')
    // 10 156 + 0.25 = 8 125 + 2 031.25.
    expect(await voucherLines((await invoice(down)).entryId!)).toEqual([
      ['1510', 10156, 0],
      ['2611', 0, 2031.25],
      ['3001', 0, 8125],
      ['3740', 0.25, 0],
    ])
  })

  it('is paid in full by the bank: 1510 ends at zero and the öre stay on 3740', async () => {
    const c = await accrualCompany(true)
    const id = await importedInvoice(c, ROUNDED_UP)
    await issue(c, id)
    await payByBank(c, id, 11078)

    expect(await invoice(id)).toMatchObject({ status: 'paid', paid: 11078, remaining: 0 })
    expect(await ledger(c)).toEqual({ '1930': 11078, '2611': -2215.5, '3001': -8862, '3740': -0.5 })
  })

  it('is paid in two parts: 1510 carries what is left, then zero', async () => {
    const c = await accrualCompany(true)
    const id = await importedInvoice(c, ROUNDED_UP)
    await issue(c, id)

    await payByBank(c, id, 5000)
    expect(await invoice(id)).toMatchObject({ status: 'partially_paid', paid: 5000, remaining: 6078 })
    expect((await ledger(c))['1510']).toBe(6078)

    await payByBank(c, id, 6078)
    expect(await invoice(id)).toMatchObject({ status: 'paid', remaining: 0 })
    expect(await ledger(c)).toEqual({ '1930': 11078, '2611': -2215.5, '3001': -8862, '3740': -0.5 })
  })

  it('is credited in full: every account ends at zero', async () => {
    const c = await accrualCompany(true)
    const id = await importedInvoice(c, ROUNDED_UP)
    await issue(c, id)

    const credited = await proposeAndApprove(c, 'gnubok_credit_invoice', { invoice_id: id })
    expect(credited.status, JSON.stringify(credited)).toBe('committed')
    expect(await invoice(id)).toMatchObject({ status: 'credited' })
    expect(await ledger(c)).toEqual({})
  })

  it('stays a draft with nothing booked when the total is off its rows by more than a rounding to whole kronor', async () => {
    const c = await accrualCompany(true)
    // The rows add up to 11 077.50, which rounds to 11 078, never to 11 079.
    const id = await importedInvoice(c, { ...ROUNDED_UP, total: 11079 })

    const refused = await issue(c, id)
    expect(refused).toMatchObject({ status: 'failed', http_status: 400 })
    expect(await invoice(id)).toMatchObject({ status: 'draft', entryId: null })
    expect(await ledger(c)).toEqual({})
  })
})

describe('an invoice the source system issued itself, credited in Accounted', () => {
  it('takes back the claim and the öre the source system booked', async () => {
    const c = await accrualCompany(true)
    const id = await issuedInSource(c, ROUNDED_UP, [
      ['1510', 11078, 0],
      ['3001', 0, 8862],
      ['2611', 0, 2215.5],
      ['3740', 0, 0.5],
    ])

    const credited = await proposeAndApprove(c, 'gnubok_credit_invoice', { invoice_id: id })
    expect(credited.status, JSON.stringify(credited)).toBe('committed')
    expect(await ledger(c)).toEqual({})
  })

  it('takes back the exact claim of one whose verifikat kept the öre on 1510', async () => {
    const c = await accrualCompany(true)
    const id = await issuedInSource(c, ROUNDED_UP, [
      ['1510', 11077.5, 0],
      ['3001', 0, 8862],
      ['2611', 0, 2215.5],
    ])

    const credited = await proposeAndApprove(c, 'gnubok_credit_invoice', { invoice_id: id })
    expect(credited.status, JSON.stringify(credited)).toBe('committed')
    expect(await ledger(c)).toEqual({})
  })
})
