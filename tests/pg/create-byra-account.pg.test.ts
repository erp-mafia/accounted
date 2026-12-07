import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { BYRA_ACCOUNT_CAPABILITIES } from '@/lib/entitlements/keys'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261207181500_create_byra_account.sql: the ops action that sets
// up a byrå account (team kind byra, the owner, the byrå's grants) in one
// transaction, for an existing user found by login address. Idempotent per
// owner, and unreachable from a user session or the anon key.

const CREATE = 'SELECT * FROM public.create_byra_account($1, $2)'

interface Created {
  byra_team_id: string
  owner_user_id: string
  created: boolean
}

interface GrantRow {
  capability_key: string
  source: string
  expires_at: Date | null
  company_id: string | null
  reason: string | null
}

const emailOf = (userId: string) => `pg-real-${userId}@test.invalid`

async function failureOf(fn: () => Promise<unknown>): Promise<{ code?: string; message?: string }> {
  try {
    await fn()
    return {}
  } catch (err) {
    return { code: (err as { code?: string }).code, message: (err as { message?: string }).message }
  }
}

async function grantsOf(teamId: string): Promise<GrantRow[]> {
  const { rows } = await getPool().query<GrantRow>(
    `SELECT capability_key, source, expires_at, company_id, metadata->>'reason' AS reason
       FROM public.capability_grants WHERE team_id = $1 ORDER BY capability_key`,
    [teamId],
  )
  return rows
}

async function byraTeamsOwnedBy(userId: string): Promise<Array<{ id: string; name: string }>> {
  const { rows } = await getPool().query<{ id: string; name: string }>(
    `SELECT t.id, t.name FROM public.teams t JOIN public.team_members m ON m.team_id = t.id
      WHERE m.user_id = $1 AND m.role = 'owner' AND t.kind = 'byra' ORDER BY t.created_at`,
    [userId],
  )
  return rows
}

describe('create_byra_account', () => {
  it('sets up the team, its owner and the byrå grants on the service role', async () => {
    const owner = await insertAuthUser()

    const { rows } = await runAsServiceRole((client) => client.query<Created>(CREATE, [emailOf(owner), '  Byrå AB  ']))

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ owner_user_id: owner, created: true })
    const teamId = rows[0]!.byra_team_id

    const team = await getPool().query<{ name: string; kind: string; created_by: string }>(
      'SELECT name, kind, created_by FROM public.teams WHERE id = $1',
      [teamId],
    )
    expect(team.rows[0]).toEqual({ name: 'Byrå AB', kind: 'byra', created_by: owner })

    const members = await getPool().query<{ user_id: string; role: string; all_companies: boolean }>(
      'SELECT user_id, role, all_companies FROM public.team_members WHERE team_id = $1',
      [teamId],
    )
    expect(members.rows).toEqual([{ user_id: owner, role: 'owner', all_companies: true }])

    const grants = await grantsOf(teamId)
    expect(grants.map((g) => g.capability_key).sort()).toEqual([...BYRA_ACCOUNT_CAPABILITIES].sort())
    for (const grant of grants) {
      expect(grant).toMatchObject({ source: 'manual', expires_at: null, company_id: null })
      // multi_user comes from the team insert's own seed; the rest from the setup.
      expect(grant.reason).toBe(grant.capability_key === 'multi_user' ? 'byra_team_default' : 'byra_setup')
    }
  })

  it('finds the owner whatever the case and spaces of the address, and leaves the personal team alone', async () => {
    const owner = await insertAuthUser()
    const personal = randomUUID()
    await getPool().query(`INSERT INTO public.teams (id, name, created_by) VALUES ($1, 'Personal', $2)`, [personal, owner])
    await getPool().query(
      `INSERT INTO public.team_members (team_id, user_id, role, all_companies) VALUES ($1, $2, 'owner', true)`,
      [personal, owner],
    )

    const { rows } = await getPool().query<Created>(CREATE, [`  ${emailOf(owner).toUpperCase()} `, 'Byrå AB'])

    expect(rows[0]).toMatchObject({ owner_user_id: owner, created: true })
    expect(rows[0]!.byra_team_id).not.toBe(personal)
    const kinds = await getPool().query<{ kind: string }>(
      `SELECT t.kind FROM public.teams t JOIN public.team_members m ON m.team_id = t.id WHERE m.user_id = $1 ORDER BY t.kind`,
      [owner],
    )
    expect(kinds.rows.map((r) => r.kind)).toEqual(['byra', 'personal'])
  })

  it('returns the byrå team the owner already has, and makes no second one', async () => {
    const owner = await insertAuthUser()

    const first = await getPool().query<Created>(CREATE, [emailOf(owner), 'Byrå AB'])
    const second = await getPool().query<Created>(CREATE, [emailOf(owner), 'Another name'])

    expect(second.rows[0]).toEqual({ byra_team_id: first.rows[0]!.byra_team_id, owner_user_id: owner, created: false })
    expect(await byraTeamsOwnedBy(owner)).toEqual([{ id: first.rows[0]!.byra_team_id, name: 'Byrå AB' }])
    expect(await grantsOf(first.rows[0]!.byra_team_id)).toHaveLength(BYRA_ACCOUNT_CAPABILITIES.length)
  })

  it('returns a byrå team that was set up by hand before the action existed', async () => {
    const owner = await insertAuthUser()
    const team = randomUUID()
    await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå AB', $2, 'byra')`, [team, owner])
    await getPool().query(
      `INSERT INTO public.team_members (team_id, user_id, role, all_companies) VALUES ($1, $2, 'owner', true)`,
      [team, owner],
    )

    const { rows } = await getPool().query<Created>(CREATE, [emailOf(owner), 'Byrå AB'])

    expect(rows[0]).toEqual({ byra_team_id: team, owner_user_id: owner, created: false })
    expect(await byraTeamsOwnedBy(owner)).toHaveLength(1)
  })

  it('refuses an address nobody signs in with, and a blank name, writing nothing', async () => {
    const owner = await insertAuthUser()

    const unknown = await failureOf(() => getPool().query(CREATE, [`nobody-${randomUUID()}@test.invalid`, 'Byrå AB']))
    expect(unknown.code).toBe('P0002')

    const blank = await failureOf(() => getPool().query(CREATE, [emailOf(owner), '   ']))
    expect(blank.code).toBe('22023')

    expect(await byraTeamsOwnedBy(owner)).toEqual([])
  })

  it('is unreachable from a user session, even for the address of the caller', async () => {
    const owner = await insertAuthUser()

    const { code } = await failureOf(() =>
      withUserContext(owner, (client) => client.query(CREATE, [emailOf(owner), 'Min byrå'])),
    )

    expect(code).toBe('42501')
    expect(await byraTeamsOwnedBy(owner)).toEqual([])
  })

  it('refuses user claims in its own body, should EXECUTE ever reach them', async () => {
    const owner = await insertAuthUser()

    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: owner, role: 'authenticated' })])
      await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [owner])
      const { code, message } = await failureOf(() => client.query(CREATE, [emailOf(owner), 'Min byrå']))
      expect(code).toBe('42501')
      expect(message).toMatch(/created by Accounted/)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
    expect(await byraTeamsOwnedBy(owner)).toEqual([])
  })

  it('is unreachable from the anon key', async () => {
    const owner = await insertAuthUser()

    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE anon')
      const { code } = await failureOf(() => client.query(CREATE, [emailOf(owner), 'Byrå AB']))
      expect(code).toBe('42501')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
    expect(await byraTeamsOwnedBy(owner)).toEqual([])
  })
})
