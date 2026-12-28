/**
 * The move from kontantmetoden to faktureringsmetoden over a real PostgREST
 * and Postgres, after the app's own payments, cut-off and payout.
 *
 * The check asked about the year holding today and the invoices still owed.
 * A sale of last year paid in the new one was booked by its payment, in the
 * new year, and only the cut-off could move it back: after the switch nothing
 * asked for the cut-off and nothing could book it. Skatteverket's share of a
 * paid ROT invoice was never booked at all: its payout then credited 1513,
 * which nothing had debited.
 *
 * The figures are worked out by hand beside each test.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { checkAccountingMethodChange } from '@/lib/company/accounting-method-change'
import { assessKontantmetodCutoff, postKontantmetodCutoff } from '@/lib/core/bookkeeping/kontantmetod-cutoff'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { whenInitialized } from '@/lib/initialized'
import { settleRotRutPayoutRequest } from '@/lib/invoices/rot-rut-settle'
import { settleInvoicePayment } from '@/lib/invoices/settle-invoice-payment'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createServiceClient: () => createToolPgClient() }
})

const supabase = createToolPgClient()
const THIS_YEAR = Number(todayIsoStockholm().slice(0, 4))
const LAST_YEAR = THIS_YEAR - 1
/** A day of the running year that has always come. */
const NEW_YEARS_DAY = `${THIS_YEAR}-01-01`

type InvoiceRow = Parameters<typeof settleInvoicePayment>[3]['invoice']

interface Company {
  userId: string
  companyId: string
  customerId: string
  lastYearId: string
  thisYearId: string
}

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

async function cashCompany(): Promise<Company> {
  const pool = getPool()
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId, name: 'Snickaren AB' })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const year = (y: number) => insertFiscalPeriod({ userId, companyId, name: String(y), periodStart: `${y}-01-01`, periodEnd: `${y}-12-31` })
  const lastYearId = await year(LAST_YEAR)
  const thisYearId = await year(THIS_YEAR)
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, company_name, vat_registered)
     VALUES ($1, $2, 'aktiebolag', 'cash', 'Snickaren AB', true)`,
    [userId, companyId],
  )
  await pool.query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     SELECT $1, $2, n, name, c, t, b FROM (VALUES
       ('1510', 'Kundfordringar', 1, 'asset', 'debit'),
       ('1513', 'Kundfordringar, delad faktura', 1, 'asset', 'debit'),
       ('1930', 'Företagskonto', 1, 'asset', 'debit'),
       ('2611', 'Utgående moms, 25 %', 2, 'liability', 'credit'),
       ('3001', 'Försäljning inom Sverige, 25 % moms', 3, 'revenue', 'credit'),
       ('6060', 'Kreditförsäljningskostnader', 6, 'expense', 'debit')) AS a(n, name, c, t, b)`,
    [userId, companyId],
  )
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kunden', 'individual', 'SE')`,
    [customerId, userId, companyId],
  )
  return { userId, companyId, customerId, lastYearId, thisYearId }
}

/** An invoice of 10 000 kr and 2 500 kr moms, sent and unpaid; with `rot` the customer owes the total less that. */
async function invoice(c: Company, number: string, date: string, rot = 0): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type, currency,
        subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate, deduction_total)
     VALUES ($1, $2, $3, $4, $5, $6, $6, 'sent', 'invoice', 'SEK', 10000, 2500, 12500, 0, $7, 'standard_25', 25, $8)`,
    [id, c.userId, c.companyId, c.customerId, number, date, 12500 - rot, rot],
  )
  await getPool().query(
    `INSERT INTO public.invoice_items
       (invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount,
        deduction_type, deduction_amount, labor_hours, work_type)
     VALUES ($1, 0, 'Snickeri', 1, 'st', 10000, 10000, 25, 2500, $2, $3, $4, $5)`,
    [id, rot ? 'rot' : null, rot, rot ? 20 : null, rot ? 'bygg' : null],
  )
  return id
}

/** The customer pays what they owe, as Markera som betald books it under kontantmetoden. */
async function pay(c: Company, invoiceId: string, amount: number, date: string) {
  const { data, error } = await supabase.from('invoices').select('*, customer:customers(*), items:invoice_items(*)').eq('id', invoiceId).single()
  if (error) throw error
  const paid = await settleInvoicePayment(supabase, c.companyId, c.userId, {
    invoice: data as unknown as InvoiceRow,
    paymentAmountInInvoiceCurrency: amount,
    paymentDate: date,
    accountingMethod: 'cash',
    entityType: 'aktiebolag',
    settlementAccountNumber: '1930',
    paymentSource: 'manual',
  })
  if (!paid.ok) throw new Error(`payment refused: ${paid.code}`)
  expect(paid.newStatus).toBe('paid')
}

/** The begäran sent to Skatteverket for the invoice's deduction. */
async function claimFromSkatteverket(c: Company, invoiceId: string, amount: number): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.rot_rut_payout_requests (id, company_id, user_id, deduction_type, name, status, requested_total, file_name)
     VALUES ($1, $2, $3, 'rot', $4, 'submitted', $5, 'rot.xml')`,
    [id, c.companyId, c.userId, `ROT ${id.slice(0, 8)}`, amount],
  )
  await getPool().query(`INSERT INTO public.rot_rut_payout_request_items (request_id, invoice_id, requested_amount) VALUES ($1, $2, $3)`, [id, invoiceId, amount])
  return id
}

