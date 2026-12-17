/**
 * The accounting firm's recurring tasks through the real MCP tools (#4166),
 * over a real PostgREST and a Postgres with every migration replayed: the
 * service role, as the MCP server and v1 run it.
 *
 * What no mock can vouch for: that byra_task_clients_for clears exactly the
 * clients the session policies would, that the table guards take the
 * service role's writes and keep who wrote them (created_by, done_by, and
 * reschedule_byra_task_rule's p_created_by), and that the week is read back
 * through the same PostgREST grammar.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { insertAuthUser } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()

const tool = (name: string) => {
  const found = tools.find((t) => t.name === name)
  if (!found) throw new Error(`no tool ${name}`)
  return found
}
const create = tool('gnubok_create_byra_task')
const update = tool('gnubok_update_byra_task')
const remove = tool('gnubok_remove_byra_task')
const complete = tool('gnubok_complete_byra_task')
const list = tool('gnubok_list_byra_tasks')

interface Byra {
  teamId: string
  memberId: string
  limitedId: string
  clientUserId: string
  clientA: string
  clientB: string
}

/** A byrå team with two clients: a member of the whole team, one limited to client A, and the clients' own user. */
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
  const clientUserId = await insertAuthUser()
  const clients: string[] = []
  for (const name of ['Alfa AB', 'Beta AB']) {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, $2, 'aktiebolag', $3, $4)`,
      [id, name, clientUserId, teamId],
    )
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`,
      [id, clientUserId],
    )
    await getPool().query(`SELECT public.sync_team_to_company($1, $2)`, [id, teamId])
    clients.push(id)
  }
  await runAsServiceRole((client) =>
    client.query(`SELECT public.set_team_member_companies($1, $2::uuid[])`, [limited.rows[0]!.id, [clients[0]]]),
  )
  return { teamId, memberId, limitedId, clientUserId, clientA: clients[0]!, clientB: clients[1]! }
}

/** Today's ISO weekday in Stockholm, the day the database starts a rule on. */
function isoWeekdayOf(date: string): number {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay()
  return day === 0 ? 7 : day
}

const ruleRow = async (id: string) =>
  (
    await getPool().query<{ company_id: string; created_by: string | null; starts_on: string; ended_on: string | null; weekday: number }>(
      `SELECT company_id, created_by, starts_on::text, ended_on::text, weekday FROM public.byra_task_rules WHERE id = $1`,
      [id],
    )
  ).rows[0]

async function codeOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

