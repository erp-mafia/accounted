import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261129161947_byra_task_agent_doors.sql (on top of 20261129114731_byra_recurring_tasks.sql):
//
//   1. byra_task_clients_for(user, for_write) answers for a named user exactly
//      what byra_task_clients() answers for that user in a session, for every
//      role there is, and only the service role may call it;
//   2. the policies, now reading it through byra_task_clients(), still keep a
//      limited member to their clients;
//   3. reschedule_byra_task_rule() names who rescheduled for a service-role
//      caller, and the signed-in user in a session whatever is sent, and
//      refuses an ended rule on the service role too.

interface Byra {
  teamId: string
  ownerId: string
  memberId: string
  limitedId: string
  viewerId: string
  invoicerId: string
  clientUserId: string
  clientA: string
  clientB: string
}

async function seedByra(): Promise<Byra> {
  const ownerId = await insertAuthUser()
  const teamId = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [teamId, ownerId])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [teamId, ownerId])
  const memberId = await insertAuthUser()
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'member')`, [teamId, memberId])
  const limitedId = await insertAuthUser()
  const limited = await getPool().query<{ id: string }>(
    `INSERT INTO public.team_members (team_id, user_id, role, all_companies) VALUES ($1, $2, 'member', false) RETURNING id`,
    [teamId, limitedId],
  )
  const viewerId = await insertAuthUser()
  const invoicerId = await insertAuthUser()
  const clientUserId = await insertAuthUser()
  const clients: string[] = []
  for (let i = 0; i < 2; i++) {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
      [id, clientUserId, teamId],
    )
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`,
      [id, clientUserId],
    )
    // The viewer reads client A only, and the invoicer only invoices there, by direct
    // memberships the team sync leaves as they are.
    if (i === 0) {
      await getPool().query(
        `INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'viewer', 'direct'), ($1, $3, 'invoicer', 'direct')`,
        [id, viewerId, invoicerId],
      )
    }
    await getPool().query(`SELECT public.sync_team_to_company($1, $2)`, [id, teamId])
    clients.push(id)
  }
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'member')`, [teamId, viewerId])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'member')`, [teamId, invoicerId])
  await runAsServiceRole((client) =>
    client.query(`SELECT public.set_team_member_companies($1, $2::uuid[])`, [limited.rows[0]!.id, [clients[0]]]),
  )
  return { teamId, ownerId, memberId, limitedId, viewerId, invoicerId, clientUserId, clientA: clients[0]!, clientB: clients[1]! }
}

const pairs = (rows: Array<{ team_id: string; company_id: string }>) => rows.map((r) => `${r.team_id}:${r.company_id}`).sort()

async function forUser(userId: string, forWrite: boolean): Promise<string[]> {
  return runAsServiceRole(async (client) =>
    pairs((await client.query(`SELECT * FROM public.byra_task_clients_for($1, $2)`, [userId, forWrite])).rows),
  )
}

async function inSession(userId: string, forWrite: boolean): Promise<string[]> {
  return withUserContext(userId, async (client) =>
    pairs((await client.query(`SELECT * FROM public.byra_task_clients($1)`, [forWrite])).rows),
  )
}

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

describe('byra_task_clients_for()', () => {
  it('answers for a named user what byra_task_clients() answers in their session, for every role', async () => {
    const b = await seedByra()
    const both = [`${b.teamId}:${b.clientA}`, `${b.teamId}:${b.clientB}`].sort()
    const expected: Array<[string, string[], string[]]> = [
      [b.ownerId, both, both],
      [b.memberId, both, both],
      [b.limitedId, [`${b.teamId}:${b.clientA}`], [`${b.teamId}:${b.clientA}`]],
      // Reads client A as a viewer, writes only client B.
      [b.viewerId, both, [`${b.teamId}:${b.clientB}`]],
      // Only invoices for client A: its tasks are out of reach, read and write.
      [b.invoicerId, [`${b.teamId}:${b.clientB}`], [`${b.teamId}:${b.clientB}`]],
      // The client's own user is in no byrå team.
      [b.clientUserId, [], []],
    ]
    for (const [userId, read, write] of expected) {
      expect(await forUser(userId, false)).toEqual(read)
      expect(await forUser(userId, true)).toEqual(write)
      expect(await inSession(userId, false)).toEqual(read)
      expect(await inSession(userId, true)).toEqual(write)
    }
  })

  it('is the service role\'s alone: a session or anon cannot ask about another user', async () => {
    const b = await seedByra()
    expect(
      await sqlstateOf(() =>
        withUserContext(b.memberId, (client) => client.query(`SELECT * FROM public.byra_task_clients_for($1, false)`, [b.ownerId])),
      ),
    ).toBe('42501')
    const { rows } = await getPool().query<{ anon: boolean; authenticated: boolean; service: boolean }>(
      `SELECT has_function_privilege('anon', 'public.byra_task_clients_for(uuid, boolean)', 'EXECUTE') AS anon,
              has_function_privilege('authenticated', 'public.byra_task_clients_for(uuid, boolean)', 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', 'public.byra_task_clients_for(uuid, boolean)', 'EXECUTE') AS service`,
    )
    expect(rows[0]).toEqual({ anon: false, authenticated: false, service: true })
  })

  it('still keeps a limited member to their clients through the policies', async () => {
    const b = await seedByra()
    for (const companyId of [b.clientA, b.clientB]) {
      await getPool().query(
        `INSERT INTO public.byra_task_rules (team_id, company_id, title, cadence, weekday) VALUES ($1, $2, 'Reskontra', 'weekly', 4)`,
        [b.teamId, companyId],
      )
    }
    const seen = await withUserContext(b.limitedId, async (client) =>
      (await client.query<{ company_id: string }>(`SELECT company_id FROM public.byra_task_rules WHERE team_id = $1`, [b.teamId])).rows.map(
        (r) => r.company_id,
      ),
    )
    expect(seen).toEqual([b.clientA])
  })
})

