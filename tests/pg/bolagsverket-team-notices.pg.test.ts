import { randomUUID } from 'crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { getPool, runAsServiceRole, withUserContext } from './setup'

/**
 * pg-real coverage for migrations 20261209093117_bolagsverket_team_notices
 * and 20261209235236_bolagsverket_team_notices_per_framework.
 *
 * bolagsverket_team_notices is the claim ledger of the one-time team notices
 * about Bolagsverket filing (extensions/general/bolagsverket/lib/
 * first-filing-notice.ts). Locks in:
 *   - service role only: RLS on, no policies, no privileges for anon or
 *     authenticated, so a company member can neither claim nor suppress a
 *     notice;
 *   - the claim the notice relies on: the first INSERT goes in and a second
 *     one for the same notice fails on the primary key (23505);
 *   - one notice per framework: K2's first_prod_filing and K3's
 *     first_prod_filing_k3 are claimed independently;
 *   - known notices only.
 */

const CLAIM_SQL = `
  INSERT INTO public.bolagsverket_team_notices (notice, submission_id)
  VALUES ($1, $2)
  RETURNING notice, submission_id::text AS submission_id`

describe('bolagsverket_team_notices (migrations 20261209093117, 20261209235236)', () => {
  afterEach(async () => {
    await getPool().query(`DELETE FROM public.bolagsverket_team_notices`)
  })

  it('has RLS enabled, no policies, and no privileges for anon or authenticated', async () => {
    const rls = await getPool().query<{ relrowsecurity: boolean }>(
      `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.bolagsverket_team_notices'::regclass`,
    )
    expect(rls.rows[0]?.relrowsecurity).toBe(true)

    const policies = await getPool().query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'bolagsverket_team_notices'`,
    )
    expect(policies.rows[0]?.n).toBe('0')

    const grants = await getPool().query<{ role: string; can_select: boolean; can_insert: boolean; can_delete: boolean }>(
      `SELECT r.role,
              has_table_privilege(r.role, 'public.bolagsverket_team_notices', 'SELECT') AS can_select,
              has_table_privilege(r.role, 'public.bolagsverket_team_notices', 'INSERT') AS can_insert,
              has_table_privilege(r.role, 'public.bolagsverket_team_notices', 'DELETE') AS can_delete
       FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role)
       ORDER BY r.role`,
    )
    expect(grants.rows).toEqual([
      { role: 'anon', can_select: false, can_insert: false, can_delete: false },
      { role: 'authenticated', can_select: false, can_insert: false, can_delete: false },
      { role: 'service_role', can_select: true, can_insert: true, can_delete: true },
    ])
  })

  it('lets a company member neither read, claim nor clear a notice', async () => {
    const { userId } = await seedCompany()
    await getPool().query(CLAIM_SQL, ['first_prod_filing', randomUUID()])

    await expect(
      withUserContext(userId, (client) => client.query(`SELECT * FROM public.bolagsverket_team_notices`)),
    ).rejects.toThrow(/permission denied/)
    await expect(
      withUserContext(userId, (client) => client.query(CLAIM_SQL, ['first_prod_filing', randomUUID()])),
    ).rejects.toThrow(/permission denied/)
    await expect(
      withUserContext(userId, (client) => client.query(`DELETE FROM public.bolagsverket_team_notices`)),
    ).rejects.toThrow(/permission denied/)
  })

  it('claims once: the service role inserts, a second claim fails on the primary key', async () => {
    const first = randomUUID()
    const { rows } = await runAsServiceRole((client) => client.query(CLAIM_SQL, ['first_prod_filing', first]))
    expect(rows).toEqual([{ notice: 'first_prod_filing', submission_id: first }])

    // A second upload, however close in time: the claim is taken and nothing is mailed.
    await expect(
      runAsServiceRole((client) => client.query(CLAIM_SQL, ['first_prod_filing', randomUUID()])),
    ).rejects.toMatchObject({ code: '23505' })

    const stored = await getPool().query<{ submission_id: string }>(
      `SELECT submission_id::text AS submission_id FROM public.bolagsverket_team_notices WHERE notice = 'first_prod_filing'`,
    )
    expect(stored.rows).toEqual([{ submission_id: first }])
  })

  it('claims K3\'s first filing apart from K2\'s: each notice once', async () => {
    const k2 = randomUUID()
    const k3 = randomUUID()
    await runAsServiceRole((client) => client.query(CLAIM_SQL, ['first_prod_filing', k2]))

    // The first K3 filing after K2 has filed is still the first K3 filing.
    const { rows } = await runAsServiceRole((client) => client.query(CLAIM_SQL, ['first_prod_filing_k3', k3]))
    expect(rows).toEqual([{ notice: 'first_prod_filing_k3', submission_id: k3 }])

    await expect(
      runAsServiceRole((client) => client.query(CLAIM_SQL, ['first_prod_filing_k3', randomUUID()])),
    ).rejects.toMatchObject({ code: '23505' })

    const stored = await getPool().query<{ notice: string; submission_id: string }>(
      `SELECT notice, submission_id::text AS submission_id FROM public.bolagsverket_team_notices ORDER BY notice`,
    )
    expect(stored.rows).toEqual([
      { notice: 'first_prod_filing', submission_id: k2 },
      { notice: 'first_prod_filing_k3', submission_id: k3 },
    ])
  })

  it('knows only the first_prod_filing and first_prod_filing_k3 notices', async () => {
    await expect(
      getPool().query(CLAIM_SQL, ['every_filing', randomUUID()]),
    ).rejects.toThrow(/bolagsverket_team_notices_notice_check/)
    await expect(
      getPool().query(CLAIM_SQL, ['first_prod_filing_k2', randomUUID()]),
    ).rejects.toThrow(/bolagsverket_team_notices_notice_check/)
  })
})
