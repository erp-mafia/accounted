import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261223170000_byra_time_register.sql:
//
//   1. who sees what: a person their own hours; an owner or admin the client
//      rows of the team, and of internal hours and absence only a week's sum;
//      a client's own user nothing;
//   2. the guard: the client is a live client of the team, one the caller
//      reaches in a session; its name is written on the row; who wrote the
//      row cannot be written for someone else;
//   3. a locked week takes no change, and an unchanged row sent again passes;
//   4. what a hard-deleted account, company or team leaves behind.

const MONDAY = '2026-12-14'
const WEDNESDAY = '2026-12-16'

interface Byra {
  teamId: string
  ownerId: string
  memberId: string
  limitedId: string
  clientUserId: string
  clientA: string
  clientB: string
}

async function insertClient(teamId: string, clientUserId: string, name: string): Promise<string> {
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
  return id
}

/** A byrå team with an owner, a member of the whole team, one limited to client A, and the clients' own user. */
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
  const clientA = await insertClient(teamId, clientUserId, 'Alfa AB')
  const clientB = await insertClient(teamId, clientUserId, 'Beta AB')
  await runAsServiceRole((client) =>
    client.query(`SELECT public.set_team_member_companies($1, $2::uuid[])`, [limited.rows[0]!.id, [clientA]]),
  )
  return { teamId, ownerId, memberId, limitedId, clientUserId, clientA, clientB }
}

interface Entry {
  kind?: string
  companyId?: string | null
  clientName?: string | null
  day?: string
  hours?: number
  billable?: number
  reference?: string | null
  createdBy?: string | null
}

