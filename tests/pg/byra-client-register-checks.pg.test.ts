import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261217161500_byra_client_register_checks.sql: what Bolagsverket's
// registers said when a byrå read them for its kundkännedom of a client. Who
// reads a check (the same people as the record, never the client), that only
// the service role writes one, that it is kept as made, and that a record of
// kundkännedom links to the team's latest recent check whatever the writer sends.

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

const FACTS = { name: 'Klient AB', org_number: '5560360793', beneficial_owners: { owners: [{ name: 'Anna Ägare', extent: null }] } }

async function seedCheck(teamId: string, companyId: string, checkedAt: string | null = null, checkedBy: string | null = null): Promise<string> {
  const { rows } = await runAsServiceRole((c) =>
    c.query<{ id: string }>(
      `INSERT INTO public.byra_client_register_checks (team_id, company_id, org_number, facts, checked_by, checked_at)
       VALUES ($1, $2, '5560360793', $3, $4, COALESCE($5::timestamptz, now())) RETURNING id`,
      [teamId, companyId, JSON.stringify(FACTS), checkedBy, checkedAt],
    ),
  )
  return rows[0]!.id
}

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()

const KYC_SQL = `INSERT INTO public.byra_client_kyc
  (team_id, company_id, risk_level, risk_reason, pep, purpose, identity_methods, register_check_id)
  VALUES ($1, $2, 'normal', 'Konsultbolag', false, 'Bokföring', ARRAY['registry_extract'], $3)
  RETURNING id, register_check_id`

const recordAs = (userId: string, teamId: string, companyId: string, sent: string | null = null) =>
  withUserContext(userId, async (c) => (await c.query<{ id: string; register_check_id: string | null }>(KYC_SQL, [teamId, companyId, sent])).rows[0]!)

/** A record that stays (a session's own insert is rolled back); the guard runs here too. */
const seedRecord = async (teamId: string, companyId: string) =>
  (await getPool().query<{ id: string; register_check_id: string | null }>(KYC_SQL, [teamId, companyId, null])).rows[0]!

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

const visibleChecks = (userId: string, teamId: string) =>
  withUserContext(userId, async (c) =>
    (await c.query<{ company_id: string }>(`SELECT company_id FROM public.byra_client_register_checks WHERE team_id = $1`, [teamId])).rows.map((r) => r.company_id),
  )

describe('who reads a register check', () => {
  it('the team members who reach the client, and nobody else: not the client itself', async () => {
    const b = await seedByra()
    const other = await seedByra()
    await seedCheck(b.teamId, b.clientA)
    await seedCheck(b.teamId, b.clientB)
    for (const user of [b.ownerId, b.adminId, b.memberId]) {
      expect((await visibleChecks(user, b.teamId)).sort()).toEqual([b.clientA, b.clientB].sort())
    }
    expect(await visibleChecks(b.limitedId, b.teamId)).toEqual([b.clientA])
    expect(await visibleChecks(b.clientUserId, b.teamId)).toEqual([])
    expect(await visibleChecks(other.ownerId, b.teamId)).toEqual([])
  })

  it('a client that left the team: its owner and admin still read it, a member does not', async () => {
    const b = await seedByra()
    await seedCheck(b.teamId, b.clientA)
    await getPool().query(`UPDATE public.companies SET team_id = NULL WHERE id = $1`, [b.clientA])
    for (const user of [b.ownerId, b.adminId]) expect(await visibleChecks(user, b.teamId)).toEqual([b.clientA])
    expect(await visibleChecks(b.memberId, b.teamId)).toEqual([])
  })
})

