import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, runAsServiceRole } from '@/tests/pg/setup'
import { insertAuthUser, insertCompany, insertCompanyMember, seedCompany } from '@/tests/pg/fixtures'

// Tests for the migration member_removal_follows_the_routes: a user's own
// session removes the members that DELETE /api/company/members/[id] and
// DELETE /api/team/members/[id] remove for the same person, and no others. An
// owner who leaves a team that has another owner does it through the route.
// The second half goes through every other path that removes these rows: the
// policies must not stop one of them.

const FROM_COMPANY = `DELETE FROM public.company_members WHERE company_id = $1 AND user_id = $2`
const FROM_TEAM = `DELETE FROM public.team_members WHERE team_id = $1 AND user_id = $2`

/** Run as `role` with the claims of `userId` and COMMIT, so a row that was let go is gone. */
async function commitAs<T>(role: string, userId: string | null, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    if (userId) {
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: userId, role: 'authenticated' }),
      ])
      await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId])
      const uid = await client.query<{ uid: string | null }>(`SELECT auth.uid()::text AS uid`)
      if (uid.rows[0]?.uid !== userId) throw new Error(`auth.uid() is ${uid.rows[0]?.uid ?? 'NULL'}`)
    }
    await client.query(`SET LOCAL ROLE ${role}`)
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** Rows a person removes from their own session. */
async function removes(userId: string, sql: string, params: unknown[]): Promise<number> {
  return commitAs('authenticated', userId, async (c) => (await c.query(sql, params)).rowCount ?? 0)
}

async function companyRoles(companyId: string): Promise<Record<string, string>> {
  const { rows } = await getPool().query<{ user_id: string; role: string }>(
    `SELECT user_id, role FROM public.company_members WHERE company_id = $1`,
    [companyId],
  )
  return Object.fromEntries(rows.map((r) => [r.user_id, r.role]))
}

async function teamRoles(teamId: string): Promise<Record<string, string>> {
  const { rows } = await getPool().query<{ user_id: string; role: string }>(
    `SELECT user_id, role FROM public.team_members WHERE team_id = $1`,
    [teamId],
  )
  return Object.fromEntries(rows.map((r) => [r.user_id, r.role]))
}

/** A company with an owner, two admins, a member and a viewer, all added directly. */
async function seedStaffedCompany() {
  const { userId: owner, companyId } = await seedCompany()
  const [admin, otherAdmin, member, viewer] = [
    await insertAuthUser(),
    await insertAuthUser(),
    await insertAuthUser(),
    await insertAuthUser(),
  ]
  await insertCompanyMember({ companyId, userId: admin, role: 'admin' })
  await insertCompanyMember({ companyId, userId: otherAdmin, role: 'admin' })
  await insertCompanyMember({ companyId, userId: member, role: 'member' })
  await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
  return { companyId, owner, admin, otherAdmin, member, viewer }
}