/** An entry as the write service sends it, on the connection given. Answers its id. */
async function insertEntry(db: Pick<PoolClient, 'query'>, teamId: string, userId: string, entry: Entry = {}): Promise<string> {
  const kind = entry.kind ?? 'client'
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO public.byra_time_entries
       (team_id, user_id, kind, company_id, client_name, worked_on, hours, billable_hours, external_reference, source, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'api', $10) RETURNING id`,
    [
      teamId, userId, kind, entry.companyId ?? null, entry.clientName ?? null, entry.day ?? WEDNESDAY, entry.hours ?? 1.5,
      entry.billable ?? (kind === 'client' ? entry.hours ?? 1.5 : 0), entry.reference ?? null, entry.createdBy ?? null,
    ],
  )
  return rows[0]!.id
}

const lockWeek = (teamId: string, userId: string, monday = MONDAY) =>
  getPool().query(`INSERT INTO public.byra_time_weeks (team_id, user_id, week_start) VALUES ($1, $2, $3)`, [teamId, userId, monday])

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

const visibleKinds = (userId: string, teamId: string) =>
  withUserContext(userId, async (client) => {
    const { rows } = await client.query<{ kind: string; user_id: string }>(
      `SELECT kind, user_id FROM public.byra_time_entries WHERE team_id = $1`,
      [teamId],
    )
    return rows.map((r) => `${r.user_id}:${r.kind}`).sort()
  })

describe('who sees the hours', () => {
  it('a person their own; the owner also the client rows of the team, never the internal hours or absence; a client nothing', async () => {
    const b = await seedByra()
    for (const kind of ['client', 'internal', 'absence']) {
      const companyId = kind === 'client' ? b.clientA : null
      await insertEntry(getPool(), b.teamId, b.memberId, { kind, companyId })
      await insertEntry(getPool(), b.teamId, b.ownerId, { kind, companyId })
    }

    const own = (id: string) => ['absence', 'client', 'internal'].map((kind) => `${id}:${kind}`)
    expect(await visibleKinds(b.memberId, b.teamId)).toEqual(own(b.memberId))
    expect(await visibleKinds(b.ownerId, b.teamId)).toEqual([...own(b.ownerId), `${b.memberId}:client`].sort())
    expect(await visibleKinds(b.limitedId, b.teamId)).toEqual([])
    expect(await visibleKinds(b.clientUserId, b.teamId)).toEqual([])

    const outsider = await seedByra()
    expect(await visibleKinds(outsider.ownerId, b.teamId)).toEqual([])
  })

  it('a person who left the team no longer reads it', async () => {
    const b = await seedByra()
    await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA })
    await getPool().query(`DELETE FROM public.team_members WHERE team_id = $1 AND user_id = $2`, [b.teamId, b.memberId])
    expect(await visibleKinds(b.memberId, b.teamId)).toEqual([])
    expect(await visibleKinds(b.ownerId, b.teamId)).toEqual([`${b.memberId}:client`])
  })

  it('the week sums: the owner gets the team, a member themselves, and the session function answers as the named one', async () => {
    const b = await seedByra()
    await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA, hours: 4, billable: 3.5 })
    await insertEntry(getPool(), b.teamId, b.memberId, { kind: 'internal', hours: 2 })
    await insertEntry(getPool(), b.teamId, b.memberId, { kind: 'absence', hours: 2, day: '2026-12-20' })
    await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA, day: '2026-12-21' })
    await insertEntry(getPool(), b.teamId, b.ownerId, { companyId: b.clientB, hours: 1 })
    await lockWeek(b.teamId, b.limitedId)

    // Any two days of the week: the function widens to whole weeks.
    const totals = (userId: string) =>
      withUserContext(userId, async (client) => {
        const { rows } = await client.query(
          `SELECT user_id, week_start::text, worked_hours::float8 AS worked, billable_hours::float8 AS billable,
                  internal_hours::float8 AS internal, absence_hours::float8 AS absence, locked_at IS NOT NULL AS locked
           FROM public.byra_time_week_totals('2026-12-15', '2026-12-17') WHERE team_id = $1`,
          [b.teamId],
        )
        return rows.sort((x, y) => y.worked - x.worked)
      })
    const member = { user_id: b.memberId, week_start: MONDAY, worked: 6, billable: 3.5, internal: 2, absence: 2, locked: false }
    expect(await totals(b.ownerId)).toEqual([
      member,
      { user_id: b.ownerId, week_start: MONDAY, worked: 1, billable: 1, internal: 0, absence: 0, locked: false },
      { user_id: b.limitedId, week_start: MONDAY, worked: 0, billable: 0, internal: 0, absence: 0, locked: true },
    ])
    expect(await totals(b.memberId)).toEqual([member])
    expect(await totals(b.clientUserId)).toEqual([])

    const named = await runAsServiceRole((client) =>
      client.query(`SELECT user_id FROM public.byra_time_week_totals_for($1, $2, $2)`, [b.ownerId, MONDAY]),
    )
    expect(named.rows).toHaveLength(3)
    expect(
      await sqlstateOf(() =>
        withUserContext(b.memberId, (client) => client.query(`SELECT * FROM public.byra_time_week_totals_for($1, $2, $2)`, [b.ownerId, MONDAY])),
      ),
    ).toBe('42501')
  })
})

describe('writing hours', () => {
  it('in a session: for oneself, on a client one reaches, signed with who wrote it', async () => {
    const b = await seedByra()
    const row = await withUserContext(b.limitedId, async (client) => {
      const id = await insertEntry(client, b.teamId, b.limitedId, { companyId: b.clientA, createdBy: b.ownerId })
      const { rows } = await client.query(`SELECT client_name, source, created_by FROM public.byra_time_entries WHERE id = $1`, [id])
      return rows[0]
    })
    expect(row).toEqual({ client_name: 'Alfa AB', source: 'app', created_by: b.limitedId })

    const refused = (userId: string, forUser: string, entry: Entry) =>
      sqlstateOf(() => withUserContext(userId, (client) => insertEntry(client, b.teamId, forUser, entry)))
    expect(await refused(b.limitedId, b.limitedId, { companyId: b.clientB })).toBe('42501')
    expect(await refused(b.memberId, b.ownerId, { companyId: b.clientA })).toBe('42501')
    expect(await refused(b.clientUserId, b.clientUserId, { companyId: b.clientA })).toBe('42501')
  })

  it("an owner corrects and adds client hours for the team, but cannot touch another person's internal hours", async () => {
    const b = await seedByra()
    const client = await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA })
    const internal = await insertEntry(getPool(), b.teamId, b.memberId, { kind: 'internal' })
    const touched = (as: string, id: string) =>
      withUserContext(as, async (db) => [
        (await db.query(`UPDATE public.byra_time_entries SET hours = 3 WHERE id = $1`, [id])).rowCount,
        (await db.query(`DELETE FROM public.byra_time_entries WHERE id = $1`, [id])).rowCount,
      ])
    expect(await touched(b.ownerId, client)).toEqual([1, 1])
    expect(await touched(b.ownerId, internal)).toEqual([0, 0])
    expect(await touched(b.limitedId, client)).toEqual([0, 0])
    expect(await touched(b.memberId, internal)).toEqual([1, 1])
    const added = await withUserContext(b.ownerId, async (db) => {
      const id = await insertEntry(db, b.teamId, b.memberId, { companyId: b.clientA })
      return (await db.query(`SELECT user_id, created_by FROM public.byra_time_entries WHERE id = $1`, [id])).rows[0]
    })
    expect(added).toEqual({ user_id: b.memberId, created_by: b.ownerId })
  })

  it('a customer outside Accounted is named by the caller; a client company names itself, and keeps the name it had', async () => {
    const b = await seedByra()
    const nameOf = async (id: string) =>
      (await getPool().query<{ client_name: string }>(`SELECT client_name FROM public.byra_time_entries WHERE id = $1`, [id])).rows[0]!.client_name
    expect(await nameOf(await insertEntry(getPool(), b.teamId, b.memberId, { clientName: 'BRF Eken 4' }))).toBe('BRF Eken 4')

    const id = await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA, clientName: 'Something else' })
    expect(await nameOf(id)).toBe('Alfa AB')
    await getPool().query(`UPDATE public.companies SET name = 'Alfa Holding AB' WHERE id = $1`, [b.clientA])
    await getPool().query(`UPDATE public.byra_time_entries SET hours = 2 WHERE id = $1`, [id])
    expect(await nameOf(id)).toBe('Alfa AB')
    await getPool().query(`UPDATE public.byra_time_entries SET company_id = $2 WHERE id = $1`, [id, b.clientB])
    expect(await nameOf(id)).toBe('Beta AB')
  })

  it("refuses another firm's client, a person outside the team, and hours the row cannot hold", async () => {
    const b = await seedByra()
    const other = await seedByra()
    const refused = (userId: string, entry: Entry) => sqlstateOf(() => insertEntry(getPool(), b.teamId, userId, entry))
    expect(await refused(b.memberId, { companyId: other.clientA })).toBe('22023')
    expect(await refused(other.memberId, { companyId: b.clientA })).toBe('22023')
    expect(await refused(b.memberId, {})).toBe('23514')
    expect(await refused(b.memberId, { companyId: b.clientA, hours: 0 })).toBe('23514')
    expect(await refused(b.memberId, { companyId: b.clientA, hours: 24.5 })).toBe('23514')
    expect(await refused(b.memberId, { kind: 'internal', billable: 1 })).toBe('23514')
    const absence = await insertEntry(getPool(), b.teamId, b.memberId, { kind: 'absence' })
    expect(await sqlstateOf(() => getPool().query(`UPDATE public.byra_time_entries SET activity = 'Lön' WHERE id = $1`, [absence]))).toBe('23514')
  })

  it('the person and the team never change, and who wrote the row stays', async () => {
    const b = await seedByra()
    const id = await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA, createdBy: b.memberId })
    expect(await sqlstateOf(() => getPool().query(`UPDATE public.byra_time_entries SET user_id = $2 WHERE id = $1`, [id, b.ownerId]))).toBe('22023')
    expect(await sqlstateOf(() => getPool().query(`UPDATE public.byra_time_entries SET user_id = NULL WHERE id = $1`, [id]))).toBe('22023')
    await getPool().query(`UPDATE public.byra_time_entries SET created_by = $2, source = 'agent', hours = 3 WHERE id = $1`, [id, b.ownerId])
    const { rows } = await getPool().query(`SELECT created_by, source FROM public.byra_time_entries WHERE id = $1`, [id])
    expect(rows[0]).toEqual({ created_by: b.memberId, source: 'api' })
  })
})

describe('a locked week', () => {
  it('takes no new hours, no change and no delete, in either week of a move; other weeks and people go on', async () => {
    const b = await seedByra()
    const locked = await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA })
    const open = await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA, day: '2026-12-21' })
    await lockWeek(b.teamId, b.memberId)

    const LOCKED = '55000'
    expect(await sqlstateOf(() => insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA, day: '2026-12-20' }))).toBe(LOCKED)
    expect(await sqlstateOf(() => getPool().query(`UPDATE public.byra_time_entries SET hours = 2 WHERE id = $1`, [locked]))).toBe(LOCKED)
    expect(await sqlstateOf(() => getPool().query(`DELETE FROM public.byra_time_entries WHERE id = $1`, [locked]))).toBe(LOCKED)
    expect(await sqlstateOf(() => getPool().query(`UPDATE public.byra_time_entries SET worked_on = $2 WHERE id = $1`, [locked, '2026-12-22']))).toBe(LOCKED)
    expect(await sqlstateOf(() => getPool().query(`UPDATE public.byra_time_entries SET worked_on = $2 WHERE id = $1`, [open, WEDNESDAY]))).toBe(LOCKED)

    expect(await sqlstateOf(() => getPool().query(`UPDATE public.byra_time_entries SET hours = 2 WHERE id = $1`, [open]))).toBeUndefined()
    expect(await sqlstateOf(() => insertEntry(getPool(), b.teamId, b.ownerId, { companyId: b.clientA }))).toBeUndefined()
    await getPool().query(`DELETE FROM public.byra_time_weeks WHERE team_id = $1 AND user_id = $2`, [b.teamId, b.memberId])
    expect(await sqlstateOf(() => getPool().query(`DELETE FROM public.byra_time_entries WHERE id = $1`, [locked]))).toBeUndefined()
  })

  it('an import sent again after the lock is answered when nothing changed, and refused when something did', async () => {
    const b = await seedByra()
    const send = (hours: number, createdBy: string) =>
      runAsServiceRole((client) =>
        client.query(
          `INSERT INTO public.byra_time_entries
             (team_id, user_id, kind, company_id, worked_on, hours, billable_hours, external_reference, source, created_by)
           VALUES ($1, $2, 'client', $3, $4, $5, $5, 'row-1', 'api', $6)
           ON CONFLICT (team_id, external_reference) DO UPDATE SET
             kind = excluded.kind, company_id = excluded.company_id, client_name = excluded.client_name, worked_on = excluded.worked_on,
             hours = excluded.hours, billable_hours = excluded.billable_hours, source = excluded.source, created_by = excluded.created_by
           RETURNING id`,
          [b.teamId, b.memberId, b.clientA, WEDNESDAY, hours, createdBy],
        ),
      )
    const first = await send(2, b.memberId)
    const changed = await send(2.5, b.ownerId)
    expect(changed.rows[0].id).toBe(first.rows[0].id)
    await lockWeek(b.teamId, b.memberId)
    expect((await send(2.5, b.ownerId)).rows[0].id).toBe(first.rows[0].id)
    expect(await sqlstateOf(() => send(3, b.ownerId))).toBe('55000')
    const { rows } = await getPool().query(`SELECT hours::float8 AS hours, created_by FROM public.byra_time_entries WHERE team_id = $1`, [b.teamId])
    expect(rows).toEqual([{ hours: 2.5, created_by: b.memberId }])
  })

  it('is locked by the person or by an owner, for a member of the team, from a Monday', async () => {
    const b = await seedByra()
    const lock = (as: string, userId: string, day = MONDAY) =>
      withUserContext(as, async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.byra_time_weeks (team_id, user_id, week_start, locked_by) VALUES ($1, $2, $3, $4) RETURNING locked_by`,
          [b.teamId, userId, day, b.clientUserId],
        )
        return rows[0].locked_by as string
      })
    expect(await lock(b.memberId, b.memberId)).toBe(b.memberId)
    expect(await lock(b.ownerId, b.memberId)).toBe(b.ownerId)
    expect(await sqlstateOf(() => lock(b.memberId, b.ownerId))).toBe('42501')
    expect(await sqlstateOf(() => lock(b.ownerId, b.clientUserId))).toBe('22023')
    expect(await sqlstateOf(() => lock(b.memberId, b.memberId, WEDNESDAY))).toBe('23514')

    await lockWeek(b.teamId, b.memberId)
    const unlock = (as: string) =>
      withUserContext(as, async (client) => (await client.query(`DELETE FROM public.byra_time_weeks WHERE team_id = $1`, [b.teamId])).rowCount)
    expect(await unlock(b.limitedId)).toBe(0)
    expect(await unlock(b.memberId)).toBe(1)
    expect(await unlock(b.ownerId)).toBe(1)
  })
})

