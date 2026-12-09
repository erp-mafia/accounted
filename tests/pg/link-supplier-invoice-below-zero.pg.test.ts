/**
 * pg-real tests for
 * 20261208210000_supplier_invoice_below_zero_settles_on_244x_credit.sql.
 *
 * A supplier invoice whose rows net below zero (a leverantörskreditfaktura
 * keyed in as an invoice) is registered Dr 2440 / Cr cost / Cr 2641. What
 * settles it is a 244x CREDIT: the money the supplier paid back (Dr 1930 /
 * Cr 2440) or a set-off inside a payment verifikat. Before the migration the
 * link refused every such invoice as fully paid, and the settlement side was
 * the 244x debit whatever the invoice's sign, so it stayed open for good.
 *
 * What only real Postgres can prove here:
 *   - supplier_invoice_settlement_side() names the 244x credit (ap_credit)
 *     for an invoice below zero, and nothing else changes side;
 *   - the link settles such an invoice on a 244x credit, in full or in part,
 *     writes the payment row with the invoice's sign and NOTHING in the
 *     journal; a 244x debit does not settle it;
 *   - one verifikat that both pays an invoice (Dr 2440) and sets off a
 *     credit (Cr 2440) settles each on its own side, never more than it holds;
 *   - a foreign invoice whose 244x credit is in kronor only is refused (no
 *     kursdifferens is booked on a guess);
 *   - another invoice's registration verifikat (Cr 2440 for its own skuld)
 *     settles no credit;
 *   - unlink and delete_last_voucher give such an invoice its amount back;
 *   - attach_supplier_invoice_settlement_voucher does not read a credit's
 *     negative row as room on the 244x debit.
 *   - the credit side reads only the caller's company, and a viewer cannot
 *     write a credit's payment row.
 *
 * All amounts are synthetic.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCompanyMember,
  insertPostedJournalEntry,
  seedCompany,
  type PostedJournalEntryLine,
} from './fixtures'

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
  fx_journal_entry_id?: string | null
  payment_id?: string
}

let seq = 0
const nextSeq = () => (Date.now() % 1_000_000) * 1000 + seq++

async function seedAccrualCompany(): Promise<Seeded> {
  const company = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method)
     VALUES ($1, $2, 'accrual')`,
    [company.userId, company.companyId],
  )
  return company
}

async function seedVoucher(
  company: Seeded,
  lines: PostedJournalEntryLine[],
  description = 'Verifikat',
): Promise<string> {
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
 * A registered supplier invoice of `total` (any sign) with its registration
 * verifikat: Dr cost / Cr 2440 above zero, Dr 2440 / Cr cost below it.
 */
