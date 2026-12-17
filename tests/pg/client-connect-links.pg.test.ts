import { randomUUID, createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261216224000_client_connect_links.sql: a byrå's client connect
// link and the people who identified on it. Who reads and who may send is
// tried as the byrå team's member, a member limited to another client, the
// client's own user outside the team, a member of another byrå, anon and the
// service role. Then the guards: the sender and the dates are the writer's,
// the link's company, team, sender and tokens never change (a reminder only
// adds a token), and an identity belongs to its link's company and team.

interface Byra {
  teamId: string
  ownerId: string
  memberId: string
  limitedId: string
  clientUserId: string
  clientA: string
  clientB: string
}

const hex = (value: string) => createHash('sha256').update(value).digest('hex')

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

async function insertClient(teamId: string, clientUserId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
    [id, clientUserId, teamId],
  )
  await getPool().query(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`, [id, clientUserId])
  await getPool().query(`SELECT public.sync_team_to_company($1, $2)`, [id, teamId])
  return id
}

async function seedByra(): Promise<Byra> {
  const ownerId = await insertAuthUser()
  const teamId = await insertByraTeam(ownerId)
  const memberId = await insertAuthUser()
  await insertTeamMember(teamId, memberId, 'member')
  const limitedId = await insertAuthUser()
  const limitedTeamMemberId = await insertTeamMember(teamId, limitedId, 'member', false)
  const clientUserId = await insertAuthUser()
  const clientA = await insertClient(teamId, clientUserId)
  const clientB = await insertClient(teamId, clientUserId)
  await runAsServiceRole((client) => client.query(`SELECT public.set_team_member_companies($1, $2::uuid[])`, [limitedTeamMemberId, [clientB]]))
  return { teamId, ownerId, memberId, limitedId, clientUserId, clientA, clientB }
}

const INSERT_SQL = `INSERT INTO public.client_connect_links
  (team_id, company_id, created_by, token_hash, steps, recipient_email, expires_at, created_at, opened_at, finished_at, reminders_sent, mail_sent_at, skatteverket_confirmed_at)
  VALUES ($1, $2, $3, $4, ARRAY['kyc', 'bank']::text[], 'anna@example.se', now() + interval '10 years', $5, $6, $6, 3, $6, $6)
  RETURNING id, created_by, created_at::text, opened_at, finished_at, reminders_sent, mail_sent_at, skatteverket_confirmed_at,
    (expires_at <= now() + interval '30 days 1 minute') AS expires_within_30_days`

function insertAs(client: PoolClient, teamId: string, companyId: string, sentAuthor: string) {
  return client.query<{
    id: string
    created_by: string
    created_at: string
    opened_at: string | null
    finished_at: string | null
    reminders_sent: number
    mail_sent_at: string | null
    skatteverket_confirmed_at: string | null
    expires_within_30_days: boolean
  }>(
    INSERT_SQL,
    [teamId, companyId, sentAuthor, hex(randomUUID()), '2020-01-01', '2020-01-02'],
  )
}

/** A link seeded on the superuser connection (the guards still run; no session, so the sent fields stand). */
async function seedLink(b: Byra, companyId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.client_connect_links (team_id, company_id, created_by, token_hash, steps, expires_at)
     VALUES ($1, $2, $3, $4, ARRAY['bank']::text[], now() + interval '30 days') RETURNING id`,
    [b.teamId, companyId, b.memberId, hex(randomUUID())],
  )
  return rows[0]!.id
}

async function seedIdentity(linkId: string, sentCompany: string | null = null): Promise<{ id: string; company_id: string; team_id: string }> {
  const { rows } = await getPool().query<{ id: string; company_id: string; team_id: string }>(
    `INSERT INTO public.client_connect_identities
       (link_id, team_id, company_id, given_name, surname, roles_read, company_roles, signatory, session_hash, session_expires_at)
     SELECT $1, COALESCE($2::uuid, l.team_id), COALESCE($2::uuid, l.company_id), 'Anna', 'Andersson', true, '[]'::jsonb, false, $3, now() + interval '4 hours'
       FROM public.client_connect_links l WHERE l.id = $1
     RETURNING id, company_id, team_id`,
    [linkId, sentCompany, hex(randomUUID())],
  )
  return rows[0]!
}

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

