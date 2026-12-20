import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, seedCompany } from '@/tests/pg/fixtures'
import { getClient, getPool } from '@/tests/pg/setup'

// pg-real coverage for 20261219221500_company_payment_signers (#4960): the
// number a person typed at a payment signing is kept per person and company,
// is never written for someone who is not a member, goes with the membership,
// and is out of reach for every browser session.

async function remember(companyId: string, userId: string, value = 'enc:v1:test') {
  await getPool().query(
    `INSERT INTO public.company_payment_signers (company_id, user_id, personal_number_enc) VALUES ($1, $2, $3)
     ON CONFLICT (company_id, user_id) DO UPDATE SET personal_number_enc = EXCLUDED.personal_number_enc`,
    [companyId, userId, value],
  )
}

async function remembered(userId: string) {
  const { rows } = await getPool().query<{ company_id: string; personal_number_enc: string }>(
    `SELECT company_id, personal_number_enc FROM public.company_payment_signers WHERE user_id = $1 ORDER BY personal_number_enc`,
    [userId],
  )
  return rows
}

/** One person who works in two companies. */
async function consultantInTwo() {
  const first = await seedCompany()
  const second = await seedCompany()
  const userId = await insertAuthUser()
  await insertCompanyMember({ companyId: first.companyId, userId, role: 'member' })
  await insertCompanyMember({ companyId: second.companyId, userId, role: 'member' })
  return { userId, first: first.companyId, second: second.companyId }
}

describe('company_payment_signers.pg', () => {
  it('keeps one number per company, the one typed last', async () => {
    const { userId, first, second } = await consultantInTwo()
    await remember(first, userId, 'enc:v1:a')
    await remember(first, userId, 'enc:v1:c')
    expect(await remembered(userId)).toEqual([{ company_id: first, personal_number_enc: 'enc:v1:c' }])

    await remember(second, userId, 'enc:v1:b')
    expect(await remembered(userId)).toEqual([
      { company_id: second, personal_number_enc: 'enc:v1:b' },
      { company_id: first, personal_number_enc: 'enc:v1:c' },
    ])
  })

  it('goes when the person leaves that company, and only there', async () => {
    const { userId, first, second } = await consultantInTwo()
    await remember(first, userId, 'enc:v1:a')
    await remember(second, userId, 'enc:v1:b')
    await getPool().query(`DELETE FROM public.company_members WHERE company_id = $1 AND user_id = $2`, [first, userId])
    expect(await remembered(userId)).toEqual([{ company_id: second, personal_number_enc: 'enc:v1:b' }])
  })

  it('refuses a person who is not a member of the company', async () => {
    const { companyId } = await seedCompany()
    const stranger = await insertAuthUser()
    await expect(remember(companyId, stranger)).rejects.toMatchObject({ code: '23503' })
  })

  it('is written and read by the service role, and by no browser session', async () => {
    const { userId, companyId } = await seedCompany()
    const client = await getClient()
    const as = async (role: string, sql: string) => {
      await client.query('BEGIN')
      try {
        await client.query(`SET LOCAL ROLE ${role}`)
        return (await client.query(sql, sql.includes('$1') ? [companyId, userId] : [])).rowCount
      } finally {
        await client.query('ROLLBACK').catch(() => {})
      }
    }
    const insert = `INSERT INTO public.company_payment_signers (company_id, user_id, personal_number_enc) VALUES ($1, $2, 'enc:v1:test')`
    const read = 'SELECT 1 FROM public.company_payment_signers'
    try {
      expect(await as('service_role', insert)).toBe(1)
      await expect(as('service_role', read)).resolves.toEqual(expect.any(Number))
      for (const role of ['anon', 'authenticated']) {
        await expect(as(role, read)).rejects.toThrow(/permission denied/i)
        await expect(as(role, insert)).rejects.toThrow(/permission denied/i)
      }
    } finally {
      client.release()
    }
  })
})