async function seedRegisteredInvoice(
  company: Seeded,
  total: number,
  options: { currency?: string; exchangeRate?: number | null; isCreditNote?: boolean } = {},
): Promise<string> {
  const { userId, companyId } = company
  const magnitude = Math.abs(total)
  const registration = await seedVoucher(
    company,
    total < 0
      ? [
          { accountNumber: '2440', debitAmount: magnitude, creditAmount: 0 },
          { accountNumber: '6230', debitAmount: 0, creditAmount: magnitude },
        ]
      : [
          { accountNumber: '6230', debitAmount: magnitude, creditAmount: 0 },
          { accountNumber: '2440', debitAmount: 0, creditAmount: magnitude },
        ],
    'Leverantörsfaktura',
  )
  const supplierId = randomUUID()
  await getPool().query(
    `INSERT INTO public.suppliers
       (id, user_id, company_id, name, supplier_type, country, default_payment_terms, default_currency)
     VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE', 30, $4)`,
    [supplierId, userId, companyId, options.currency ?? 'SEK'],
  )
  const id = randomUUID()
  const arrivalNumber = nextSeq()
  const remaining = options.isCreditNote ? 0 : total
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
        invoice_date, due_date, received_date, status, currency, exchange_rate,
        subtotal, vat_amount, total, paid_amount, remaining_amount,
        vat_treatment, reverse_charge, is_credit_note, registration_journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, $6, '2026-04-01', '2099-05-01', '2026-04-01', $13, $7, $8,
             $9, 0, $9, 0, $10, 'standard_25', false, $11, $12)`,
    [id, userId, companyId, supplierId, arrivalNumber, `LF-${arrivalNumber}`,
      options.currency ?? 'SEK', options.exchangeRate ?? null, total, remaining,
      options.isCreditNote ?? false, registration,
      // A flagged credit note is never a payable (supplier_invoices_credit_note_not_payable).
      options.isCreditNote ? 'credited' : 'registered'],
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
  return {
    status: rows[0].status,
    paid: Number(rows[0].paid_amount),
    remaining: Number(rows[0].remaining_amount),
  }
}

async function paymentAmounts(invoiceId: string): Promise<number[]> {
  const { rows } = await getPool().query<{ amount: string }>(
    `SELECT amount FROM public.supplier_invoice_payments WHERE supplier_invoice_id = $1 ORDER BY created_at, amount`,
    [invoiceId],
  )
  return rows.map((r) => Number(r.amount))
}

async function journalCount(company: Seeded): Promise<number> {
  const { rows } = await getPool().query<{ n: string }>(
    `SELECT count(*) AS n FROM public.journal_entries WHERE company_id = $1`,
    [company.companyId],
  )
  return Number(rows[0].n)
}

/** The supplier pays the credit back: Dr 1930 / Cr 2440. */
const refund = (amount: number): PostedJournalEntryLine[] => [
  { accountNumber: '1930', debitAmount: amount, creditAmount: 0 },
  { accountNumber: '2440', debitAmount: 0, creditAmount: amount },
]

/** An ordinary payment: Dr 2440 / Cr 1930. */
const payment = (amount: number): PostedJournalEntryLine[] => [
  { accountNumber: '2440', debitAmount: amount, creditAmount: 0 },
  { accountNumber: '1930', debitAmount: 0, creditAmount: amount },
]

describe('supplier_invoice_settlement_side: an invoice below zero settles on the 244x credit', () => {
  it('names ap_credit for a registered invoice below zero, ap_debit above it and for a flagged credit note', async () => {
    const company = await seedAccrualCompany()
    const below = await seedRegisteredInvoice(company, -1250)
    const above = await seedRegisteredInvoice(company, 1250)
    const flagged = await seedRegisteredInvoice(company, 1250, { isCreditNote: true })

    expect(await settlementSide(company, below)).toEqual({ settlement_side: 'ap_credit', account_prefix: '244', entry_side: 'credit' })
    expect(await settlementSide(company, above)).toEqual({ settlement_side: 'ap_debit', account_prefix: '244', entry_side: 'debit' })
    expect(await settlementSide(company, flagged)).toEqual({ settlement_side: 'ap_debit', account_prefix: '244', entry_side: 'debit' })
  })
})

describe('link_supplier_invoice_to_voucher: an invoice below zero', () => {
  it('settles on the 244x credit of the refund, with a payment row of the invoice\'s sign and nothing in the journal', async () => {
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, -1250)
    const voucherId = await seedVoucher(company, refund(1250), 'Återbetalning från leverantör')
    const before = await journalCount(company)

    const result = await link(company, invoiceId, voucherId)

    expect(result).toMatchObject({
      ok: true,
      settlement_side: 'ap_credit',
      invoice_status: 'paid',
      payment_amount: -1250,
      paid_amount: -1250,
      remaining_amount: 0,
      voucher_remaining: 0,
    })
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'paid', paid: -1250, remaining: 0 })
    expect(await paymentAmounts(invoiceId)).toEqual([-1250])
    expect(await journalCount(company)).toBe(before)
  })

  it('settles in parts, each refund taking the remainder towards zero', async () => {
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, -1250)

    const first = await link(company, invoiceId, await seedVoucher(company, refund(500)))
    expect(first).toMatchObject({ ok: true, invoice_status: 'partially_paid', payment_amount: -500, remaining_amount: -750 })

    const tooMuch = await link(company, invoiceId, await seedVoucher(company, refund(800)))
    expect(tooMuch).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING' })
    expect(tooMuch.details).toMatchObject({ ap_credit: 800, remaining: 750 })

    const second = await link(company, invoiceId, await seedVoucher(company, refund(750)))
    expect(second).toMatchObject({ ok: true, invoice_status: 'paid', payment_amount: -750, remaining_amount: 0 })
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'paid', paid: -1250, remaining: 0 })
  })

  it('takes a stated share of a larger 244x credit', async () => {
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, -300)
    const voucherId = await seedVoucher(company, refund(1000))

    const result = await link(company, invoiceId, voucherId, 300)
    expect(result).toMatchObject({ ok: true, invoice_status: 'paid', payment_amount: -300, voucher_remaining: 700 })
  })

  it('refuses a 244x debit: an ordinary payment does not settle a credit', async () => {
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, -1250)
    const voucherId = await seedVoucher(company, payment(1250))

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_NO_AP_CREDIT' })
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'registered', paid: 0, remaining: -1250 })
  })

  it('leaves an invoice above zero exactly as before: a 244x credit does not pay it', async () => {
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, 1250)

    expect(await link(company, invoiceId, await seedVoucher(company, refund(1250)))).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_NO_AP_DEBIT',
    })
    expect(await link(company, invoiceId, await seedVoucher(company, payment(1250)))).toMatchObject({
      ok: true,
      settlement_side: 'ap_debit',
      invoice_status: 'paid',
      payment_amount: 1250,
    })
  })

  it('settles each side of a set-off verifikat on its own, never past what that side holds', async () => {
    const company = await seedAccrualCompany()
    const invoice = await seedRegisteredInvoice(company, 1000)
    const credit = await seedRegisteredInvoice(company, -200)
    const another = await seedRegisteredInvoice(company, -100)
    // The 1000 invoice paid net of the 200 credit: 800 left the bank.
    const setOff = await seedVoucher(company, [
      { accountNumber: '2440', debitAmount: 1000, creditAmount: 0 },
      { accountNumber: '2440', debitAmount: 0, creditAmount: 200 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: 800 },
    ], 'Betalning med avräknad kredit')

    expect(await link(company, credit, setOff)).toMatchObject({ ok: true, invoice_status: 'paid', payment_amount: -200 })
    // The debit side is untouched by the credit's row.
    expect(await link(company, invoice, setOff)).toMatchObject({ ok: true, invoice_status: 'paid', payment_amount: 1000 })
    // The credit side is used up.
    expect(await link(company, another, setOff)).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_FULLY_ALLOCATED' })
  })

  it('refuses another invoice\'s registration verifikat: it credits 2440 for that invoice\'s own skuld', async () => {
    const company = await seedAccrualCompany()
    const purchase = await seedRegisteredInvoice(company, 1000)
    const credit = await seedRegisteredInvoice(company, -1000)
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT registration_journal_entry_id AS id FROM public.supplier_invoices WHERE id = $1`,
      [purchase],
    )

    expect(await link(company, credit, rows[0].id)).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_NO_AP_CREDIT',
      details: { reason: 'registration_verifikat' },
    })
    expect(await invoiceRow(credit)).toEqual({ status: 'registered', paid: 0, remaining: -1000 })
  })

  it('refuses a foreign invoice whose 244x credit is in kronor only, and books nothing', async () => {
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, -100, { currency: 'EUR', exchangeRate: 11.5 })
    const voucherId = await seedVoucher(company, refund(1150))
    const before = await journalCount(company)

    const result = await link(company, invoiceId, voucherId)
    expect(result).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_CURRENCY_MISMATCH' })
    expect(await journalCount(company)).toBe(before)
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'registered', paid: 0, remaining: -100 })
  })
})

