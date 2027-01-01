import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20270101121334_byra_admin_chosen_clients.sql: a byrå admin can be
// limited to chosen client companies, by an owner alone.
//
//   1. the choice: chosen companies with the company role admin, no new
//      clients from the sync, NULL opens every company, owners are refused
//   2. a promoted member keeps the chosen companies; an owner gets them all
//   3. a limited admin cannot lift the limit from their own session, and an
//      admin who reaches everything cannot lift or set another admin's, nor
//      remove an admin who has one; the limit revokes invitations they sent
//      beyond it and takes back the role the signup list promises their
//      address. Nor can they prepare for it: where a membership came from and
//      who sent an invitation are not theirs to write
//   4. what spans the byrå's clients is closed to a limited admin: the whole
//      team's hours, the records of former clients
//   5. a limited admin reaches the clients they bring in

type Role = 'owner' | 'admin' | 'member'

interface Byra {
  teamId: string
  ownerId: string
  /** An admin who reaches every client. */
  adminId: string
  /** An admin limited to `open`. */
  limitedId: string
  limitedRow: string
  open: string
  hidden: string
}

async function insertTeamMember(teamId: string, userId: string, role: Role): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, $3) RETURNING id`,
    [teamId, userId, role],
  )
  return rows[0]!.id
}

/** A client company owned by its own customer, then reached by the team sync. */
async function insertClient(teamId: string): Promise<string> {
  const id = randomUUID()
  const customer = await insertAuthUser()
  await getPool().query(
    `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
    [id, customer, teamId],
  )
  await getPool().query(
    `INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`,
    [id, customer],
  )
  await getPool().query(`SELECT public.sync_team_to_company($1, $2)`, [id, teamId])
  return id
}

async function setCompanies(rowId: string, companyIds: string[] | null): Promise<void> {
  await runAsServiceRole((c) => c.query(`SELECT public.set_team_member_companies($1, $2::uuid[])`, [rowId, companyIds]))
}

async function seedByra(): Promise<Byra> {
  const ownerId = await insertAuthUser()
  const adminId = await insertAuthUser()
  const limitedId = await insertAuthUser()
  const teamId = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [teamId, ownerId])
  await insertTeamMember(teamId, ownerId, 'owner')
  await insertTeamMember(teamId, adminId, 'admin')
  const limitedRow = await insertTeamMember(teamId, limitedId, 'admin')
  const open = await insertClient(teamId)
  const hidden = await insertClient(teamId)
  await setCompanies(limitedRow, [open])
  return { teamId, ownerId, adminId, limitedId, limitedRow, open, hidden }
}

async function reach(userId: string): Promise<Record<string, string>> {
  const { rows } = await getPool().query<{ company_id: string; role: string }>(
    `SELECT company_id, role FROM public.company_members WHERE user_id = $1`,
    [userId],
  )
  return Object.fromEntries(rows.map((r) => [r.company_id, r.role]))
}

async function teamRow(rowId: string): Promise<{ role: string; all_companies: boolean }> {
  const { rows } = await getPool().query<{ role: string; all_companies: boolean }>(
    `SELECT role, all_companies FROM public.team_members WHERE id = $1`,
    [rowId],
  )
  return rows[0]!
}

/** One statement as a signed-in user, committed: a write the rules let through would stay. */
async function commitAs(userId: string, sql: string, params: unknown[]): Promise<number> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: userId, role: 'authenticated' })])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId])
    await client.query('SET LOCAL ROLE authenticated')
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

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

