import { describe, it, expect } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { seedCompany } from './fixtures'

// categorize_calibration_samples after 20260922173222: the corpus is anonymous.
// company_id and amount are gone, so there is no tenant scoping left to test.
// Since 20261207090100 the server writes it: POST /api/agent/categorize/outcome
// inserts with the service role after its own checks, and no session role
// holds a privilege on the table. What must hold: a session can neither write
// nor read the corpus, the service role inserts, and the confidence CHECK
// [0,1] still bites.

/** Insert as a tenant's session, as the Data API would run it. */
async function insertAsTenant(
  client: { query: (q: string, p: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }> },
  confidence = 0.9,
) {
  return client.query(
    `INSERT INTO public.categorize_calibration_samples
       (confidence, booked_account, was_correct)
     VALUES ($1, '5410', true)`,
    [confidence],
  )
}

/** Insert with the pool (RLS bypassed), for tests that need the row's id. */
async function insertAsService(confidence = 0.9): Promise<string> {
  const { rows } = await getPool().query(
    `INSERT INTO public.categorize_calibration_samples
       (confidence, booked_account, was_correct)
     VALUES ($1, '5410', true) RETURNING id`,
    [confidence],
  )
  return (rows[0] as { id: string }).id
}

describe('categorize_calibration_samples', () => {
  it('no longer carries company_id or amount', async () => {
    const { rows } = await getPool().query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'categorize_calibration_samples'`,
      [],
    )
    const columns = rows.map((r) => (r as { column_name: string }).column_name)
    expect(columns).not.toContain('company_id')
    expect(columns).not.toContain('amount')
  })

  it("refuses a signed-in session's insert: only the route adds samples", async () => {
    const { userId } = await seedCompany()
    await expect(withUserContext(userId, (client) => insertAsTenant(client))).rejects.toMatchObject({
      code: '42501',
    })
  })

  it('takes the service role insert the route makes', async () => {
    const res = await runAsServiceRole((client) => insertAsTenant(client))
    expect(res.rowCount).toBe(1)
  })

  it('is for the service role alone: RLS on, no policy, no privilege for a session role', async () => {
    const { rows: rls } = await getPool().query<{ relrowsecurity: boolean }>(
      `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.categorize_calibration_samples'::regclass`,
    )
    expect(rls[0]?.relrowsecurity).toBe(true)
    const { rows: policies } = await getPool().query(
      `SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'categorize_calibration_samples'`,
    )
    expect(policies).toHaveLength(0)
    const { rows: privileges } = await getPool().query<{ role: string; any_privilege: boolean }>(
      `SELECT r AS role,
              has_table_privilege(r, 'public.categorize_calibration_samples',
                'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS any_privilege
         FROM unnest(ARRAY['anon', 'authenticated']) AS r`,
    )
    for (const row of privileges) expect(row, row.role).toMatchObject({ any_privilege: false })
  })

  it('hides the corpus from every tenant and keeps it append-only for them', async () => {
    const { userId } = await seedCompany()
    const id = await insertAsService()
    for (const sql of [
      `SELECT id FROM public.categorize_calibration_samples WHERE id = $1`,
      `UPDATE public.categorize_calibration_samples SET was_correct = false WHERE id = $1`,
      `DELETE FROM public.categorize_calibration_samples WHERE id = $1`,
    ]) {
      await expect(withUserContext(userId, (client) => client.query(sql, [id]))).rejects.toMatchObject({
        code: '42501',
      })
    }
    const { rows } = await getPool().query<{ was_correct: boolean }>(
      `SELECT was_correct FROM public.categorize_calibration_samples WHERE id = $1`,
      [id],
    )
    expect(rows).toEqual([{ was_correct: true }])
  })

  it('enforces the confidence CHECK [0,1]', async () => {
    await expect(
      getPool().query(
        `INSERT INTO public.categorize_calibration_samples (confidence, booked_account, was_correct)
         VALUES (2, '5410', true)`,
        [],
      ),
    ).rejects.toThrow()
  })
})
