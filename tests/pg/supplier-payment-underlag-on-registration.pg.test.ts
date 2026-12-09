import { randomUUID } from 'crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany, insertPostedJournalEntry, insertTransaction } from './fixtures'

/**
 * A supplier invoice's payment verifikat is backed by the documents on the
 * invoice's registration verifikat (BFL 5 kap 7 §, hänvisning till underlag;
 * migration 20261209151347).
 *
 * The invoice page's underlag list links the files it adds to the
 * registration verifikat, so an invoice registered without its file keeps
 * document_id NULL while its contract sits on the registration. The payment
 * used to warn "Underlag saknas" on every surface. One direction only: a
 * document on a payment (the bank's receipt) never backs the registration,
 * and a struck or superseded document backs nothing.
 *
 * Every surface reaches the same verdict: the dashboard badge
 * (verifikat_without_documents), the verifikat list's filter
 * (list_verifikat_missing_underlag) and the bank rows
 * (transactions_without_documents).
 */

async function verifikatSurface(companyId: string): Promise<string[]> {
  const { rows } = await getPool().query<{ r: { ok: boolean; verifikat?: { journal_entry_id: string }[] } }>(
    `SELECT public.verifikat_without_documents($1, NULL, 0, 100, 0) AS r`,
    [companyId],
  )
  expect(rows[0].r.ok).toBe(true)
  return (rows[0].r.verifikat ?? []).map((v) => v.journal_entry_id).sort()
}

async function missingListIds(companyId: string): Promise<string[]> {
  const { rows } = await getPool().query<{ r: { ok: boolean; ids: string[] } }>(
    `SELECT public.list_verifikat_missing_underlag($1, p_limit => 1000) AS r`,
    [companyId],
  )
  expect(rows[0].r.ok).toBe(true)
  return [...rows[0].r.ids].sort()
}

async function transactionsSurface(companyId: string): Promise<string[]> {
  const { rows } = await getPool().query<{ r: { ok: boolean; transactions?: { journal_entry_id: string }[] } }>(
    `SELECT public.transactions_without_documents($1, NULL, 100, 0) AS r`,
    [companyId],
  )
  expect(rows[0].r.ok).toBe(true)
  return (rows[0].r.transactions ?? []).map((t) => t.journal_entry_id).sort()
}

