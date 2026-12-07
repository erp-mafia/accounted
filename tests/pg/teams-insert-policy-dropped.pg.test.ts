import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261208000100_teams_insert_policy_dropped.sql: teams has no
// INSERT policy, so a user session creates no team row of its own. A team is
// made with its owner row by ensure_user_team() and create_byra_account()
// (SECURITY DEFINER) or by the service role (the sign-up callback).

/**
 * Run one statement as an authenticated user and COMMIT, so a write the
 * policies let through would stay in the database. withUserContext always
 * rolls back, which would make "no row appeared" true either way.
 */
async function commitAs(userId: string, sql: string, params: unknown[] = []): Promise<number> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: 'authenticated' }),
    ])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId])
    await client.query('SET LOCAL ROLE authenticated')
    const uid = await client.query<{ uid: string | null }>(`SELECT auth.uid()::text AS uid`)
    if (uid.rows[0]?.uid !== userId) throw new Error(`commitAs: auth.uid() is ${uid.rows[0]?.uid ?? 'NULL'}`)
    const res = await client.query(sql, params)
    await client.query('COMMIT')
    return res.rowCount ?? 0
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

async function teamsCreatedBy(userId: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.teams WHERE created_by = $1`,
    [userId],
  )
  return rows[0]!.n
}

const RLS_REFUSAL = { code: '42501', message: expect.stringMatching(/row-level security/) }

describe('teams has no INSERT policy', () => {
  it('holds no policy that admits an INSERT', async () => {
    const { rows } = await getPool().query<{ policyname: string }>(
      `SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'teams' AND cmd IN ('INSERT', 'ALL')`,
    )
    expect(rows).toEqual([])
  })

  it('refuses a team inserted from a user session, by default kind and as personal, and no row appears', async () => {
    const user = await insertAuthUser()

    await expect(
      commitAs(user, `INSERT INTO public.teams (id, name, created_by) VALUES ($1, 'Personal', $2)`, [
        randomUUID(),
        user,
      ]),
    ).rejects.toMatchObject(RLS_REFUSAL)
    await expect(
      commitAs(user, `INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Personal', $2, 'personal')`, [
        randomUUID(),
        user,
      ]),
    ).rejects.toMatchObject(RLS_REFUSAL)

    expect(await teamsCreatedBy(user)).toBe(0)
  })
})

describe('the paths that create a team still do', () => {
  it('ensure_user_team from a user session makes the personal team with its owner row', async () => {
    const user = await insertAuthUser()

    await withUserContext(user, async (c) => {
      const made = await c.query<{ id: string }>(`SELECT public.ensure_user_team() AS id`)
      const teamId = made.rows[0]!.id
      expect(teamId).toEqual(expect.any(String))

      const team = await c.query<{ kind: string; created_by: string }>(
        `SELECT kind, created_by FROM public.teams WHERE id = $1`,
        [teamId],
      )
      expect(team.rows).toEqual([{ kind: 'personal', created_by: user }])

      const members = await c.query<{ user_id: string; role: string }>(
        `SELECT user_id, role FROM public.team_members WHERE team_id = $1`,
        [teamId],
      )
      expect(members.rows).toEqual([{ user_id: user, role: 'owner' }])
    })
  })

  it('the service role inserts a team and its owner row (the sign-up callback)', async () => {
    const user = await insertAuthUser()
    const teamId = randomUUID()

    await runAsServiceRole(async (c) => {
      await c.query(`INSERT INTO public.teams (id, name, created_by) VALUES ($1, 'Personal', $2)`, [teamId, user])
      await c.query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [
        teamId,
        user,
      ])
    })

    const { rows } = await getPool().query<{ kind: string; role: string }>(
      `SELECT t.kind, m.role FROM public.teams t JOIN public.team_members m ON m.team_id = t.id
        WHERE t.id = $1 AND m.user_id = $2`,
      [teamId, user],
    )
    expect(rows).toEqual([{ kind: 'personal', role: 'owner' }])
  })

  it('create_byra_account on the service role makes the byrå team with its owner row', async () => {
    const owner = await insertAuthUser()

    const { rows } = await runAsServiceRole((c) =>
      c.query<{ byra_team_id: string; created: boolean }>(`SELECT * FROM public.create_byra_account($1, $2)`, [
        `pg-real-${owner}@test.invalid`,
        'Byrå AB',
      ]),
    )
    expect(rows[0]).toMatchObject({ created: true })

    const team = await getPool().query<{ kind: string; role: string }>(
      `SELECT t.kind, m.role FROM public.teams t JOIN public.team_members m ON m.team_id = t.id
        WHERE t.id = $1 AND m.user_id = $2`,
      [rows[0]!.byra_team_id, owner],
    )
    expect(team.rows).toEqual([{ kind: 'byra', role: 'owner' }])
  })
})
