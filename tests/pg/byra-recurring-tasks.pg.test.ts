import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser, withSwedishToday } from '@/tests/pg/fixtures'

// Tests for 20261129114731_byra_recurring_tasks.sql: a byrå's recurring tasks
// per client company and the ticks on them. The access rule is tried as every
// role there is: the byrå team's owner, admin and member, a member limited to
// one client, the client's own user outside the team, a member of another
// byrå, anon, and the service role; through every write path (insert, update,
// end, reschedule, tick, untick, delete).

interface Byra {
  teamId: string
  ownerId: string
  adminId: string
  memberId: string
  limitedId: string
  limitedTeamMemberId: string
  clientUserId: string
  clientA: string
  clientB: string
}

async function insertByraTeam(ownerId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`,
    [id, ownerId],
  )
  await getPool().query(
    `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [id, ownerId],
  )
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
    `INSERT INTO public.companies (id, name, entity_type, created_by, team_id)
     VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
    [id, clientUserId, teamId],
  )
  await getPool().query(
    `INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`,
    [id, clientUserId],
  )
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
  await setCompanies(limitedTeamMemberId, [clientA])
  return { teamId, ownerId, adminId, memberId, limitedId, limitedTeamMemberId, clientUserId, clientA, clientB }
}

async function setCompanies(teamMemberId: string, companyIds: string[] | null): Promise<void> {
  await runAsServiceRole((client) =>
    client.query(`SELECT public.set_team_member_companies($1, $2::uuid[])`, [teamMemberId, companyIds]),
  )
}

/** A weekly rule seeded on the superuser connection (the guards still run). */
async function seedRule(b: Byra, companyId: string, assignee: string | null = b.memberId): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.byra_task_rules (team_id, company_id, title, cadence, weekday, assignee_user_id)
     VALUES ($1, $2, 'Leverantörsreskontra', 'weekly', 4, $3) RETURNING id`,
    [b.teamId, companyId, assignee],
  )
  return rows[0]!.id
}

