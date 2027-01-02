/**
 * pg-real tests for
 * 20261222120000_kontantmetod_supplier_credit_settles_on_bank_debit.sql.
 *
 * Under kontantmetoden a leverantörskreditfaktura registered on its own has
 * no registration verifikat: it is booked when the supplier pays the money
 * back, Dr 1930 / Cr cost / Cr 2641, the way a kontantmetod invoice waits for
 * its payment. Before the migration the settlement side of such an invoice
 * was the 19xx credit whatever its sign, so the refund could not settle it
 * and the link refused it as fully paid.
 *
 * What only real Postgres can prove here:
 *   - supplier_invoice_settlement_side() names the 19xx debit (bank_debit)
 *     for a kontantmetod invoice below zero without a registration
 *     verifikat, and nothing else changes side;
 *   - the link settles it on the refund verifikat, in full or in part, with
 *     a payment row of the invoice's sign and nothing in the journal;
 *   - money in on 19xx that does not credit one of the credit note's own
 *     cost accounts (a customer payment, an owner's deposit) settles nothing,
 *     nor does a payment out;
 *   - unlink gives the credit note its amount back.
 *
 * All amounts are synthetic.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { insertPostedJournalEntry, seedCompany, type PostedJournalEntryLine } from './fixtures'

type Seeded = Awaited<ReturnType<typeof seedCompany>>

interface LinkResult {
  ok: boolean
  code?: string
  details?: Record<string, unknown>
  invoice_status?: string
  payment_amount?: number
  paid_amount?: number
  remaining_amount?: number
  voucher_remaining?: number
  settlement_side?: string
  payment_id?: string
}

let seq = 0
const nextSeq = () => (Date.now() % 1_000_000) * 1000 + seq++

async function seedCompanyWithMethod(method: 'cash' | 'accrual'): Promise<Seeded> {
  const company = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method)
     VALUES ($1, $2, $3)`,
    [company.userId, company.companyId, method],
  )
  return company
}

async function seedVoucher(company: Seeded, lines: PostedJournalEntryLine[], description = 'Verifikat'): Promise<string> {
  return insertPostedJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    voucherNumber: nextSeq() % 1_000_000_000,
    entryDate: '2026-04-28',
    description,
    sourceType: 'manual',
    lines,
  })
}

/**
 * A kontantmetod supplier invoice of `total` (any sign), registered without a
 * verifikat, with one row on `account` (25 % moms).
 */