describe('who writes a register check', () => {
  it('no session does: what the register said is written by the server alone', async () => {
    const { rows } = await getPool().query(
      `SELECT has_table_privilege('anon', 'public.byra_client_register_checks', 'SELECT') AS anon,
              has_table_privilege('authenticated', 'public.byra_client_register_checks', 'INSERT') AS ins,
              has_table_privilege('authenticated', 'public.byra_client_register_checks', 'UPDATE') AS upd,
              has_table_privilege('authenticated', 'public.byra_client_register_checks', 'DELETE') AS del`,
    )
    expect(rows[0]).toEqual({ anon: false, ins: false, upd: false, del: false })
  })

  it('refuses facts that carry a personnummer key, or are no object (23514)', async () => {
    const b = await seedByra()
    const insert = (facts: string) =>
      runAsServiceRole((c) =>
        c.query(`INSERT INTO public.byra_client_register_checks (team_id, company_id, org_number, facts) VALUES ($1, $2, '5560360793', $3)`, [b.teamId, b.clientA, facts]),
      )
    expect(await sqlstateOf(() => insert('{"owners":[{"personalIdentityNumber":"x"}]}'))).toBe('23514')
    expect(await sqlstateOf(() => insert('{"owners":[{"fallbackPersonalIdentityNumber":"x"}]}'))).toBe('23514')
    expect(await sqlstateOf(() => insert('[]'))).toBe('23514')
    // The word in a company's registered business is no number.
    expect(await sqlstateOf(() => insert('{"business":"Kontroll av personnummer"}'))).toBeUndefined()
  })
})

describe('the register check a record of kundkännedom rests on', () => {
  it("is the team's latest of the client, whatever is sent", async () => {
    const b = await seedByra()
    expect((await recordAs(b.memberId, b.teamId, b.clientA)).register_check_id).toBeNull()
    await seedCheck(b.teamId, b.clientA, daysAgo(3))
    const latest = await seedCheck(b.teamId, b.clientA, daysAgo(1))
    const ofAnother = await seedCheck(b.teamId, b.clientB)
    expect((await recordAs(b.memberId, b.teamId, b.clientA, ofAnother)).register_check_id).toBe(latest)
  })

  it('is none older than 30 days', async () => {
    const b = await seedByra()
    await seedCheck(b.teamId, b.clientA, daysAgo(31))
    expect((await recordAs(b.memberId, b.teamId, b.clientA)).register_check_id).toBeNull()
  })

  it('stays on it: the link is never moved, by the service role either (23514)', async () => {
    const b = await seedByra()
    const first = await seedCheck(b.teamId, b.clientA, daysAgo(2))
    const record = await seedRecord(b.teamId, b.clientA)
    const later = await seedCheck(b.teamId, b.clientA)
    expect(record.register_check_id).toBe(first)
    expect(
      await sqlstateOf(() => runAsServiceRole((c) => c.query(`UPDATE public.byra_client_kyc SET register_check_id = $1 WHERE id = $2`, [later, record.id]))),
    ).toBe('23514')
  })
})

describe('a register check is kept as made', () => {
  it('nobody edits or deletes one (23514)', async () => {
    const b = await seedByra()
    const id = await seedCheck(b.teamId, b.clientA)
    expect(await sqlstateOf(() => runAsServiceRole((c) => c.query(`UPDATE public.byra_client_register_checks SET facts = '{}' WHERE id = $1`, [id])))).toBe('23514')
    expect(await sqlstateOf(() => runAsServiceRole((c) => c.query(`DELETE FROM public.byra_client_register_checks WHERE id = $1`, [id])))).toBe('23514')
  })

  it('goes with its client company, the records that rest on it too', async () => {
    const b = await seedByra()
    await seedCheck(b.teamId, b.clientA)
    await seedRecord(b.teamId, b.clientA)
    await getPool().query(`DELETE FROM public.company_members WHERE company_id = $1`, [b.clientA])
    await getPool().query(`DELETE FROM public.companies WHERE id = $1`, [b.clientA])
    const { rows } = await getPool().query(`SELECT 1 FROM public.byra_client_register_checks WHERE company_id = $1`, [b.clientA])
    expect(rows).toHaveLength(0)
  })

  it("an account's hard delete keeps the check: who goes, what it said and when stay", async () => {
    const b = await seedByra()
    const goneId = await insertAuthUser()
    const id = await seedCheck(b.teamId, b.clientA, null, goneId)
    await getPool().query(`DELETE FROM auth.users WHERE id = $1`, [goneId])
    const { rows } = await getPool().query<{ checked_by: string | null; facts: unknown }>(`SELECT checked_by, facts FROM public.byra_client_register_checks WHERE id = $1`, [id])
    expect(rows[0]).toEqual({ checked_by: null, facts: FACTS })
  })
})