describe('what a hard delete leaves', () => {
  it('a company: the hours and its name, in a locked week too', async () => {
    const b = await seedByra()
    const id = await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientB })
    await lockWeek(b.teamId, b.memberId)
    await getPool().query(`UPDATE public.byra_time_entries SET company_id = company_id WHERE id = $1`, [id])
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(`DELETE FROM public.company_members WHERE company_id = $1`, [b.clientB])
      await client.query(`DELETE FROM public.companies WHERE id = $1`, [b.clientB])
      const { rows } = await client.query(`SELECT company_id, client_name FROM public.byra_time_entries WHERE id = $1`, [id])
      expect(rows).toEqual([{ company_id: null, client_name: 'Beta AB' }])
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('an account: the hours without the person; a team: nothing', async () => {
    const b = await seedByra()
    const id = await insertEntry(getPool(), b.teamId, b.memberId, { companyId: b.clientA, createdBy: b.memberId })
    await lockWeek(b.teamId, b.memberId)
    await getPool().query(`DELETE FROM auth.users WHERE id = $1`, [b.memberId])
    const { rows } = await getPool().query(`SELECT user_id, created_by FROM public.byra_time_entries WHERE id = $1`, [id])
    expect(rows).toEqual([{ user_id: null, created_by: null }])

    await insertEntry(getPool(), b.teamId, b.ownerId, { companyId: b.clientA })
    await lockWeek(b.teamId, b.ownerId)
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(`UPDATE public.companies SET team_id = NULL WHERE team_id = $1`, [b.teamId])
      await client.query(`DELETE FROM public.teams WHERE id = $1`, [b.teamId])
      const left = await client.query(`SELECT 1 FROM public.byra_time_entries WHERE team_id = $1`, [b.teamId])
      expect(left.rowCount).toBe(0)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })
})