async function seedTick(ruleId: string, date: string, doneBy: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.byra_task_completions (rule_id, team_id, company_id, occurrence_date, done_by)
     SELECT id, team_id, company_id, $2, $3 FROM public.byra_task_rules WHERE id = $1`,
    [ruleId, date, doneBy],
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

const visibleRules = (userId: string, teamId: string) =>
  withUserContext(userId, async (client) => {
    const { rows } = await client.query<{ company_id: string }>(
      `SELECT company_id FROM public.byra_task_rules WHERE team_id = $1`,
      [teamId],
    )
    return rows.map((r) => r.company_id)
  })

const visibleTicks = (userId: string, teamId: string) =>
  withUserContext(userId, async (client) => {
    const { rows } = await client.query<{ company_id: string }>(
      `SELECT company_id FROM public.byra_task_completions WHERE team_id = $1`,
      [teamId],
    )
    return rows.map((r) => r.company_id)
  })

function insertRuleAs(client: PoolClient, b: Byra, companyId: string, assignee: string | null, teamId = b.teamId) {
  return client.query<{ id: string; created_by: string | null }>(
    `INSERT INTO public.byra_task_rules (team_id, company_id, title, cadence, month_day, assignee_user_id, created_by)
     VALUES ($1, $2, 'Lönespecar', 'monthly', 15, $3, $4) RETURNING id, created_by`,
    [teamId, companyId, assignee, b.ownerId],
  )
}

describe('who reads a byrå task', () => {
  it('the team members who reach the client, and nobody else', async () => {
    const b = await seedByra()
    await seedRule(b, b.clientA)
    await seedRule(b, b.clientB)
    const other = await seedByra()
    await seedRule(other, other.clientA, other.memberId)

    for (const user of [b.ownerId, b.adminId, b.memberId]) {
      expect((await visibleRules(user, b.teamId)).sort()).toEqual([b.clientA, b.clientB].sort())
    }
    // Limited to client A by set_team_member_companies.
    expect(await visibleRules(b.limitedId, b.teamId)).toEqual([b.clientA])
    // The client's own user is a member of both companies, but not of the byrå team.
    expect(await visibleRules(b.clientUserId, b.teamId)).toEqual([])
    // A member of another byrå.
    expect(await visibleRules(other.memberId, b.teamId)).toEqual([])
  })

  it('follows a change of the limited member\'s clients', async () => {
    const b = await seedByra()
    await seedRule(b, b.clientA)
    await seedRule(b, b.clientB)

    await setCompanies(b.limitedTeamMemberId, [b.clientB])
    expect(await visibleRules(b.limitedId, b.teamId)).toEqual([b.clientB])
    await setCompanies(b.limitedTeamMemberId, null)
    expect((await visibleRules(b.limitedId, b.teamId)).sort()).toEqual([b.clientA, b.clientB].sort())
  })

  it('ticks follow the same rule', async () => {
    const b = await seedByra()
    await seedTick(await seedRule(b, b.clientA), '2026-11-26', b.memberId)
    await seedTick(await seedRule(b, b.clientB), '2026-11-26', b.memberId)

    expect((await visibleTicks(b.memberId, b.teamId)).sort()).toEqual([b.clientA, b.clientB].sort())
    expect(await visibleTicks(b.limitedId, b.teamId)).toEqual([b.clientA])
    expect(await visibleTicks(b.clientUserId, b.teamId)).toEqual([])
  })

  it('anon has no grant on either table', async () => {
    const { rows } = await getPool().query<{ rules: boolean; ticks: boolean }>(
      `SELECT has_table_privilege('anon', 'public.byra_task_rules', 'SELECT') AS rules,
              has_table_privilege('anon', 'public.byra_task_completions', 'SELECT') AS ticks`,
    )
    expect(rows[0]).toEqual({ rules: false, ticks: false })
    const fns = await getPool().query<{ reachable: boolean; reschedule: boolean }>(
      `SELECT has_function_privilege('anon', 'public.byra_task_clients(boolean)', 'EXECUTE') AS reachable,
              has_function_privilege('anon', 'public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint, uuid, smallint)', 'EXECUTE') AS reschedule`,
    )
    expect(fns.rows[0]).toEqual({ reachable: false, reschedule: false })
  })
})

describe('who writes a byrå task', () => {
  it('a member creates one for a client they reach, named as its creator whatever they send', async () => {
    const b = await seedByra()
    const created = await withUserContext(b.memberId, async (client) => (await insertRuleAs(client, b, b.clientA, b.memberId)).rows[0])
    expect(created?.created_by).toBe(b.memberId)

    const limited = await withUserContext(b.limitedId, async (client) => (await insertRuleAs(client, b, b.clientA, b.limitedId)).rows.length)
    expect(limited).toBe(1)
  })

  it('a rule written from a session starts today and in force, whatever days are sent', async () => {
    const b = await seedByra()
    const row = await withSwedishToday('2099-03-04', () =>
      withUserContext(b.memberId, async (client) => {
        const { rows } = await client.query<{ starts_on: string; ended_on: string | null }>(
          `INSERT INTO public.byra_task_rules (team_id, company_id, title, cadence, weekday, assignee_user_id, starts_on, ended_on)
           VALUES ($1, $2, 'Reskontra', 'weekly', 4, $3, '2020-01-01', '2020-06-01')
           RETURNING starts_on::text, ended_on::text`,
          [b.teamId, b.clientA, b.memberId],
        )
        return rows[0]
      }),
    )
    expect(row).toEqual({ starts_on: '2099-03-04', ended_on: null })
  })

  it('a viewer in the client reads its tasks but writes none, and cannot own one (42501, 22023)', async () => {
    const b = await seedByra()
    const viewerId = await insertAuthUser()
    // A direct viewer membership on client A first: the team sync then leaves it as it is.
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'viewer', 'direct')`,
      [b.clientA, viewerId],
    )
    await insertTeamMember(b.teamId, viewerId, 'member')
    const ruleA = await seedRule(b, b.clientA)
    await seedRule(b, b.clientB)

    expect((await visibleRules(viewerId, b.teamId)).sort()).toEqual([b.clientA, b.clientB].sort())
    expect(await sqlstateOf(() => withUserContext(viewerId, (c) => insertRuleAs(c, b, b.clientA, null)))).toBe('42501')
    expect(await withUserContext(viewerId, async (c) => (await insertRuleAs(c, b, b.clientB, viewerId)).rows.length)).toBe(1)
    expect(
      await sqlstateOf(() =>
        withUserContext(viewerId, (c) =>
          c.query(`INSERT INTO public.byra_task_completions (rule_id, team_id, company_id, occurrence_date) VALUES ($1, $2, $3, '2026-11-26')`, [
            ruleA,
            b.teamId,
            b.clientA,
          ]),
        ),
      ),
    ).toBe('42501')
    const renamed = await withUserContext(viewerId, async (c) =>
      (await c.query(`UPDATE public.byra_task_rules SET title = 'X' WHERE id = $1`, [ruleA])).rowCount,
    )
    expect(renamed).toBe(0)
    expect(await sqlstateOf(() => withUserContext(b.memberId, (c) => insertRuleAs(c, b, b.clientA, viewerId)))).toBe('22023')
  })

  it("an account's hard delete keeps its rules and ticks: who goes, when stays", async () => {
    const b = await seedByra()
    const goneId = await insertAuthUser()
    await insertTeamMember(b.teamId, goneId, 'member')
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.byra_task_rules (team_id, company_id, title, cadence, weekday, assignee_user_id, created_by)
       VALUES ($1, $2, 'Reskontra', 'weekly', 4, $3, $3) RETURNING id`,
      [b.teamId, b.clientA, goneId],
    )
    const ruleId = rows[0]!.id
    const ended = await seedRule(b, b.clientB, goneId)
    await seedTick(ruleId, '2026-11-26', goneId)
    await getPool().query(`UPDATE public.byra_task_rules SET ended_on = now()::date WHERE id = $1`, [ended])
    const before = await getPool().query<{ done_at: string }>(
      `SELECT done_at::text FROM public.byra_task_completions WHERE rule_id = $1`,
      [ruleId],
    )

    await getPool().query(`DELETE FROM auth.users WHERE id = $1`, [goneId])

    const rules = await getPool().query<{ id: string; created_by: string | null; assignee_user_id: string | null }>(
      `SELECT id, created_by, assignee_user_id FROM public.byra_task_rules WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[ruleId, ended]],
    )
    expect(rules.rows.map((r) => [r.created_by, r.assignee_user_id])).toEqual([
      [null, null],
      [null, null],
    ])
    const tick = await getPool().query<{ done_by: string | null; done_at: string }>(
      `SELECT done_by, done_at::text FROM public.byra_task_completions WHERE rule_id = $1`,
      [ruleId],
    )
    expect(tick.rows[0]).toEqual({ done_by: null, done_at: before.rows[0]!.done_at })
  })

  it('refuses a client the caller does not reach (42501)', async () => {
    const b = await seedByra()
    const other = await seedByra()
    expect(await sqlstateOf(() => withUserContext(b.limitedId, (c) => insertRuleAs(c, b, b.clientB, b.limitedId)))).toBe('42501')
    expect(await sqlstateOf(() => withUserContext(b.clientUserId, (c) => insertRuleAs(c, b, b.clientA, null)))).toBe('42501')
    expect(await sqlstateOf(() => withUserContext(other.ownerId, (c) => insertRuleAs(c, b, b.clientA, null)))).toBe('42501')
  })

  it('refuses a company that is not a client of the team, also for the service role (22023)', async () => {
    const b = await seedByra()
    const other = await seedByra()
    // The other byrå's client, under this team's id: the owner of both is never the same person.
    expect(
      await sqlstateOf(() => runAsServiceRole((c) => insertRuleAs(c, b, other.clientA, null))),
    ).toBe('22023')
  })

  it('takes an owner only among the team members who reach the client (22023)', async () => {
    const b = await seedByra()
    const other = await seedByra()
    // The limited member does not reach client B.
    expect(await sqlstateOf(() => withUserContext(b.memberId, (c) => insertRuleAs(c, b, b.clientB, b.limitedId)))).toBe('22023')
    // The client's own user reaches the company but is not in the team.
    expect(await sqlstateOf(() => withUserContext(b.memberId, (c) => insertRuleAs(c, b, b.clientA, b.clientUserId)))).toBe('22023')
    // A member of another byrå.
    expect(await sqlstateOf(() => withUserContext(b.memberId, (c) => insertRuleAs(c, b, b.clientA, other.memberId)))).toBe('22023')
    // Changing the owner later is held to the same rule.
    const ruleId = await seedRule(b, b.clientB)
    expect(
      await sqlstateOf(() =>
        withUserContext(b.adminId, (c) =>
          c.query(`UPDATE public.byra_task_rules SET assignee_user_id = $2 WHERE id = $1`, [ruleId, b.limitedId]),
        ),
      ),
    ).toBe('22023')
  })

  it('keeps an owner who lost the client when something else changes', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b, b.clientA, b.limitedId)
    await setCompanies(b.limitedTeamMemberId, [b.clientB])
    const title = await withUserContext(b.memberId, async (c) => {
      const { rows } = await c.query<{ title: string }>(
        `UPDATE public.byra_task_rules SET title = 'Reskontra' WHERE id = $1 RETURNING title`,
        [ruleId],
      )
      return rows[0]?.title
    })
    expect(title).toBe('Reskontra')
  })

  it('never changes a rule\'s team, client, schedule or start (22023)', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b, b.clientA)
    for (const set of [
      `company_id = '${b.clientB}'`,
      `cadence = 'monthly', weekday = NULL, month_day = 3`,
      `weekday = 5`,
      `starts_on = starts_on - 7`,
    ]) {
      expect(
        await sqlstateOf(() => withUserContext(b.memberId, (c) => c.query(`UPDATE public.byra_task_rules SET ${set} WHERE id = $1`, [ruleId]))),
        set,
      ).toBe('22023')
    }
  })

  it('ends a rule on the day it is ended, and takes no change after that', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b, b.clientA)
    // A day after any day this suite runs on, so it is later than the rule's start.
    await withSwedishToday('2099-12-03', async () => {
      await getPool().query(`UPDATE public.byra_task_rules SET ended_on = '2026-01-01' WHERE id = $1`, [ruleId])
    })
    const { rows } = await getPool().query<{ ended_on: string }>(
      `SELECT ended_on::text FROM public.byra_task_rules WHERE id = $1`,
      [ruleId],
    )
    expect(rows[0]!.ended_on).toBe('2099-12-03')
    expect(
      await sqlstateOf(() => withUserContext(b.memberId, (c) => c.query(`UPDATE public.byra_task_rules SET title = 'Ny' WHERE id = $1`, [ruleId]))),
    ).toBe('22023')
  })

  it('a rule is never deleted from a user session', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b, b.clientA)
    expect(
      await sqlstateOf(() => withUserContext(b.ownerId, (c) => c.query(`DELETE FROM public.byra_task_rules WHERE id = $1`, [ruleId]))),
    ).toBe('42501')
  })

  it('refuses every write to a client the caller does not reach', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b, b.clientB)
    // RLS hides the row: the update matches nothing.
    const updated = await withUserContext(b.limitedId, async (c) =>
      (await c.query(`UPDATE public.byra_task_rules SET title = 'X' WHERE id = $1`, [ruleId])).rowCount,
    )
    expect(updated).toBe(0)
    const byClientUser = await withUserContext(b.clientUserId, async (c) =>
      (await c.query(`UPDATE public.byra_task_rules SET title = 'X' WHERE id = $1`, [ruleId])).rowCount,
    )
    expect(byClientUser).toBe(0)
  })
})