describe('the byrå task tools on the service role', () => {
  it('create, list, tick, untick, reschedule and remove, recording who did each', async () => {
    const b = await seedByra()
    const today = todayIsoStockholm()
    const weekday = isoWeekdayOf(today)

    const created = (await create.execute({ title: 'Leverantörsreskontra', cadence: 'weekly', weekday }, b.clientA, b.memberId, supabase)) as {
      rule: { rule_id: string; company_id: string; owner_user_id: string; starts_on: string; ended_on: string | null }
    }
    expect(created.rule).toMatchObject({ company_id: b.clientA, owner_user_id: b.memberId, starts_on: today, ended_on: null })
    expect(await ruleRow(created.rule.rule_id)).toMatchObject({ company_id: b.clientA, created_by: b.memberId, starts_on: today })

    const ticked = (await complete.execute({ rule_id: created.rule.rule_id, date: today }, b.clientA, b.memberId, supabase)) as {
      done: { done_by_user_id: string } | null
    }
    expect(ticked.done?.done_by_user_id).toBe(b.memberId)

    const week = (await list.execute({}, '', b.memberId, supabase)) as {
      team: { id: string }
      days: Array<{ date: string; tasks: Array<{ rule_id: string; company_name: string; done: { done_by_user_id: string } | null }> }>
      rules: Array<{ rule_id: string }>
      people: Array<{ user_id: string; company_ids: string[] }>
    }
    expect(week.team.id).toBe(b.teamId)
    expect(week.rules.map((r) => r.rule_id)).toEqual([created.rule.rule_id])
    const todays = week.days.find((d) => d.date === today)!.tasks
    expect(todays).toEqual([
      expect.objectContaining({ rule_id: created.rule.rule_id, company_name: 'Alfa AB', done: expect.objectContaining({ done_by_user_id: b.memberId }) }),
    ])
    expect(week.people.find((p) => p.user_id === b.limitedId)?.company_ids).toEqual([b.clientA])

    const unticked = (await complete.execute({ rule_id: created.rule.rule_id, date: today, is_completed: false }, b.clientA, b.memberId, supabase)) as {
      done: unknown
    }
    expect(unticked.done).toBeNull()

    // A new schedule: the rule ends today and its successor names the key's user as creator.
    const moved = (await update.execute(
      { rule_id: created.rule.rule_id, cadence: 'weekly', weekday: (weekday % 7) + 1, assignee_user_id: b.limitedId },
      b.clientA,
      b.memberId,
      supabase,
    )) as { rule: { rule_id: string; owner_user_id: string }; replaced_rule_id: string }
    expect(moved.replaced_rule_id).toBe(created.rule.rule_id)
    expect(moved.rule.owner_user_id).toBe(b.limitedId)
    expect(await ruleRow(created.rule.rule_id)).toMatchObject({ ended_on: today })
    expect(await ruleRow(moved.rule.rule_id)).toMatchObject({ created_by: b.memberId, starts_on: today, ended_on: null })

    const removed = (await remove.execute({ rule_id: moved.rule.rule_id }, b.clientA, b.memberId, supabase)) as { rule: { ended_on: string } }
    expect(removed.rule.ended_on).toBe(today)
    // Removed is removed: again changes nothing.
    expect(((await remove.execute({ rule_id: moved.rule.rule_id }, b.clientA, b.memberId, supabase)) as { rule: { ended_on: string } }).rule.ended_on).toBe(today)
  })

  it('a quarterly and a yearly task come back on their days, and nowhere in between', async () => {
    const b = await seedByra()
    const year = Number(todayIsoStockholm().slice(0, 4)) + 1
    const dueIn = async (date: string) => {
      const week = (await list.execute({ week: date }, '', b.memberId, supabase)) as { days: Array<{ tasks: Array<{ title: string; due_date: string }> }> }
      return week.days.flatMap((d) => d.tasks).map((t) => `${t.title} ${t.due_date}`)
    }
    const quarterly = (await create.execute({ title: 'Kvartalsmoms', cadence: 'quarterly', month: 5, month_day: 12 }, b.clientA, b.memberId, supabase)) as {
      rule: { rule_id: string; month: number; month_day: number }
    }
    // Any month of the quarter names it; the first is the one kept.
    expect(quarterly.rule).toMatchObject({ month: 2, month_day: 12 })
    for (const month of ['02', '05', '08', '11']) expect(await dueIn(`${year}-${month}-12`)).toEqual([`Kvartalsmoms ${year}-${month}-12`])
    for (const month of ['03', '06', '12']) expect(await dueIn(`${year}-${month}-12`)).toEqual([])

    // Moved to once a year: the successor carries the new schedule through the database function.
    const yearly = (await update.execute({ rule_id: quarterly.rule.rule_id, title: 'Bokslut', cadence: 'yearly', month: 6, month_day: 30 }, b.clientA, b.memberId, supabase)) as {
      rule: { cadence: string; month: number; month_day: number }
      replaced_rule_id: string
    }
    expect(yearly).toMatchObject({ rule: { cadence: 'yearly', month: 6, month_day: 30 }, replaced_rule_id: quarterly.rule.rule_id })
    expect(await dueIn(`${year}-06-30`)).toEqual([`Bokslut ${year}-06-30`])
    expect(await dueIn(`${year}-05-12`)).toEqual([])
  })

  it('a yearly task left undone is late half a year on, and its tick is read from as far back', async () => {
    const b = await seedByra()
    const due = addDaysIso(todayIsoStockholm(), -180)
    // In force since before it fell due, which no door can write: they start a rule today.
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.byra_task_rules (team_id, company_id, title, cadence, month, month_day, assignee_user_id, starts_on)
       VALUES ($1, $2, 'Bokslut', 'yearly', $3, $4, $5, $6::date - 1) RETURNING id`,
      [b.teamId, b.clientA, Number(due.slice(5, 7)), Number(due.slice(8, 10)), b.memberId, due],
    )
    const late = async () =>
      ((await list.execute({}, '', b.memberId, supabase)) as { late: Array<{ due_date: string }> }).late.map((t) => t.due_date)
    expect(await late()).toEqual([due])
    await complete.execute({ rule_id: rows[0]!.id, date: due }, b.clientA, b.memberId, supabase)
    expect(await late()).toEqual([])
  })

  it('tells a recorded creator from none: the seven-argument reschedule on the service role names nobody', async () => {
    // The negative control of the creator checks above: without p_created_by the
    // service role leaves created_by empty, so a door that dropped it would fail them.
    const b = await seedByra()
    const made = (await create.execute({ title: 'Moms', cadence: 'monthly', month_day: 12 }, b.clientA, b.memberId, supabase)) as {
      rule: { rule_id: string }
    }
    const { data: newId, error } = await supabase.rpc('reschedule_byra_task_rule', {
      p_rule_id: made.rule.rule_id,
      p_title: 'Moms',
      p_note: null,
      p_assignee_user_id: b.memberId,
      p_cadence: 'monthly',
      p_weekday: null,
      p_month_day: 13,
    })
    expect(error).toBeNull()
    expect(await ruleRow(newId as string)).toMatchObject({ created_by: null })
  })

  it('clears only the clients the user writes for in the team: a limited member and the client\'s own user are refused', async () => {
    const b = await seedByra()
    const input = { title: 'Lönespecar', cadence: 'monthly', month_day: 25 }

    // The control: the same call for the member of the whole team writes, with the client's
    // id in any case (the database's clearance is asked for that one client).
    const made = (await create.execute(input, b.clientB.toUpperCase(), b.memberId, supabase)) as { rule: { rule_id: string; company_id: string } }
    expect(made.rule.company_id).toBe(b.clientB)
    expect((await ruleRow(made.rule.rule_id))?.company_id).toBe(b.clientB)

    expect(await codeOf(() => create.execute(input, b.clientB, b.limitedId, supabase))).toBe('FORBIDDEN')
    expect(await codeOf(() => create.execute(input, b.clientA, b.clientUserId, supabase))).toBe('FORBIDDEN')
    // A rule of client B through client A's door is not found, even for the member who reaches both.
    expect(await codeOf(() => remove.execute({ rule_id: made.rule.rule_id }, b.clientA, b.memberId, supabase))).toBe('NOT_FOUND')
    expect((await ruleRow(made.rule.rule_id))?.ended_on).toBeNull()

    // The limited member's week has client A's tasks only.
    await create.execute(input, b.clientA, b.limitedId, supabase)
    const week = (await list.execute({}, '', b.limitedId, supabase)) as { rules: Array<{ company_id: string }> }
    expect(week.rules.map((r) => r.company_id)).toEqual([b.clientA])
    // And the client's own user is in no byrå team.
    await expect(list.execute({}, '', b.clientUserId, supabase)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
