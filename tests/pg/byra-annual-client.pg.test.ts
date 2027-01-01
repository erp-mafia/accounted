import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember } from './fixtures'

/**
 * Covers 20270101104500_companies_byra_annual_client.
 *
 * companies gains byra_annual_client: the byrå marks a client company as a
 * year-end client, false unless it does. It belongs to the company's current
 * team, so moving the company clears it. From a user session the
 * companies_update policy decides who writes it: the byrå's owners and
 * admins, not a plain byrå member.
 */

async function insertByra(createdBy: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [id, createdBy])
  return id
}

async function insertTeamMember(teamId: string, role: 'admin' | 'member'): Promise<string> {
  const userId = await insertAuthUser()
  // team_member_sync_insert copies the membership into every company on the team.
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, $3)`, [teamId, userId, role])
  return userId
}

/** A client company on a byrå team, with the client's own owner. */
async function seedClient(): Promise<{ companyId: string; teamId: string }> {
  const teamId = await insertByra(await insertAuthUser())
  const clientOwnerId = await insertAuthUser()
  const companyId = randomUUID()
  await getPool().query(
    `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
    [companyId, clientOwnerId, teamId],
  )
  await insertCompanyMember({ companyId, userId: clientOwnerId, role: 'owner' })
  return { companyId, teamId }
}

async function isAnnual(companyId: string): Promise<boolean> {
  const { rows } = await getPool().query<{ byra_annual_client: boolean }>(
    `SELECT byra_annual_client FROM public.companies WHERE id = $1`,
    [companyId],
  )
  return rows[0]!.byra_annual_client
}

async function mark(companyId: string) {
  await getPool().query(`UPDATE public.companies SET byra_annual_client = true WHERE id = $1`, [companyId])
}

describe('companies.byra_annual_client', () => {
  it('is false for a company written without it, and never null', async () => {
    const { companyId } = await seedClient()
    expect(await isAnnual(companyId)).toBe(false)
    await expect(
      getPool().query(`UPDATE public.companies SET byra_annual_client = NULL WHERE id = $1`, [companyId]),
    ).rejects.toThrow(/null value/)
  })

  it('stays while the company stays on its team', async () => {
    const { companyId, teamId } = await seedClient()
    await mark(companyId)
    await getPool().query(`UPDATE public.companies SET name = 'Klient AB (nytt namn)', team_id = $2 WHERE id = $1`, [companyId, teamId])
    expect(await isAnnual(companyId)).toBe(true)
  })

  it('is cleared when the company changes team or leaves it', async () => {
    const { companyId } = await seedClient()
    const otherTeamId = await insertByra(await insertAuthUser())

    await mark(companyId)
    await getPool().query(`UPDATE public.companies SET team_id = $2 WHERE id = $1`, [companyId, otherTeamId])
    expect(await isAnnual(companyId)).toBe(false)

    await mark(companyId)
    await getPool().query(`UPDATE public.companies SET team_id = NULL WHERE id = $1`, [companyId])
    expect(await isAnnual(companyId)).toBe(false)
  })

  it('lets a byrå admin set it from a user session, and not a plain byrå member', async () => {
    const { companyId, teamId } = await seedClient()
    const update = (userId: string) =>
      withUserContext(userId, async (client) => {
        const res = await client.query(
          `UPDATE public.companies SET byra_annual_client = true WHERE id = $1 RETURNING byra_annual_client`,
          [companyId],
        )
        return res.rows
      })
    expect(await update(await insertTeamMember(teamId, 'member'))).toEqual([])
    expect(await update(await insertTeamMember(teamId, 'admin'))).toEqual([{ byra_annual_client: true }])
  })
})