describe('unlink_supplier_invoice_from_voucher: an invoice below zero', () => {
  it('gives back one of two rows, then the other, to the invoice\'s own figures', async () => {
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, -1250)
    const first = await link(company, invoiceId, await seedVoucher(company, refund(500)))
    const second = await link(company, invoiceId, await seedVoucher(company, refund(750)))
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'paid', paid: -1250, remaining: 0 })

    expect(await unlink(company, invoiceId, second.payment_id as string)).toMatchObject({ ok: true, invoice_status: 'partially_paid' })
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'partially_paid', paid: -500, remaining: -750 })

    expect(await unlink(company, invoiceId, first.payment_id as string)).toMatchObject({ ok: true, invoice_status: 'registered' })
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'registered', paid: 0, remaining: -1250 })
    expect(await paymentAmounts(invoiceId)).toEqual([])
  })
})

describe('delete_last_voucher: the refund of an invoice below zero', () => {
  it('reverts only the deleted refund and keeps the invoice below zero', async () => {
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, -1000)
    expect(await link(company, invoiceId, await seedVoucher(company, refund(400)))).toMatchObject({ ok: true })
    const last = await seedVoucher(company, refund(600))
    expect(await link(company, invoiceId, last)).toMatchObject({ ok: true, invoice_status: 'paid' })

    const after = await withUserContext(company.userId, async (client) => {
      await client.query(`SELECT public.delete_last_voucher($1, $2)`, [company.companyId, last])
      const { rows } = await client.query<{ status: string; paid: number; remaining: number; rows: number[] }>(
        `SELECT si.status, si.paid_amount::float8 AS paid, si.remaining_amount::float8 AS remaining,
                ARRAY(SELECT p.amount::float8 FROM public.supplier_invoice_payments p WHERE p.supplier_invoice_id = si.id) AS rows
           FROM public.supplier_invoices si WHERE si.id = $1`,
        [invoiceId],
      )
      return rows[0]
    })
    expect(after).toEqual({ status: 'partially_paid', paid: -400, remaining: -600, rows: [-400] })
  })
})

