/**
 * pg-real tests for 20261206220000_kontantmetod_card_sale_links_invoice.sql.
 *
 * Under kontantmetoden a sale paid by card is booked when the card is
 * charged, on the claim on the card acquirer until its payout: Dr 1686
 * Fordringar för kontokort och kuponger (1580 in a BAS 2025 ledger) /
 * Cr 30xx + 26xx. An invoice made for that sale afterwards could not be
 * linked to the verifikat, so it stayed unpaid and the year-end cut-off
 * carried it as a kundfordran with revenue and moms a second time.
 *
 * What only real Postgres can prove here:
 *   - the card sale on 1686 or 1580 links to its invoice and writes nothing
 *     in the journal; the payment row is dated on the sale, so the as-of read
 *     the year-end cut-off makes (payment rows on or before period end,
 *     fetchPaymentsAsOf) finds the invoice paid in the closing year;
 *   - one verifikat for a day's card sales settles several invoices by share;
 *   - the acquirer's payout and its fee are still no payment of the invoice
 *     (neither books the sale), and a carried invoice still settles on 151x;
 *   - a samlingsverifikat that books the card sale and its payout together is
 *     refused, with or without a stated share, so its 1686 and 1930 debits
 *     (the same money) never mark a second invoice paid; a fee credited to
 *     1686 in the sale's own verifikat still links;
 *   - invoice_settlement_line() agrees with its TypeScript twin.
 *
 * All amounts are synthetic.
 */
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { insertPostedJournalEntry, type PostedJournalEntryLine } from './fixtures'
import {
  type CashCompany,
  PERIOD_END,
  carryCustomerInvoice,
  insertCustomerInvoice,
  nextSeq,
  seedCashCompany,
} from './kontantmetod-carry-fixtures'
import {
  AR_CREDIT_SIDE,
  BANK_DEBIT_SIDE,
  CARD_ACQUIRER_RECEIVABLE_ACCOUNTS,
  settlesOnAccount,
} from '@/lib/invoices/invoice-settlement-side'

interface LinkResult {
  ok: boolean
  code?: string
  invoice_status?: string
  payment_amount?: number
  payment_date?: string
  voucher_remaining?: number | null
  fx_journal_entry_id?: string | null
}

async function link(
  company: CashCompany,
  invoiceId: string,
  voucherId: string,
  amount: number | null = null,
): Promise<LinkResult> {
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
    description: 'Kortförsäljning',
    lines,
  })
}

