/**
 * pg-real tests for 20261130035000_link_invoice_voucher_written_off_remainder.sql.
 *
 * A kontantmetod invoice the ledger never carried settles on the 19xx (or
 * 2013) debit of the verifikat that received the money. A verifikat that
 * received a few öre less than the invoice and booked the gap itself (the way
 * a migration from another system brings such sales in) was linked as a part
 * payment, and the invoice stayed partly paid and overdue by those öre. Now a
 * gap strictly under one krona that the verifikat itself debits to an account
 * that neither settles nor is a kundfordran (3740, a write-off account)
 * settles the invoice in full, and the link posts nothing.
 *
 * What only real Postgres can prove here: the RPC's answer and the invoice
 * row, that no verifikat is written, and that a gap of one krona or more, a
 * verifikat without the write-off, a gap left on 151x and the 151x side link
 * exactly as before. The TypeScript twin (writtenOffRemainder) has its unit
 * tests in src/lib/invoices/__tests__/.
 *
 * All amounts are synthetic.
 */
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { insertPostedJournalEntry, type PostedJournalEntryLine } from './fixtures'
import { type CashCompany, insertCustomerInvoice, nextSeq, seedCashCompany } from './kontantmetod-carry-fixtures'

interface LinkResult {
  ok: boolean
  code?: string
  invoice_status?: string
  payment_amount?: number
  remaining_amount?: number
  voucher_remaining?: number
}

async function link(company: CashCompany, invoiceId: string, voucherId: string, amount: number | null = null): Promise<LinkResult> {
  const { rows } = await getPool().query<{ result: LinkResult }>(
    `SELECT public.link_invoice_to_voucher(
       p_invoice_id => $1, p_journal_entry_id => $2, p_user_id => $3, p_company_id => $4,
       p_amount => $5::numeric) AS result`,
    [invoiceId, voucherId, company.userId, company.companyId, amount],
  )
  return rows[0].result
}

async function voucher(company: CashCompany, lines: PostedJournalEntryLine[]): Promise<string> {
  return insertPostedJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    voucherNumber: nextSeq() % 1_000_000_000,
    entryDate: '2026-11-20',
    description: 'Försäljning',
    lines,
  })
}

async function journalCount(companyId: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1',
    [companyId],
  )
  return rows[0].n
}

async function invoiceState(invoiceId: string): Promise<{ status: string; paid: number; remaining: number }> {
  const { rows } = await getPool().query<{ status: string; paid_amount: string; remaining_amount: string }>(
    'SELECT status, paid_amount::text, remaining_amount::text FROM public.invoices WHERE id = $1',
    [invoiceId],
  )
  return { status: rows[0].status, paid: Number(rows[0].paid_amount), remaining: Number(rows[0].remaining_amount) }
}

/** The sale of 3 999 (3 199,20 + 799,80 moms) received as 3 998,94, the 0,06 gap on `writeOffAccount`. */
function shortBy6(writeOffAccount: string): PostedJournalEntryLine[] {
  return [
    { accountNumber: '1930', debitAmount: 3998.94, creditAmount: 0 },
    { accountNumber: writeOffAccount, debitAmount: 0.06, creditAmount: 0 },
    { accountNumber: '3001', debitAmount: 0, creditAmount: 3199.2 },
    { accountNumber: '2611', debitAmount: 0, creditAmount: 799.8 },
  ]
}

const sale = (company: CashCompany) => insertCustomerInvoice(company, { subtotal: 3199.2, vat: 799.8 })

describe('link_invoice_to_voucher: a remainder under one krona the verifikat wrote off itself', () => {
  it('settles 3 999 in full on a verifikat of 3 998,94 that booked 0,06 on 3740, and books nothing', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await sale(company)
    const voucherId = await voucher(company, shortBy6('3740'))
    const before = await journalCount(company.companyId)

    const result = await link(company, invoiceId, voucherId)

    expect(result).toMatchObject({ ok: true, invoice_status: 'paid' })
    expect(Number(result.payment_amount)).toBe(3999)
    expect(Number(result.remaining_amount)).toBe(0)
    expect(Number(result.voucher_remaining)).toBe(0)
    expect(await invoiceState(invoiceId)).toEqual({ status: 'paid', paid: 3999, remaining: 0 })
    expect(await journalCount(company.companyId)).toBe(before)
  })

  it('settles in full on a write-off account, and with a stated share of the remainder', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await sale(company)
    const voucherId = await voucher(company, shortBy6('6352'))
    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: true, invoice_status: 'paid' })

    const shared = await sale(company)
    const sharedVoucher = await voucher(company, shortBy6('3740'))
    expect(await link(company, shared, sharedVoucher, 3999)).toMatchObject({ ok: true, invoice_status: 'paid' })
  })

  it('a gap of one krona or more is a part payment, as before', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await sale(company)
    const lines: PostedJournalEntryLine[] = [
      { accountNumber: '1930', debitAmount: 3998, creditAmount: 0 },
      { accountNumber: '3740', debitAmount: 1, creditAmount: 0 },
      { accountNumber: '3001', debitAmount: 0, creditAmount: 3199.2 },
      { accountNumber: '2611', debitAmount: 0, creditAmount: 799.8 },
    ]
    const result = await link(company, invoiceId, await voucher(company, lines))

    expect(result).toMatchObject({ ok: true, invoice_status: 'partially_paid' })
    expect(Number(result.payment_amount)).toBe(3998)
    expect(await invoiceState(invoiceId)).toEqual({ status: 'partially_paid', paid: 3998, remaining: 1 })
  })

  it('a verifikat that does not book the gap itself is a part payment, as before', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await sale(company)
    const lines: PostedJournalEntryLine[] = [
      { accountNumber: '1930', debitAmount: 3998.94, creditAmount: 0 },
      { accountNumber: '3001', debitAmount: 0, creditAmount: 3199.15 },
      { accountNumber: '2611', debitAmount: 0, creditAmount: 799.79 },
    ]
    const result = await link(company, invoiceId, await voucher(company, lines))

    expect(result).toMatchObject({ ok: true, invoice_status: 'partially_paid' })
    expect(await invoiceState(invoiceId)).toEqual({ status: 'partially_paid', paid: 3998.94, remaining: 0.06 })
  })

  it('a gap the verifikat leaves on 151x is still owed: a part payment, as before', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await sale(company)
    const result = await link(company, invoiceId, await voucher(company, shortBy6('1510')))

    expect(result).toMatchObject({ ok: true, invoice_status: 'partially_paid' })
    expect(await invoiceState(invoiceId)).toEqual({ status: 'partially_paid', paid: 3998.94, remaining: 0.06 })
  })

  it('on the 151x side a remainder links exactly as before', async () => {
    const company = await seedCashCompany('accrual')
    const invoiceId = await sale(company)
    // The 151x credit is short by 0,06 though the verifikat books 0,06 on 3740:
    // on this side the gap is still on 151x.
    const lines: PostedJournalEntryLine[] = [
      { accountNumber: '1930', debitAmount: 3998.94, creditAmount: 0 },
      { accountNumber: '3740', debitAmount: 0.06, creditAmount: 0 },
      { accountNumber: '1510', debitAmount: 0, creditAmount: 3998.94 },
      { accountNumber: '3001', debitAmount: 0, creditAmount: 0.06 },
    ]
    const result = await link(company, invoiceId, await voucher(company, lines))

    expect(result).toMatchObject({ ok: true, invoice_status: 'partially_paid' })
    expect(await invoiceState(invoiceId)).toEqual({ status: 'partially_paid', paid: 3998.94, remaining: 0.06 })
  })
})