describe('an admin limited to chosen clients', () => {
  it('is admin of the chosen clients and of no other, new ones included', async () => {
    const b = await seedByra()
    expect(await teamRow(b.limitedRow)).toEqual({ role: 'admin', all_companies: false })
    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin' })

    const newClient = await insertClient(b.teamId)
    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin' })
    expect((await reach(b.adminId))[newClient]).toBe('admin')

    const visible = await withUserContext(b.limitedId, (c) =>
      c.query<{ id: string }>(`SELECT id FROM public.companies WHERE team_id = $1`, [b.teamId]),
    )
    expect(visible.rows.map((r) => r.id)).toEqual([b.open])
  })

  it('reaches every client as admin again when the limit is lifted', async () => {
    const b = await seedByra()
    await setCompanies(b.limitedRow, null)
    expect((await teamRow(b.limitedRow)).all_companies).toBe(true)
    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin', [b.hidden]: 'admin' })
  })

  it('an owner is never limited', async () => {
    const b = await seedByra()
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.team_members WHERE team_id = $1 AND user_id = $2`,
      [b.teamId, b.ownerId],
    )
    expect(await sqlstateOf(() => setCompanies(rows[0]!.id, [b.open]))).toBe('22023')
    expect(
      await sqlstateOf(() => getPool().query(`UPDATE public.team_members SET all_companies = false WHERE id = $1`, [rows[0]!.id])),
    ).toBe('23514')
  })
})

describe('a role change', () => {
  it('to admin keeps the chosen clients, with the company role admin', async () => {
    const b = await seedByra()
    const memberId = await insertAuthUser()
    const row = await insertTeamMember(b.teamId, memberId, 'member')
    await setCompanies(row, [b.open])

    await getPool().query(`UPDATE public.team_members SET role = 'admin' WHERE id = $1`, [row])

    expect(await teamRow(row)).toEqual({ role: 'admin', all_companies: false })
    expect(await reach(memberId)).toEqual({ [b.open]: 'admin' })
  })

  it('to owner opens every client', async () => {
    const b = await seedByra()
    await getPool().query(`UPDATE public.team_members SET role = 'owner' WHERE id = $1`, [b.limitedRow])
    expect(await teamRow(b.limitedRow)).toEqual({ role: 'owner', all_companies: true })
    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin', [b.hidden]: 'admin' })
  })
})

describe('only an owner lifts or sets the limit of an admin', () => {
  const LIFT = `UPDATE public.team_members SET all_companies = true WHERE id = $1`

  it('a limited admin cannot from their own session, nor through a second account of their own', async () => {
    const b = await seedByra()
    expect(await commitAs(b.limitedId, LIFT, [b.limitedRow])).toBe(0)

    // A second account of their own, a member limited to the same client.
    const second = await insertAuthUser()
    const secondRow = await insertTeamMember(b.teamId, second, 'member')
    await setCompanies(secondRow, [b.open])
    expect(await commitAs(b.limitedId, LIFT, [secondRow])).toBe(0)
    expect(await commitAs(b.limitedId, `UPDATE public.team_members SET role = 'admin' WHERE id = $1`, [secondRow])).toBe(0)

    // An invitation of their own making, to every client.
    expect(
      await sqlstateOf(() =>
        commitAs(
          b.limitedId,
          `INSERT INTO public.team_invitations (team_id, email, role, token_hash, invited_by, expires_at)
           VALUES ($1, $2, 'admin', $3, $4, now() + interval '7 days')`,
          [b.teamId, `${randomUUID()}@example.com`, randomUUID(), b.limitedId],
        ),
      ),
    ).toBe('42501')

    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin' })
    expect(await reach(second)).toEqual({ [b.open]: 'member' })
  })

  it('an admin who reaches everything cannot, in one step or in three', async () => {
    const b = await seedByra()
    expect(await sqlstateOf(() => commitAs(b.adminId, LIFT, [b.limitedRow]))).toBe('42501')
    expect(
      await sqlstateOf(() => commitAs(b.adminId, `UPDATE public.team_members SET role = 'member' WHERE id = $1`, [b.limitedRow])),
    ).toBe('42501')

    // Nor limit an admin who reaches everything.
    const other = await insertTeamMember(b.teamId, await insertAuthUser(), 'admin')
    expect(
      await sqlstateOf(() => commitAs(b.adminId, `UPDATE public.team_members SET all_companies = false WHERE id = $1`, [other])),
    ).toBe('42501')
    // What an admin could do with a member stays.
    const member = await insertTeamMember(b.teamId, await insertAuthUser(), 'member')
    expect(await commitAs(b.adminId, `UPDATE public.team_members SET role = 'admin' WHERE id = $1`, [member])).toBe(1)

    expect(await teamRow(b.limitedRow)).toEqual({ role: 'admin', all_companies: false })
  })

  it('invitations they sent before the limit give no more than it does', async () => {
    const b = await seedByra()
    await setCompanies(b.limitedRow, null)
    const invite = async (invitedBy: string, role: 'admin' | 'member', companyIds: string[] | null) => {
      const { rows } = await getPool().query<{ id: string }>(
        `INSERT INTO public.team_invitations (team_id, email, role, company_ids, token_hash, invited_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + interval '7 days') RETURNING id`,
        [b.teamId, `${randomUUID()}@example.com`, role, companyIds, randomUUID(), invitedBy],
      )
      return rows[0]!.id
    }
    const beyond = [
      await invite(b.limitedId, 'admin', null),
      await invite(b.limitedId, 'member', null),
      await invite(b.limitedId, 'member', [b.open, b.hidden]),
    ]
    const within = await invite(b.limitedId, 'member', [b.open])
    const someoneElses = await invite(b.adminId, 'admin', null)

    await setCompanies(b.limitedRow, [b.open])

    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.team_invitations WHERE team_id = $1 AND status = 'pending'`,
      [b.teamId],
    )
    expect(rows.map((r) => r.id).sort()).toEqual([within, someoneElses].sort())
    const revoked = await getPool().query<{ status: string }>(`SELECT status FROM public.team_invitations WHERE id = ANY ($1)`, [beyond])
    expect(revoked.rows.map((r) => r.status)).toEqual(['revoked', 'revoked', 'revoked'])
  })

  it('nor do invitations they sent to one client: those to a client they no longer reach are revoked', async () => {
    const b = await seedByra()
    await setCompanies(b.limitedRow, null)
    // A client of the byrå where the customer has added them directly: the limit leaves that membership.
    const direct = await insertClient(b.teamId)
    await getPool().query(`UPDATE public.company_members SET source = 'direct' WHERE company_id = $1 AND user_id = $2`, [
      direct,
      b.limitedId,
    ])
    // A company outside the byrå has nothing to do with the choice.
    const customer = await insertAuthUser()
    const outside = randomUUID()
    await getPool().query(
      `INSERT INTO public.companies (id, name, entity_type, created_by) VALUES ($1, 'Eget AB', 'aktiebolag', $2)`,
      [outside, customer],
    )
    const invite = async (companyId: string, invitedBy: string) => {
      const { rows } = await getPool().query<{ id: string }>(
        `INSERT INTO public.company_invitations (company_id, email, role, token_hash, invited_by, expires_at)
         VALUES ($1, $2, 'admin', $3, $4, now() + interval '1 day') RETURNING id`,
        [companyId, `${randomUUID()}@example.com`, randomUUID(), invitedBy],
      )
      return rows[0]!.id
    }
    const beyond = await invite(b.hidden, b.limitedId)
    const kept = [
      await invite(b.open, b.limitedId),
      await invite(direct, b.limitedId),
      await invite(outside, b.limitedId),
      await invite(b.hidden, b.adminId),
    ]

    await setCompanies(b.limitedRow, [b.open])

    const { rows } = await getPool().query<{ id: string; status: string }>(
      `SELECT id, status FROM public.company_invitations WHERE id = ANY ($1)`,
      [[beyond, ...kept]],
    )
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
      [beyond]: 'revoked',
      ...Object.fromEntries(kept.map((id) => [id, 'pending'])),
    })
  })

  it('a new login with their address does not join as an admin of every client', async () => {
    const b = await seedByra()
    await setCompanies(b.limitedRow, null)
    const brandId = randomUUID()
    await getPool().query(
      `INSERT INTO public.brands (id, team_id, domain, app_name, brand_color, support_email)
       VALUES ($1, $2, $3, 'Testbrand', '#2563eb', 'support@testbrand.example')`,
      [brandId, b.teamId, `${randomUUID().slice(0, 8)}.accounted.se`],
    )
    const list = (userId: string) =>
      getPool().query(
        `INSERT INTO public.brand_signup_allowlist (brand_id, email, team_role)
         SELECT $1, lower(email), 'admin' FROM auth.users WHERE id = $2`,
        [brandId, userId],
      )
    await list(b.limitedId)
    await list(b.adminId)

    await setCompanies(b.limitedRow, [b.open])

    const { rows } = await getPool().query<{ user_id: string; team_role: string | null }>(
      `SELECT u.id AS user_id, a.team_role
       FROM public.brand_signup_allowlist a JOIN auth.users u ON lower(u.email) = a.email
       WHERE a.brand_id = $1`,
      [brandId],
    )
    expect(Object.fromEntries(rows.map((r) => [r.user_id, r.team_role]))).toEqual({ [b.limitedId]: null, [b.adminId]: 'admin' })

    // Nor one with an address they had before.
    const address = () => `${randomUUID()}@byra.example`
    const signUp = async (email: string) => {
      const id = randomUUID()
      await getPool().query(
        `INSERT INTO auth.users (id, email, instance_id, email_confirmed_at)
         VALUES ($1, $2, '00000000-0000-0000-0000-000000000000'::uuid, now())`,
        [id, email],
      )
      return id
    }
    const [earlier, current] = [address(), address()]
    await getPool().query(
      `INSERT INTO public.brand_signup_allowlist (brand_id, email, team_role) VALUES ($1, $2, 'owner'), ($1, $3, 'owner')`,
      [brandId, earlier, current],
    )
    const person = await signUp(earlier)
    await getPool().query(`UPDATE auth.users SET email = $2 WHERE id = $1`, [person, current])
    const { rows: own } = await getPool().query<{ id: string }>(
      `UPDATE public.team_members SET role = 'admin' WHERE team_id = $1 AND user_id = $2 RETURNING id`,
      [b.teamId, person],
    )
    await setCompanies(own[0]!.id, [b.open])
    await getPool().query(`UPDATE auth.users SET email = $2 WHERE id = $1`, [person, address()])

    for (const email of [earlier, current]) expect(await reach(await signUp(email))).toEqual({})
  })

  it('a client the byrå gave them cannot be turned into a membership the choice leaves alone', async () => {
    const b = await seedByra()
    const KEEP = `UPDATE public.company_members SET source = 'direct' WHERE company_id = $1 AND user_id = $2`
    const refused = await sqlstateOf(() => commitAs(b.limitedId, KEEP, [b.open, b.limitedId]))

    await setCompanies(b.limitedRow, [b.hidden])

    expect(await reach(b.limitedId)).toEqual({ [b.hidden]: 'admin' })
    expect(refused).toBe('42501')
  })

  it("an invitation written from a session is the caller's own, whoever it names as the sender", async () => {
    const b = await seedByra()
    const intoOpen = async () => {
      const { rows } = await getPool().query<{ id: string }>(
        `INSERT INTO public.company_invitations (company_id, email, role, token_hash, invited_by, expires_at)
         VALUES ($1, $2, 'admin', $3, $4, now() + interval '1 day') RETURNING id`,
        [b.open, `${randomUUID()}@example.com`, randomUUID(), b.ownerId],
      )
      return rows[0]!.id
    }
    const inTheOwnersName = `${randomUUID()}@example.com`
    await commitAs(
      b.limitedId,
      `INSERT INTO public.company_invitations (company_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, 'admin', $3, $4, now() + interval '1 day')`,
      [b.open, inTheOwnersName, randomUUID(), b.ownerId],
    )
    const readdressed = await intoOpen()
    await commitAs(b.limitedId, `UPDATE public.company_invitations SET email = $2, token_hash = $3 WHERE id = $1`, [
      readdressed,
      `${randomUUID()}@example.com`,
      randomUUID(),
    ])
    const untouched = await intoOpen()

    // The same for an invitation to the team, by an admin who is limited afterwards.
    const { rows: adminRows } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.team_members WHERE team_id = $1 AND user_id = $2`,
      [b.teamId, b.adminId],
    )
    await commitAs(
      b.adminId,
      `INSERT INTO public.team_invitations (team_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, 'admin', $3, $4, now() + interval '7 days')`,
      [b.teamId, `${randomUUID()}@example.com`, randomUUID(), b.ownerId],
    )

    await setCompanies(b.limitedRow, [b.hidden])
    await setCompanies(adminRows[0]!.id, [b.hidden])

    const company = await getPool().query<{ id: string; email: string; status: string; invited_by: string }>(
      `SELECT id, email, status, invited_by FROM public.company_invitations WHERE company_id = $1`,
      [b.open],
    )
    const byKey = Object.fromEntries(company.rows.map((r) => [r.email === inTheOwnersName ? 'named' : r.id, [r.status, r.invited_by]]))
    expect(byKey).toEqual({
      named: ['revoked', b.limitedId],
      [readdressed]: ['revoked', b.limitedId],
      [untouched]: ['pending', b.ownerId],
    })
    const team = await getPool().query<{ status: string; invited_by: string }>(
      `SELECT status, invited_by FROM public.team_invitations WHERE team_id = $1`,
      [b.teamId],
    )
    expect(team.rows).toEqual([{ status: 'revoked', invited_by: b.adminId }])
  })

  it("revoking a colleague's invitation from a session leaves its sender", async () => {
    const b = await seedByra()
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.company_invitations (company_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, 'viewer', $3, $4, now() + interval '1 day') RETURNING id`,
      [b.open, `${randomUUID()}@example.com`, randomUUID(), b.ownerId],
    )
    expect(await commitAs(b.limitedId, `UPDATE public.company_invitations SET status = 'revoked' WHERE id = $1`, [rows[0]!.id])).toBe(1)
    const after = await getPool().query(`SELECT status, invited_by FROM public.company_invitations WHERE id = $1`, [rows[0]!.id])
    expect(after.rows).toEqual([{ status: 'revoked', invited_by: b.ownerId }])
  })

  it('a client already archived when the limit is set goes too; a chosen one archived later stays', async () => {
    const b = await seedByra()
    await setCompanies(b.limitedRow, null)
    const archive = (id: string) => getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [id])
    const former = await insertClient(b.teamId)
    await archive(former)

    await setCompanies(b.limitedRow, [b.open, b.hidden])
    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin', [b.hidden]: 'admin' })

    await archive(b.hidden)
    await setCompanies(b.limitedRow, [b.open])
    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin', [b.hidden]: 'admin' })
  })

  it('an admin who reaches everything cannot remove them, nor an owner; an owner can', async () => {
    const b = await seedByra()
    const REMOVE = `DELETE FROM public.team_members WHERE team_id = $1 AND user_id = $2`
    expect(await commitAs(b.adminId, REMOVE, [b.teamId, b.limitedId])).toBe(0)
    expect(await commitAs(b.adminId, REMOVE, [b.teamId, b.ownerId])).toBe(0)
    expect(await teamRow(b.limitedRow)).toEqual({ role: 'admin', all_companies: false })
    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin' })
    // Any other colleague is still an admin's to remove.
    const member = await insertAuthUser()
    await insertTeamMember(b.teamId, member, 'member')
    expect(await commitAs(b.adminId, REMOVE, [b.teamId, member])).toBe(1)

    expect(await commitAs(b.ownerId, REMOVE, [b.teamId, b.limitedId])).toBe(1)
    expect(await reach(b.limitedId)).toEqual({})
  })

  it('an owner can', async () => {
    const b = await seedByra()
    expect(await commitAs(b.ownerId, LIFT, [b.limitedRow])).toBe(1)
    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin', [b.hidden]: 'admin' })
  })
})