describe('a supplier payment is backed by the documents on its registration verifikat', () => {
  let userId: string
  let companyId: string
  let fiscalPeriodId: string
  let voucher = 0
  let arrival = 0

  const entry = (sourceType: 'supplier_invoice_registered' | 'supplier_invoice_paid') => {
    voucher += 1
    return insertPostedJournalEntry({
      userId,
      companyId,
      fiscalPeriodId,
      voucherNumber: voucher,
      entryDate: `2026-06-${String(voucher).padStart(2, '0')}`,
      description: `${sourceType} ${voucher}`,
      sourceType,
      lines: [
        { accountNumber: '1930', debitAmount: voucher * 100, creditAmount: 0 },
        { accountNumber: '3001', debitAmount: 0, creditAmount: voucher * 100 },
      ],
    })
  }

  /** A payment verifikat with the bank row that booked it. */
  const payment = async () => {
    const id = await entry('supplier_invoice_paid')
    // The row's amount and day are the verifikat's bank line.
    await insertTransaction({
      userId,
      companyId,
      journalEntryId: id,
      date: `2026-06-${String(voucher).padStart(2, '0')}`,
      amount: voucher * 100,
    })
    return id
  }

  const attach = async (journalEntryId: string, opts: { current?: boolean } = {}) => {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.document_attachments
         (id, user_id, company_id, journal_entry_id, file_name, mime_type,
          file_size_bytes, storage_path, sha256_hash, upload_source, is_current_version)
       VALUES ($1, $2, $3, $4, 'hyresavtal.pdf', 'application/pdf', 1024, $5, $6, 'file_upload', $7)`,
      [
        id,
        userId,
        companyId,
        journalEntryId,
        `documents/${companyId}/${id}.pdf`,
        randomUUID().replace(/-/g, '').padEnd(64, '0'),
        opts.current ?? true,
      ],
    )
    return id
  }

  const strike = (documentId: string) =>
    getPool().query(
      `UPDATE public.document_attachments
          SET link_struck_at = now(), link_struck_by = $2, link_struck_reason = 'Hör till en annan verifikation', link_struck_copy_id = NULL
        WHERE id = $1`,
      [documentId, userId],
    )

  /** An invoice registered without its file: document_id NULL. */
  const invoice = async (registrationId: string, paymentId: string | null) => {
    arrival += 1
    const id = randomUUID()
    const supplierId = randomUUID()
    await getPool().query(
      `INSERT INTO public.suppliers (id, user_id, company_id, name) VALUES ($1, $2, $3, $4)`,
      [supplierId, userId, companyId, `Hyresvärd ${arrival}`],
    )
    await getPool().query(
      `INSERT INTO public.supplier_invoices
         (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
          invoice_date, due_date, total, remaining_amount,
          registration_journal_entry_id, payment_journal_entry_id, document_id)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-06-01', '2026-06-30', 4800, 4800, $7, $8, NULL)`,
      [id, userId, companyId, supplierId, arrival, `HYRA-${arrival}`, registrationId, paymentId],
    )
    return id
  }

  const partPayment = (supplierInvoiceId: string, journalEntryId: string) =>
    getPool().query(
      `INSERT INTO public.supplier_invoice_payments
         (user_id, company_id, supplier_invoice_id, payment_date, amount, journal_entry_id)
       VALUES ($1, $2, $3, '2026-06-25', 2400, $4)`,
      [userId, companyId, supplierInvoiceId, journalEntryId],
    )

  // Covered: the contract on the registration backs both payments.
  let reg: string
  let pay: string
  let partPay: string
  // A receipt on the payment does not back the registration.
  let regEmpty: string
  let payWithReceipt: string
  // A struck link on the registration backs nothing.
  let regStruck: string
  let payOfStruck: string
  // Nor does a superseded version.
  let regSuperseded: string
  let payOfSuperseded: string

  beforeAll(async () => {
    const s = await seedCompany()
    userId = s.userId
    companyId = s.companyId
    fiscalPeriodId = s.fiscalPeriodId

    reg = await entry('supplier_invoice_registered')
    pay = await payment()
    partPay = await payment()
    await attach(reg)
    const rent = await invoice(reg, pay)
    await partPayment(rent, partPay)

    regEmpty = await entry('supplier_invoice_registered')
    payWithReceipt = await payment()
    await attach(payWithReceipt)
    await invoice(regEmpty, payWithReceipt)

    regStruck = await entry('supplier_invoice_registered')
    payOfStruck = await payment()
    await strike(await attach(regStruck))
    await invoice(regStruck, payOfStruck)

    regSuperseded = await entry('supplier_invoice_registered')
    payOfSuperseded = await payment()
    await attach(regSuperseded, { current: false })
    await invoice(regSuperseded, payOfSuperseded)
  })

  it('the dashboard badge: payments of an invoice whose registration holds its file are not missing', async () => {
    const missing = await verifikatSurface(companyId)
    expect(missing).not.toContain(pay)
    expect(missing).not.toContain(partPay)
    expect(missing).not.toContain(reg)
    expect(missing).not.toContain(payWithReceipt)
    expect(missing).toEqual([regEmpty, regStruck, payOfStruck, regSuperseded, payOfSuperseded].sort())
  })

  it('the verifikat list filter finds the same set as the badge', async () => {
    expect(await missingListIds(companyId)).toEqual(await verifikatSurface(companyId))
  })

  it('the bank rows: the payment rows backed through the registration are not missing', async () => {
    expect(await transactionsSurface(companyId)).toEqual([payOfStruck, payOfSuperseded].sort())
  })
})
