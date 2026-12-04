/**
 * Migration 20261203230100_invoice_item_amount_only: a row that prints only
 * its description and amount. Off for every row written without it, so no
 * issued invoice changes, and a plain on/off.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

async function seedInvoice(): Promise<string> {
  const { userId, companyId } = await seedCompany()
  const customerId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
    [customerId, userId, companyId],
  )
  const invoiceId = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_date, due_date, currency)
     VALUES ($1, $2, $3, $4, '2026-12-01', '2026-12-31', 'SEK')`,
    [invoiceId, userId, companyId, customerId],
  )
  return invoiceId
}

async function insertLine(invoiceId: string, amountOnly?: boolean | null): Promise<string> {
  const itemId = randomUUID()
  const columns = amountOnly === undefined ? '' : ', amount_only'
  const values = amountOnly === undefined ? '' : ', $3'
  await getPool().query(
    `INSERT INTO public.invoice_items (id, invoice_id, sort_order, description, quantity, unit, unit_price,
       line_total, vat_rate, vat_amount${columns})
     VALUES ($1, $2, 0, 'Fast pris enligt offert', 1, 'st', 30000, 30000, 25, 7500${values})`,
    amountOnly === undefined ? [itemId, invoiceId] : [itemId, invoiceId, amountOnly],
  )
  return itemId
}

async function amountOnlyOf(itemId: string): Promise<boolean> {
  const { rows } = await getPool().query<{ amount_only: boolean }>(
    `SELECT amount_only FROM public.invoice_items WHERE id = $1`,
    [itemId],
  )
  return rows[0]!.amount_only
}

describe('invoice_items.amount_only (pg)', () => {
  it('is off on a row written without it', async () => {
    const invoiceId = await seedInvoice()
    expect(await amountOnlyOf(await insertLine(invoiceId))).toBe(false)
  })

  it('stores the mark', async () => {
    const invoiceId = await seedInvoice()
    expect(await amountOnlyOf(await insertLine(invoiceId, true))).toBe(true)
  })

  it('refuses null: the PDF reads a plain on/off', async () => {
    const invoiceId = await seedInvoice()
    await expect(insertLine(invoiceId, null)).rejects.toMatchObject({ code: '23502' })
  })
})
