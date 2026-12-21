import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole } from './setup'
import { insertAuthUser, seedCompany } from './fixtures'

/**
 * A byrå's test client (migration 20261221223000_byra_test_client.sql): a
 * sandbox company (company_settings.is_sandbox) on the byrå team.
 *
 * Pinned here:
 *   - create_byra_test_client makes one per byrå, owned by the actor, on the
 *     byrå team, as an enskild firma flagged sandbox; asked again it answers
 *     the same company. Only a byrå's owners and admins may ask.
 *   - remove_byra_test_client archives only the team's own sandbox, never a
 *     real client; afterwards a new one can be made.
 *   - the nightly cleanup never visits the person who made a test client
 *     (cleanup_sandbox_user would delete their login), yet still tears down
 *     a visitor's sandbox.
 *   - a byrå never pays for its test client.
 */

const NAME = 'Testklient Demo Konsult'

async function insertTeam(owner: string, kind: 'personal' | 'byra' = 'byra'): Promise<string> {
  const id = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrån', $2, $3)`, [id, owner, kind])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [id, owner])
  return id
}

async function addMember(teamId: string, role: 'admin' | 'member'): Promise<string> {
  const userId = await insertAuthUser()
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, $3)`, [teamId, userId, role])
  return userId
}

async function create(teamId: string, actor: string): Promise<{ company_id: string; created: boolean }> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ r: { company_id: string; created: boolean } }>(
      `SELECT public.create_byra_test_client($1, $2, $3) AS r`,
      [teamId, actor, NAME],
    )
    return rows[0]!.r
  })
}

async function remove(teamId: string, actor: string, companyId: string): Promise<boolean> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ r: boolean }>(`SELECT public.remove_byra_test_client($1, $2, $3) AS r`, [teamId, actor, companyId])
    return rows[0]!.r
  })
}

async function sqlstateOf(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn()
    return undefined
  } catch (err) {
    return (err as { code?: string }).code
  }
}

async function realClient(teamId: string, actor: string): Promise<string> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT public.create_company_for_user($1, 'Riktig Klient AB', 'aktiebolag', $2) AS id`,
      [actor, teamId],
    )
    return rows[0]!.id
  })
}

async function companyState(companyId: string) {
  const { rows } = await getPool().query<{
    team_id: string | null
    entity_type: string
    archived: boolean
    is_sandbox: boolean | null
    company_name: string | null
  }>(
    `SELECT c.team_id, c.entity_type, c.archived_at IS NOT NULL AS archived, cs.is_sandbox, cs.company_name
     FROM public.companies c LEFT JOIN public.company_settings cs ON cs.company_id = c.id
     WHERE c.id = $1`,
    [companyId],
  )
  return rows[0]
}

describe('create_byra_test_client (pg)', () => {
  it('makes one sandbox client on the byrå team, owned by the actor, and answers the same one again', async () => {
    const owner = await insertAuthUser()
    const teamId = await insertTeam(owner)
    const admin = await addMember(teamId, 'admin')

    const first = await create(teamId, owner)
    expect(first.created).toBe(true)
    expect(await companyState(first.company_id)).toEqual({
      team_id: teamId,
      entity_type: 'enskild_firma',
      archived: false,
      is_sandbox: true,
      company_name: NAME,
    })
    const { rows: owners } = await getPool().query<{ user_id: string }>(
      `SELECT user_id FROM public.company_members WHERE company_id = $1 AND role = 'owner'`,
      [first.company_id],
    )
    expect(owners.map((r) => r.user_id)).toContain(owner)

    expect(await create(teamId, admin)).toEqual({ company_id: first.company_id, created: false })
  })

  it('refuses a plain member, an admin of another byrå and a personal team', async () => {
    const owner = await insertAuthUser()
    const teamId = await insertTeam(owner)
    const member = await addMember(teamId, 'member')
    expect(await sqlstateOf(() => create(teamId, member))).toBe('42501')

    const otherOwner = await insertAuthUser()
    const otherTeam = await insertTeam(otherOwner)
    expect(await sqlstateOf(() => create(teamId, otherOwner))).toBe('42501')
    expect(await sqlstateOf(() => create(otherTeam, owner))).toBe('42501')

    const personalOwner = await insertAuthUser()
    const personal = await insertTeam(personalOwner, 'personal')
    expect(await sqlstateOf(() => create(personal, personalOwner))).toBe('42501')
  })

  it('is not callable by a signed-in user, only by the service role', async () => {
    const { rows } = await getPool().query<{ authed: boolean; anon: boolean; svc: boolean }>(
      `SELECT
         has_function_privilege('authenticated', 'public.create_byra_test_client(uuid, uuid, text)', 'EXECUTE') AS authed,
         has_function_privilege('anon', 'public.remove_byra_test_client(uuid, uuid, uuid)', 'EXECUTE') AS anon,
         has_function_privilege('service_role', 'public.create_byra_test_client(uuid, uuid, text)', 'EXECUTE') AS svc`,
    )
    expect(rows[0]).toEqual({ authed: false, anon: false, svc: true })
  })
})