describe('what spans the clients of the byrå', () => {
  it("the team's hours are the owner's and a full admin's; a limited admin reads their own", async () => {
    const b = await seedByra()
    for (const [userId, companyId] of [
      [b.adminId, b.hidden],
      [b.limitedId, b.open],
    ]) {
      await getPool().query(
        `INSERT INTO public.byra_time_entries (team_id, user_id, kind, company_id, worked_on, hours, billable_hours, source)
         VALUES ($1, $2, 'client', $3, '2026-12-16', 2, 2, 'api')`,
        [b.teamId, userId, companyId],
      )
    }
    const entriesSeenBy = (userId: string) =>
      withUserContext(userId, async (c) => {
        const { rows } = await c.query<{ company_id: string }>(
          `SELECT company_id FROM public.byra_time_entries WHERE team_id = $1 ORDER BY company_id`,
          [b.teamId],
        )
        const totals = await c.query<{ user_id: string }>(
          `SELECT user_id FROM public.byra_time_week_totals('2026-12-14', '2026-12-20') WHERE team_id = $1`,
          [b.teamId],
        )
        return { companies: rows.map((r) => r.company_id), people: totals.rows.map((r) => r.user_id).sort() }
      })

    for (const userId of [b.ownerId, b.adminId]) {
      expect(await entriesSeenBy(userId)).toEqual({
        companies: [b.open, b.hidden].sort(),
        people: [b.adminId, b.limitedId].sort(),
      })
    }
    expect(await entriesSeenBy(b.limitedId)).toEqual({ companies: [b.open], people: [b.limitedId] })
  })

  it('kundkännedom and register checks: of the clients they reach, never of the hidden or a former one', async () => {
    const b = await seedByra()
    const former = await insertClient(b.teamId)
    for (const companyId of [b.open, b.hidden, former]) {
      await getPool().query(
        `INSERT INTO public.byra_client_kyc (team_id, company_id, risk_level, risk_reason, pep, purpose, identity_methods)
         VALUES ($1, $2, 'normal', 'Konsultbolag', false, 'Löpande bokföring', ARRAY['bankid'])`,
        [b.teamId, companyId],
      )
      await getPool().query(
        `INSERT INTO public.byra_client_register_checks (team_id, company_id, org_number, facts) VALUES ($1, $2, '5560360793', '{}')`,
        [b.teamId, companyId],
      )
    }
    await getPool().query(`UPDATE public.companies SET team_id = NULL WHERE id = $1`, [former])

    const seenBy = (userId: string, table: string) =>
      withUserContext(userId, async (c) => {
        const { rows } = await c.query<{ company_id: string }>(`SELECT company_id FROM public.${table} WHERE team_id = $1`, [b.teamId])
        return rows.map((r) => r.company_id).sort()
      })
    for (const table of ['byra_client_kyc', 'byra_client_register_checks']) {
      expect({ table, seen: await seenBy(b.adminId, table) }).toEqual({ table, seen: [b.open, b.hidden, former].sort() })
      expect({ table, seen: await seenBy(b.limitedId, table) }).toEqual({ table, seen: [b.open] })
    }
  })

  it('who identified for a client is read the same way', async () => {
    const b = await seedByra()
    for (const companyId of [b.open, b.hidden]) {
      const link = await getPool().query<{ id: string }>(
        `INSERT INTO public.client_connect_links (team_id, company_id, created_by, steps, token_hash, expires_at)
         VALUES ($1, $2, $3, ARRAY['kyc'], $4, now() + interval '7 days') RETURNING id`,
        [b.teamId, companyId, b.ownerId, randomUUID().replaceAll('-', '').repeat(2)],
      )
      await getPool().query(
        `INSERT INTO public.client_connect_identities
           (link_id, team_id, company_id, given_name, surname, roles_read, company_roles, signatory, session_hash, session_expires_at)
         VALUES ($1, $2, $3, 'Anna', 'Andersson', true, '[]'::jsonb, false, $4, now() + interval '4 hours')`,
        [link.rows[0]!.id, b.teamId, companyId, randomUUID().replaceAll('-', '').repeat(2)],
      )
    }
    const seenBy = (userId: string) =>
      withUserContext(userId, async (c) => {
        const { rows } = await c.query<{ company_id: string }>(
          `SELECT company_id FROM public.client_connect_identities WHERE team_id = $1`,
          [b.teamId],
        )
        return rows.map((r) => r.company_id).sort()
      })
    expect(await seenBy(b.adminId)).toEqual([b.open, b.hidden].sort())
    expect(await seenBy(b.limitedId)).toEqual([b.open])
  })

  it('the shared skills every client inherits are changed by those who run the byrå', async () => {
    const b = await seedByra()
    const add = (userId: string) =>
      commitAs(
        userId,
        `INSERT INTO public.company_skills (team_id, created_by, name, description, body) VALUES ($1, $2, 'Rutin', 'D', 'Text')`,
        [b.teamId, userId],
      )
    expect(await add(b.ownerId)).toBe(1)
    expect(await add(b.adminId)).toBe(1)
    expect(await sqlstateOf(() => add(b.limitedId))).toBe('42501')

    const EDIT = `UPDATE public.company_skills SET body = 'Ny text' WHERE team_id = $1`
    const REMOVE = `DELETE FROM public.company_skills WHERE team_id = $1`
    expect(await commitAs(b.limitedId, EDIT, [b.teamId])).toBe(0)
    expect(await commitAs(b.limitedId, REMOVE, [b.teamId])).toBe(0)
    expect(await commitAs(b.adminId, EDIT, [b.teamId])).toBe(2)
    expect(await commitAs(b.adminId, REMOVE, [b.teamId])).toBe(2)

    // The skills of one client they reach stay theirs to change.
    expect(
      await commitAs(
        b.limitedId,
        `INSERT INTO public.company_skills (company_id, created_by, name, description, body) VALUES ($1, $2, 'Rutin', 'D', 'Text')`,
        [b.open, b.limitedId],
      ),
    ).toBe(1)
  })

  it('who may sign up through the byrå is decided by those who run it', async () => {
    const b = await seedByra()
    const brandId = randomUUID()
    await getPool().query(
      `INSERT INTO public.brands (id, team_id, domain, app_name, brand_color, support_email)
       VALUES ($1, $2, $3, 'Testbrand', '#2563eb', 'support@testbrand.example')`,
      [brandId, b.teamId, `${randomUUID().slice(0, 8)}.accounted.se`],
    )
    const add = (userId: string) =>
      commitAs(userId, `INSERT INTO public.brand_signup_allowlist (brand_id, email) VALUES ($1, $2)`, [
        brandId,
        `${randomUUID()}@example.com`,
      ])
    expect(await add(b.ownerId)).toBe(1)
    expect(await add(b.adminId)).toBe(1)
    expect(await sqlstateOf(() => add(b.limitedId))).toBe('42501')

    const REMOVE = `DELETE FROM public.brand_signup_allowlist WHERE brand_id = $1`
    expect(await commitAs(b.limitedId, REMOVE, [brandId])).toBe(0)
    expect(await commitAs(b.adminId, REMOVE, [brandId])).toBe(2)
  })
})

