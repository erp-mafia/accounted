import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261207001500_byra_client_kyc.sql: a byrå's kundkännedom record
// per client company. Who reads it is tried as every role there is: the byrå
// team's owner, admin and member, a member limited to one client, a viewer, the
// client's own user outside the team, a member of another byrå, anon and the
// service role. Then the guards: who and when are the writer's and now, the
// beneficial owner link is the company's latest assessment, and a record is
// kept as made.

interface Byra {
  teamId: string
  ownerId: string
  adminId: string
  memberId: string
  limitedId: string
  clientUserId: string
  clientA: string
  clientB: string
}

async function insertByraTeam(ownerId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [id, ownerId])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [id, ownerId])
  return id
}

async function insertTeamMember(teamId: string, userId: string, role: 'admin' | 'member', allCompanies = true): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.team_members (team_id, user_id, role, all_companies) VALUES ($1, $2, $3, $4) RETURNING id`,
    [teamId, userId, role, allCompanies],
  )
  return rows[0]!.id
}

/** A client company owned by its own user (a direct membership), then reached by the team sync. */
async function insertClient(teamId: string, clientUserId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
    [id, clientUserId, teamId],
  )
  await getPool().query(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`, [
    id,
    clientUserId,
  ])
  await getPool().query(`SELECT public.sync_team_to_company($1, $2)`, [id, teamId])
  return id
}

async function seedByra(): Promise<Byra> {
  const ownerId = await insertAuthUser()
  const teamId = await insertByraTeam(ownerId)
  const adminId = await insertAuthUser()
  await insertTeamMember(teamId, adminId, 'admin')
  const memberId = await insertAuthUser()
  await insertTeamMember(teamId, memberId, 'member')
  const limitedId = await insertAuthUser()
  const limitedTeamMemberId = await insertTeamMember(teamId, limitedId, 'member', false)
  const clientUserId = await insertAuthUser()
  const clientA = await insertClient(teamId, clientUserId)
  const clientB = await insertClient(teamId, clientUserId)
  await runAsServiceRole((client) => client.query(`SELECT public.set_team_member_companies($1, $2::uuid[])`, [limitedTeamMemberId, [clientA]]))
  return { teamId, ownerId, adminId, memberId, limitedId, clientUserId, clientA, clientB }
}

const INSERT_SQL = `INSERT INTO public.byra_client_kyc
  (team_id, company_id, risk_level, risk_reason, pep, pep_note, purpose, identity_methods, identity_note, created_by, created_at, beneficial_owner_assessment_id)
  VALUES ($1, $2, 'normal', 'Konsultbolag med en kund', false, NULL, 'Löpande bokföring och bokslut', ARRAY['registry_extract', 'bankid'], NULL, $3, $4, $5)
  RETURNING id, created_by, created_at::text, beneficial_owner_assessment_id`

/** A record seeded on the superuser connection (the guards still run). */
async function seedRecord(b: Byra, companyId: string, author: string = b.memberId): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(INSERT_SQL, [b.teamId, companyId, author, '2020-01-01', null])
  return rows[0]!.id
}

function insertAs(client: PoolClient, teamId: string, companyId: string, sentAuthor: string | null = null) {
  return client.query<{ id: string; created_by: string | null; created_at: string; beneficial_owner_assessment_id: string | null }>(INSERT_SQL, [
    teamId,
    companyId,
    sentAuthor,
    '2020-01-01',
    null,
  ])
}

