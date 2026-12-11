import { describe, it, expect } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { seedCompany, insertAuthUser, insertCompany, insertCompanyMember, setActiveCompany } from './fixtures'

// pg-real contract for the owner/admin gate on company_settings
// (20260422120000_fix_rls_role_gates_on_membership_tables, policy
// company_settings_update = user_is_company_admin(company_id)).
//
// Why this exists: PATCH /api/onboarding/state was gated with requireWrite
// (any non-viewer role) while the row is writable by owner/admin only. A
// `member` passed the route gate, could read the row, and the UPDATE then
// matched zero rows WITHOUT raising, which the route turned into a 500. The
// route now asks public.user_is_company_admin() through withRouteContext's
// requireAdmin. This file pins the two halves to each other: for every role,
// the predicate the route asks and the write the policy allows give the same
// answer. If someone changes the policy or the function alone, this fails.

type Role = 'owner' | 'admin' | 'member' | 'viewer'

async function seedSettings(companyId: string, ownerId: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [ownerId, companyId],
  )
}

async function probe(userId: string, companyId: string) {
  return withUserContext(userId, async (client) => {
    const gate = await client.query<{ is_admin: boolean }>(
      `SELECT public.user_is_company_admin($1) AS is_admin`,
      [companyId],
    )
    const read = await client.query(
      `SELECT company_id FROM public.company_settings WHERE company_id = $1`,
      [companyId],
    )
    // The exact statement the route runs: UPDATE ... RETURNING.
    const write = await client.query(
      `UPDATE public.company_settings
          SET initial_setup_path = 'fresh',
              initial_setup_completed_at = NULL,
              initial_setup_dismissed_at = NULL
        WHERE company_id = $1
        RETURNING initial_setup_path`,
      [companyId],
    )
    return {
      isAdmin: gate.rows[0].is_admin,
      canRead: read.rows.length === 1,
      rowsWritten: write.rowCount ?? 0,
    }
  })
}

async function seedWithRole(role: Role) {
  const { userId: owner, companyId } = await seedCompany()
  await seedSettings(companyId, owner)
  if (role === 'owner') return { userId: owner, companyId }
  const userId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId, role })
  return { userId, companyId }
}

describe('company_settings: the route gate and the row policy are one definition', () => {
  it.each(['owner', 'admin'] as const)('%s: the predicate says yes and the write lands', async (role) => {
    const { userId, companyId } = await seedWithRole(role)
    expect(await probe(userId, companyId)).toEqual({ isAdmin: true, canRead: true, rowsWritten: 1 })
  })

  it('member: reads the row, the predicate says no, and the write matches zero rows without raising', async () => {
    const { userId, companyId } = await seedWithRole('member')
    // This is the production defect in one line: canRead true, rowsWritten 0,
    // no error. A route that only checked "non-viewer" got here and then
    // treated the empty RETURNING as an internal error.
    expect(await probe(userId, companyId)).toEqual({ isAdmin: false, canRead: true, rowsWritten: 0 })
  })

  it('viewer: reads the row, the predicate says no, the write matches zero rows', async () => {
    const { userId, companyId } = await seedWithRole('viewer')
    expect(await probe(userId, companyId)).toEqual({ isAdmin: false, canRead: true, rowsWritten: 0 })
  })

  it('a stranger sees nothing, is refused by the predicate and writes nothing', async () => {
    const { companyId } = await seedWithRole('owner')
    const stranger = await insertAuthUser()
    expect(await probe(stranger, companyId)).toEqual({ isAdmin: false, canRead: false, rowsWritten: 0 })
  })

  it("an admin of ANOTHER company is not an admin here: the predicate is per company, not per user", async () => {
    const { companyId } = await seedWithRole('owner')
    const other = await seedWithRole('admin')
    expect(await probe(other.userId, companyId)).toEqual({ isAdmin: false, canRead: false, rowsWritten: 0 })
  })

  it('the predicate stays callable by the authenticated role (the route calls it over PostgREST)', async () => {
    const { rows } = await getPool().query<{ ok: boolean }>(
      `SELECT has_function_privilege('authenticated', 'public.user_is_company_admin(uuid)', 'EXECUTE') AS ok`,
    )
    expect(rows[0].ok).toBe(true)
  })
})

// Covers 20261211075207_company_keeps_its_settings_row: the row lives as long
// as its company. The server deletes it, no session does, and it stays with
// the company it was written for. The lock date is a setting like the others:
// an owner or admin moves it.
describe('company_settings: who deletes the row and who moves the lock date', () => {
  const REMOVE = 'DELETE FROM public.company_settings WHERE company_id = $1'
  const LOCK = `UPDATE public.company_settings SET bookkeeping_locked_through = '2026-03-31' WHERE company_id = $1`

  it.each(['owner', 'admin', 'member', 'viewer'] as const)('%s: does not delete the row', async (role) => {
    const { userId, companyId } = await seedWithRole(role)
    await setActiveCompany(userId, companyId)

    await expect(withUserContext(userId, (client) => client.query(REMOVE, [companyId]))).rejects.toMatchObject({
      code: '42501',
    })
  })

  it.each([
    ['owner', 1],
    ['admin', 1],
    ['member', 0],
    ['viewer', 0],
  ] as const)('%s: a move of the lock date writes %i row(s)', async (role, rows) => {
    const { userId, companyId } = await seedWithRole(role)
    await setActiveCompany(userId, companyId)

    const moved = await withUserContext(userId, (client) => client.query(LOCK, [companyId]))
    expect(moved.rowCount).toBe(rows)
  })

  it('the row stays with its company, for a session and for the server', async () => {
    const { userId, companyId } = await seedWithRole('owner')
    const another = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId: another, userId, role: 'owner' })
    const give = 'UPDATE public.company_settings SET company_id = $2 WHERE company_id = $1'

    const kept = { code: '42501', message: expect.stringContaining('keeps the company it was written for') }
    await expect(withUserContext(userId, (client) => client.query(give, [companyId, another]))).rejects.toMatchObject(kept)
    await expect(runAsServiceRole((client) => client.query(give, [companyId, another]))).rejects.toMatchObject(kept)
  })

  it('the server deletes the row', async () => {
    const { companyId } = await seedWithRole('owner')

    const removed = await runAsServiceRole((client) => client.query(REMOVE, [companyId]))
    expect(removed.rowCount).toBe(1)
  })

  it('no role of a session holds DELETE or TRUNCATE, and no policy speaks of a delete', async () => {
    const { rows } = await getPool().query<{ grantee: string; privilege: string }>(
      `SELECT r.grantee, p.privilege
         FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r(grantee),
              unnest(ARRAY['DELETE', 'TRUNCATE']) AS p(privilege)
        WHERE has_table_privilege(r.grantee, 'public.company_settings', p.privilege)
        ORDER BY 1, 2`,
    )
    expect(rows).toEqual([
      { grantee: 'service_role', privilege: 'DELETE' },
      { grantee: 'service_role', privilege: 'TRUNCATE' },
    ])

    const policies = await getPool().query(
      `SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'company_settings' AND cmd IN ('DELETE', 'ALL')`,
    )
    expect(policies.rows).toEqual([])
  })
})