describe('attach_supplier_invoice_settlement_voucher: a credit row on the verifikat', () => {
  it('does not read a credit\'s negative row as room on the 244x debit', async () => {
    const company = await seedAccrualCompany()
    const invoice = await seedRegisteredInvoice(company, 1000)
    const credit = await seedRegisteredInvoice(company, -300)
    const setOff = await seedVoucher(company, [
      { accountNumber: '2440', debitAmount: 1000, creditAmount: 0 },
      { accountNumber: '2440', debitAmount: 0, creditAmount: 300 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: 700 },
    ], 'Betalning med avräknad kredit')
    expect(await link(company, invoice, setOff)).toMatchObject({ ok: true, payment_amount: 1000 })
    expect(await link(company, credit, setOff)).toMatchObject({ ok: true, payment_amount: -300 })

    // A third invoice already settled elsewhere, with no payment row behind it.
    const settled = await seedRegisteredInvoice(company, 300)
    await getPool().query(
      `UPDATE public.supplier_invoices SET status = 'paid', paid_amount = 300, remaining_amount = 0 WHERE id = $1`,
      [settled],
    )
    const { rows } = await getPool().query<{ result: LinkResult }>(
      `SELECT public.attach_supplier_invoice_settlement_voucher($1, $2, $3, $4, NULL, true) AS result`,
      [settled, setOff, company.userId, company.companyId],
    )
    expect(rows[0].result).toMatchObject({ ok: false, code: 'ATTACH_SI_SETTLEMENT_EXCEEDS_VOUCHER' })
  })
})

describe('link_supplier_invoice_to_voucher on a credit: whose rows it reads and who may link', () => {
  it("is not refused by another company's invoice that names the refund as its registration", async () => {
    // The registration refusal reads the caller's company only: another
    // company's row cannot block the link (20261208210000).
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, -1250)
    const voucherId = await seedVoucher(company, refund(1250))
    const other = await seedAccrualCompany()
    const otherInvoiceId = await seedRegisteredInvoice(other, 1250)
    await getPool().query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $2 WHERE id = $1`, [
      otherInvoiceId,
      voucherId,
    ])

    expect(await link(company, invoiceId, voucherId)).toMatchObject({
      ok: true,
      settlement_side: 'ap_credit',
      invoice_status: 'paid',
      payment_amount: -1250,
    })
  })

  it('refuses a viewer of the company, and nothing is written', async () => {
    const company = await seedAccrualCompany()
    const invoiceId = await seedRegisteredInvoice(company, -1250)
    const voucherId = await seedVoucher(company, refund(1250))
    const viewerId = await insertAuthUser()
    await insertCompanyMember({ companyId: company.companyId, userId: viewerId, role: 'viewer' })

    // Refused by the company write gate the link takes first
    // (lock_cash_account_company), before anything is read or written.
    await expect(
      withUserContext(viewerId, (client) =>
        client.query(`SELECT public.link_supplier_invoice_to_voucher($1, $2, $3, $4) AS result`, [
          invoiceId,
          voucherId,
          viewerId,
          company.companyId,
        ]),
      ),
    ).rejects.toThrow(/CASH_ACCOUNT_COMPANY_WRITE_DENIED/)
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'registered', paid: 0, remaining: -1250 })
    expect(await paymentAmounts(invoiceId)).toEqual([])
  })
})
