import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { BYRA_ACCOUNT_CAPABILITIES, PAID_CAPABILITIES, TRIAL_CAPABILITIES } from '@/lib/entitlements/keys'
import { insertAuthUser, insertCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

// The Nyehandel feed joined the paid plan and the trial as 'nyehandel_sync'
// at 20261216193300: the company-creation trial seeds it, and the backfill
// mirrors every active shopify_sync grant with its source, scope and expiry.
// create_byra_account's list is pinned by create-byra-account.pg.test.ts.

const MIGRATION = path.resolve(__dirname, '../../supabase/migrations/20261216193300_nyehandel_sync_capability.sql')

/** Run in a transaction that is rolled back, so no other test file sees the rows. */
async function rolledBack(fn: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await fn(client)
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

describe('nyehandel_sync capability', () => {
  it('is paid, in the trial, and in a byrå account', () => {
    for (const list of [PAID_CAPABILITIES, TRIAL_CAPABILITIES, BYRA_ACCOUNT_CAPABILITIES]) {
      expect(list).toContain('nyehandel_sync')
    }
  })

  it('a new company gets every trial key', async () => {
    const companyId = await insertCompany({ createdBy: await insertAuthUser() })
    const { rows } = await getPool().query<{ capability_key: string }>(
      `SELECT capability_key FROM public.capability_grants WHERE company_id = $1 AND source = 'trial' ORDER BY 1`,
      [companyId],
    )
    expect(rows.map((row) => row.capability_key)).toEqual([...TRIAL_CAPABILITIES].sort())
  })

  it('the backfill mirrors active shopify_sync grants, and skips expired and connector ones', async () => {
    const sql = readFileSync(MIGRATION, 'utf8')
    await rolledBack(async (client) => {
      const userId = await insertAuthUser()
      const later = '2099-01-04T00:00:00.000Z'
      const granted = async (source: string, expiresAt: string | null) => {
        const id = randomUUID()
        await client.query(
          `INSERT INTO public.companies (id, name, entity_type, created_by) VALUES ($1, 'Backfill AB', 'aktiebolag', $2)`,
          [id, userId],
        )
        await client.query('DELETE FROM public.capability_grants WHERE company_id = $1', [id])
        await client.query(
          `INSERT INTO public.capability_grants (company_id, capability_key, source, expires_at)
           VALUES ($1, 'shopify_sync', $2, $3)`,
          [id, source, expiresAt],
        )
        return id
      }
      const trial = await granted('trial', later)
      const comp = await granted('comp', null)
      const lapsed = await granted('trial', '2001-01-01T00:00:00.000Z')
      const connector = await granted('connector', later)
      const teamId = randomUUID()
      await client.query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [teamId, userId])
      await client.query(
        `INSERT INTO public.capability_grants (team_id, capability_key, source) VALUES ($1, 'shopify_sync', 'manual')`,
        [teamId],
      )

      const grantsOf = async (id: string) => {
        const { rows } = await client.query<{ source: string; expires_at: Date | null }>(
          `SELECT source, expires_at FROM public.capability_grants
            WHERE capability_key = 'nyehandel_sync' AND (company_id = $1 OR team_id = $1)`,
          [id],
        )
        return rows.map((row) => [row.source, row.expires_at?.toISOString() ?? null])
      }
      // Twice: running it again changes nothing.
      await client.query(sql)
      await client.query(sql)
      expect(await grantsOf(trial)).toEqual([['trial', later]])
      expect(await grantsOf(comp)).toEqual([['comp', null]])
      expect(await grantsOf(teamId)).toEqual([['manual', null]])
      expect(await grantsOf(lapsed)).toEqual([])
      expect(await grantsOf(connector)).toEqual([])
    })
  })
})
