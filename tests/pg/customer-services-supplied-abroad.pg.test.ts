/**
 * Migrations 20261204141000_customer_services_supplied_abroad and
 * 20261204141100_validate_customers_services_supplied_abroad.
 *
 * customers.services_supplied_abroad (Tjänster utomlands, ML 6 kap. 58-59
 * §§) is false for every customer that existed before it and for one written
 * without it. customers_services_supplied_abroad_check lets only a private
 * person (customer_type individual) hold it, for every writer, on insert and
 * on update, and is validated after a full replay. The country rule (outside
 * the EU) is the application's (lib/vat/services-supplied-abroad.ts). Written
 * by a member of the company under RLS like the rest of the card.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

const CONSTRAINT = 'customers_services_supplied_abroad_check'
const REFUSED = new RegExp(CONSTRAINT)

async function insertCustomer(
  companyId: string,
  userId: string,
  customerType: string,
  servicesSuppliedAbroad?: boolean,
): Promise<string> {
  const id = randomUUID()
  if (servicesSuppliedAbroad === undefined) {
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country)
       VALUES ($1, $2, $3, 'Kund', $4, 'US')`,
      [id, userId, companyId, customerType],
    )
  } else {
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country, services_supplied_abroad)
       VALUES ($1, $2, $3, 'Kund', $4, 'US', $5)`,
      [id, userId, companyId, customerType, servicesSuppliedAbroad],
    )
  }
  return id
}

async function servicesSuppliedAbroadOf(customerId: string): Promise<boolean> {
  const { rows } = await getPool().query<{ services_supplied_abroad: boolean }>(
    `SELECT services_supplied_abroad FROM public.customers WHERE id = $1`,
    [customerId],
  )
  return rows[0]!.services_supplied_abroad
}

describe('customers.services_supplied_abroad', () => {
  it('is validated after a full replay', async () => {
    const { rows } = await getPool().query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
       WHERE conname = $1 AND conrelid = 'public.customers'::regclass`,
      [CONSTRAINT],
    )
    expect(rows).toEqual([{ convalidated: true }])
  })

  it('is false on a customer written without it, and never null', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = await insertCustomer(companyId, userId, 'individual')
    expect(await servicesSuppliedAbroadOf(customerId)).toBe(false)
    await expect(
      getPool().query(`UPDATE public.customers SET services_supplied_abroad = NULL WHERE id = $1`, [customerId]),
    ).rejects.toThrow(/null value/)
  })

  it('is held by a private person', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = await insertCustomer(companyId, userId, 'individual', true)
    expect(await servicesSuppliedAbroadOf(customerId)).toBe(true)
  })

  it('refuses it on every business type, on insert and on update', async () => {
    const { userId, companyId } = await seedCompany()
    for (const customerType of ['swedish_business', 'eu_business', 'non_eu_business']) {
      await expect(insertCustomer(companyId, userId, customerType, true)).rejects.toThrow(REFUSED)
      const customerId = await insertCustomer(companyId, userId, customerType, false)
      await expect(
        getPool().query(`UPDATE public.customers SET services_supplied_abroad = true WHERE id = $1`, [customerId]),
      ).rejects.toThrow(REFUSED)
      expect(await servicesSuppliedAbroadOf(customerId)).toBe(false)
    }
  })

  it('refuses a type change away from individual that keeps it, and takes one that clears it', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = await insertCustomer(companyId, userId, 'individual', true)
    await expect(
      getPool().query(`UPDATE public.customers SET customer_type = 'non_eu_business' WHERE id = $1`, [customerId]),
    ).rejects.toThrow(REFUSED)
    await getPool().query(
      `UPDATE public.customers SET customer_type = 'non_eu_business', services_supplied_abroad = false WHERE id = $1`,
      [customerId],
    )
    expect(await servicesSuppliedAbroadOf(customerId)).toBe(false)
  })

  it('is written by a member of the company under RLS, and not by anyone else', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = await insertCustomer(companyId, userId, 'individual')
    const stranger = await seedCompany()

    const own = await withUserContext(userId, (client) =>
      client.query(
        `UPDATE public.customers SET services_supplied_abroad = true WHERE id = $1 RETURNING services_supplied_abroad`,
        [customerId],
      ),
    )
    expect(own.rows).toEqual([{ services_supplied_abroad: true }])

    const foreign = await withUserContext(stranger.userId, (client) =>
      client.query(`UPDATE public.customers SET services_supplied_abroad = true WHERE id = $1`, [customerId]),
    )
    expect(foreign.rowCount).toBe(0)
    // withUserContext rolls each transaction back: the member's write was
    // seen (RETURNING above), the stranger's touched no row, and the stored
    // value is still the default.
    expect(await servicesSuppliedAbroadOf(customerId)).toBe(false)
  })
})
