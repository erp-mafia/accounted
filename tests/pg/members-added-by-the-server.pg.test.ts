import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from '@/tests/pg/fixtures'

// Tests for 20261213121740_members_added_by_the_server.sql: a row in
// company_members or team_members is added by the server's own paths, the
// service role (an accepted invitation, the sign-up callback) and the SECURITY
// DEFINER functions that make a company or a team. No user session adds one.

const ADD_TO_COMPANY = `INSERT INTO public.company_members (company_id, user_id, role) VALUES ($1, $2, 'member')`
const ADD_TO_TEAM = `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'admin')`

/** A byrå team with an owner and an admin, and one client company. */
async function seedByra(): Promise<{ teamId: string; companyId: string; owner: string; admin: string }> {
  const { companyId } = await seedCompany()
  const owner = await insertAuthUser()
  const admin = await insertAuthUser()
  const teamId = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [
    teamId,
    owner,
  ])
  await getPool().query(`UPDATE public.companies SET team_id = $1 WHERE id = $2`, [teamId, companyId])
  await getPool().query(
    `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'admin')`,
    [teamId, owner, admin],
  )
  return { teamId, companyId, owner, admin }
}

async function membershipIn(companyId: string, userId: string): Promise<Array<{ role: string; source: string }>> {
  const { rows } = await getPool().query<{ role: string; source: string }>(
    `SELECT role, source FROM public.company_members WHERE company_id = $1 AND user_id = $2`,
    [companyId, userId],
  )
  return rows
}

describe('a user session adds no member', () => {
  it.each(['owner', 'admin'] as const)("refuses a company's %s", async (role) => {
    const { userId: owner, companyId } = await seedCompany()
    const session = role === 'owner' ? owner : await insertAuthUser()
    if (role === 'admin') await insertCompanyMember({ companyId, userId: session, role })
    const newcomer = await insertAuthUser()

    await expect(
      withUserContext(session, (c) => c.query(ADD_TO_COMPANY, [companyId, newcomer])),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it.each(['owner', 'admin'] as const)("refuses a team's %s", async (role) => {
    const byra = await seedByra()
    const newcomer = await insertAuthUser()

    await expect(
      withUserContext(byra[role], (c) => c.query(ADD_TO_TEAM, [byra.teamId, newcomer])),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('no policy admits an INSERT, and of the API roles only the service role may make one', async () => {
    const policies = await getPool().query(
      `SELECT tablename, policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename IN ('company_members', 'team_members') AND cmd IN ('INSERT', 'ALL')`,
    )
    expect(policies.rows).toEqual([])

    const { rows } = await getPool().query<{ relation: string; grantee: string }>(
      `SELECT t.relation, r.grantee
         FROM unnest(ARRAY['company_members', 'team_members']) AS t(relation),
              unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r(grantee)
        WHERE has_table_privilege(r.grantee, 'public.' || t.relation, 'INSERT')
        ORDER BY 1, 2`,
    )
    expect(rows).toEqual([
      { relation: 'company_members', grantee: 'service_role' },
      { relation: 'team_members', grantee: 'service_role' },
    ])
  })
})

describe('the paths that add a member still do', () => {
  it('the service role adds one to a company (an accepted invitation)', async () => {
    const { companyId } = await seedCompany()
    const invited = await insertAuthUser()

    await runAsServiceRole((c) => c.query(ADD_TO_COMPANY, [companyId, invited]))
    expect(await membershipIn(companyId, invited)).toEqual([{ role: 'member', source: 'direct' }])
  })

  it("the service role adds one to a team, and the team's companies get them too", async () => {
    const byra = await seedByra()
    const invited = await insertAuthUser()

    await runAsServiceRole((c) => c.query(ADD_TO_TEAM, [byra.teamId, invited]))
    expect(await membershipIn(byra.companyId, invited)).toEqual([{ role: 'admin', source: 'team' }])
  })

  it('a person who makes a company from their own session is its owner', async () => {
    const person = await insertAuthUser()

    const members = await withUserContext(person, async (c) => {
      const team = await c.query<{ id: string }>(`SELECT public.ensure_user_team() AS id`)
      const company = await c.query<{ id: string }>(
        `SELECT public.create_company_with_owner('Eget AB', 'aktiebolag', false, $1) AS id`,
        [team.rows[0]!.id],
      )
      const { rows } = await c.query<{ user_id: string; role: string }>(
        `SELECT user_id, role FROM public.company_members WHERE company_id = $1`,
        [company.rows[0]!.id],
      )
      return rows
    })
    expect(members).toEqual([{ user_id: person, role: 'owner' }])
  })
})