async function seedAssessment(companyId: string, assessedOn: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.beneficial_owner_assessments (company_id, assessed_on, basis, conclusion, owners)
     VALUES ($1, $2, 'Aktieboken', 'no_beneficial_owner', '[]') RETURNING id`,
    [companyId, assessedOn],
  )
  return rows[0]!.id
}

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

const visibleRecords = (userId: string, teamId: string) =>
  withUserContext(userId, async (client) => {
    const { rows } = await client.query<{ company_id: string }>(`SELECT company_id FROM public.byra_client_kyc WHERE team_id = $1`, [teamId])
    return rows.map((r) => r.company_id)
  })

describe('who reads a kundkännedom record', () => {
  it('the team members who reach the client, and nobody else: not the client itself', async () => {
    const b = await seedByra()
    await seedRecord(b, b.clientA)
    await seedRecord(b, b.clientB)
    const other = await seedByra()
    await seedRecord(other, other.clientA, other.memberId)

    for (const user of [b.ownerId, b.adminId, b.memberId]) {
      expect((await visibleRecords(user, b.teamId)).sort()).toEqual([b.clientA, b.clientB].sort())
    }
    // Limited to client A by set_team_member_companies.
    expect(await visibleRecords(b.limitedId, b.teamId)).toEqual([b.clientA])
    // The client's own user owns both companies, but is not in the byrå team (4 kap. 9 §).
    expect(await visibleRecords(b.clientUserId, b.teamId)).toEqual([])
    // A member of another byrå.
    expect(await visibleRecords(other.memberId, b.teamId)).toEqual([])
  })

  it('anon has no grant, and a session may neither update nor delete', async () => {
    const { rows } = await getPool().query<{ anon: boolean; update: boolean; del: boolean }>(
      `SELECT has_table_privilege('anon', 'public.byra_client_kyc', 'SELECT') AS anon,
              has_table_privilege('authenticated', 'public.byra_client_kyc', 'UPDATE') AS update,
              has_table_privilege('authenticated', 'public.byra_client_kyc', 'DELETE') AS del`,
    )
    expect(rows[0]).toEqual({ anon: false, update: false, del: false })
  })
})

describe('who writes a kundkännedom record', () => {
  it('a member records one for a client they reach, as its author and now, whatever they send', async () => {
    const b = await seedByra()
    const row = await withUserContext(b.memberId, async (client) => (await insertAs(client, b.teamId, b.clientA, b.ownerId)).rows[0])
    expect(row?.created_by).toBe(b.memberId)
    expect(row?.created_at.startsWith('2020')).toBe(false)

    const limited = await withUserContext(b.limitedId, async (client) => (await insertAs(client, b.teamId, b.clientA)).rows.length)
    expect(limited).toBe(1)
  })

  it('refuses a client the caller does not reach (42501): limited member, the client itself, another byrå', async () => {
    const b = await seedByra()
    const other = await seedByra()
    expect(await sqlstateOf(() => withUserContext(b.limitedId, (c) => insertAs(c, b.teamId, b.clientB)))).toBe('42501')
    expect(await sqlstateOf(() => withUserContext(b.clientUserId, (c) => insertAs(c, b.teamId, b.clientA)))).toBe('42501')
    expect(await sqlstateOf(() => withUserContext(other.ownerId, (c) => insertAs(c, b.teamId, b.clientA)))).toBe('42501')
  })

  it('a viewer in the client reads its records but writes none (42501)', async () => {
    const b = await seedByra()
    const viewerId = await insertAuthUser()
    // A direct viewer membership on client A first: the team sync then leaves it as it is.
    await getPool().query(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'viewer', 'direct')`, [
      b.clientA,
      viewerId,
    ])
    await insertTeamMember(b.teamId, viewerId, 'member')
    await seedRecord(b, b.clientA)

    expect(await visibleRecords(viewerId, b.teamId)).toEqual([b.clientA])
    expect(await sqlstateOf(() => withUserContext(viewerId, (c) => insertAs(c, b.teamId, b.clientA)))).toBe('42501')
    expect(await withUserContext(viewerId, async (c) => (await insertAs(c, b.teamId, b.clientB)).rows.length)).toBe(1)
  })

  it('refuses a company that is not a client of the team, also for the service role (22023)', async () => {
    const b = await seedByra()
    const other = await seedByra()
    expect(await sqlstateOf(() => runAsServiceRole((c) => insertAs(c, b.teamId, other.clientA, b.memberId)))).toBe('22023')
  })

  it('checks what the act asks for: a PEP answer of yes says what was done, other names the method (23514)', async () => {
    const b = await seedByra()
    const insert = (pep: boolean, pepNote: string | null, methods: string[], identityNote: string | null, risk = 'high') =>
      getPool().query(
        `INSERT INTO public.byra_client_kyc (team_id, company_id, risk_level, risk_reason, pep, pep_note, purpose, identity_methods, identity_note)
         VALUES ($1, $2, $3, 'Skäl', $4, $5, 'Bokföring', $6::text[], $7)`,
        [b.teamId, b.clientA, risk, pep, pepNote, methods, identityNote],
      )
    expect(await sqlstateOf(() => insert(true, null, ['bankid'], null))).toBe('23514')
    expect(await sqlstateOf(() => insert(false, 'Inte PEP', ['bankid'], null))).toBe('23514')
    expect(await sqlstateOf(() => insert(false, null, [], null))).toBe('23514')
    expect(await sqlstateOf(() => insert(false, null, ['passport'], null))).toBe('23514')
    expect(await sqlstateOf(() => insert(false, null, ['other'], null))).toBe('23514')
    expect(await sqlstateOf(() => insert(false, null, ['bankid'], null, 'medium'))).toBe('23514')
    expect(await sqlstateOf(() => insert(true, 'Kommunalråd sedan 2022; medlen kommer från lön; godkänd av byråns VD', ['other'], 'Pass'))).toBeUndefined()
  })
})

