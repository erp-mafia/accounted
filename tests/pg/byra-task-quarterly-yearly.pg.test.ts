import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { SCHEDULE_FIELDS, TASK_CADENCES, scheduleFor, type TaskSchedule } from '@/lib/byra/tasks/schedule'
import { insertAuthUser } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'

// Tests for 20261217162500_byra_task_quarterly_yearly.sql: a recurring task
// every quarter or every year names its month, the table takes exactly the
// schedules the app writes (scheduleFor), and the month is as fixed on a rule
// as the rest of its schedule, on every write path.

interface Byra {
  teamId: string
  memberId: string
  clientId: string
}

async function seedByra(): Promise<Byra> {
  const memberId = await insertAuthUser()
  const teamId = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [teamId, memberId])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [teamId, memberId])
  const clientId = randomUUID()
  await getPool().query(
    `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
    [clientId, memberId, teamId],
  )
  await getPool().query(`SELECT public.sync_team_to_company($1, $2)`, [clientId, teamId])
  return { teamId, memberId, clientId }
}

const insertRule = (client: Pick<PoolClient, 'query'>, b: Byra, s: TaskSchedule) =>
  client.query<{ id: string }>(
    `INSERT INTO public.byra_task_rules (team_id, company_id, title, cadence, weekday, month_day, month, assignee_user_id)
     VALUES ($1, $2, 'Kvartalsmoms', $3, $4, $5, $6, $7) RETURNING id`,
    [b.teamId, b.clientId, s.cadence, s.weekday, s.month_day, s.month, b.memberId],
  )

const seedRule = async (b: Byra, s: TaskSchedule) => (await insertRule(getPool(), b, s)).rows[0]!.id

const scheduleOf = async (client: Pick<PoolClient, 'query'>, id: string) =>
  (
    await client.query<TaskSchedule & { ended: boolean }>(
      `SELECT cadence, weekday, month_day, month, ended_on IS NOT NULL AS ended FROM public.byra_task_rules WHERE id = $1`,
      [id],
    )
  ).rows[0]

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

const QUARTERLY = scheduleFor('quarterly', { month: 5, month_day: 12 })
const YEARLY = scheduleFor('yearly', { month: 12, month_day: 31 })

describe('the schedules a byrå task can have', () => {
  it('takes every schedule the app writes, whichever month names the quarter', async () => {
    const b = await seedByra()
    for (const cadence of TASK_CADENCES) {
      for (let month = 1; month <= 12; month++) {
        const schedule = scheduleFor(cadence, { weekday: 4, month_day: 31, month })
        const id = await withUserContext(b.memberId, async (c) => (await insertRule(c, b, schedule)).rows[0]!.id)
        expect(id, `${cadence} ${month}`).toBeTruthy()
      }
    }
  })

  it('refuses a schedule without a field its cadence needs, or with one it does not use (23514)', async () => {
    const b = await seedByra()
    const complete = { weekday: 4, month_day: 12, month: 2 }
    for (const cadence of TASK_CADENCES) {
      const schedule = scheduleFor(cadence, complete)
      for (const field of ['weekday', 'month_day', 'month'] as const) {
        const broken = { ...schedule, [field]: SCHEDULE_FIELDS[cadence].includes(field) ? null : complete[field] }
        expect(await sqlstateOf(() => runAsServiceRole((c) => insertRule(c, b, broken))), `${cadence} ${field}`).toBe('23514')
      }
    }
  })

  it('refuses a month outside the year, and a quarterly one past the first of its months (23514)', async () => {
    const b = await seedByra()
    for (const bad of [
      { ...QUARTERLY, month: 0 },
      { ...QUARTERLY, month: 4 },
      { ...QUARTERLY, month_day: 32 },
      { ...YEARLY, month: 0 },
      { ...YEARLY, month: 13 },
      { ...YEARLY, month_day: 0 },
    ]) {
      expect(await sqlstateOf(() => runAsServiceRole((c) => insertRule(c, b, bad))), JSON.stringify(bad)).toBe('23514')
    }
  })
})

describe('the month of a rule', () => {
  it('never changes, in a session or on the service role (22023)', async () => {
    const b = await seedByra()
    const id = await seedRule(b, YEARLY)
    const move = (c: PoolClient) => c.query(`UPDATE public.byra_task_rules SET month = 6 WHERE id = $1`, [id])
    expect(await sqlstateOf(() => withUserContext(b.memberId, move))).toBe('22023')
    expect(await sqlstateOf(() => runAsServiceRole(move))).toBe('22023')
    expect(await scheduleOf(getPool(), id)).toEqual({ ...YEARLY, ended: false })
  })

  it('cannot change under cover of an account delete, the one write an ended rule takes', async () => {
    const b = await seedByra()
    const id = await seedRule(b, YEARLY)
    await getPool().query(`UPDATE public.byra_task_rules SET ended_on = now()::date WHERE id = $1`, [id])
    const write = (set: string) => runAsServiceRole((c) => c.query(`UPDATE public.byra_task_rules SET ${set} WHERE id = $1`, [id]))
    expect(await sqlstateOf(() => write('assignee_user_id = NULL, month = 6'))).toBe('22023')
    expect(await sqlstateOf(() => write('assignee_user_id = NULL'))).toBeUndefined()
  })
})

describe('reschedule_byra_task_rule() with a month', () => {
  const reschedule = (c: PoolClient, id: string, owner: string, s: TaskSchedule) =>
    c.query<{ id: string }>(
      `SELECT public.reschedule_byra_task_rule(p_rule_id => $1, p_title => 'Kvartalsmoms', p_note => NULL, p_assignee_user_id => $2,
         p_cadence => $3, p_weekday => $4, p_month_day => $5, p_month => $6, p_created_by => $2) AS id`,
      [id, owner, s.cadence, s.weekday, s.month_day, s.month],
    )

  it('starts a successor on the new schedule and ends the rule, which keeps its own', async () => {
    const b = await seedByra()
    const id = await seedRule(b, QUARTERLY)
    const result = await withUserContext(b.memberId, async (c) => {
      const next = (await reschedule(c, id, b.memberId, YEARLY)).rows[0]!.id
      return { old: await scheduleOf(c, id), successor: await scheduleOf(c, next) }
    })
    expect(result).toEqual({ old: { ...QUARTERLY, ended: true }, successor: { ...YEARLY, ended: false } })
  })

  it('a refused schedule leaves the rule in force (23514)', async () => {
    const b = await seedByra()
    const id = await seedRule(b, QUARTERLY)
    expect(await sqlstateOf(() => withUserContext(b.memberId, (c) => reschedule(c, id, b.memberId, { ...YEARLY, month: null })))).toBe('23514')
    expect(await scheduleOf(getPool(), id)).toEqual({ ...QUARTERLY, ended: false })
  })

  it('takes the call of the code before this migration, without a month', async () => {
    const b = await seedByra()
    const id = await seedRule(b, YEARLY)
    const successor = await withUserContext(b.memberId, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT public.reschedule_byra_task_rule(p_rule_id => $1, p_title => 'Reskontra', p_note => NULL, p_assignee_user_id => $2,
           p_cadence => 'weekly', p_weekday => 2::smallint, p_month_day => NULL, p_created_by => $2) AS id`,
        [id, b.memberId],
      )
      return scheduleOf(c, rows[0]!.id)
    })
    expect(successor).toEqual({ cadence: 'weekly', weekday: 2, month_day: null, month: null, ended: false })
  })

  it('is one function, closed to anon', async () => {
    const { rows } = await getPool().query<{ args: string; anon: boolean; member: boolean }>(
      `SELECT pg_get_function_identity_arguments(oid) AS args,
              has_function_privilege('anon', oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', oid, 'EXECUTE') AS member
       FROM pg_proc WHERE proname = 'reschedule_byra_task_rule'`,
    )
    expect(rows).toEqual([{ args: expect.stringContaining('p_month smallint'), anon: false, member: true }])
  })
})
