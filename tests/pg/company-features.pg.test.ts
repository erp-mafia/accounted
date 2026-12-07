import { describe, expect, it } from 'vitest'
import { COMPANY_FEATURE_KEYS } from '@/lib/company-features/registry'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser, insertCompany, seedCompany } from '@/tests/pg/fixtures'

// Tests for 20261207180000_company_features.sql: the per-company feature
// switches operators flip without a deploy. Written only on the ops path
// (set_company_feature, service role or the owner); a user session and the
// anon key neither read nor write the table.

const SET = 'SELECT * FROM public.set_company_feature($1, $2, $3, $4, $5)'

interface FeatureRow {
  company_id: string
  feature_key: string
  enabled: boolean
  set_by: string
  note: string | null
  created_at: Date
  updated_at: Date
}

async function failureOf(fn: () => Promise<unknown>): Promise<{ code?: string; message?: string }> {
  try {
    await fn()
    return {}
  } catch (err) {
    return { code: (err as { code?: string }).code, message: (err as { message?: string }).message }
  }
}

async function rowsOf(companyId: string): Promise<FeatureRow[]> {
  const { rows } = await getPool().query<FeatureRow>(
    'SELECT * FROM public.company_features WHERE company_id = $1 ORDER BY feature_key',
    [companyId],
  )
  return rows
}

describe('company_features', () => {
  it('holds exactly the keys the registry names', async () => {
    const { rows } = await getPool().query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'public.company_features'::regclass
          AND conname = 'company_features_feature_key_check'`,
    )
    const keys = [...rows[0]!.def.matchAll(/'([a-z0-9_]+)'::text/g)].map((m) => m[1])
    expect([...keys].sort()).toEqual([...COMPANY_FEATURE_KEYS].sort())
  })

  it('lets the service role switch a feature on, then off, keeping who and why', async () => {
    const { companyId } = await seedCompany()

    const on = await runAsServiceRole((client) =>
      client.query<FeatureRow>(SET, [companyId, 'arkiv', true, '  ops person ', '  pilot  ']),
    )
    expect(on.rows[0]).toMatchObject({ company_id: companyId, feature_key: 'arkiv', enabled: true, set_by: 'ops person', note: 'pilot' })

    const off = await runAsServiceRole((client) => client.query<FeatureRow>(SET, [companyId, 'arkiv', false, 'ops person', '']))
    expect(off.rows[0]).toMatchObject({ enabled: false, note: null })

    const rows = await rowsOf(companyId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.updated_at.getTime()).toBeGreaterThanOrEqual(rows[0]!.created_at.getTime())
  })

  it('lets the database owner (the SQL editor) set a feature', async () => {
    const { companyId } = await seedCompany()

    await getPool().query(SET, [companyId, 'autogiro', true, 'ops person', null])

    expect((await rowsOf(companyId)).map((r) => [r.feature_key, r.enabled])).toEqual([['autogiro', true]])
  })

  it('refuses a key the registry does not name, and a blank who', async () => {
    const { companyId } = await seedCompany()

    const typo = await failureOf(() => getPool().query(SET, [companyId, 'arkiv_brian', true, 'ops person', null]))
    expect(typo.code).toBe('23514')

    const nobody = await failureOf(() => getPool().query(SET, [companyId, 'arkiv', true, '   ', null]))
    expect(nobody.code).toBe('23514')

    expect(await rowsOf(companyId)).toEqual([])
  })

  it('refuses a user session the function and the table, even a member of the company', async () => {
    const { userId, companyId } = await seedCompany()
    await getPool().query(SET, [companyId, 'arkiv', true, 'ops person', null])

    const call = await failureOf(() =>
      withUserContext(userId, (client) => client.query(SET, [companyId, 'arkiv_brain', true, 'me', null])),
    )
    expect(call.code).toBe('42501')

    const read = await failureOf(() =>
      withUserContext(userId, (client) => client.query('SELECT * FROM public.company_features WHERE company_id = $1', [companyId])),
    )
    expect(read.code).toBe('42501')

    const write = await failureOf(() =>
      withUserContext(userId, (client) =>
        client.query(
          `INSERT INTO public.company_features (company_id, feature_key, enabled, set_by) VALUES ($1, 'arkiv_brain', true, 'me')`,
          [companyId],
        ),
      ),
    )
    expect(write.code).toBe('42501')

    expect((await rowsOf(companyId)).map((r) => r.feature_key)).toEqual(['arkiv'])
  })

  it('refuses the anon key the function', async () => {
    const owner = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: owner })

    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE anon')
      const { code } = await failureOf(() => client.query(SET, [companyId, 'arkiv', true, 'anon', null]))
      expect(code).toBe('42501')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
    expect(await rowsOf(companyId)).toEqual([])
  })

  it('goes with the company when the company is deleted', async () => {
    const owner = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: owner })
    await getPool().query(SET, [companyId, 'arkiv', true, 'ops person', null])

    await getPool().query('DELETE FROM public.companies WHERE id = $1', [companyId])

    expect(await rowsOf(companyId)).toEqual([])
  })
})
