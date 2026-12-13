import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// RLS and grant coverage for `bankid_enrichment` (migration 20260506160000).
// The table holds CompanyRoles fetched via TIC right after BankID auth and is
// keyed by user_id. Reads must be scoped to auth.uid(), and company_roles is
// read on the service role only (20261211031547); writes are service-role
// only too (no write grant for authenticated since 20261207004500, and no
// INSERT/UPDATE policy before that).

async function seedEnrichment(userId: string, roles: unknown[]): Promise<void> {
  await getPool().query(
    `INSERT INTO public.bankid_enrichment (user_id, company_roles, enriched_at_utc)
     VALUES ($1, $2::jsonb, now())`,
    [userId, JSON.stringify(roles)],
  )
}

describe('bankid_enrichment RLS', () => {
  it("lets a user read their own enrichment row", async () => {
    const userA = await insertAuthUser()
    await seedEnrichment(userA, [{ orgNumber: '5560000001', position: 'VD' }])

    await withUserContext(userA, async (client) => {
      const { rows } = await client.query<{ user_id: string }>(
        'SELECT user_id FROM public.bankid_enrichment WHERE user_id = $1',
        [userA],
      )
      expect(rows).toHaveLength(1)
      expect(rows[0]!.user_id).toBe(userA)
    })
  })

  it("hides another user's enrichment row", async () => {
    const userA = await insertAuthUser()
    const userB = await insertAuthUser()
    await seedEnrichment(userA, [{ orgNumber: '5560000001' }])
    await seedEnrichment(userB, [{ orgNumber: '5560000002' }])

    // Querying as userA must not see userB's row even with an explicit filter.
    await withUserContext(userA, async (client) => {
      const { rows } = await client.query(
        'SELECT user_id FROM public.bankid_enrichment WHERE user_id = $1',
        [userB],
      )
      expect(rows).toHaveLength(0)

      // Unfiltered SELECT must return only userA's row.
      const all = await client.query<{ user_id: string }>(
        'SELECT user_id FROM public.bankid_enrichment',
      )
      const seen = new Set(all.rows.map((r) => r.user_id))
      expect(seen.has(userA)).toBe(true)
      expect(seen.has(userB)).toBe(false)
    })
  })

  it('keeps company_roles for the server: no end-user role reads it, whichever way it asks', async () => {
    const userA = await insertAuthUser()
    const roles = [{ companyRegistrationNumber: '5560000001' }]
    await seedEnrichment(userA, roles)

    // A refused statement ends its transaction: one context each.
    for (const sql of [
      'SELECT company_roles FROM public.bankid_enrichment',
      'SELECT * FROM public.bankid_enrichment',
      `SELECT user_id FROM public.bankid_enrichment WHERE company_roles <> '[]'::jsonb`,
    ]) {
      await expect(withUserContext(userA, (client) => client.query(sql)), sql).rejects.toMatchObject({ code: '42501' })
    }

    await runAsServiceRole(async (client) => {
      const { rows } = await client.query('SELECT company_roles FROM public.bankid_enrichment WHERE user_id = $1', [userA])
      expect(rows).toEqual([{ company_roles: roles }])
    })
  })

  // A column added later is readable by a signed-in person only once its
  // migration grants it: grant it there, and add it here.
  it('lets a signed-in person read every other column, and anon none', async () => {
    const { rows } = await getPool().query<{ name: string; signed_in: boolean; anon: boolean; server: boolean }>(
      `SELECT attname AS name,
              has_column_privilege('authenticated', attrelid, attnum, 'SELECT') AS signed_in,
              has_column_privilege('anon', attrelid, attnum, 'SELECT') AS anon,
              has_column_privilege('service_role', attrelid, attnum, 'SELECT') AS server
         FROM pg_attribute
        WHERE attrelid = 'public.bankid_enrichment'::regclass AND attnum > 0 AND NOT attisdropped`,
    )
    expect(Object.fromEntries(rows.map((r) => [r.name, r.signed_in]))).toEqual({
      user_id: true,
      company_roles: false,
      enriched_at_utc: true,
      created_at: true,
      updated_at: true,
    })
    expect(rows.filter((r) => r.anon)).toEqual([])
    expect(rows.filter((r) => !r.server)).toEqual([])
  })

  it('denies INSERT from authenticated role (service-role only)', async () => {
    const userA = await insertAuthUser()

    // authenticated holds only SELECT (20261207004500); writes go through
    // the service role inside the TIC extension's BankID complete handler.
    await withUserContext(userA, async (client) => {
      await expect(
        client.query(
          `INSERT INTO public.bankid_enrichment (user_id, company_roles)
           VALUES ($1, '[]'::jsonb)`,
          [userA],
        ),
      ).rejects.toThrow(/permission denied/i)
    })
  })
})