describe('reschedule_byra_task_rule()', () => {
  const reschedule = (client: PoolClient, ruleId: string, assignee: string) =>
    client.query<{ id: string }>(
      `SELECT public.reschedule_byra_task_rule($1, 'Reskontra', 'Ring först', $2, 'weekly', 2::smallint, NULL::smallint) AS id`,
      [ruleId, assignee],
    )

  it('ends the rule today and starts its successor today, in one go', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b, b.clientA)
    const result = await withSwedishToday('2099-12-01', () =>
      withUserContext(b.memberId, async (c) => {
        const { rows } = await reschedule(c, ruleId, b.memberId)
        const both = await c.query<{ id: string; ended_on: string | null; starts_on: string; weekday: number; title: string; note: string | null }>(
          `SELECT id, ended_on::text, starts_on::text, weekday, title, note FROM public.byra_task_rules WHERE id = ANY($1)`,
          [[ruleId, rows[0]!.id]],
        )
        return { newId: rows[0]!.id, rows: both.rows }
      }),
    )
    const old = result.rows.find((r) => r.id === ruleId)!
    const successor = result.rows.find((r) => r.id === result.newId)!
    expect(old.ended_on).toBe('2099-12-01')
    expect(successor).toMatchObject({ ended_on: null, starts_on: '2099-12-01', weekday: 2, title: 'Reskontra', note: 'Ring först' })
  })

  it('reaches only a rule the caller reaches (P0002), and refuses an ended rule (22023)', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b, b.clientB)
    expect(await sqlstateOf(() => withUserContext(b.limitedId, (c) => reschedule(c, ruleId, b.limitedId)))).toBe('P0002')
    expect(await sqlstateOf(() => withUserContext(b.clientUserId, (c) => reschedule(c, ruleId, b.memberId)))).toBe('P0002')

    await getPool().query(`UPDATE public.byra_task_rules SET ended_on = now()::date WHERE id = $1`, [ruleId])
    expect(await sqlstateOf(() => withUserContext(b.memberId, (c) => reschedule(c, ruleId, b.memberId)))).toBe('22023')
  })

  it('holds the successor\'s owner to the same rule (22023)', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b, b.clientB)
    expect(await sqlstateOf(() => withUserContext(b.memberId, (c) => reschedule(c, ruleId, b.limitedId)))).toBe('22023')
  })
})