/** Books the cut-off of last year, as its approval does. */
async function bookCutoff(c: Company) {
  const period = { id: c.lastYearId, period_start: `${LAST_YEAR}-01-01`, period_end: `${LAST_YEAR}-12-31` }
  const { plans, collection } = await assessKontantmetodCutoff(supabase, c.companyId, period, null, 'aktiebolag')
  const posted = await postKontantmetodCutoff(supabase, c.companyId, c.userId, {
    fiscalPeriodId: period.id,
    periodEnd: period.period_end,
    plans,
    paidBeforePosting: collection.paidBeforePosting,
  })
  expect(posted).toMatchObject({ compensated: [], correctionFailed: [], remaining: 0 })
}

const toAccrual = (c: Company, reason?: string) =>
  checkAccountingMethodChange({ supabase, companyId: c.companyId }, { stored: 'cash', requested: 'accrual', reason })

/** Credit less debit on an account over one year's verifikat, stornos included. */
async function credited(periodId: string, account: string): Promise<number> {
  const { rows } = await getPool().query<{ net: number }>(
    `SELECT coalesce(sum(l.credit_amount - l.debit_amount), 0)::float8 AS net
       FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
      WHERE e.fiscal_period_id = $1 AND e.status IN ('posted', 'reversed') AND l.account_number = $2`,
    [periodId, account],
  )
  return rows[0]!.net
}

