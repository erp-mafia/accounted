/**
 * Migration 20261227160000_invoice_deduction_buyers.
 *
 * invoices.deduction_buyers holds the buyers who share one skattereduktion.
 * The CHECK is what makes it safe for code that does not know the list: with
 * a list there is never a single buyer beside it who would then claim it all.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

const buyer = (name: string, share_bp: number | null = null) => ({
  id: randomUUID(),
  name,
  personnummer_encrypted: `sealed-${name}`,
  personnummer_last4: '0000',
  share_bp,
})

async function insertInvoice(
  columns: { deduction_buyers?: unknown; deduction_personnummer_encrypted?: string; deduction_personnummer_last4?: string },
): Promise<{ id: string; userId: string }> {
  const { userId, companyId } = await seedCompany()
  const customerId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Kund', 'individual')`,
    [customerId, userId, companyId],
  )
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_date, due_date, status, currency,
       subtotal, vat_amount, total, vat_treatment, deduction_buyers, deduction_personnummer_encrypted,
       deduction_personnummer_last4)
     VALUES ($1, $2, $3, $4, '2026-12-01', '2026-12-31', 'draft', 'SEK', 1000, 250, 1250, 'standard', $5::jsonb, $6, $7)`,
    [
      id,
      userId,
      companyId,
      customerId,
      columns.deduction_buyers === undefined ? null : JSON.stringify(columns.deduction_buyers),
      columns.deduction_personnummer_encrypted ?? null,
      columns.deduction_personnummer_last4 ?? null,
    ],
  )
  return { id, userId }
}

const refused = /invoices_deduction_buyers_shape/

describe('invoices.deduction_buyers', () => {
  it('is null on an invoice written without it, with or without a single buyer', async () => {
    const { id } = await insertInvoice({ deduction_personnummer_encrypted: 'sealed', deduction_personnummer_last4: '0000' })
    const { rows } = await getPool().query(`SELECT deduction_buyers FROM public.invoices WHERE id = $1`, [id])
    expect(rows[0].deduction_buyers).toBeNull()
  })

  it('takes two to ten buyers', async () => {
    const two = [buyer('A', 6000), buyer('B', 4000)]
    const { id } = await insertInvoice({ deduction_buyers: two })
    const { rows } = await getPool().query(`SELECT deduction_buyers FROM public.invoices WHERE id = $1`, [id])
    expect(rows[0].deduction_buyers).toEqual(two)
    await insertInvoice({ deduction_buyers: Array.from({ length: 10 }, (_, i) => buyer(`B${i}`)) })
  })

  it.each([
    ['an empty list', []],
    ['one buyer', [buyer('A')]],
    ['eleven buyers', Array.from({ length: 11 }, (_, i) => buyer(`B${i}`))],
    ['an object', { a: 1, b: 2 }],
    ['a json null', null],
  ])('refuses %s', async (_name, deduction_buyers) => {
    await expect(insertInvoice({ deduction_buyers })).rejects.toThrow(refused)
  })

  it('never stands beside a single buyer, on insert or on update', async () => {
    const both = [buyer('A'), buyer('B')]
    await expect(insertInvoice({ deduction_buyers: both, deduction_personnummer_encrypted: 'sealed' })).rejects.toThrow(refused)
    await expect(insertInvoice({ deduction_buyers: both, deduction_personnummer_last4: '0000' })).rejects.toThrow(refused)
    const { id } = await insertInvoice({ deduction_buyers: both })
    await expect(
      getPool().query(`UPDATE public.invoices SET deduction_personnummer_encrypted = 'sealed' WHERE id = $1`, [id]),
    ).rejects.toThrow(refused)
  })

  it('is written by a member of the company under RLS, and not by anyone else', async () => {
    const { id, userId } = await insertInvoice({})
    const list = JSON.stringify([buyer('A'), buyer('B')])
    const own = await withUserContext(userId, (client) =>
      client.query(`UPDATE public.invoices SET deduction_buyers = $2::jsonb WHERE id = $1`, [id, list]),
    )
    expect(own.rowCount).toBe(1)
    const stranger = await seedCompany()
    const foreign = await withUserContext(stranger.userId, (client) =>
      client.query(`UPDATE public.invoices SET deduction_buyers = NULL WHERE id = $1`, [id]),
    )
    expect(foreign.rowCount).toBe(0)
  })
})
