/**
 * pg-real tests for 20261210231529_party_person_private_tin.sql: a person's
 * foreign tax identification number and the country that issued it (KU
 * fields 252, Text20B, and 076, a two-letter code; SFF 11 c §).
 *
 * Verifies:
 *   - both are kept as written and are NULL on a person without them;
 *   - a TIN over 20 characters, or an empty one, is refused;
 *   - a country that is not two capital letters is refused.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

type Company = { userId: string; companyId: string; fiscalPeriodId: string }

let company: Company

async function person(columns: { tin?: string | null; tin_country?: string | null } = {}): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.parties (id, company_id, user_id, display_name, kind, origin) VALUES ($1, $2, $3, 'Anna Ek', 'person', 'bolaget')`,
    [id, company.companyId, company.userId],
  )
  await getPool().query(
    `INSERT INTO public.party_person_private (party_id, company_id, city, country, tin, tin_country) VALUES ($1, $2, 'Oslo', 'NO', $3, $4)`,
    [id, company.companyId, columns.tin ?? null, columns.tin_country ?? null],
  )
  return id
}

beforeAll(async () => {
  company = await seedCompany()
})

describe('party_person_private: the TIN of a recipient living abroad', () => {
  it('keeps the TIN and its country, and leaves both NULL when none is given', async () => {
    const withTin = await person({ tin: '01017012345', tin_country: 'NO' })
    const without = await person()
    const { rows } = await getPool().query(
      `SELECT party_id, tin, tin_country FROM public.party_person_private WHERE party_id = ANY($1::uuid[]) ORDER BY tin NULLS LAST`,
      [[withTin, without]],
    )
    expect(rows).toEqual([
      { party_id: withTin, tin: '01017012345', tin_country: 'NO' },
      { party_id: without, tin: null, tin_country: null },
    ])
  })

  it('refuses a TIN over 20 characters or an empty one', async () => {
    await expect(person({ tin: 'X'.repeat(21), tin_country: 'NO' })).rejects.toThrow(/party_person_private_tin_length/)
    await expect(person({ tin: '', tin_country: 'NO' })).rejects.toThrow(/party_person_private_tin_length/)
  })

  it('refuses a country that is not two capital letters', async () => {
    await expect(person({ tin: '01017012345', tin_country: 'no' })).rejects.toThrow(/party_person_private_tin_country_code/)
    await expect(person({ tin: '01017012345', tin_country: 'NOR' })).rejects.toThrow(/party_person_private_tin_country_code/)
  })
})