describe('kontantmetoden to faktureringsmetoden with last year still open', () => {
  it('waits for the cut-off when a sale of last year was booked by its payment in the new one', async () => {
    const c = await cashCompany()
    await pay(c, await invoice(c, 'F-1', `${LAST_YEAR}-12-10`), 12500, NEW_YEARS_DAY)
    // The sale sits in the wrong year.
    expect([await credited(c.lastYearId, '3001'), await credited(c.thisYearId, '3001')]).toEqual([0, 10000])

    for (const reason of [undefined, 'Fel metod valdes från början']) {
      const check = await toAccrual(c, reason)
      expect(check).toMatchObject({
        kind: 'refused',
        outcome: {
          code: 'ACCOUNTING_METHOD_CHANGE_CUTOFF_PENDING',
          details: { years: [{ fiscal_period_id: c.lastYearId, period_end: `${LAST_YEAR}-12-31`, invoices: ['F-1'] }] },
        },
      })
      if (check.kind === 'refused') expect(check.outcome.messageSv).toContain(`${LAST_YEAR}-12-31`)
    }

    await bookCutoff(c)
    expect([await credited(c.lastYearId, '3001'), await credited(c.thisYearId, '3001')]).toEqual([10000, 0])
    expect([await credited(c.lastYearId, '2611'), await credited(c.thisYearId, '2611')]).toEqual([2500, 0])
    // The rule there was before decides again: the new year has verifikat.
    expect(await toAccrual(c)).toMatchObject({ kind: 'refused', outcome: { code: 'ACCOUNTING_METHOD_CHANGE_MID_YEAR' } })
    expect(await toAccrual(c, 'Fel metod valdes från början')).toMatchObject({ kind: 'correction' })
  })

  // Nothing is posted in the new year, so the switch was free: no reason, no warning.
  it("waits for the cut-off when Skatteverket's share of last year's ROT invoice is not booked", async () => {
    const c = await cashCompany()
    const rot = await invoice(c, 'F-2', `${LAST_YEAR}-12-01`, 3750)
    await pay(c, rot, 8750, `${LAST_YEAR}-12-15`)
    const request = await claimFromSkatteverket(c, rot, 3750)

    expect(await toAccrual(c)).toMatchObject({
      kind: 'refused',
      outcome: { code: 'ACCOUNTING_METHOD_CHANGE_CUTOFF_PENDING', details: { years: [{ invoices: ['F-2'] }] } },
    })

    await bookCutoff(c)
    expect(await toAccrual(c)).toEqual({ kind: 'free' })
    await getPool().query(`UPDATE public.company_settings SET accounting_method = 'accrual' WHERE company_id = $1`, [c.companyId])
    expect(await settleRotRutPayoutRequest(supabase, c.userId, c.companyId, { requestId: request, paymentDate: NEW_YEARS_DAY, bankAccount: '1930' }))
      .toMatchObject({ ok: true })
    // The whole sale in the year it was made, and the claim on Skatteverket cleared.
    expect([await credited(c.lastYearId, '3001'), await credited(c.lastYearId, '2611')]).toEqual([10000, 2500])
    expect((await credited(c.lastYearId, '1513')) + (await credited(c.thisYearId, '1513'))).toBe(0)
  })

  it('does not wait for a paid invoice whose sale the imported verifikat hold', async () => {
    const c = await cashCompany()
    const imported = await invoice(c, 'F-3', `${LAST_YEAR}-11-02`)
    // The previous system's payment verifikat: the receivable cleared, less a fee.
    const entry = await createJournalEntry(supabase, c.companyId, c.userId, {
      fiscal_period_id: c.thisYearId,
      entry_date: NEW_YEARS_DAY,
      description: 'Inbetalning F-3',
      source_type: 'manual',
      lines: [
        { account_number: '1930', debit_amount: 12400, credit_amount: 0 },
        { account_number: '6060', debit_amount: 100, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 12500 },
      ],
    })
    await getPool().query(
      `INSERT INTO public.invoice_payments (user_id, company_id, invoice_id, payment_date, amount, currency, journal_entry_id)
       VALUES ($1, $2, $3, $4, 12500, 'SEK', $5)`,
      [c.userId, c.companyId, imported, NEW_YEARS_DAY, entry.id],
    )
    await getPool().query(`UPDATE public.invoices SET status = 'paid', paid_amount = 12500, remaining_amount = 0, paid_at = $2 WHERE id = $1`, [imported, NEW_YEARS_DAY])

    expect(await toAccrual(c, 'Fel metod valdes vid flytten')).toMatchObject({ kind: 'correction' })
  })
})

describe("kontantmetoden to faktureringsmetoden with a ROT invoice waiting for Skatteverket's payout", () => {
  it('waits for the payout, which books the rest of the sale and its moms', async () => {
    const c = await cashCompany()
    const rot = await invoice(c, 'F-4', NEW_YEARS_DAY, 3750)
    await pay(c, rot, 8750, NEW_YEARS_DAY)
    // 8 750 of 12 500 kr: 7 000 kr sale, 1 750 kr moms.
    expect([await credited(c.thisYearId, '3001'), await credited(c.thisYearId, '2611')]).toEqual([7000, 1750])
    const request = await claimFromSkatteverket(c, rot, 3750)

    for (const reason of [undefined, 'Fel metod valdes från början']) {
      expect(await toAccrual(c, reason)).toMatchObject({
        kind: 'refused',
        outcome: { code: 'ACCOUNTING_METHOD_CHANGE_ROT_RUT_PENDING', details: { invoices: ['F-4'] } },
      })
    }

    expect(await settleRotRutPayoutRequest(supabase, c.userId, c.companyId, { requestId: request, paymentDate: NEW_YEARS_DAY, bankAccount: '1930' }))
      .toMatchObject({ ok: true })
    expect([await credited(c.thisYearId, '3001'), await credited(c.thisYearId, '2611'), await credited(c.thisYearId, '1513')]).toEqual([10000, 2500, 0])
    expect(await toAccrual(c, 'Fel metod valdes från början')).toMatchObject({ kind: 'correction' })
  })
})