describe('ticks', () => {
  const tick = (client: PoolClient, ruleId: string, b: Byra, date = '2026-11-26') =>
    client.query<{ done_by: string; team_id: string; company_id: string; recent: boolean }>(
      `INSERT INTO public.byra_task_completions (rule_id, team_id, company_id, occurrence_date, done_by, done_at)
       VALUES ($1, $2, $3, $4, $5, '2020-01-01T00:00:00Z')
       RETURNING done_by, team_id, company_id, done_at > now() - interval '1 minute' AS recent`,
      [ruleId, randomUUID(), b.clientB, date, b.ownerId],
    )

  it('names the caller and now, and takes team and client from the rule, whatever is sent', async () => {
    const b = await seedByra()
    const ruleId = await seedRule(b, b.clientA)
    const row = await withUserContext(b.limitedId, async (c) => (await tick(c, ruleId, b)).rows[0])
    expect(row).toEqual({ done_by: b.limitedId, team_id: b.teamId, company_id: b.clientA, recent: true })
  })

  it('refuses a tick on a rule the caller does not reach, and a second tick of the same day', async () => {
    const b = await seedByra()
    const ruleB = await seedRule(b, b.clientB)
    expect(await sqlstateOf(() => withUserContext(b.limitedId, (c) => tick(c, ruleB, b)))).toBe('23503')
    expect(await sqlstateOf(() => withUserContext(b.clientUserId, (c) => tick(c, ruleB, b)))).toBe('23503')

    await seedTick(ruleB, '2026-11-26', b.memberId)
    expect(await sqlstateOf(() => withUserContext(b.adminId, (c) => tick(c, ruleB, b)))).toBe('23505')
  })

  it('an untick reaches only the ticks the caller reaches; a tick is never edited from a session', async () => {
    const b = await seedByra()
    const ruleB = await seedRule(b, b.clientB)
    await seedTick(ruleB, '2026-11-26', b.memberId)

    const byLimited = await withUserContext(b.limitedId, async (c) =>
      (await c.query(`DELETE FROM public.byra_task_completions WHERE rule_id = $1`, [ruleB])).rowCount,
    )
    expect(byLimited).toBe(0)
    const byMember = await withUserContext(b.memberId, async (c) =>
      (await c.query(`DELETE FROM public.byra_task_completions WHERE rule_id = $1`, [ruleB])).rowCount,
    )
    expect(byMember).toBe(1)
    expect(
      await sqlstateOf(() => withUserContext(b.memberId, (c) => c.query(`UPDATE public.byra_task_completions SET done_by = $2 WHERE rule_id = $1`, [ruleB, b.ownerId]))),
    ).toBe('42501')
  })
})