const visibleLinks = (userId: string, teamId: string) =>
  withUserContext(userId, async (client) => {
    const { rows } = await client.query<{ company_id: string }>(`SELECT company_id FROM public.client_connect_links WHERE team_id = $1`, [teamId])
    return rows.map((r) => r.company_id).sort()
  })

describe('who reads a client connect link and its identities', () => {
  it('the team members who reach the client, and not the client itself', async () => {
    const b = await seedByra()
    const linkA = await seedLink(b, b.clientA)
    await seedLink(b, b.clientB)
    await seedIdentity(linkA)
    const other = await seedByra()

    expect(await visibleLinks(b.memberId, b.teamId)).toEqual([b.clientA, b.clientB].sort())
    expect(await visibleLinks(b.limitedId, b.teamId)).toEqual([b.clientB])
    expect(await visibleLinks(b.clientUserId, b.teamId)).toEqual([])
    expect(await visibleLinks(other.memberId, b.teamId)).toEqual([])

    const identities = (userId: string) =>
      withUserContext(userId, async (client) => (await client.query(`SELECT given_name FROM public.client_connect_identities WHERE link_id = $1`, [linkA])).rows)
    expect(await identities(b.memberId)).toEqual([{ given_name: 'Anna' }])
    expect(await identities(b.clientUserId)).toEqual([])
  })

  it('never hands a session the session hash or a token hash, keeps no personnummer at all, and gives anon nothing', async () => {
    const b = await seedByra()
    await seedIdentity(await seedLink(b, b.clientA))
    const state = await withUserContext(b.memberId, (client) =>
      sqlstateOf(() => client.query(`SELECT session_hash FROM public.client_connect_identities`)),
    )
    expect(state).toBe('42501')
    for (const column of ['token_hash', 'reminder_token_hashes']) {
      const tokenState = await withUserContext(b.memberId, (client) => sqlstateOf(() => client.query(`SELECT ${column} FROM public.client_connect_links`)))
      expect(tokenState).toBe('42501')
    }
    const { rows: personal } = await getPool().query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'client_connect_identities' AND column_name LIKE '%personal%'`,
    )
    expect(personal).toEqual([])
    const { rows } = await getPool().query<{ anon_links: boolean; anon_ids: boolean; upd: boolean; ins_ids: boolean }>(
      `SELECT has_table_privilege('anon', 'public.client_connect_links', 'SELECT') AS anon_links,
              has_table_privilege('anon', 'public.client_connect_identities', 'SELECT') AS anon_ids,
              has_table_privilege('authenticated', 'public.client_connect_links', 'UPDATE') AS upd,
              has_table_privilege('authenticated', 'public.client_connect_identities', 'INSERT') AS ins_ids`,
    )
    expect(rows[0]).toEqual({ anon_links: false, anon_ids: false, upd: false, ins_ids: false })
  })
})

describe('a former client', () => {
  it("the team's owners keep reading who identified and what they answered, a plain member does not", async () => {
    const b = await seedByra()
    const linkId = await seedLink(b, b.clientA)
    await seedIdentity(linkId)
    // The client is archived: no longer a live client of the team (byra_task_clients leaves it out).
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [b.clientA])
    const read = (userId: string) =>
      withUserContext(userId, async (client) => (await client.query(`SELECT given_name FROM public.client_connect_identities WHERE link_id = $1`, [linkId])).rows)
    expect(await read(b.ownerId)).toEqual([{ given_name: 'Anna' }])
    expect(await read(b.memberId)).toEqual([])
  })
})

describe('who may send a link', () => {
  it('a member who reaches the client for writing: the link is theirs, made now, with nothing opened, mailed or confirmed, and at most 30 days long', async () => {
    const b = await seedByra()
    const { rows } = await withUserContext(b.memberId, (client) => insertAs(client, b.teamId, b.clientA, b.ownerId))
    const row = rows[0]!
    expect(row.created_by).toBe(b.memberId)
    expect(row.created_at.startsWith('2020')).toBe(false)
    expect(row.opened_at).toBeNull()
    expect(row.finished_at).toBeNull()
    expect(row.reminders_sent).toBe(0)
    // A session cannot make the reminder job mail anyone: only the service role records a sent mail.
    expect(row.mail_sent_at).toBeNull()
    expect(row.skatteverket_confirmed_at).toBeNull()
    expect(row.expires_within_30_days).toBe(true)
  })

  it('not a member limited to another client, the client itself, or another byrå', async () => {
    const b = await seedByra()
    const other = await seedByra()
    expect(await withUserContext(b.limitedId, (client) => sqlstateOf(() => insertAs(client, b.teamId, b.clientA, b.limitedId)))).toBe('42501')
    expect(await withUserContext(b.clientUserId, (client) => sqlstateOf(() => insertAs(client, b.teamId, b.clientA, b.clientUserId)))).toBe('42501')
    expect(await withUserContext(other.memberId, (client) => sqlstateOf(() => insertAs(client, b.teamId, b.clientA, other.memberId)))).toBe('42501')
  })

  it('not for a company outside the byrå team, even from the service role', async () => {
    const b = await seedByra()
    const other = await seedByra()
    const state = await sqlstateOf(() =>
      getPool().query(
        `INSERT INTO public.client_connect_links (team_id, company_id, created_by, token_hash, steps, expires_at)
         VALUES ($1, $2, $3, $4, ARRAY['bank']::text[], now() + interval '1 day')`,
        [b.teamId, other.clientA, b.memberId, hex('x')],
      ),
    )
    expect(state).toBe('22023')
  })

  it('refuses a step that does not exist', async () => {
    const b = await seedByra()
    const state = await sqlstateOf(() =>
      getPool().query(
        `INSERT INTO public.client_connect_links (team_id, company_id, created_by, token_hash, steps, expires_at)
         VALUES ($1, $2, $3, $4, ARRAY['fortnox']::text[], now() + interval '1 day')`,
        [b.teamId, b.clientA, b.memberId, hex('y')],
      ),
    )
    expect(state).toBe('23514')
  })
})

describe('what never changes', () => {
  it('a link keeps its company, sender and token; a reminder only adds a token', async () => {
    const b = await seedByra()
    const linkId = await seedLink(b, b.clientA)
    expect(await sqlstateOf(() => getPool().query(`UPDATE public.client_connect_links SET created_by = $2 WHERE id = $1`, [linkId, b.ownerId]))).toBe('22023')
    expect(await sqlstateOf(() => getPool().query(`UPDATE public.client_connect_links SET token_hash = $2 WHERE id = $1`, [linkId, hex('z')]))).toBe('22023')
    await getPool().query(`UPDATE public.client_connect_links SET reminder_token_hashes = reminder_token_hashes || $2::text, reminders_sent = 1 WHERE id = $1`, [linkId, hex('r1')])
    expect(
      await sqlstateOf(() => getPool().query(`UPDATE public.client_connect_links SET reminder_token_hashes = '{}'::text[] WHERE id = $1`, [linkId])),
    ).toBe('22023')
    await getPool().query(`UPDATE public.client_connect_links SET opened_at = now(), revoked_at = now() WHERE id = $1`, [linkId])
  })

  it('an identity belongs to its link\'s company and team, whatever is sent', async () => {
    const b = await seedByra()
    const linkId = await seedLink(b, b.clientA)
    const identity = await seedIdentity(linkId, b.clientB)
    expect(identity.company_id).toBe(b.clientA)
    expect(identity.team_id).toBe(b.teamId)
    expect(
      await sqlstateOf(() => getPool().query(`UPDATE public.client_connect_identities SET signatory = true WHERE id = $1`, [identity.id])),
    ).toBe('22023')
    expect(
      await sqlstateOf(() => getPool().query(`UPDATE public.client_connect_identities SET given_name = 'Bo' WHERE id = $1`, [identity.id])),
    ).toBe('22023')
  })

  it('a PEP note goes only with a yes, and an answer comes with its time', async () => {
    const b = await seedByra()
    const identity = await seedIdentity(await seedLink(b, b.clientA))
    expect(
      await sqlstateOf(() => getPool().query(`UPDATE public.client_connect_identities SET pep = false, pep_note = 'x', answered_at = now() WHERE id = $1`, [identity.id])),
    ).toBe('23514')
    expect(await sqlstateOf(() => getPool().query(`UPDATE public.client_connect_identities SET pep = true WHERE id = $1`, [identity.id]))).toBe('23514')
    await getPool().query(`UPDATE public.client_connect_identities SET pep = true, pep_note = 'Kommunalråd', answered_at = now() WHERE id = $1`, [identity.id])
  })
})