describe('the beneficial owner link', () => {
  it("is the company's latest assessment when the record is made, whatever is sent, and stays on it", async () => {
    const b = await seedByra()
    const none = await withUserContext(b.memberId, async (c) => (await insertAs(c, b.teamId, b.clientA)).rows[0])
    expect(none?.beneficial_owner_assessment_id).toBeNull()

    await seedAssessment(b.clientA, '2026-01-10')
    const latest = await seedAssessment(b.clientA, '2026-10-29')
    const otherCompany = await seedAssessment(b.clientB, '2026-11-01')
    const linked = await withUserContext(b.memberId, async (c) => {
      const { rows } = await c.query<{ beneficial_owner_assessment_id: string | null }>(INSERT_SQL, [
        b.teamId,
        b.clientA,
        null,
        '2020-01-01',
        otherCompany,
      ])
      return rows[0]?.beneficial_owner_assessment_id
    })
    expect(linked).toBe(latest)
  })

  it('a removed assessment leaves the record whole with no link', async () => {
    const b = await seedByra()
    const assessment = await seedAssessment(b.clientA, '2026-10-29')
    const id = await seedRecord(b, b.clientA)
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(`SELECT set_config('gnubok.allow_delete', 'true', true)`)
      await client.query(`DELETE FROM public.beneficial_owner_assessments WHERE id = $1`, [assessment])
      await client.query('COMMIT')
    } finally {
      client.release()
    }
    const { rows } = await getPool().query<{ beneficial_owner_assessment_id: string | null; risk_level: string }>(
      `SELECT beneficial_owner_assessment_id, risk_level FROM public.byra_client_kyc WHERE id = $1`,
      [id],
    )
    expect(rows[0]).toEqual({ beneficial_owner_assessment_id: null, risk_level: 'normal' })
  })
})

describe('a record is kept as made', () => {
  it('a new record supersedes; the earlier stays, and nobody edits or deletes one', async () => {
    const b = await seedByra()
    const first = await seedRecord(b, b.clientA)
    const second = await seedRecord(b, b.clientA)
    const { rows } = await getPool().query<{ id: string }>(`SELECT id FROM public.byra_client_kyc WHERE company_id = $1`, [b.clientA])
    expect(rows.map((r) => r.id).sort()).toEqual([first, second].sort())

    // A session has no grant to change one.
    expect(
      await sqlstateOf(() => withUserContext(b.ownerId, (c) => c.query(`UPDATE public.byra_client_kyc SET risk_level = 'low' WHERE id = $1`, [first]))),
    ).toBe('42501')
    expect(await sqlstateOf(() => withUserContext(b.ownerId, (c) => c.query(`DELETE FROM public.byra_client_kyc WHERE id = $1`, [first])))).toBe('42501')
    // The service role and the superuser meet the guard.
    expect(
      await sqlstateOf(() => runAsServiceRole((c) => c.query(`UPDATE public.byra_client_kyc SET risk_reason = 'Ny' WHERE id = $1`, [first]))),
    ).toBe('23514')
    expect(await sqlstateOf(() => getPool().query(`DELETE FROM public.byra_client_kyc WHERE id = $1`, [first]))).toBe('23514')
  })

  it('goes with its client company: the cascade raises nothing and leaves the other client alone', async () => {
    const b = await seedByra()
    await seedRecord(b, b.clientA)
    await seedRecord(b, b.clientA)
    const kept = await seedRecord(b, b.clientB)
    await getPool().query(`DELETE FROM public.company_members WHERE company_id = $1`, [b.clientA])
    await getPool().query(`DELETE FROM public.companies WHERE id = $1`, [b.clientA])

    const { rows } = await getPool().query<{ id: string }>(`SELECT id FROM public.byra_client_kyc WHERE team_id = $1`, [b.teamId])
    expect(rows.map((r) => r.id)).toEqual([kept])
  })

  it('goes with its byrå team: the cascade raises nothing', async () => {
    const b = await seedByra()
    await seedRecord(b, b.clientA)
    await seedRecord(b, b.clientB)
    await getPool().query(`DELETE FROM public.teams WHERE id = $1`, [b.teamId])

    const { rows } = await getPool().query(`SELECT 1 FROM public.byra_client_kyc WHERE team_id = $1`, [b.teamId])
    expect(rows).toHaveLength(0)
  })

  it("an account's hard delete keeps the record: who goes, what and when stay", async () => {
    const b = await seedByra()
    const goneId = await insertAuthUser()
    await insertTeamMember(b.teamId, goneId, 'member')
    const id = await seedRecord(b, b.clientA, goneId)
    const before = await getPool().query<{ created_at: string }>(`SELECT created_at::text FROM public.byra_client_kyc WHERE id = $1`, [id])

    await getPool().query(`DELETE FROM auth.users WHERE id = $1`, [goneId])

    const { rows } = await getPool().query<{ created_by: string | null; created_at: string; purpose: string }>(
      `SELECT created_by, created_at::text, purpose FROM public.byra_client_kyc WHERE id = $1`,
      [id],
    )
    expect(rows[0]).toEqual({ created_by: null, created_at: before.rows[0]!.created_at, purpose: 'Löpande bokföring och bokslut' })
  })
})
