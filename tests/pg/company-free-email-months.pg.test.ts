import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember, setActiveCompany } from './fixtures'

/**
 * Migration 20261209100347: the free plan's monthly emails
 * (src/lib/usage/free-email.ts). Each email claims its place with
 * claim_free_emails just before the provider is called; a refused send gives
 * it back with release_free_emails. Pinned against a real Postgres because
 * the point is the row lock: sends at the same moment must never pass the
 * limit together, which no mocked client can show.
 */

async function seed(): Promise<{ userId: string; companyId: string }> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId })
  await setActiveCompany(userId, companyId)
  return { userId, companyId }
}

function claim(companyId: string, period: string, count: number, included = 25): Promise<number | null> {
  return runAsServiceRole(async (client: PoolClient) => {
    const res = await client.query<{ sent: number | null }>(
      'SELECT public.claim_free_emails($1::uuid, $2, $3, $4) AS sent',
      [companyId, period, count, included],
    )
    return res.rows[0]!.sent
  })
}

function release(companyId: string, period: string, count: number): Promise<void> {
  return runAsServiceRole(async (client: PoolClient) => {
    await client.query('SELECT public.release_free_emails($1::uuid, $2, $3)', [companyId, period, count])
  })
}

async function sent(companyId: string, period: string): Promise<number | null> {
  const res = await getPool().query<{ sent: number }>(
    'SELECT sent FROM public.company_free_email_months WHERE company_id = $1 AND period = $2',
    [companyId, period],
  )
  return res.rows[0]?.sent ?? null
}

describe('company_free_email_months.pg', () => {
  it('claims up to the month\'s limit and refuses the claim past it, changing nothing', async () => {
    const { companyId } = await seed()

    expect(await claim(companyId, '2026-12', 20)).toBe(20)
    expect(await claim(companyId, '2026-12', 5)).toBe(25)
    expect(await claim(companyId, '2026-12', 1)).toBeNull()
    expect(await sent(companyId, '2026-12')).toBe(25)
  })

  it('refuses a run that needs more than is left, whole', async () => {
    const { companyId } = await seed()

    expect(await claim(companyId, '2026-12', 22)).toBe(22)
    expect(await claim(companyId, '2026-12', 8)).toBeNull()
    expect(await sent(companyId, '2026-12')).toBe(22)
    expect(await claim(companyId, '2026-12', 3)).toBe(25)
  })

  it('never lets claims at the same moment pass the limit together', async () => {
    const { companyId } = await seed()

    const results = await Promise.all(Array.from({ length: 40 }, () => claim(companyId, '2026-12', 1)))

    expect(results.filter((r) => r !== null)).toHaveLength(25)
    expect(await sent(companyId, '2026-12')).toBe(25)
  })

  it('gives places back, never below zero', async () => {
    const { companyId } = await seed()
    await claim(companyId, '2026-12', 25)

    await release(companyId, '2026-12', 2)
    expect(await sent(companyId, '2026-12')).toBe(23)
    expect(await claim(companyId, '2026-12', 2)).toBe(25)

    await release(companyId, '2026-12', 100)
    expect(await sent(companyId, '2026-12')).toBe(0)
  })

  it('counts each company and month apart', async () => {
    const a = await seed()
    const b = await seed()
    await claim(a.companyId, '2026-12', 25)

    expect(await claim(a.companyId, '2027-01', 1)).toBe(1)
    expect(await claim(b.companyId, '2026-12', 1)).toBe(1)
  })

  it('refuses a claim of nothing', async () => {
    const { companyId } = await seed()
    await expect(claim(companyId, '2026-12', 0)).rejects.toMatchObject({ code: '22023' })
  })

  it('lets a member read the company\'s count but never write it or claim', async () => {
    const { userId, companyId } = await seed()
    await claim(companyId, '2026-12', 3)

    const read = await withUserContext(userId, async (client) =>
      (await client.query<{ sent: number }>('SELECT sent FROM public.company_free_email_months WHERE company_id = $1', [companyId])).rows,
    )
    expect(read).toEqual([{ sent: 3 }])

    await expect(
      withUserContext(userId, (client) =>
        client.query('UPDATE public.company_free_email_months SET sent = 0 WHERE company_id = $1', [companyId]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
    await expect(
      withUserContext(userId, (client) => client.query('SELECT public.claim_free_emails($1::uuid, $2, 1, 1000)', [companyId, '2026-12'])),
    ).rejects.toMatchObject({ code: '42501' })
    await expect(
      withUserContext(userId, (client) => client.query('SELECT public.release_free_emails($1::uuid, $2, 3)', [companyId, '2026-12'])),
    ).rejects.toMatchObject({ code: '42501' })
    expect(await sent(companyId, '2026-12')).toBe(3)
  })

  it('shows another company\'s count to no member', async () => {
    const a = await seed()
    const b = await seed()
    await claim(b.companyId, '2026-12', 4)

    const read = await withUserContext(a.userId, async (client) =>
      (await client.query('SELECT sent FROM public.company_free_email_months WHERE company_id = $1', [b.companyId])).rows,
    )
    expect(read).toEqual([])
  })
})
