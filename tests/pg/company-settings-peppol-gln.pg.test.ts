import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * A sole trader's own GLN (migration 20261204114100_company_settings_peppol_gln.sql)
 * is its identity on the Peppol network when it sends, so only Accounted
 * support (the service role) or a direct database session sets it. An owner
 * signed in through PostgREST may update the rest of the row, never the GLN.
 * One GLN belongs to one company, and it is thirteen digits.
 */

async function seedSettings(): Promise<{ companyId: string; userId: string }> {
  const { companyId, userId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, org_number) VALUES ($1, $2, 'enskild_firma', '121212-1212')`,
    [userId, companyId],
  )
  return { companyId, userId }
}

async function as<T>(
  claims: { role: 'authenticated' | 'service_role'; sub?: string },
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [claims.sub ?? ''])
    await client.query(`SELECT set_config('request.jwt.claim.role', $1, true)`, [claims.role])
    await client.query(`SET LOCAL ROLE ${claims.role}`)
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function glnOf(companyId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ peppol_gln: string | null }>(
    `SELECT peppol_gln FROM public.company_settings WHERE company_id = $1`,
    [companyId],
  )
  return rows[0]!.peppol_gln
}

describe('company_settings.peppol_gln (pg)', () => {
  it('refuses an owner who sets the GLN through PostgREST, and lets the rest of the row change', async () => {
    const { companyId, userId } = await seedSettings()

    await expect(as({ role: 'authenticated', sub: userId }, (client) =>
      client.query(`UPDATE public.company_settings SET peppol_gln = '7300010000001' WHERE company_id = $1`, [companyId]),
    )).rejects.toMatchObject({ code: '42501' })
    expect(await glnOf(companyId)).toBeNull()

    const changed = await as({ role: 'authenticated', sub: userId }, (client) =>
      client.query(`UPDATE public.company_settings SET company_name = 'Firma' WHERE company_id = $1`, [companyId]),
    )
    expect(changed.rowCount).toBe(1)
  })

  it('lets the service role and a direct session set it, and an owner write it back unchanged', async () => {
    const { companyId, userId } = await seedSettings()

    await as({ role: 'service_role' }, (client) =>
      client.query(`UPDATE public.company_settings SET peppol_gln = '7300010000001' WHERE company_id = $1`, [companyId]),
    )
    expect(await glnOf(companyId)).toBe('7300010000001')

    const unchanged = await as({ role: 'authenticated', sub: userId }, (client) =>
      client.query(`UPDATE public.company_settings SET peppol_gln = '7300010000001', company_name = 'Firma' WHERE company_id = $1`, [companyId]),
    )
    expect(unchanged.rowCount).toBe(1)

    await expect(as({ role: 'authenticated', sub: userId }, (client) =>
      client.query(`UPDATE public.company_settings SET peppol_gln = NULL WHERE company_id = $1`, [companyId]),
    )).rejects.toMatchObject({ code: '42501' })

    await getPool().query(`UPDATE public.company_settings SET peppol_gln = NULL WHERE company_id = $1`, [companyId])
    expect(await glnOf(companyId)).toBeNull()
  })

  it('keeps one GLN to one company, and thirteen digits', async () => {
    const first = await seedSettings()
    const second = await seedSettings()
    await getPool().query(`UPDATE public.company_settings SET peppol_gln = '7300010000100' WHERE company_id = $1`, [first.companyId])

    await expect(getPool().query(
      `UPDATE public.company_settings SET peppol_gln = '7300010000100' WHERE company_id = $1`,
      [second.companyId],
    )).rejects.toMatchObject({ code: '23505' })
    await expect(getPool().query(
      `UPDATE public.company_settings SET peppol_gln = '730001000010' WHERE company_id = $1`,
      [second.companyId],
    )).rejects.toMatchObject({ code: '23514' })
  })
})