async function seedUnbookedInvoice(company: Seeded, total: number, account = '6212'): Promise<string> {
  const { userId, companyId } = company
  const supplierId = randomUUID()
  await getPool().query(
    `INSERT INTO public.suppliers
       (id, user_id, company_id, name, supplier_type, country, default_payment_terms, default_currency)
     VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE', 30, 'SEK')`,
    [supplierId, userId, companyId],
  )
  const id = randomUUID()
  const arrivalNumber = nextSeq()
  const vat = Math.round(total * 0.2 * 100) / 100
  const subtotal = Math.round((total - vat) * 100) / 100
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
        invoice_date, due_date, received_date, status, currency, exchange_rate,
        subtotal, vat_amount, total, paid_amount, remaining_amount,
        vat_treatment, reverse_charge, is_credit_note, registration_journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, $6, '2026-04-01', '2026-05-01', '2026-04-01', 'registered', 'SEK', NULL,
             $7, $8, $9, 0, $9, 'standard_25', false, false, NULL)`,
    [id, userId, companyId, supplierId, arrivalNumber, `KF-${arrivalNumber}`, subtotal, vat, total],
  )
  await getPool().query(
    `INSERT INTO public.supplier_invoice_items
       (supplier_invoice_id, sort_order, description, quantity, unit, unit_price, line_total,
        account_number, vat_rate, vat_amount)
     VALUES ($1, 0, 'Mobilabonnemang', 1, 'st', $2, $2, $3, 0.25, $4)`,
    [id, subtotal, account, vat],
  )
  return id
}

async function link(company: Seeded, invoiceId: string, voucherId: string, amount?: number): Promise<LinkResult> {
  const { rows } = await getPool().query<{ result: LinkResult }>(
    `SELECT public.link_supplier_invoice_to_voucher($1, $2, $3, $4, NULL, $5) AS result`,
    [invoiceId, voucherId, company.userId, company.companyId, amount ?? null],
  )
  return rows[0].result
}

async function unlink(company: Seeded, invoiceId: string, paymentId: string): Promise<LinkResult> {
  const { rows } = await getPool().query<{ result: LinkResult }>(
    `SELECT public.unlink_supplier_invoice_from_voucher($1, $2, $3, $4) AS result`,
    [company.companyId, company.userId, invoiceId, paymentId],
  )
  return rows[0].result
}

async function settlementSide(company: Seeded, invoiceId: string) {
  const { rows } = await getPool().query<{ settlement_side: string; account_prefix: string; entry_side: string }>(
    `SELECT * FROM public.supplier_invoice_settlement_side($1, $2)`,
    [invoiceId, company.companyId],
  )
  return rows[0]
}

async function invoiceRow(invoiceId: string) {
  const { rows } = await getPool().query<{ status: string; paid_amount: string; remaining_amount: string }>(
    `SELECT status, paid_amount, remaining_amount FROM public.supplier_invoices WHERE id = $1`,
    [invoiceId],
  )
  return { status: rows[0].status, paid: Number(rows[0].paid_amount), remaining: Number(rows[0].remaining_amount) }
}

async function journalCount(company: Seeded): Promise<number> {
  const { rows } = await getPool().query<{ n: string }>(
    `SELECT count(*) AS n FROM public.journal_entries WHERE company_id = $1`,
    [company.companyId],
  )
  return Number(rows[0].n)
}

/** The supplier pays the credit back: Dr 1930 / Cr the cost / Cr 2641. */
const refund = (amount: number, account = '6212'): PostedJournalEntryLine[] => {
  const vat = Math.round(amount * 0.2 * 100) / 100
  return [
    { accountNumber: '1930', debitAmount: amount, creditAmount: 0 },
    { accountNumber: account, debitAmount: 0, creditAmount: Math.round((amount - vat) * 100) / 100 },
    { accountNumber: '2641', debitAmount: 0, creditAmount: vat },
  ]
}

describe('supplier_invoice_settlement_side: a kontantmetod credit note settles on the 19xx debit', () => {
  it('names bank_debit below zero without a verifikat, and leaves the other sides as they were', async () => {
    const cash = await seedCompanyWithMethod('cash')
    const accrual = await seedCompanyWithMethod('accrual')
    const credit = await seedUnbookedInvoice(cash, -2234)
    const invoice = await seedUnbookedInvoice(cash, 2234)
    const accrualCredit = await seedUnbookedInvoice(accrual, -2234)

    expect(await settlementSide(cash, credit)).toEqual({ settlement_side: 'bank_debit', account_prefix: '19', entry_side: 'debit' })
    expect(await settlementSide(cash, invoice)).toEqual({ settlement_side: 'bank_credit', account_prefix: '19', entry_side: 'credit' })
    expect(await settlementSide(accrual, accrualCredit)).toMatchObject({ settlement_side: 'ap_credit', account_prefix: '244' })
  })
})

describe('link_supplier_invoice_to_voucher: a kontantmetod credit note', () => {
  it('settles on the refund verifikat, with a payment row of the invoice\'s sign and nothing in the journal', async () => {
    const company = await seedCompanyWithMethod('cash')
    const invoiceId = await seedUnbookedInvoice(company, -2234)
    const voucherId = await seedVoucher(company, refund(2234), 'Återbetalning Telia')
    const before = await journalCount(company)

    const result = await link(company, invoiceId, voucherId)

    expect(result).toMatchObject({
      ok: true,
      settlement_side: 'bank_debit',
      invoice_status: 'paid',
      payment_amount: -2234,
      paid_amount: -2234,
      remaining_amount: 0,
      voucher_remaining: 0,
    })
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'paid', paid: -2234, remaining: 0 })
    expect(await journalCount(company)).toBe(before)
  })

  it('settles in part, and unlink gives the amount back', async () => {
    const company = await seedCompanyWithMethod('cash')
    const invoiceId = await seedUnbookedInvoice(company, -2234)
    const voucherId = await seedVoucher(company, refund(1000), 'Delåterbetalning')

    const result = await link(company, invoiceId, voucherId)
    expect(result).toMatchObject({ ok: true, settlement_side: 'bank_debit', payment_amount: -1000, remaining_amount: -1234 })
    expect(await invoiceRow(invoiceId)).toMatchObject({ paid: -1000, remaining: -1234 })

    const undone = await unlink(company, invoiceId, result.payment_id as string)
    expect(undone).toMatchObject({ ok: true })
    // Open again: registered, or overdue past its due date.
    expect(await invoiceRow(invoiceId)).toMatchObject({ paid: 0, remaining: -2234 })
  })

  it('takes no more than the credit note holds: a larger refund only on a stated share', async () => {
    const company = await seedCompanyWithMethod('cash')
    const invoiceId = await seedUnbookedInvoice(company, -1000)
    const voucherId = await seedVoucher(company, refund(2234))

    expect(await link(company, invoiceId, voucherId)).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
    })
    expect(await link(company, invoiceId, voucherId, 1000)).toMatchObject({
      ok: true,
      payment_amount: -1000,
      remaining_amount: 0,
      voucher_remaining: 1234,
    })
  })

  it('takes only the refunded part of a verifikat that mixes a refund with sales receipts', async () => {
    const company = await seedCompanyWithMethod('cash')
    const invoiceId = await seedUnbookedInvoice(company, -2234)
    // 125 comes back from the supplier; 2 109 is a customer paying.
    const mixed = await seedVoucher(company, [
      { accountNumber: '1930', debitAmount: 2234, creditAmount: 0 },
      { accountNumber: '6212', debitAmount: 0, creditAmount: 100 },
      { accountNumber: '2641', debitAmount: 0, creditAmount: 25 },
      { accountNumber: '1510', debitAmount: 0, creditAmount: 2109 },
    ])

    expect(await link(company, invoiceId, mixed)).toMatchObject({ ok: true, payment_amount: -125, remaining_amount: -2109 })
    expect(await invoiceRow(invoiceId)).toMatchObject({ paid: -125, remaining: -2109 })
  })

  it('does not give the same refunded cost to two credit notes', async () => {
    const company = await seedCompanyWithMethod('cash')
    const first = await seedUnbookedInvoice(company, -125)
    const second = await seedUnbookedInvoice(company, -125)
    const mixed = await seedVoucher(company, [
      { accountNumber: '1930', debitAmount: 1000, creditAmount: 0 },
      { accountNumber: '6212', debitAmount: 0, creditAmount: 100 },
      { accountNumber: '2641', debitAmount: 0, creditAmount: 25 },
      { accountNumber: '1510', debitAmount: 0, creditAmount: 875 },
    ])

    expect(await link(company, first, mixed)).toMatchObject({ ok: true, payment_amount: -125 })
    expect(await link(company, second, mixed)).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_FULLY_ALLOCATED' })
  })

  it('settles nothing on money in that takes no purchase back, nor on a payment out', async () => {
    const company = await seedCompanyWithMethod('cash')
    const invoiceId = await seedUnbookedInvoice(company, -2234)
    const customerPayment = await seedVoucher(company, [
      { accountNumber: '1930', debitAmount: 2234, creditAmount: 0 },
      { accountNumber: '1510', debitAmount: 0, creditAmount: 2234 },
    ])
    const ownerDeposit = await seedVoucher(company, [
      { accountNumber: '1930', debitAmount: 2234, creditAmount: 0 },
      { accountNumber: '2018', debitAmount: 0, creditAmount: 2234 },
    ])
    const otherCost = await seedVoucher(company, refund(2234, '5010'))
    const paymentOut = await seedVoucher(company, [
      { accountNumber: '6212', debitAmount: 1787.2, creditAmount: 0 },
      { accountNumber: '2641', debitAmount: 446.8, creditAmount: 0 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: 2234 },
    ])

    for (const voucherId of [customerPayment, ownerDeposit, otherCost, paymentOut]) {
      expect(await link(company, invoiceId, voucherId)).toMatchObject({
        ok: false,
        code: 'LINK_SI_VOUCHER_NO_BANK_DEBIT',
        details: { reason: 'no_refund_of_the_purchase' },
      })
    }
    expect(await invoiceRow(invoiceId)).toMatchObject({ paid: 0, remaining: -2234 })
  })
})

describe('a voucher that refunds a booked and an unbooked credit note at once', () => {
  // Dr 1930 2 000 / Cr 2440 1 000 (the booked credit) / Cr 6212 800 + Cr 2641 200 (the unbooked one's purchase).
  const combined: PostedJournalEntryLine[] = [
    { accountNumber: '1930', debitAmount: 2000, creditAmount: 0 },
    { accountNumber: '2440', debitAmount: 0, creditAmount: 1000 },
    { accountNumber: '6212', debitAmount: 0, creditAmount: 800 },
    { accountNumber: '2641', debitAmount: 0, creditAmount: 200 },
  ]

  async function seedPair() {
    const company = await seedCompanyWithMethod('cash')
    const unbooked = await seedUnbookedInvoice(company, -1000)
    const booked = await seedUnbookedInvoice(company, -1000)
    const registration = await seedVoucher(company, [
      { accountNumber: '2440', debitAmount: 1000, creditAmount: 0 },
      { accountNumber: '6212', debitAmount: 0, creditAmount: 800 },
      { accountNumber: '2641', debitAmount: 0, creditAmount: 200 },
    ], 'Registrering kreditfaktura')
    await getPool().query('UPDATE public.supplier_invoices SET registration_journal_entry_id = $1 WHERE id = $2', [registration, booked])
    const voucher = await seedVoucher(company, combined, 'Återbetalning')
    expect((await settlementSide(company, unbooked)).settlement_side).toBe('bank_debit')
    expect((await settlementSide(company, booked)).settlement_side).toBe('ap_credit')
    return { company, unbooked, booked, voucher }
  }

  it('links both in either order: the 19xx refund does not use the 244x credit', async () => {
    for (const order of ['unbooked first', 'booked first'] as const) {
      const { company, unbooked, booked, voucher } = await seedPair()
      const [first, second] = order === 'unbooked first' ? [unbooked, booked] : [booked, unbooked]
      expect(await link(company, first, voucher, 1000), order).toMatchObject({ ok: true })
      expect(await link(company, second, voucher, 1000), order).toMatchObject({ ok: true })
      expect((await invoiceRow(unbooked)).remaining, order).toBe(0)
      expect((await invoiceRow(booked)).remaining, order).toBe(0)
    }
  })

  it('still holds the combined refund to the 19xx debit', async () => {
    const { company, unbooked, booked, voucher } = await seedPair()
    expect(await link(company, booked, voucher, 1000)).toMatchObject({ ok: true })
    expect(await link(company, unbooked, voucher, 1000)).toMatchObject({ ok: true })
    const third = await seedUnbookedInvoice(company, -500)
    expect(await link(company, third, voucher, 500)).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_FULLY_ALLOCATED' })
  })
})