async function journalCount(companyId: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1`,
    [companyId],
  )
  return rows[0].n
}

async function invoiceState(invoiceId: string) {
  const { rows } = await getPool().query<{ status: string; paid_amount: string; remaining_amount: string }>(
    `SELECT status, paid_amount, remaining_amount FROM public.invoices WHERE id = $1`,
    [invoiceId],
  )
  return {
    status: rows[0].status,
    paid_amount: Number(rows[0].paid_amount),
    remaining_amount: Number(rows[0].remaining_amount),
  }
}

/** What the year-end cut-off reads as paid by period end (fetchPaymentsAsOf). */
async function paidThroughPeriodEnd(invoiceId: string): Promise<number> {
  const { rows } = await getPool().query<{ paid: string }>(
    `SELECT COALESCE(SUM(amount), 0) AS paid
       FROM public.invoice_payments
      WHERE invoice_id = $1 AND payment_date <= $2::date`,
    [invoiceId, PERIOD_END],
  )
  return Number(rows[0].paid)
}

async function paymentRows(invoiceId: string) {
  const { rows } = await getPool().query<{ journal_entry_id: string; payment_date: string }>(
    `SELECT journal_entry_id, payment_date::text AS payment_date
       FROM public.invoice_payments WHERE invoice_id = $1`,
    [invoiceId],
  )
  return rows
}

/** A card sale booked when the card was charged, on `account`. */
const cardSale = (account: string, gross = 1250): PostedJournalEntryLine[] => [
  { accountNumber: account, debitAmount: gross, creditAmount: 0 },
  { accountNumber: '3001', debitAmount: 0, creditAmount: gross * 0.8 },
  { accountNumber: '2611', debitAmount: 0, creditAmount: gross * 0.2 },
]

describe('link_invoice_to_voucher: a kontantmetod card sale', () => {
  it.each(['1686', '1580'])('links the card sale on %s to its invoice and books nothing', async (account) => {
    const company = await seedCashCompany('cash')
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, cardSale(account))
    const before = await journalCount(company.companyId)

    const result = await link(company, invoiceId, voucherId)

    expect(result).toMatchObject({ ok: true, invoice_status: 'paid', payment_date: '2026-11-20' })
    expect(Number(result.payment_amount)).toBe(1250)
    expect(result.fx_journal_entry_id).toBeNull()
    expect(await journalCount(company.companyId)).toBe(before)
    expect(await paymentRows(invoiceId)).toEqual([{ journal_entry_id: voucherId, payment_date: '2026-11-20' }])
    expect(await invoiceState(invoiceId)).toEqual({ status: 'paid', paid_amount: 1250, remaining_amount: 0 })
    // The cut-off counts payment rows on or before period end: nothing is
    // left for it to carry as a kundfordran.
    expect(await paidThroughPeriodEnd(invoiceId)).toBe(1250)
  })

  it('settles several invoices from one verifikat of a day\'s card sales, by share', async () => {
    const company = await seedCashCompany('cash')
    const first = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const second = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, cardSale('1686', 2500))

    const one = await link(company, first, voucherId, 1250)
    expect(one).toMatchObject({ ok: true, invoice_status: 'paid' })
    expect(Number(one.voucher_remaining)).toBe(1250)

    const two = await link(company, second, voucherId)
    expect(two).toMatchObject({ ok: true, invoice_status: 'paid' })
    expect(Number(two.voucher_remaining)).toBe(0)
  })

  it('refuses the acquirer\'s payout as the payment: it books no sale', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, [
      { accountNumber: '1930', debitAmount: 1250, creditAmount: 0 },
      { accountNumber: '1686', debitAmount: 0, creditAmount: 1250 },
    ])
    const before = await journalCount(company.companyId)

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    expect(await paymentRows(invoiceId)).toEqual([])
    expect(await invoiceState(invoiceId)).toEqual({ status: 'sent', paid_amount: 0, remaining_amount: 1250 })
    expect(await journalCount(company.companyId)).toBe(before)
  })

  it('refuses the acquirer\'s fee: it debits no settlement account', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, [
      { accountNumber: '6570', debitAmount: 1250, creditAmount: 0 },
      { accountNumber: '1686', debitAmount: 0, creditAmount: 1250 },
    ])

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_AR_CREDIT' })
  })

  it('still refuses a debit on another 168x receivable', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, cardSale('1685'))

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_AR_CREDIT' })
  })

  it('refuses a verifikat that books the card sale and its payout together, with or without a share', async () => {
    // Dr 1686 1250 and Dr 1930 1220 are the same money. Summed they read
    // 2470: with a share of 1250 the first invoice would link and leave 1220
    // to mark a second invoice paid whose sale and moms were never booked.
    const company = await seedCashCompany('cash')
    const first = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const second = await insertCustomerInvoice(company, { subtotal: 976, vat: 244 })
    const voucherId = await voucher(company, [
      ...cardSale('1686'),
      { accountNumber: '1930', debitAmount: 1220, creditAmount: 0 },
      { accountNumber: '6570', debitAmount: 30, creditAmount: 0 },
      { accountNumber: '1686', debitAmount: 0, creditAmount: 1250 },
    ])
    const before = await journalCount(company.companyId)

    expect(await link(company, first, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    expect(await link(company, first, voucherId, 1250)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    expect(await link(company, second, voucherId, 1220)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    expect(await paymentRows(first)).toEqual([])
    expect(await paymentRows(second)).toEqual([])
    expect(await invoiceState(first)).toEqual({ status: 'sent', paid_amount: 0, remaining_amount: 1250 })
    expect(await journalCount(company.companyId)).toBe(before)
  })

  it('refuses a sale paid out from the card claim to the owner in the same verifikat', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, [
      { accountNumber: '2013', debitAmount: 2500, creditAmount: 0 },
      { accountNumber: '3001', debitAmount: 0, creditAmount: 1000 },
      { accountNumber: '2611', debitAmount: 0, creditAmount: 250 },
      { accountNumber: '1686', debitAmount: 0, creditAmount: 1250 },
    ])

    expect(await link(company, invoiceId, voucherId, 1250)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
  })

  it('links a card sale whose fee is credited to 1686 in the same verifikat', async () => {
    // No payout here: the claim is reduced by the fee, the customer paid the
    // whole price, and the 1686 debit is the payment.
    const company = await seedCashCompany('cash')
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, [
      ...cardSale('1686'),
      { accountNumber: '6570', debitAmount: 30, creditAmount: 0 },
      { accountNumber: '1686', debitAmount: 0, creditAmount: 30 },
    ])

    const result = await link(company, invoiceId, voucherId)

    expect(result).toMatchObject({ ok: true, invoice_status: 'paid' })
    expect(Number(result.payment_amount)).toBe(1250)
  })

  it('keeps a carried kontantmetod invoice on its 151x credit', async () => {
    const company = await seedCashCompany('cash')
    const invoiceId = await insertCustomerInvoice(company)
    await carryCustomerInvoice(company, invoiceId)
    const voucherId = await voucher(company, cardSale('1686'))

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_AR_CREDIT' })
  })
})

describe('invoice_settlement_line parity with settlesOnAccount (card receivable)', () => {
  const accounts = ['1686', '1580', '1680', '1685', '1687', '1581', '15800', '16860', '1930', '2013', '1510']

  it('names the card receivable accounts the migration names', () => {
    expect([...CARD_ACQUIRER_RECEIVABLE_ACCOUNTS].sort()).toEqual(['1580', '1686'])
  })

  it.each([
    ['bank_debit', BANK_DEBIT_SIDE],
    ['ar_credit', AR_CREDIT_SIDE],
  ] as const)('%s', async (sideName, side) => {
    const { rows } = await getPool().query<{ account: string; settles: boolean }>(
      `SELECT a AS account, public.invoice_settlement_line($1, a) AS settles
         FROM unnest($2::text[]) AS a`,
      [sideName, accounts],
    )
    expect(rows.map((r) => [r.account, r.settles])).toEqual(
      accounts.map((account) => [account, settlesOnAccount(side, account)]),
    )
  })
})