describe('reschedule_byra_task_rule() names who rescheduled', () => {
  async function seedRule(b: Byra): Promise<string> {
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.byra_task_rules (team_id, company_id, title, cadence, weekday, assignee_user_id, created_by)
       VALUES ($1, $2, 'Reskontra', 'weekly', 4, $3, $3) RETURNING id`,
      [b.teamId, b.clientA, b.memberId],
    )
    return rows[0]!.id
  }

  const creatorOf = async (id: string) =>
    (await getPool().query<{ created_by: string | null }>(`SELECT created_by FROM public.byra_task_rules WHERE id = $1`, [id])).rows[0]!.created_by

  it('refuses an ended rule on the service role, also one ended today, so a rule has one successor', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b)
    const reschedule = (weekday: number) =>
      runAsServiceRole(async (client) =>
        client.query(
          `SELECT public.reschedule_byra_task_rule($1, 'Reskontra', NULL, $2, 'weekly', $3::smallint, NULL::smallint, $2) AS id`,
          [ruleId, b.memberId, weekday],
        ),
      )
    await reschedule(2)
    // The first reschedule ended the rule today: a second one is refused, not forked.
    expect(await sqlstateOf(() => reschedule(3))).toBe('22023')
    const { rows } = await getPool().query<{ live: string }>(
      `SELECT count(*)::text AS live FROM public.byra_task_rules WHERE team_id = $1 AND company_id = $2 AND ended_on IS NULL`,
      [b.teamId, b.clientA],
    )
    expect(rows[0]!.live).toBe('1')
  })

  it('records the user a service-role caller names', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b)
    const newId = await runAsServiceRole(async (client) =>
      (
        await client.query<{ id: string }>(
          `SELECT public.reschedule_byra_task_rule($1, 'Reskontra', NULL, $2, 'weekly', 2::smallint, NULL::smallint, $3) AS id`,
          [ruleId, b.memberId, b.ownerId],
        )
      ).rows[0]!.id,
    )
    expect(await creatorOf(newId)).toBe(b.ownerId)
  })

  it('records the signed-in user in a session, whatever is sent, and takes the call without a creator', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b)
    const creators = await withUserContext(b.memberId, async (client) => {
      const named = await client.query<{ id: string }>(
        `SELECT public.reschedule_byra_task_rule($1, 'Reskontra', NULL, $2, 'weekly', 2::smallint, NULL::smallint, $3) AS id`,
        [ruleId, b.memberId, b.ownerId],
      )
      // The dashboard's call: seven named arguments, the creator left out.
      const unnamed = await client.query<{ id: string }>(
        `SELECT public.reschedule_byra_task_rule(p_rule_id => $1, p_title => 'Reskontra', p_note => NULL, p_assignee_user_id => $2,
                p_cadence => 'weekly', p_weekday => 3::smallint, p_month_day => NULL::smallint) AS id`,
        [named.rows[0]!.id, b.memberId],
      )
      const { rows } = await client.query<{ created_by: string }>(
        `SELECT created_by FROM public.byra_task_rules WHERE id = ANY($1::uuid[]) ORDER BY created_at, id`,
        [[named.rows[0]!.id, unnamed.rows[0]!.id]],
      )
      return rows.map((r) => r.created_by)
    })
    expect(creators).toEqual([b.memberId, b.memberId])
  })
})
