import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261207150000_byra_client_kyc_former_clients.sql: a byrå team's
// owners and admins keep reading the team's kundkännedom records of a client
// that left the team or was deleted (Lag 2017:630 5 kap. 3 §), with the
// beneficial owner assessment each record links to. Owner and admin are read
// from the person's own team_members row: the account that created the team
// without being on it, a removed admin and an admin made a plain member read
// none of them. A plain member, another byrå and the client company's own
// users read none either, and nobody adds a record to a former client.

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

/** A byrå team whose owner is `ownerId`; created by `createdBy`, the owner unless said otherwise. */
async function insertByraTeam(ownerId: string, createdBy: string = ownerId): Promise<string> {
  const id = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [id, createdBy])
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

async function seedByra(createdBy?: string): Promise<Byra> {
  const ownerId = await insertAuthUser()
  const teamId = await insertByraTeam(ownerId, createdBy)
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
  (team_id, company_id, risk_level, risk_reason, pep, pep_note, purpose, identity_methods, identity_note)
  VALUES ($1, $2, 'normal', 'Konsultbolag med en kund', false, NULL, 'Löpande bokföring och bokslut', ARRAY['registry_extract', 'bankid'], NULL)
  RETURNING id, beneficial_owner_assessment_id`

/** A record seeded on the superuser connection while the company is a live client (the guards still run). */
async function seedRecord(b: Byra, companyId: string): Promise<{ id: string; beneficial_owner_assessment_id: string | null }> {
  const { rows } = await getPool().query<{ id: string; beneficial_owner_assessment_id: string | null }>(INSERT_SQL, [b.teamId, companyId])
  return rows[0]!
}

async function seedAssessment(companyId: string, assessedOn: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.beneficial_owner_assessments (company_id, assessed_on, basis, conclusion, owners)
     VALUES ($1, $2, 'Aktieboken', 'no_beneficial_owner', '[]') RETURNING id`,
    [companyId, assessedOn],
  )
  return rows[0]!.id
}

/** The owner deletes the company (Radera företag): archived, still on the team. */
async function deleteCompany(companyId: string): Promise<void> {
  await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [companyId])
}

/** The company leaves the byrå team, to no team or to another byrå's. */
async function moveCompany(companyId: string, teamId: string | null): Promise<void> {
  await getPool().query(`UPDATE public.companies SET team_id = $1 WHERE id = $2`, [teamId, companyId])
  if (teamId) await getPool().query(`SELECT public.sync_team_to_company($1, $2)`, [companyId, teamId])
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
    return rows.map((r) => r.company_id).sort()
  })

const visibleAssessments = (userId: string, companyId: string) =>
  withUserContext(userId, async (client) => {
    const { rows } = await client.query<{ id: string }>(`SELECT id FROM public.beneficial_owner_assessments WHERE company_id = $1`, [companyId])
    return rows.map((r) => r.id).sort()
  })

describe("who reads a former client's kundkännedom", () => {
  it("the team's owner and admin, for a deleted client and one that left the team; nobody else", async () => {
    const b = await seedByra()
    await seedRecord(b, b.clientA)
    await seedRecord(b, b.clientA)
    await seedRecord(b, b.clientB)
    const other = await seedByra()

    await deleteCompany(b.clientA)
    await moveCompany(b.clientB, null)

    const both = [b.clientA, b.clientA, b.clientB].sort()
    expect(await visibleRecords(b.ownerId, b.teamId)).toEqual(both)
    expect(await visibleRecords(b.adminId, b.teamId)).toEqual(both)
    // A plain member reads a client's records only while it is a live client they reach.
    expect(await visibleRecords(b.memberId, b.teamId)).toEqual([])
    expect(await visibleRecords(b.limitedId, b.teamId)).toEqual([])
    // The client company's own user, who owned both companies (4 kap. 9 §).
    expect(await visibleRecords(b.clientUserId, b.teamId)).toEqual([])
    // Another byrå's owner and admin.
    expect(await visibleRecords(other.ownerId, b.teamId)).toEqual([])
    expect(await visibleRecords(other.adminId, b.teamId)).toEqual([])
  })

  it('a client that moved to another byrå: the old byrå keeps its records, the new one reads none of them', async () => {
    const b = await seedByra()
    const other = await seedByra()
    await seedRecord(b, b.clientA)

    await moveCompany(b.clientA, other.teamId)

    expect(await visibleRecords(b.ownerId, b.teamId)).toEqual([b.clientA])
    expect(await visibleRecords(b.adminId, b.teamId)).toEqual([b.clientA])
    expect(await visibleRecords(b.memberId, b.teamId)).toEqual([])
    // The new byrå reaches the company now, but not the old byrå's records of it.
    for (const user of [other.ownerId, other.adminId, other.memberId]) {
      expect(await visibleRecords(user, b.teamId)).toEqual([])
    }
  })

  it('a live client reads as before: every member who reaches it, and the owner and admin', async () => {
    const b = await seedByra()
    await seedRecord(b, b.clientA)
    await seedRecord(b, b.clientB)
    for (const user of [b.ownerId, b.adminId, b.memberId]) {
      expect(await visibleRecords(user, b.teamId)).toEqual([b.clientA, b.clientB].sort())
    }
    expect(await visibleRecords(b.limitedId, b.teamId)).toEqual([b.clientA])
    expect(await visibleRecords(b.clientUserId, b.teamId)).toEqual([])
  })
})

