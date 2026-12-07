/**
 * gnubok_list_customers answers each customer's address and phone, over a
 * real PostgREST. The columns are named inside `.select()`, which PostgREST
 * parses against the real table: a misspelled column is a 400 there and a
 * cheerful answer from every mocked client.
 *
 * Before, the list had city and country but no street address, postal code
 * or phone, so an agent rebuilding a customer register made one
 * gnubok_get_customer call per customer.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const listCustomers = tools.find((t) => t.name === 'gnubok_list_customers')!

type Listed = Array<Record<string, unknown>>

describe('gnubok_list_customers: address and phone', () => {
  let companyId: string
  let userId: string
  const withContact = randomUUID()
  const withoutContact = randomUUID()

  beforeAll(async () => {
    const seed = await seedCompany()
    companyId = seed.companyId
    userId = seed.userId
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, phone, address_line1, address_line2, postal_code, city, country)
       VALUES ($1, $2, $3, 'Adress AB', 'swedish_business', '08-123 456 78', 'Storgatan 12', 'c/o Kontoret', '123 45', 'Stockholm', 'SE')`,
      [withContact, userId, companyId],
    )
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type) VALUES ($1, $2, $3, 'Utan Adress AB', 'swedish_business')`,
      [withoutContact, userId, companyId],
    )
  })

  it('lists the street address, postal code and phone with the city', async () => {
    const answer = (await listCustomers.execute({}, companyId, userId, supabase as never)) as { customers: Listed; count: number }

    expect(answer.count).toBe(2)
    const byId = Object.fromEntries(answer.customers.map((c) => [c.id as string, c]))
    expect(byId[withContact]).toMatchObject({
      phone: '08-123 456 78',
      address_line1: 'Storgatan 12',
      address_line2: 'c/o Kontoret',
      postal_code: '123 45',
      city: 'Stockholm',
      country: 'SE',
    })
    expect(byId[withoutContact]).toMatchObject({ phone: null, address_line1: null, address_line2: null, postal_code: null })
  })

  it('answers the same fields on a page', async () => {
    const page = (await listCustomers.execute({ limit: 1 }, companyId, userId, supabase as never)) as { customers: Listed }

    expect(page.customers).toHaveLength(1)
    expect(Object.keys(page.customers[0])).toEqual(expect.arrayContaining(['phone', 'address_line1', 'address_line2', 'postal_code']))
  })
})
