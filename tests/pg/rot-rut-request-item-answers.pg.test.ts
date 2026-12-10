/**
 * pg-real tests for 20261210204713_rot_rut_request_item_answers.sql: the two
 * answers a begäran om utbetalning states per ärende from 2027-01-01 (lag
 * 2009:194 9 § 6, lag 2020:1066 9 § 7), kept on the invoice's request item.
 *
 * Verifies:
 *   - the item keeps both answers as given, true and false alike;
 *   - an item that states none (a begäran made before 2027) has both NULL;
 *   - one answer without the other is refused by
 *     rot_rut_payout_request_items_answers_together.
 */
import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool } from './setup'
import { insertAuthUser, insertCompany } from './fixtures'

async function seedRequestAndInvoice(): Promise<{ requestId: string; invoiceId: string }> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  const customerId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Test Kund', 'individual')`,
    [customerId, userId, companyId],
  )
  const invoiceId = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoices
      (id, user_id, company_id, customer_id, invoice_date, due_date,
       currency, vat_treatment, vat_rate, deduction_total)
     VALUES ($1, $2, $3, $4, '2026-12-01', '2026-12-31', 'SEK', 'standard_25', 25, 3000)`,
    [invoiceId, userId, companyId, customerId],
  )
  const requestId = randomUUID()
  await getPool().query(
    `INSERT INTO public.rot_rut_payout_requests
      (id, company_id, user_id, deduction_type, name, status, requested_total, file_name)
     VALUES ($1, $2, $3, 'rot', 'ROT 2027-01-04', 'generated', 3000, 'rot_begaran_2027-01-04.xml')`,
    [requestId, companyId, userId],
  )
  return { requestId, invoiceId }
}

async function insertItem(
  requestId: string,
  invoiceId: string,
  answers: { underentreprenor?: boolean | null; bemanningsforetag?: boolean | null } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.rot_rut_payout_request_items
      (id, request_id, invoice_id, requested_amount, underentreprenor, bemanningsforetag)
     VALUES ($1, $2, $3, 3000, $4, $5)`,
    [id, requestId, invoiceId, answers.underentreprenor ?? null, answers.bemanningsforetag ?? null],
  )
  return id
}

async function readAnswers(itemId: string): Promise<{ underentreprenor: boolean | null; bemanningsforetag: boolean | null }> {
  const { rows } = await getPool().query(
    `SELECT underentreprenor, bemanningsforetag FROM public.rot_rut_payout_request_items WHERE id = $1`,
    [itemId],
  )
  return rows[0]
}

describe('rot/rut request items: the two answers of a begäran', () => {
  it('keeps both answers as the user gave them', async () => {
    const { requestId, invoiceId } = await seedRequestAndInvoice()
    const id = await insertItem(requestId, invoiceId, { underentreprenor: true, bemanningsforetag: false })
    expect(await readAnswers(id)).toEqual({ underentreprenor: true, bemanningsforetag: false })
  })

  it('leaves both NULL on an item that states none (a begäran made before 2027)', async () => {
    const { requestId, invoiceId } = await seedRequestAndInvoice()
    const id = await insertItem(requestId, invoiceId)
    expect(await readAnswers(id)).toEqual({ underentreprenor: null, bemanningsforetag: null })
  })

  it('refuses one answer without the other', async () => {
    const { requestId, invoiceId } = await seedRequestAndInvoice()
    await expect(insertItem(requestId, invoiceId, { underentreprenor: false })).rejects.toThrow(
      /rot_rut_payout_request_items_answers_together/,
    )
    await expect(insertItem(requestId, invoiceId, { bemanningsforetag: true })).rejects.toThrow(
      /rot_rut_payout_request_items_answers_together/,
    )
  })
})