describe('the clients a limited admin brings in', () => {
  it('a company they create for the byrå is theirs, and the byrå reaches it', async () => {
    const b = await seedByra()
    const { rows } = await runAsServiceRole((c) =>
      c.query<{ id: string }>(`SELECT public.create_company_for_user($1, 'Ny klient AB', 'aktiebolag', $2) AS id`, [b.limitedId, b.teamId]),
    )
    const created = rows[0]!.id
    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin', [created]: 'owner' })
    expect((await reach(b.ownerId))[created]).toBe('admin')
  })

  it("a customer's company they asked for reaches them when the customer says yes", async () => {
    const b = await seedByra()
    const customer = await insertAuthUser()
    const companyId = randomUUID()
    await getPool().query(
      `INSERT INTO public.companies (id, name, entity_type, created_by) VALUES ($1, 'Kund AB', 'aktiebolag', $2)`,
      [companyId, customer],
    )
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`,
      [companyId, customer],
    )
    const ask = await getPool().query<{ id: string }>(
      `INSERT INTO public.company_team_transfer_requests (company_id, team_id, requested_by) VALUES ($1, $2, $3) RETURNING id`,
      [companyId, b.teamId, b.limitedId],
    )
    await runAsServiceRole((c) => c.query(`SELECT public.accept_company_team_transfer($1, $2)`, [ask.rows[0]!.id, customer]))

    expect(await reach(b.limitedId)).toEqual({ [b.open]: 'admin', [companyId]: 'admin' })
    expect((await reach(b.adminId))[companyId]).toBe('admin')
  })
})
