/**
 * pg-real tests for 20261227193710_credit_settles_once.sql.
 *
 * A credit is counted on two documents, and each door read one of them:
 *
 *   Customer: a kreditfaktura's verifikat credits 1510. A refund records what
 *   it paid back on the credit note; a link of the credit note's verifikat to
 *   another invoice records a payment row there. link_invoice_to_voucher
 *   counted the payment rows only, so a credit already refunded could also
 *   pay another invoice, and a refund and a link at the same moment both went
 *   through.
 *
 *   Supplier: a credit kept as an invoice of its own (total below zero) is
 *   registered Dr 2440. That verifikat could be linked as the payment of
 *   another invoice while the credit stayed open to be set off.
 *
 *   Since 20261230003000 the link also counts what the credit took off its
 *   own invoice: a kreditfaktura of an unpaid invoice settled that one.
 *
 * What only real Postgres can prove here: the link's count of the refund, the
 * trigger that refuses the refund the credit no longer covers, the order of
 * the two when they run in two transactions, and the supplier link's refusal.
 *
 * All amounts are synthetic.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { insertPostedJournalEntry, seedCompany, type PostedJournalEntryLine } from './fixtures'

type Seeded = Awaited<ReturnType<typeof seedCompany>>

interface LinkResult {
  ok: boolean
  code?: string
  details?: Record<string, unknown>
  payment_amount?: number
  voucher_remaining?: number
}

let seq = 0
const nextSeq = () => (Date.now() % 1_000_000) * 1000 + seq++

async function seedAccrualCompany(): Promise<Seeded> {
  const company = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method) VALUES ($1, $2, 'accrual')`,
    [company.userId, company.companyId],
  )
  return company
}

function post(company: Seeded, lines: Array<[string, number, number]>, entryDate = '2026-03-01'): Promise<string> {
  return insertPostedJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    voucherNumber: nextSeq() % 1_000_000_000,
    entryDate,
    sourceType: 'manual',
    lines: lines.map(
      ([accountNumber, debitAmount, creditAmount]): PostedJournalEntryLine => ({ accountNumber, debitAmount, creditAmount }),
    ),
  })
}

async function seedCustomer(company: Seeded): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
    [id, company.userId, company.companyId],
  )
  return id
}

/** An invoice (or, with `creditedInvoiceId`, a kreditfaktura) of `total` with its own verifikat. */
async function seedInvoice(
  company: Seeded,
  customerId: string,
  total: number,
  options: {
    status?: string
    paid?: number
    creditedInvoiceId?: string
    booked?: number
    /** Its verifikat, when it is not the plain one. */
    lines?: Array<[string, number, number]>
    deduction?: number
    /** Its amounts are in euro at this rate; `lines` are in kronor. */
    eurRate?: number
  } = {},
): Promise<{ id: string; entryId: string }> {
  const booked = options.booked ?? Math.abs(total)
  const ore = Math.round((booked - Math.abs(total)) * 100) / 100
  const entryId = await post(
    company,
    options.lines ?? (total < 0
      ? [['1510', 0, booked], ['3001', Math.abs(total), 0], ...(ore ? ([['3740', ore, 0]] as Array<[string, number, number]>) : [])]
      : [['1510', total, 0], ['3001', 0, total]]),
  )
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, currency,
        subtotal, vat_amount, total, vat_treatment, vat_rate, status, paid_amount, credited_invoice_id, journal_entry_id,
        deduction_total, exchange_rate)
     VALUES ($1, $2, $3, $4, $5, '2026-02-01', '2026-03-01', $11,
             $6, 0, $6, 'exempt', 0, $7, $8, $9, $10, $12, $13)`,
    [
      id, company.userId, company.companyId, customerId, `F-${id.slice(0, 8)}`, total,
      options.status ?? 'sent', options.paid ?? 0, options.creditedInvoiceId ?? null, entryId,
      options.eurRate ? 'EUR' : 'SEK', options.deduction ?? 0, options.eurRate ?? null,
    ],
  )
  return { id, entryId }
}

/** A paid invoice, its kreditfaktura, and another open invoice of the same customer. */
async function seedCredit(company: Seeded, credit = 1000, open = 1000, booked?: number) {
  const customerId = await seedCustomer(company)
  const original = await seedInvoice(company, customerId, credit, { status: 'paid', paid: credit })
  const note = await seedInvoice(company, customerId, -credit, { creditedInvoiceId: original.id, booked })
  const other = await seedInvoice(company, customerId, open)
  return { customerId, original, note, other }
}

const LINK_SQL = 'SELECT public.link_invoice_to_voucher($1, $2, $3, $4, NULL, $5) AS result'

async function link(company: Seeded, invoiceId: string, voucherId: string, amount: number | null = null): Promise<LinkResult> {
  const { rows } = await getPool().query<{ result: LinkResult }>(LINK_SQL, [
    invoiceId, voucherId, company.userId, company.companyId, amount,
  ])
  return rows[0]!.result
}

/** What the refund door writes last: the credit note's paid_amount, below zero. */
const REFUND_SQL = 'UPDATE public.invoices SET paid_amount = $2 WHERE id = $1'
const refund = (creditNoteId: string, paidBack: number) => getPool().query(REFUND_SQL, [creditNoteId, -paidBack])

async function paidAmount(id: string): Promise<number> {
  const { rows } = await getPool().query<{ paid_amount: string }>('SELECT paid_amount FROM public.invoices WHERE id = $1', [id])
  return Number(rows[0]!.paid_amount)
}

describe('link_invoice_to_voucher: a kreditfaktura that has been refunded', () => {
  it('refuses its verifikat as another invoice\'s payment once the whole credit is paid back', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedCredit(company)
    await refund(note.id, 1000)

    expect(await link(company, other.id, note.entryId)).toMatchObject({
      ok: false,
      code: 'LINK_VOUCHER_FULLY_ALLOCATED',
      details: { refunded: 1000, already_linked: 0 },
    })
    expect(await paidAmount(other.id)).toBe(0)
  })

  it('leaves what was not paid back: 400 of 1 000 refunded, 600 settles the other invoice, and no more', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedCredit(company)
    await refund(note.id, 400)

    expect(await link(company, other.id, note.entryId, 700)).toMatchObject({
      ok: false,
      code: 'LINK_VOUCHER_AMOUNT_EXCEEDS_VOUCHER',
    })
    expect(await link(company, other.id, note.entryId, 600)).toMatchObject({ ok: true, payment_amount: 600, voucher_remaining: 0 })
  })

  it('has nothing left when the verifikat rounded the credit up: the öre is no credit', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedCredit(company, 999.75, 999.75, 1000)
    await refund(note.id, 999.75)

    expect(await link(company, other.id, note.entryId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_FULLY_ALLOCATED' })
  })

  it('still settles another invoice with a credit nobody refunded', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedCredit(company)

    expect(await link(company, other.id, note.entryId)).toMatchObject({ ok: true, payment_amount: 1000 })
  })
})

describe('link_invoice_to_voucher: a credit that lowered its own invoice (20261230003000)', () => {
  /** An invoice of 1 000 with `paid` on it, a kreditfaktura of `credit`, and another open invoice. */
  async function seedOwn(company: Seeded, options: { paid: number; credit?: number; open?: number; booked?: number }) {
    const customerId = await seedCustomer(company)
    const credit = options.credit ?? 1000
    const total = Math.max(1000, credit)
    const original = await seedInvoice(company, customerId, total, {
      status: credit === total ? 'credited' : options.paid > 0 ? 'partially_paid' : 'sent',
      paid: options.paid,
    })
    const note = await seedInvoice(company, customerId, -credit, { creditedInvoiceId: original.id, booked: options.booked })
    const other = await seedInvoice(company, customerId, options.open ?? 1000)
    return { customerId, original, note, other }
  }

  it('refuses the credit of an unpaid invoice: it settled that invoice, and nothing of it is left', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedOwn(company, { paid: 0 })

    expect(await link(company, other.id, note.entryId)).toMatchObject({
      ok: false,
      code: 'LINK_VOUCHER_FULLY_ALLOCATED',
      details: { refunded: 0, own_invoice: 1000, already_linked: 0 },
    })
    expect(await paidAmount(other.id)).toBe(0)
  })

  it('gives the part the customer had paid: 400 of 1 000 paid, 400 settles another invoice, and no more', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedOwn(company, { paid: 400 })

    expect(await link(company, other.id, note.entryId, 500)).toMatchObject({
      ok: false,
      code: 'LINK_VOUCHER_AMOUNT_EXCEEDS_VOUCHER',
    })
    expect(await link(company, other.id, note.entryId, 400)).toMatchObject({ ok: true, payment_amount: 400, voucher_remaining: 0 })
  })

  it('refuses a partial credit as the payment of the invoice it already lowered', async () => {
    const company = await seedAccrualCompany()
    const { original, note } = await seedOwn(company, { paid: 0, credit: 300 })
    await getPool().query('UPDATE public.invoices SET remaining_amount = 700 WHERE id = $1', [original.id])

    expect(await link(company, original.id, note.entryId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_FULLY_ALLOCATED' })
    expect(await paidAmount(original.id)).toBe(0)
  })

  it('counts what an earlier credit note took off the invoice, and what that one paid elsewhere', async () => {
    const company = await seedAccrualCompany()
    const customerId = await seedCustomer(company)
    // 1 000 with 700 paid: the first credit of 300 closes it, so all of the second is the customer's.
    const original = await seedInvoice(company, customerId, 1000, { status: 'paid', paid: 700 })
    const first = await seedInvoice(company, customerId, -300, { creditedInvoiceId: original.id })
    const second = await seedInvoice(company, customerId, -200, { creditedInvoiceId: original.id })
    await getPool().query(`UPDATE public.invoices SET created_at = now() - interval '1 day' WHERE id = $1`, [first.id])
    const other = await seedInvoice(company, customerId, 200)

    expect(await link(company, other.id, first.entryId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_FULLY_ALLOCATED' })
    expect(await link(company, other.id, second.entryId)).toMatchObject({ ok: true, payment_amount: 200 })
  })

  it('is spent when the verifikat rounded the credit up: the öre is no credit', async () => {
    const company = await seedAccrualCompany()
    const customerId = await seedCustomer(company)
    const original = await seedInvoice(company, customerId, 999.75, { status: 'credited' })
    const note = await seedInvoice(company, customerId, -999.75, { creditedInvoiceId: original.id, booked: 1000 })
    const other = await seedInvoice(company, customerId, 500)

    expect(await link(company, other.id, note.entryId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_FULLY_ALLOCATED' })
  })

  it('ROT: Skatteverket\'s share is not on 1510, so the customer\'s part of a paid invoice is all left', async () => {
    const company = await seedAccrualCompany()
    const customerId = await seedCustomer(company)
    // 1 000 with 300 of it Skatteverket's: the customer's 700 on 1510, no claim on 1513.
    const rot = (paid: number) => seedInvoice(company, customerId, 1000, {
      status: 'credited', paid, deduction: 300, lines: [['1510', 700, 0], ['3001', 0, 700]],
    })
    const credit = (originalId: string) => seedInvoice(company, customerId, -1000, {
      creditedInvoiceId: originalId, deduction: 300, lines: [['1510', 0, 700], ['3001', 700, 0]],
    })
    const [paid, unpaid] = [await credit((await rot(700)).id), await credit((await rot(0)).id)]
    const other = await seedInvoice(company, customerId, 700)

    expect(await link(company, other.id, unpaid.entryId)).toMatchObject({
      ok: false, code: 'LINK_VOUCHER_FULLY_ALLOCATED', details: { own_invoice: 700 },
    })
    expect(await link(company, other.id, paid.entryId)).toMatchObject({ ok: true, payment_amount: 700 })
  })

  it('a credit note in euro: what its own invoice took is counted in kronor at its rate', async () => {
    const company = await seedAccrualCompany()
    const customerId = await seedCustomer(company)
    const original = await seedInvoice(company, customerId, 100, {
      status: 'credited', paid: 60, eurRate: 11, lines: [['1510', 1100, 0], ['3001', 0, 1100]],
    })
    const note = await seedInvoice(company, customerId, -100, {
      creditedInvoiceId: original.id, eurRate: 11, lines: [['1510', 0, 1100], ['3001', 1100, 0]],
    })
    const other = await seedInvoice(company, customerId, 1100)

    expect(await link(company, other.id, note.entryId)).toMatchObject({ ok: true, payment_amount: 660, voucher_remaining: 0 })
  })

  it('counts the cents an invoice in euro had open: only kronor have öresavrundning', async () => {
    const company = await seedAccrualCompany()
    const customerId = await seedCustomer(company)
    const original = await seedInvoice(company, customerId, 100, {
      status: 'credited', paid: 99.5, eurRate: 11, lines: [['1510', 1100, 0], ['3001', 0, 1100]],
    })
    const note = await seedInvoice(company, customerId, -100, {
      creditedInvoiceId: original.id, eurRate: 11, lines: [['1510', 0, 1100], ['3001', 1100, 0]],
    })
    const other = await seedInvoice(company, customerId, 1100)

    expect(await link(company, other.id, note.entryId)).toMatchObject({ ok: true, payment_amount: 1094.5 })
  })

  it('ROT: an earlier credit note takes Skatteverket\'s share off once', async () => {
    const company = await seedAccrualCompany()
    const customerId = await seedCustomer(company)
    // 1 000 (300 Skatteverket's), 400 paid, 400 (120) credited before: the
    // customer had 700 - 400 - 280 = 20 open, of the 420 this one credits.
    const original = await seedInvoice(company, customerId, 1000, {
      status: 'credited', paid: 400, deduction: 300, lines: [['1510', 700, 0], ['3001', 0, 700]],
    })
    await seedInvoice(company, customerId, -400, {
      creditedInvoiceId: original.id, deduction: 120, lines: [['1510', 0, 280], ['3001', 280, 0]],
    })
    const note = await seedInvoice(company, customerId, -600, {
      creditedInvoiceId: original.id, deduction: 180, lines: [['1510', 0, 420], ['3001', 420, 0]],
    })
    const other = await seedInvoice(company, customerId, 420)

    expect(await link(company, other.id, note.entryId)).toMatchObject({ ok: true, payment_amount: 400 })
  })

  it('ROT: a kronor credit that is partly used does not settle an invoice in euro', async () => {
    const company = await seedAccrualCompany()
    const customerId = await seedCustomer(company)
    const credited = async (paid: number) => {
      const original = await seedInvoice(company, customerId, 1000, {
        status: 'credited', paid, deduction: 300, lines: [['1510', 700, 0], ['3001', 0, 700]],
      })
      return seedInvoice(company, customerId, -1000, {
        creditedInvoiceId: original.id, deduction: 300, lines: [['1510', 0, 700], ['3001', 700, 0]],
      })
    }
    const [partly, whole] = [await credited(400), await credited(700)]
    // 70 EUR at 10 is the 700 kr on the credit's 1510.
    const other = await seedInvoice(company, customerId, 70, {
      eurRate: 10, lines: [['1510', 700, 0], ['3001', 0, 700]],
    })

    expect(await link(company, other.id, partly.entryId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_FULLY_ALLOCATED' })
    expect(await link(company, other.id, whole.entryId)).toMatchObject({ ok: true, payment_amount: 70 })
  })

  it('leaves a few öre the original was settled without alone', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedOwn(company, { paid: 999.6 })

    expect(await link(company, other.id, note.entryId)).toMatchObject({ ok: true, payment_amount: 1000 })
  })
})

describe('credit_note_refund_within_credit', () => {
  it('refuses a refund of a credit that already pays another invoice, and takes what is left of it', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedCredit(company, 1000, 600)
    expect(await link(company, other.id, note.entryId, 600)).toMatchObject({ ok: true })

    await expect(refund(note.id, 1000)).rejects.toMatchObject({ code: 'PT409', message: 'CREDIT_NOTE_CREDIT_USED' })
    expect(await paidAmount(note.id)).toBe(0)

    await refund(note.id, 400)
    expect(await paidAmount(note.id)).toBe(-400)
  })

  it('lets an undone refund go back towards zero', async () => {
    const company = await seedAccrualCompany()
    const { note } = await seedCredit(company)
    await refund(note.id, 1000)
    await refund(note.id, 0)
    expect(await paidAmount(note.id)).toBe(0)
  })

  it('orders a link and a refund that run at the same time: one of them gets the credit', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedCredit(company)
    const linking = await getClient()
    try {
      await linking.query('BEGIN')
      const { rows } = await linking.query<{ result: LinkResult }>(LINK_SQL, [
        other.id, note.entryId, company.userId, company.companyId, null,
      ])
      expect(rows[0]!.result).toMatchObject({ ok: true })

      // The refund starts before the link commits, waits for the credit note
      // and then sees the link's payment row.
      const refunding = refund(note.id, 1000).then(
        () => 'refunded',
        (error: { message: string }) => error.message,
      )
      const early = await Promise.race([refunding, new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))])
      expect(early).toBe('waiting')

      await linking.query('COMMIT')
      expect(await refunding).toBe('CREDIT_NOTE_CREDIT_USED')
    } finally {
      await linking.query('ROLLBACK').catch(() => undefined)
      linking.release()
    }
    expect(await paidAmount(note.id)).toBe(0)
    expect(await paidAmount(other.id)).toBe(1000)
  })

  it('orders them the other way too: a refund under way is waited for, and the link is refused', async () => {
    const company = await seedAccrualCompany()
    const { note, other } = await seedCredit(company)
    const refunding = await getClient()
    try {
      await refunding.query('BEGIN')
      await refunding.query(REFUND_SQL, [note.id, -1000])

      const linking = link(company, other.id, note.entryId)
      const early = await Promise.race([linking, new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))])
      expect(early).toBe('waiting')

      await refunding.query('COMMIT')
      expect(await linking).toMatchObject({ ok: false, code: 'LINK_VOUCHER_FULLY_ALLOCATED' })
    } finally {
      await refunding.query('ROLLBACK').catch(() => undefined)
      refunding.release()
    }
    expect(await paidAmount(other.id)).toBe(0)
  })
})

/** A supplier invoice of `total` (any sign) registered on `registrationId`. */
async function seedSupplierInvoice(
  company: Seeded,
  supplierId: string,
  total: number,
  registrationId: string,
  isCreditNote = false,
): Promise<string> {
  const id = randomUUID()
  const arrivalNumber = nextSeq()
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
        invoice_date, due_date, received_date, status, currency, subtotal, vat_amount, total,
        paid_amount, remaining_amount, vat_treatment, reverse_charge, is_credit_note, registration_journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, $6, '2026-02-01', '2099-05-01', '2026-02-01', $7, 'SEK', $8, 0, $8,
             0, $9, 'exempt', false, $10, $11)`,
    [
      id, company.userId, company.companyId, supplierId, arrivalNumber, `LF-${arrivalNumber}`,
      // A flagged credit note is never a payable (supplier_invoices_credit_note_not_payable).
      isCreditNote ? 'credited' : 'registered', total, isCreditNote ? 0 : total, isCreditNote, registrationId,
    ],
  )
  return id
}

