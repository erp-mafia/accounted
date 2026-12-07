import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser, insertCompanyMember } from '@/tests/pg/fixtures'

// Tests for 20261207235000_team_admin_requires_membership.sql: the team RLS
// helpers user_is_team_admin(uuid) and user_team_ids() read team_members only,
// so a team's creator (teams.created_by) who is not a member can neither read
// the team's rows nor write them. Owners, admins and members keep what their
// team_members row gives them.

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

async function countOf(sql: string, params: unknown[]): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) q`, params)
  return rows[0]!.n
}

const RLS_REFUSAL = { code: '42501', message: expect.stringMatching(/row-level security/) }

interface Seeded {
  teamId: string
  creatorId: string
  ownerId: string
  adminId: string
  memberId: string
  companyId: string
  brandId: string
}

/**
 * A byrå team made on the ops path by a creator who never joined it, with a
 * different owner, an admin and a plain member; one live client company, one
 * pending invitation, a brand with an allowlist row and a team template. The
 * byrå team insert seeds its own capability grant.
 */
async function seedByra(): Promise<Seeded> {
  const creatorId = await insertAuthUser()
  const ownerId = await insertAuthUser()
  const adminId = await insertAuthUser()
  const memberId = await insertAuthUser()
  const clientOwnerId = await insertAuthUser()
  const teamId = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [
    teamId,
    creatorId,
  ])

  const companyId = randomUUID()
  await getPool().query(
    `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
    [companyId, clientOwnerId, teamId],
  )
  await insertCompanyMember({ companyId, userId: clientOwnerId, role: 'owner' })

  // The INSERT sync copies each membership into the team's companies.
  for (const [userId, role] of [
    [ownerId, 'owner'],
    [adminId, 'admin'],
    [memberId, 'member'],
  ] as const) {
    await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, $3)`, [
      teamId,
      userId,
      role,
    ])
  }

  await getPool().query(
    `INSERT INTO public.team_invitations (team_id, email, role, token_hash, invited_by, expires_at)
     VALUES ($1, $2, 'member', $3, $4, now() + interval '7 days')`,
    [teamId, `pending-${randomUUID()}@example.com`, randomUUID(), ownerId],
  )

  const brandId = randomUUID()
  await getPool().query(
    `INSERT INTO public.brands (id, team_id, domain, app_name, brand_color, support_email, signup_mode)
     VALUES ($1, $2, $3, 'Byrå', '#111111', 'support@byra.example', 'invite_only')`,
    [brandId, teamId, `${randomUUID().slice(0, 8)}.accounted.se`],
  )
  await getPool().query(`INSERT INTO public.brand_signup_allowlist (brand_id, email) VALUES ($1, $2)`, [
    brandId,
    `client-${randomUUID()}@example.com`,
  ])

  await getPool().query(
    `INSERT INTO public.booking_template_library (team_id, created_by, name, description, category, entity_type, is_system, lines)
     VALUES ($1, $2, 'Byråmall', '', 'other', 'all', FALSE, '[]'::jsonb)`,
    [teamId, ownerId],
  )

  return { teamId, creatorId, ownerId, adminId, memberId, companyId, brandId }
}

// One query per table the creator shortcut used to open, each scoped to the team.
const TEAM_READS: Array<[string, string]> = [
  ['teams', `SELECT id FROM public.teams WHERE id = $1`],
  ['team_members', `SELECT id FROM public.team_members WHERE team_id = $1`],
  ['team_invitations', `SELECT id FROM public.team_invitations WHERE team_id = $1`],
  ['brands', `SELECT id FROM public.brands WHERE team_id = $1`],
  [
    'brand_signup_allowlist',
    `SELECT a.id FROM public.brand_signup_allowlist a JOIN public.brands b ON b.id = a.brand_id WHERE b.team_id = $1`,
  ],
  ['capability_grants', `SELECT id FROM public.capability_grants WHERE team_id = $1`],
  ['booking_template_library', `SELECT id FROM public.booking_template_library WHERE team_id = $1`],
]

describe('a team creator who is not a member', () => {
  it('is not the team admin and the team is not among their teams', async () => {
    const s = await seedByra()
    const res = await withUserContext(s.creatorId, (c) =>
      c.query<{ admin: boolean; listed: boolean }>(
        `SELECT public.user_is_team_admin($1) AS admin, $1 IN (SELECT public.user_team_ids()) AS listed`,
        [s.teamId],
      ),
    )
    expect(res.rows[0]).toEqual({ admin: false, listed: false })
  })

  it("reads none of the team's rows", async () => {
    const s = await seedByra()
    for (const [table, sql] of TEAM_READS) {
      // The fixture holds a row in every table, so an empty read is RLS.
      expect(await countOf(sql, [s.teamId]), table).toBeGreaterThan(0)
      const seen = await withUserContext(s.creatorId, (c) => c.query(sql, [s.teamId]))
      expect({ table, rows: seen.rowCount }).toEqual({ table, rows: 0 })
    }
  })

  it("cannot add themselves as admin, so gains no role in the team's companies", async () => {
    const s = await seedByra()
    await expect(
      commitAs(s.creatorId, `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'admin')`, [
        s.teamId,
        s.creatorId,
      ]),
    ).rejects.toMatchObject(RLS_REFUSAL)

    expect(
      await countOf(`SELECT 1 FROM public.team_members WHERE team_id = $1 AND user_id = $2`, [s.teamId, s.creatorId]),
    ).toBe(0)
    expect(
      await countOf(`SELECT 1 FROM public.company_members WHERE company_id = $1 AND user_id = $2`, [
        s.companyId,
        s.creatorId,
      ]),
    ).toBe(0)
  })

  it('cannot make themselves owner of a team that has no owner', async () => {
    const creatorId = await insertAuthUser()
    const teamId = randomUUID()
    await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Utan ägare', $2, 'byra')`, [
      teamId,
      creatorId,
    ])

    await expect(
      commitAs(creatorId, `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [
        teamId,
        creatorId,
      ]),
    ).rejects.toMatchObject(RLS_REFUSAL)
    expect(await countOf(`SELECT 1 FROM public.team_members WHERE team_id = $1`, [teamId])).toBe(0)
  })

  it("cannot rename the team or remove the owner's row", async () => {
    const s = await seedByra()

    expect(await commitAs(s.creatorId, `UPDATE public.teams SET name = 'Omdöpt' WHERE id = $1`, [s.teamId])).toBe(0)
    expect(
      await commitAs(s.creatorId, `DELETE FROM public.team_members WHERE team_id = $1 AND user_id = $2`, [
        s.teamId,
        s.ownerId,
      ]),
    ).toBe(0)

    const { rows } = await getPool().query<{ name: string }>(`SELECT name FROM public.teams WHERE id = $1`, [s.teamId])
    expect(rows[0]!.name).toBe('Byrå')
    expect(
      await countOf(`SELECT 1 FROM public.team_members WHERE team_id = $1 AND user_id = $2 AND role = 'owner'`, [
        s.teamId,
        s.ownerId,
      ]),
    ).toBe(1)
  })

  it('cannot write an invitation with a token of their choosing', async () => {
    const s = await seedByra()
    const tokenHash = randomUUID()
    await expect(
      commitAs(
        s.creatorId,
        `INSERT INTO public.team_invitations (team_id, email, role, token_hash, invited_by, expires_at)
         VALUES ($1, $2, 'admin', $3, $4, now() + interval '7 days')`,
        [s.teamId, `creator-${randomUUID()}@example.com`, tokenHash, s.creatorId],
      ),
    ).rejects.toMatchObject(RLS_REFUSAL)
    expect(await countOf(`SELECT 1 FROM public.team_invitations WHERE token_hash = $1`, [tokenHash])).toBe(0)
  })

  it('cannot create a company on the team', async () => {
    const s = await seedByra()
    await expect(
      commitAs(
        s.creatorId,
        `INSERT INTO public.companies (name, entity_type, created_by, team_id) VALUES ('Egen AB', 'aktiebolag', $1, $2)`,
        [s.creatorId, s.teamId],
      ),
    ).rejects.toMatchObject(RLS_REFUSAL)
    expect(
      await countOf(`SELECT 1 FROM public.companies WHERE team_id = $1 AND created_by = $2`, [s.teamId, s.creatorId]),
    ).toBe(0)
  })
})

describe('team members keep their access', () => {
  it('the owner and an admin are team admins: they invite and rename', async () => {
    const s = await seedByra()
    for (const userId of [s.ownerId, s.adminId]) {
      await withUserContext(userId, async (c) => {
        const helpers = await c.query<{ admin: boolean; listed: boolean }>(
          `SELECT public.user_is_team_admin($1) AS admin, $1 IN (SELECT public.user_team_ids()) AS listed`,
          [s.teamId],
        )
        expect(helpers.rows[0]).toEqual({ admin: true, listed: true })

        const invited = await c.query(
          `INSERT INTO public.team_invitations (team_id, email, role, token_hash, invited_by, expires_at)
           VALUES ($1, $2, 'member', $3, $4, now() + interval '7 days') RETURNING id`,
          [s.teamId, `invitee-${randomUUID()}@example.com`, randomUUID(), userId],
        )
        expect(invited.rowCount).toBe(1)

        const renamed = await c.query(`UPDATE public.teams SET name = 'Nytt namn' WHERE id = $1 RETURNING name`, [
          s.teamId,
        ])
        expect(renamed.rows).toEqual([{ name: 'Nytt namn' }])

        for (const [table, sql] of TEAM_READS) {
          const seen = await c.query(sql, [s.teamId])
          expect({ table, seen: (seen.rowCount ?? 0) > 0 }).toEqual({ table, seen: true })
        }
      })
    }
  })

  it("the owner and an admin add a new admin, who becomes admin of the team's live client", async () => {
    // The positive control for the refused self-insert above: the same
    // INSERT passes the policy for a real owner or admin, and the INSERT
    // sync still copies the new admin into the team's companies.
    const s = await seedByra()
    for (const inserterId of [s.ownerId, s.adminId]) {
      const newAdminId = await insertAuthUser()
      expect(
        await commitAs(inserterId, `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'admin')`, [
          s.teamId,
          newAdminId,
        ]),
      ).toBe(1)

      const { rows: teamRows } = await getPool().query<{ role: string }>(
        `SELECT role FROM public.team_members WHERE team_id = $1 AND user_id = $2`,
        [s.teamId, newAdminId],
      )
      expect(teamRows).toEqual([{ role: 'admin' }])
      const { rows: companyRows } = await getPool().query<{ role: string; source: string }>(
        `SELECT role, source FROM public.company_members WHERE company_id = $1 AND user_id = $2`,
        [s.companyId, newAdminId],
      )
      expect(companyRows).toEqual([{ role: 'admin', source: 'team' }])
    }
  })

  it('a plain member sees the team but is not its admin', async () => {
    const s = await seedByra()
    await withUserContext(s.memberId, async (c) => {
      const helpers = await c.query<{ admin: boolean; listed: boolean }>(
        `SELECT public.user_is_team_admin($1) AS admin, $1 IN (SELECT public.user_team_ids()) AS listed`,
        [s.teamId],
      )
      expect(helpers.rows[0]).toEqual({ admin: false, listed: true })
      const team = await c.query(`SELECT id FROM public.teams WHERE id = $1`, [s.teamId])
      expect(team.rowCount).toBe(1)
    })

    expect(await commitAs(s.memberId, `UPDATE public.teams SET name = 'Omdöpt' WHERE id = $1`, [s.teamId])).toBe(0)
    await expect(
      commitAs(
        s.memberId,
        `INSERT INTO public.team_invitations (team_id, email, role, token_hash, invited_by, expires_at)
         VALUES ($1, $2, 'member', $3, $4, now() + interval '7 days')`,
        [s.teamId, `member-${randomUUID()}@example.com`, randomUUID(), s.memberId],
      ),
    ).rejects.toMatchObject(RLS_REFUSAL)
  })

  it('ensure_user_team still makes a personal team its caller owns, from a user session', async () => {
    const newcomer = await insertAuthUser()
    await withUserContext(newcomer, async (c) => {
      const made = await c.query<{ id: string }>(`SELECT public.ensure_user_team() AS id`)
      const teamId = made.rows[0]!.id
      expect(teamId).toEqual(expect.any(String))

      const mine = await c.query<{ role: string }>(
        `SELECT role FROM public.team_members WHERE team_id = $1 AND user_id = $2`,
        [teamId, newcomer],
      )
      expect(mine.rows).toEqual([{ role: 'owner' }])
      const helpers = await c.query<{ admin: boolean; listed: boolean }>(
        `SELECT public.user_is_team_admin($1) AS admin, $1 IN (SELECT public.user_team_ids()) AS listed`,
        [teamId],
      )
      expect(helpers.rows[0]).toEqual({ admin: true, listed: true })

      // A second call finds the same team.
      const again = await c.query<{ id: string }>(`SELECT public.ensure_user_team() AS id`)
      expect(again.rows[0]!.id).toBe(teamId)
    })
  })
})
