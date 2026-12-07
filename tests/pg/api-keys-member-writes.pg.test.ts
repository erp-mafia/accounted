import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, runAsServiceRole } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember } from './fixtures'

// Keys are minted on the service role (create_api_key_with_allowlist, the
// OAuth token endpoint, create_service_account_key), where the quota, the
// reserved connector name, the separation-of-duties check and the per-minute
// limit live. A member session revokes a key or sets its unattended commit
// limit, nothing more (migration 20261207022000).

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

/** A signed-in session as PostgREST presents it, MFA-assured. Rolls back. */
async function asAssuredUser<T>(userId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: 'authenticated', aal: 'aal2' }),
    ])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId])
    await client.query('SET LOCAL ROLE authenticated')
    return await fn(client)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

// A refused statement aborts the transaction: behind a savepoint the same
// session can try the next one. Returns the error's code, or null.
async function refusedCode(client: PoolClient, sql: string, params: unknown[]): Promise<unknown> {
  await client.query('SAVEPOINT attempt')
  try {
    await client.query(sql, params)
    return null
  } catch (error) {
    return (error as { code?: unknown }).code
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT attempt')
  }
}

async function seedCompanyWithAdmin(): Promise<{ owner: string; admin: string; companyId: string }> {
  const owner = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: owner })
  await insertCompanyMember({ companyId, userId: owner, role: 'owner' })
  const admin = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: admin, role: 'admin' })
  return { owner, admin, companyId }
}

/** A live key, written outside RLS like the app's mint path. */
async function seedKey(userId: string, companyId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes)
     VALUES ($1, $2, $3, 'gnubok_sk_member00', 'Skript', ARRAY['companies:read'])
     RETURNING id`,
    [userId, companyId, sha256(randomUUID())],
  )
  return rows[0].id
}

async function keyRow(id: string): Promise<Record<string, unknown>> {
  const { rows } = await getPool().query(
    `SELECT scopes, rate_limit_rpm, request_count, name, client, sod_acknowledged_by, revoked_at IS NOT NULL AS revoked
       FROM public.api_keys WHERE id = $1`,
    [id],
  )
  return rows[0]
}

describe('api_keys: what a member session may write', () => {
  it('refuses a member session minting a key', async () => {
    const { admin, companyId } = await seedCompanyWithAdmin()

    await asAssuredUser(admin, async (client) => {
      const code = await refusedCode(
        client,
        `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes, rate_limit_rpm)
         VALUES ($1, $2, $3, 'gnubok_sk_member01', 'Egen', ARRAY['bookkeeping:write', 'pending_operations:approve'], 100000)`,
        [admin, companyId, sha256(randomUUID())],
      )
      expect(code).toBe('42501')
    })

    const { rows } = await getPool().query('SELECT 1 FROM public.api_keys WHERE user_id = $1', [admin])
    expect(rows).toHaveLength(0)
  })

  it('refuses changing a minted key beyond revoking it and its unattended limit', async () => {
    const { owner, admin, companyId } = await seedCompanyWithAdmin()
    const keyId = await seedKey(admin, companyId)
    const before = await keyRow(keyId)

    await asAssuredUser(admin, async (client) => {
      const changes: Array<{ set: string; params: unknown[] }> = [
        { set: `scopes = ARRAY['companies:read', 'bookkeeping:write', 'pending_operations:approve']`, params: [] },
        { set: 'rate_limit_rpm = 100000', params: [] },
        { set: `request_count = 0, rate_limit_window_start = now() + interval '1 year'`, params: [] },
        { set: `name = 'Claude', client = 'claude'`, params: [] },
        { set: 'sod_acknowledged_at = now(), sod_acknowledged_by = $2', params: [owner] },
        { set: `last_used_at = now() - interval '1 day'`, params: [] },
      ]
      for (const { set, params } of changes) {
        const code = await refusedCode(client, `UPDATE public.api_keys SET ${set} WHERE id = $1`, [keyId, ...params])
        expect(code, set).toBe('42501')
      }
    })

    expect(await keyRow(keyId)).toEqual(before)
  })

  it('refuses bringing a revoked key back or deleting a key row', async () => {
    const { admin, companyId } = await seedCompanyWithAdmin()
    const revokedId = await seedKey(admin, companyId)
    await getPool().query('UPDATE public.api_keys SET revoked_at = now() WHERE id = $1', [revokedId])
    const liveId = await seedKey(admin, companyId)

    await asAssuredUser(admin, async (client) => {
      expect(await refusedCode(client, 'UPDATE public.api_keys SET revoked_at = NULL WHERE id = $1', [revokedId])).toBe(
        '42501',
      )
      expect(await refusedCode(client, 'DELETE FROM public.api_keys WHERE id = $1', [liveId])).toBe('42501')
    })

    expect(await keyRow(revokedId)).toMatchObject({ revoked: true })
    expect(await keyRow(liveId)).toMatchObject({ revoked: false })
  })

  it('keeps setting the unattended limit and revoking for the member session', async () => {
    const { admin, companyId } = await seedCompanyWithAdmin()
    const keyId = await seedKey(admin, companyId)

    await asAssuredUser(admin, async (client) => {
      const limited = await client.query(
        'UPDATE public.api_keys SET unattended_commit_limit = 5000 WHERE id = $1 AND revoked_at IS NULL RETURNING id',
        [keyId],
      )
      expect(limited.rows).toEqual([{ id: keyId }])
      const revoked = await client.query(
        'UPDATE public.api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id',
        [keyId],
      )
      expect(revoked.rows).toEqual([{ id: keyId }])
    })
  })

  it('keeps every write on the service role, where keys are minted', async () => {
    const { admin, companyId } = await seedCompanyWithAdmin()

    const keyId = await runAsServiceRole(async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT public.create_api_key_with_allowlist(
           $1, $2, $3, 'gnubok_sk_member02', 'Skript', ARRAY['companies:read'],
           'live', NULL, NULL, NULL, NULL, NULL, NULL
         ) AS id`,
        [admin, companyId, sha256(randomUUID())],
      )
      await client.query('UPDATE public.api_keys SET rate_limit_rpm = 500 WHERE id = $1', [rows[0].id])
      return rows[0].id
    })

    expect(await keyRow(keyId)).toMatchObject({ rate_limit_rpm: 500, revoked: false })
  })
})
