/**
 * Migrations 20261201231000_customer_peppol_id and
 * 20261201231100_validate_customers_peppol_id.
 *
 * customers.peppol_id (Peppol-id) is a nullable column on the customer card:
 * NULL for every customer that existed before it (e-invoices go to scheme
 * 0007 and the org number), otherwise scheme:identifier as
 * parseCustomerPeppolId (lib/invoices/peppol-identifiers.ts) stores it.
 * customers_peppol_id_check refuses any other shape for every writer, and is
 * validated after a full replay. Written by a member of the company under RLS
 * like the rest of the card.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

const CONSTRAINT = 'customers_peppol_id_check'
const REFUSED = new RegExp(CONSTRAINT)

async function insertCustomer(companyId: string, userId: string, peppolId?: string | null): Promise<string> {
  const id = randomUUID()
  if (peppolId === undefined) {
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
       VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
      [id, userId, companyId],
    )
  } else {
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, peppol_id)
       VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', $4)`,
      [id, userId, companyId, peppolId],
    )
  }
  return id
}

async function peppolIdOf(customerId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ peppol_id: string | null }>(
    `SELECT peppol_id FROM public.customers WHERE id = $1`,
    [customerId],
  )
  return rows[0]!.peppol_id
}

describe('customers.peppol_id', () => {
  it('is validated after a full replay', async () => {
    const { rows } = await getPool().query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
       WHERE conname = $1 AND conrelid = 'public.customers'::regclass`,
      [CONSTRAINT],
    )
    expect(rows).toEqual([{ convalidated: true }])
  })

  it('is null on a customer written without one', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = await insertCustomer(companyId, userId)
    expect(await peppolIdOf(customerId)).toBeNull()
  })

  it('takes a GLN, an organisationsnummer, another scheme, and null', async () => {
    const { userId, companyId } = await seedCompany()
    for (const peppolId of ['0088:7300010000001', '0007:5566778899', '0204:04011000-1234512345-06', null]) {
      const customerId = await insertCustomer(companyId, userId, peppolId)
      expect(await peppolIdOf(customerId)).toBe(peppolId)
    }
  })

  it('refuses any other shape, on insert and on update', async () => {
    const { userId, companyId } = await seedCompany()
    for (const peppolId of [
      '',
      '7300010000001', // no scheme
      '88:7300010000001', // scheme not four digits
      '0088:730001000000', // GLN of 12 digits
      '0088:73000100000AB',
      '0007:556677-8899', // stored as digits only
      '0007:165566778899',
      '0088: 7300010000001',
      `0192:${'9'.repeat(65)}`,
    ]) {
      await expect(insertCustomer(companyId, userId, peppolId)).rejects.toThrow(REFUSED)
    }
    const customerId = await insertCustomer(companyId, userId, '0088:7300010000001')
    await expect(
      getPool().query(`UPDATE public.customers SET peppol_id = '0088:73' WHERE id = $1`, [customerId]),
    ).rejects.toThrow(REFUSED)
    expect(await peppolIdOf(customerId)).toBe('0088:7300010000001')
  })

  it('is written by a member of the company under RLS, and not by anyone else', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = await insertCustomer(companyId, userId)
    const stranger = await seedCompany()

    const own = await withUserContext(userId, (client) =>
      client.query(
        `UPDATE public.customers SET peppol_id = '0088:7300010000001' WHERE id = $1 RETURNING peppol_id`,
        [customerId],
      ),
    )
    expect(own.rows).toEqual([{ peppol_id: '0088:7300010000001' }])

    const foreign = await withUserContext(stranger.userId, (client) =>
      client.query(`UPDATE public.customers SET peppol_id = '0088:7300010000001' WHERE id = $1`, [customerId]),
    )
    expect(foreign.rowCount).toBe(0)
    // withUserContext rolls each transaction back: the member's write was
    // seen (RETURNING above), the stranger's touched no row, and the stored
    // value is still the default.
    expect(await peppolIdOf(customerId)).toBeNull()
  })
})