/** A team with the given members, and one client company with an owner of its own. */
async function seedTeam<K extends string>(roles: Record<K, 'owner' | 'admin' | 'member'>, kind = 'byra') {
  const { userId: clientOwner, companyId } = await seedCompany()
  const teamId = randomUUID()
  const people = {} as Record<K, string>
  for (const name of Object.keys(roles) as K[]) people[name] = await insertAuthUser()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Team', $2, $3)`, [
    teamId,
    clientOwner,
    kind,
  ])
  await getPool().query(`UPDATE public.companies SET team_id = $1 WHERE id = $2`, [teamId, companyId])
  for (const name of Object.keys(roles) as K[]) {
    await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, $3)`, [
      teamId,
      people[name],
      roles[name],
    ])
  }
  return { teamId, companyId, clientOwner, people }
}

describe('a company member, from a user session', () => {
  it("an admin does not remove the owner's row", async () => {
    const s = await seedStaffedCompany()
    expect(await removes(s.admin, FROM_COMPANY, [s.companyId, s.owner])).toBe(0)
    expect((await companyRoles(s.companyId))[s.owner]).toBe('owner')
  })

  it("nor does another owner, and a statement for every row leaves the owners' rows", async () => {
    const s = await seedStaffedCompany()
    await getPool().query(`UPDATE public.company_members SET role = 'owner' WHERE company_id = $1 AND user_id = $2`, [
      s.companyId,
      s.otherAdmin,
    ])
    expect(await removes(s.owner, FROM_COMPANY, [s.companyId, s.otherAdmin])).toBe(0)
    expect(await removes(s.admin, `DELETE FROM public.company_members WHERE company_id = $1`, [s.companyId])).toBe(2)
    expect(await companyRoles(s.companyId)).toEqual({ [s.owner]: 'owner', [s.otherAdmin]: 'owner', [s.admin]: 'admin' })
  })

  it.each(['owner', 'admin'] as const)('the %s removes an admin, a member and a viewer', async (who) => {
    const s = await seedStaffedCompany()
    for (const target of [s.otherAdmin, s.member, s.viewer]) {
      expect(await removes(s[who], FROM_COMPANY, [s.companyId, target])).toBe(1)
    }
    expect(await companyRoles(s.companyId)).toEqual({ [s.owner]: 'owner', [s.admin]: 'admin' })
  })

  it.each(['owner', 'admin', 'member', 'viewer'] as const)('the %s does not remove their own row', async (who) => {
    const s = await seedStaffedCompany()
    expect(await removes(s[who], FROM_COMPANY, [s.companyId, s[who]])).toBe(0)
    expect(Object.keys(await companyRoles(s.companyId))).toHaveLength(5)
  })

  it.each(['member', 'viewer'] as const)('a %s removes nobody', async (who) => {
    const s = await seedStaffedCompany()
    expect(await removes(s[who], `DELETE FROM public.company_members WHERE company_id = $1`, [s.companyId])).toBe(0)
  })

  it('a row that came from the team stays while the person is in the team', async () => {
    const t = await seedTeam({ boss: 'owner', colleague: 'member' })
    expect(await removes(t.clientOwner, FROM_COMPANY, [t.companyId, t.people.colleague])).toBe(0)
    expect((await companyRoles(t.companyId))[t.people.colleague]).toBe('member')
  })

  it('an admin of one company removes nobody in another', async () => {
    const [one, other] = [await seedStaffedCompany(), await seedStaffedCompany()]
    expect(await removes(one.admin, FROM_COMPANY, [other.companyId, other.member])).toBe(0)
  })
})

describe('a team member, from a user session', () => {
  it("an admin does not remove an owner's row", async () => {
    const t = await seedTeam({ boss: 'owner', partner: 'owner', admin: 'admin' })
    expect(await removes(t.people.admin, FROM_TEAM, [t.teamId, t.people.boss])).toBe(0)
    expect((await teamRoles(t.teamId))[t.people.boss]).toBe('owner')
    expect((await companyRoles(t.companyId))[t.people.boss]).toBe('admin')
  })

  it('an owner removes another owner, and the last one stays', async () => {
    const t = await seedTeam({ boss: 'owner', partner: 'owner' })
    expect(await removes(t.people.boss, FROM_TEAM, [t.teamId, t.people.partner])).toBe(1)
    expect(await removes(t.people.boss, FROM_TEAM, [t.teamId, t.people.boss])).toBe(0)
    expect(await teamRoles(t.teamId)).toEqual({ [t.people.boss]: 'owner' })
  })

  it('one statement for the whole team leaves the owner who runs it', async () => {
    const t = await seedTeam({ boss: 'owner', partner: 'owner', admin: 'admin', colleague: 'member' })
    expect(await removes(t.people.boss, `DELETE FROM public.team_members WHERE team_id = $1`, [t.teamId])).toBe(3)
    expect(await teamRoles(t.teamId)).toEqual({ [t.people.boss]: 'owner' })
  })

  it.each(['boss', 'admin'] as const)("the %s removes a member, who leaves the team's companies too", async (who) => {
    const t = await seedTeam({ boss: 'owner', admin: 'admin', colleague: 'member' })
    expect((await companyRoles(t.companyId))[t.people.colleague]).toBe('member')
    expect(await removes(t.people[who], FROM_TEAM, [t.teamId, t.people.colleague])).toBe(1)
    expect(await companyRoles(t.companyId)).not.toHaveProperty(t.people.colleague)
  })

  it('an admin leaves, a member removes nobody', async () => {
    const t = await seedTeam({ boss: 'owner', admin: 'admin', colleague: 'member' })
    expect(await removes(t.people.colleague, `DELETE FROM public.team_members WHERE team_id = $1`, [t.teamId])).toBe(0)
    expect(await removes(t.people.admin, FROM_TEAM, [t.teamId, t.people.admin])).toBe(1)
    expect(await teamRoles(t.teamId)).toEqual({ [t.people.boss]: 'owner', [t.people.colleague]: 'member' })
  })

  it('a personal team is not changed', async () => {
    const t = await seedTeam({ boss: 'owner', colleague: 'member' }, 'personal')
    expect(await removes(t.people.boss, FROM_TEAM, [t.teamId, t.people.colleague])).toBe(0)
    expect(Object.keys(await teamRoles(t.teamId))).toHaveLength(2)
  })

  it('an owner of one team removes nobody in another', async () => {
    const [mine, other] = [await seedTeam({ boss: 'owner' }), await seedTeam({ boss: 'owner', partner: 'owner' })]
    expect(await removes(mine.people.boss, FROM_TEAM, [other.teamId, other.people.partner])).toBe(0)
    expect(Object.keys(await teamRoles(other.teamId))).toHaveLength(2)
  })
})

describe('the other paths that remove these rows still do, an owner row included', () => {
  it('the service role: the two routes, and the clean-up after a company that could not be made', async () => {
    const s = await seedStaffedCompany()
    const t = await seedTeam({ boss: 'owner', colleague: 'member' })
    await runAsServiceRole(async (c) => {
      expect((await c.query(`DELETE FROM public.company_members WHERE company_id = $1`, [s.companyId])).rowCount).toBe(5)
      expect((await c.query(`DELETE FROM public.team_members WHERE team_id = $1`, [t.teamId])).rowCount).toBe(2)
    })
    expect(await companyRoles(t.companyId)).toEqual({ [t.clientOwner]: 'owner' })
  })

  it('a company or a team that is deleted takes its rows with it', async () => {
    const owner = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: owner })
    await insertCompanyMember({ companyId, userId: owner, role: 'owner' })
    const t = await seedTeam({ boss: 'owner', colleague: 'member' })
    await getPool().query(`UPDATE public.companies SET team_id = NULL WHERE id = $1`, [t.companyId])

    await runAsServiceRole(async (c) => {
      expect((await c.query(`DELETE FROM public.companies WHERE id = $1`, [companyId])).rowCount).toBe(1)
      expect((await c.query(`DELETE FROM public.teams WHERE id = $1`, [t.teamId])).rowCount).toBe(1)
    })
    expect(await companyRoles(companyId)).toEqual({})
    expect(await teamRoles(t.teamId)).toEqual({})
  })

  it('a login that the auth server deletes takes its rows with it', async () => {
    const s = await seedStaffedCompany()
    const t = await seedTeam({ boss: 'owner', partner: 'owner' })
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [s.companyId, t.people.partner],
    )
    await commitAs('supabase_auth_admin', null, (c) =>
      c.query(`DELETE FROM auth.users WHERE id = $1`, [t.people.partner]),
    )
    expect(await teamRoles(t.teamId)).toEqual({ [t.people.boss]: 'owner' })
    expect(await companyRoles(t.companyId)).not.toHaveProperty(t.people.partner)
    expect(await companyRoles(s.companyId)).not.toHaveProperty(t.people.partner)
  })

  it('a person deletes their own account from their own session', async () => {
    const t = await seedTeam({ boss: 'owner', leaver: 'admin' })
    const ownCompany = await insertCompany({ createdBy: t.people.leaver })
    await insertCompanyMember({ companyId: ownCompany, userId: t.people.leaver, role: 'owner' })
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [ownCompany])

    await commitAs('authenticated', t.people.leaver, (c) =>
      c.query(`SELECT public.anonymize_user_account($1)`, [t.people.leaver]),
    )
    expect(await companyRoles(ownCompany)).toEqual({})
    expect(await companyRoles(t.companyId)).not.toHaveProperty(t.people.leaver)
    expect(await teamRoles(t.teamId)).toEqual({ [t.people.boss]: 'owner' })
  })

  it('a team member limited to chosen companies leaves the others', async () => {
    const t = await seedTeam({ boss: 'owner', colleague: 'member' })
    await runAsServiceRole((c) =>
      c.query(
        `SELECT public.set_team_member_companies(
           (SELECT id FROM public.team_members WHERE team_id = $1 AND user_id = $2), '{}'::uuid[])`,
        [t.teamId, t.people.colleague],
      ),
    )
    expect(await companyRoles(t.companyId)).not.toHaveProperty(t.people.colleague)
    expect((await teamRoles(t.teamId))[t.people.colleague]).toBe('member')
  })

  it('every function that removes these rows bypasses the policies', async () => {
    const { rows } = await getPool().query<{ name: string; bypasses: boolean }>(
      `SELECT p.proname AS name,
              (o.rolsuper OR o.rolbypassrls OR p.proowner = c.relowner)
                AND (p.prosecdef OR NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS bypasses
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         JOIN pg_roles o ON o.oid = p.proowner
         JOIN pg_class c ON c.oid = 'public.company_members'::regclass
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND p.prosrc ~* 'delete\\s+from\\s+(public\\.)?(company_members|team_members)\\y'
        ORDER BY 1`,
    )
    expect(rows).toEqual(
      ['erase_user_personal_data', 'merge_user_accounts', 'remove_team_member_from_companies', 'set_team_member_companies'].map(
        (name) => ({ name, bypasses: true }),
      ),
    )
  })
})