async function seedSupplier(company: Seeded): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, default_currency)
     VALUES ($1, $2, $3, 'Leverantören AB', 'swedish_business', 'SEK')`,
    [id, company.userId, company.companyId],
  )
  return id
}

async function linkSupplier(company: Seeded, invoiceId: string, voucherId: string): Promise<LinkResult> {
  const { rows } = await getPool().query<{ result: LinkResult }>(
    'SELECT public.link_supplier_invoice_to_voucher($1, $2, $3, $4) AS result',
    [invoiceId, voucherId, company.userId, company.companyId],
  )
  return rows[0]!.result
}

describe('link_supplier_invoice_to_voucher: the registration of a supplier\'s own credit', () => {
  it('is refused as another invoice\'s payment while the credit is an invoice of its own', async () => {
    const company = await seedAccrualCompany()
    const supplierId = await seedSupplier(company)
    const creditEntry = await post(company, [['2440', 1000, 0], ['6212', 0, 1000]])
    const creditId = await seedSupplierInvoice(company, supplierId, -1000, creditEntry)
    const invoiceId = await seedSupplierInvoice(
      company, supplierId, 1000, await post(company, [['6212', 1000, 0], ['2440', 0, 1000]]),
    )

    expect(await linkSupplier(company, invoiceId, creditEntry)).toMatchObject({ ok: false, code: 'LINK_SI_VOUCHER_OPEN_CREDIT' })

    const { rows } = await getPool().query<{ id: string; remaining: number }>(
      'SELECT id, remaining_amount::float8 AS remaining FROM public.supplier_invoices WHERE id = ANY($1::uuid[])',
      [[creditId, invoiceId]],
    )
    expect(new Map(rows.map((r) => [r.id, r.remaining]))).toEqual(new Map([[creditId, -1000], [invoiceId, 1000]]))
  })

  it('links as before for a flagged credit note, which has no balance of its own', async () => {
    const company = await seedAccrualCompany()
    const supplierId = await seedSupplier(company)
    const creditEntry = await post(company, [['2440', 1000, 0], ['6212', 0, 1000]])
    await seedSupplierInvoice(company, supplierId, 1000, creditEntry, true)
    const invoiceId = await seedSupplierInvoice(
      company, supplierId, 1000, await post(company, [['6212', 1000, 0], ['2440', 0, 1000]]),
    )

    expect(await linkSupplier(company, invoiceId, creditEntry)).toMatchObject({ ok: true, payment_amount: 1000 })
  })

  it('leaves an ordinary payment verifikat alone', async () => {
    const company = await seedAccrualCompany()
    const supplierId = await seedSupplier(company)
    const invoiceId = await seedSupplierInvoice(
      company, supplierId, 1000, await post(company, [['6212', 1000, 0], ['2440', 0, 1000]]),
    )
    const payment = await post(company, [['2440', 1000, 0], ['1930', 0, 1000]])

    expect(await linkSupplier(company, invoiceId, payment)).toMatchObject({ ok: true, payment_amount: 1000 })
  })
})