describe("an owner or admin is one by their own team_members row", () => {
  it("the account that created the team, with no membership of it, reads none of the team's records", async () => {
    const creatorId = await insertAuthUser()
    const b = await seedByra(creatorId)
    const linked = await seedAssessment(b.clientA, '2026-10-29')
    await seedRecord(b, b.clientA)
    await seedRecord(b, b.clientB)
    await deleteCompany(b.clientA)

    // The team's own owner reads both: the deleted client and the live one.
    expect(await visibleRecords(b.ownerId, b.teamId)).toEqual([b.clientA, b.clientB].sort())
    expect(await visibleRecords(creatorId, b.teamId)).toEqual([])
    expect(await visibleAssessments(creatorId, b.clientA)).toEqual([])
    expect(await visibleAssessments(b.ownerId, b.clientA)).toEqual([linked])
  })

  it('an admin who was removed from the team reads nothing, nor the linked assessment', async () => {
    const b = await seedByra()
    const linked = await seedAssessment(b.clientA, '2026-10-29')
    await seedRecord(b, b.clientA)
    await seedRecord(b, b.clientB)
    await deleteCompany(b.clientA)
    expect(await visibleRecords(b.adminId, b.teamId)).toEqual([b.clientA, b.clientB].sort())
    expect(await visibleAssessments(b.adminId, b.clientA)).toEqual([linked])

    await getPool().query(`DELETE FROM public.team_members WHERE team_id = $1 AND user_id = $2`, [b.teamId, b.adminId])

    expect(await visibleRecords(b.adminId, b.teamId)).toEqual([])
    expect(await visibleAssessments(b.adminId, b.clientA)).toEqual([])
  })

  it("an admin made a plain member reads the live clients they reach, and no former client's records", async () => {
    const b = await seedByra()
    await seedRecord(b, b.clientA)
    await seedRecord(b, b.clientB)
    await deleteCompany(b.clientA)
    expect(await visibleRecords(b.adminId, b.teamId)).toEqual([b.clientA, b.clientB].sort())

    await getPool().query(`UPDATE public.team_members SET role = 'member' WHERE team_id = $1 AND user_id = $2`, [b.teamId, b.adminId])

    expect(await visibleRecords(b.adminId, b.teamId)).toEqual([b.clientB])
    expect(await visibleAssessments(b.adminId, b.clientA)).toEqual([])

    // With the live client gone too, they read nothing.
    await moveCompany(b.clientB, null)
    expect(await visibleRecords(b.adminId, b.teamId)).toEqual([])
  })
})

describe("a former client's records are read only", () => {
  it('the owner and admin add no record to a deleted client or one that left (42501)', async () => {
    const b = await seedByra()
    await seedRecord(b, b.clientA)
    await deleteCompany(b.clientA)
    await moveCompany(b.clientB, null)

    for (const user of [b.ownerId, b.adminId]) {
      for (const company of [b.clientA, b.clientB]) {
        expect(await sqlstateOf(() => withUserContext(user, (c) => c.query(INSERT_SQL, [b.teamId, company])))).toBe('42501')
      }
    }
    // Nor do they change or remove one: a session has no grant.
    expect(
      await sqlstateOf(() => withUserContext(b.ownerId, (c) => c.query(`UPDATE public.byra_client_kyc SET risk_level = 'low' WHERE team_id = $1`, [b.teamId]))),
    ).toBe('42501')
    expect(await sqlstateOf(() => withUserContext(b.ownerId, (c) => c.query(`DELETE FROM public.byra_client_kyc WHERE team_id = $1`, [b.teamId])))).toBe('42501')
  })
})

describe('the linked beneficial owner assessment', () => {
  it("is read with its record after the client is deleted: the linked one only, and only by who reads the record", async () => {
    const b = await seedByra()
    const other = await seedByra()
    const linked = await seedAssessment(b.clientA, '2026-10-29')
    const record = await seedRecord(b, b.clientA)
    expect(record.beneficial_owner_assessment_id).toBe(linked)
    // Made after the record: no record links it.
    await seedAssessment(b.clientA, '2026-11-30')

    await deleteCompany(b.clientA)

    expect(await visibleAssessments(b.ownerId, b.clientA)).toEqual([linked])
    expect(await visibleAssessments(b.adminId, b.clientA)).toEqual([linked])
    expect(await visibleAssessments(b.memberId, b.clientA)).toEqual([])
    expect(await visibleAssessments(b.clientUserId, b.clientA)).toEqual([])
    expect(await visibleAssessments(other.ownerId, b.clientA)).toEqual([])
  })

  it("adds nothing for another byrå: a company's assessment is not read through a record it cannot read", async () => {
    const b = await seedByra()
    const other = await seedByra()
    const linked = await seedAssessment(b.clientB, '2026-10-29')
    await seedRecord(b, b.clientB)
    await moveCompany(b.clientB, null)

    expect(await visibleAssessments(b.adminId, b.clientB)).toEqual([linked])
    expect(await visibleAssessments(other.adminId, b.clientB)).toEqual([])
  })
})
