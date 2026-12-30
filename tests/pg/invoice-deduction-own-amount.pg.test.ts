/**
 * Migration 20261230004500_invoice_deduction_own_amount.
 *
 * invoices.deduction_own_amount is the ROT or RUT somebody stated for the
 * invoice. Null says that nobody did, so 0 must never stand for it.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

async function insertInvoice(deduction_own_amount?: number): Promise<number | null> {
  const { userId, companyId } = await seedCompany()
  const customerId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Kund', 'individual')`,
    [customerId, userId, companyId],
  )
  const { rows } = await getPool().query(
    `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_date, due_date, status, currency,
       subtotal, vat_amount, total, vat_treatment, deduction_own_amount)
     VALUES ($1, $2, $3, $4, '2026-12-01', '2026-12-31', 'draft', 'SEK', 1000, 250, 1250, 'standard', $5)
     RETURNING deduction_own_amount`,
    [randomUUID(), userId, companyId, customerId, deduction_own_amount ?? null],
  )
  return rows[0].deduction_own_amount
}

describe('invoices.deduction_own_amount', () => {
  it('holds a stated amount, and null when nobody stated one', async () => {
    expect(await insertInvoice(200)).toBe(200)
    expect(await insertInvoice()).toBeNull()
  })

  it.each([0, -200])('refuses %i', async (amount) => {
    await expect(insertInvoice(amount)).rejects.toThrow(/invoices_deduction_own_amount_positive/)
  })
})