describe('remove_byra_test_client (pg)', () => {
  it('archives only the team\'s own sandbox, never a real client, and a new one can then be made', async () => {
    const owner = await insertAuthUser()
    const teamId = await insertTeam(owner)
    const member = await addMember(teamId, 'member')
    const real = await realClient(teamId, owner)
    const test = await create(teamId, owner)

    expect(await remove(teamId, owner, real)).toBe(false)
    expect((await companyState(real))!.archived).toBe(false)

    expect(await sqlstateOf(() => remove(teamId, member, test.company_id))).toBe('42501')
    expect((await companyState(test.company_id))!.archived).toBe(false)

    expect(await remove(teamId, owner, test.company_id)).toBe(true)
    expect((await companyState(test.company_id))!.archived).toBe(true)

    const again = await create(teamId, owner)
    expect(again.created).toBe(true)
    expect(again.company_id).not.toBe(test.company_id)
  })
})

describe('the nightly sandbox cleanup and a test client (pg)', () => {
  it('never visits the maker of a test client, and still tears down a visitor\'s sandbox', async () => {
    const owner = await insertAuthUser()
    const teamId = await insertTeam(owner)
    const test = await create(teamId, owner)
    // Ancient, so the test client is the first row the cleanup would reach.
    await getPool().query(`UPDATE public.company_settings SET created_at = '2000-01-01T00:00:00Z' WHERE company_id = $1`, [test.company_id])

    const visitor = await seedCompany()
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, is_sandbox, created_at) VALUES ($1, $2, true, '2000-01-02T00:00:00Z')`,
      [visitor.userId, visitor.companyId],
    )

    await getPool().query(`SELECT public.cleanup_expired_sandbox_users(24, 25)`)

    expect(await companyState(test.company_id)).toMatchObject({ archived: false, is_sandbox: true })
    const { rows } = await getPool().query<{ maker: number; visitor: number }>(
      `SELECT (SELECT count(*)::int FROM auth.users WHERE id = $1) AS maker,
              (SELECT count(*)::int FROM auth.users WHERE id = $2) AS visitor`,
      [owner, visitor.userId],
    )
    expect(rows[0]).toEqual({ maker: 1, visitor: 0 })
  })
})

describe('byra_company_payers and a test client (pg)', () => {
  it('refuses a payer row for a sandbox company and takes one for a real client', async () => {
    const owner = await insertAuthUser()
    const teamId = await insertTeam(owner)
    const test = await create(teamId, owner)
    const real = await realClient(teamId, owner)

    const insertPayer = (companyId: string) =>
      getPool().query(`INSERT INTO public.byra_company_payers (company_id, team_id, payer, chosen_by) VALUES ($1, $2, 'byra', $3)`, [
        companyId,
        teamId,
        owner,
      ])
    expect(await sqlstateOf(() => insertPayer(test.company_id))).toBe('23514')
    expect(await sqlstateOf(() => insertPayer(real))).toBeUndefined()
  })
})
