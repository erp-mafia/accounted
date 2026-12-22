import { describe, expect, it } from 'vitest'
import { generateApiKey } from '@/lib/auth/api-keys'
import { insertAuthUser, insertCompany, insertCompanyMember, seedCompany } from './fixtures'
import type { PoolClient } from 'pg'
import { getClient, getPool, runAsServiceRole } from './setup'

type Credential = ReturnType<typeof generateApiKey>

async function seedKey() {
  const { userId, companyId } = await seedCompany()
  const key = generateApiKey('test')
  const { rows: [row] } = await getPool().query<{ id: string }>(
    `INSERT INTO public.api_keys (
       user_id, company_id, key_hash, key_prefix, name, scopes, mode, rate_limit_rpm,
       unattended_commit_limit, sod_acknowledged_at, sod_acknowledged_by
     ) VALUES ($1, $2, $3, $4, 'Reports', ARRAY['reports:read'], 'test', 25, 300, now(), $1)
     RETURNING id`,
    [userId, companyId, key.hash, key.prefix],
  )
  return { userId, companyId, key, keyId: row.id }
}

async function rotate(keyId: string, actor: string, key: Credential) {
  return runAsServiceRole(async (client) => {
    const { rows: [row] } = await client.query(
      'SELECT public.rotate_api_key($1, $2, $3, $4) AS data',
      [keyId, actor, key.hash, key.prefix],
    )
    return row.data
  })
}

async function authenticatedKey(key: Credential) {
  const { rows: [row] } = await getPool().query(
    'SELECT api_key_id, rate_limited FROM public.validate_and_increment_api_key($1)',
    [key.hash],
  )
  return row
}

describe('rotate_api_key', () => {
  it('copies the complete grant and immediately switches authentication to the replacement', async () => {
    const { userId, companyId, key, keyId } = await seedKey()
    const otherCompany = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ userId, companyId: otherCompany, role: 'owner' })
    const pool = getPool()
    await pool.query(
      `INSERT INTO public.api_key_companies (api_key_id, company_id, access)
       VALUES ($1, $2, 'write'), ($1, $3, 'read')`,
      [keyId, companyId, otherCompany],
    )
    expect(await authenticatedKey(key)).toMatchObject({ api_key_id: keyId, rate_limited: false })
    const newKey = generateApiKey('test')
    const result = await rotate(keyId, userId, newKey)
    expect(result).toMatchObject({
      name: 'Reports', mode: 'test', scopes: ['reports:read'], rate_limit_rpm: 25,
      unattended_commit_limit: 300, key_prefix: newKey.prefix,
      company_ids: expect.arrayContaining([companyId, otherCompany]),
      read_only_company_ids: [otherCompany],
      sod_acknowledged_by: userId,
    })
    expect(result).not.toHaveProperty('key_hash')

    const { rows: [before, after] } = await pool.query(
      `SELECT user_id, company_id, service_account_id, agent_identity_id, key_hash, key_prefix,
              sod_acknowledged_at, request_count, revoked_at
         FROM public.api_keys WHERE id IN ($1, $2) ORDER BY (id = $1) DESC`,
      [keyId, result.id],
    )
    expect(before.revoked_at).toBeInstanceOf(Date)
    expect(after).toEqual({
      ...before, revoked_at: null, request_count: 1, key_hash: newKey.hash, key_prefix: newKey.prefix,
    })
    expect(after.key_hash).not.toBe(before.key_hash)
    const { rows: access } = await pool.query(
      'SELECT api_key_id, company_id, access FROM public.api_key_companies WHERE api_key_id IN ($1, $2) ORDER BY company_id',
      [keyId, result.id],
    )
    expect(access.filter((row) => row.api_key_id === result.id)).toEqual(
      access.filter((row) => row.api_key_id === keyId).map((row) => ({ ...row, api_key_id: result.id })),
    )

    expect((await authenticatedKey(key))?.api_key_id).toBeFalsy()
    expect(await authenticatedKey(newKey)).toMatchObject({ api_key_id: result.id, rate_limited: false })

    const { rows: audit } = await pool.query(
      'SELECT actor_id, old_state, new_state FROM public.audit_log WHERE record_id = $1 AND description = $2',
      [result.id, 'api_key.rotated'],
    )
    expect(audit).toEqual([{ actor_id: userId, old_state: { id: keyId }, new_state: { id: result.id } }])
  })

  it('hands the old key\'s unexpired MCP tasks to the replacement, and leaves expired ones and other keys\' as they are', async () => {
    const { userId, companyId, keyId } = await seedKey()
    const pool = getPool()
    const other = await seedKey()
    const { rows: tasks } = await pool.query<{ id: string }>(
      `INSERT INTO public.mcp_tasks (company_id, user_id, api_key_id, tool_name, status, expires_at)
       VALUES ($1, $2, $3, 'gnubok_report', 'working', now() + interval '1 hour'),
              ($1, $2, $3, 'gnubok_report', 'completed', now() + interval '1 hour'),
              ($1, $2, $3, 'gnubok_report', 'completed', now() - interval '1 minute'),
              ($4, $5, $6, 'gnubok_report', 'working', now() + interval '1 hour')
       RETURNING id`,
      [companyId, userId, keyId, other.companyId, other.userId, other.keyId],
    )
    const result = await rotate(keyId, userId, generateApiKey('test'))
    const { rows } = await pool.query<{ id: string; api_key_id: string }>(
      'SELECT id, api_key_id FROM public.mcp_tasks WHERE id = ANY($1::uuid[])',
      [tasks.map((t) => t.id)],
    )
    const owner = new Map(rows.map((r) => [r.id, r.api_key_id]))
    // A running task and a completed one still to collect move to the replacement.
    expect(owner.get(tasks[0].id)).toBe(result.id)
    expect(owner.get(tasks[1].id)).toBe(result.id)
    // An expired task stays as history under the key that started it.
    expect(owner.get(tasks[2].id)).toBe(keyId)
    // Another key's task is untouched.
    expect(owner.get(tasks[3].id)).toBe(other.keyId)
  })

  describe('a task created while the key is rotated', () => {
    const insertTask = (client: { query: PoolClient['query'] }, k: { companyId: string; userId: string; keyId: string }) =>
      client.query<{ id: string }>(
        `INSERT INTO public.mcp_tasks (company_id, user_id, api_key_id, tool_name, status, expires_at)
         VALUES ($1, $2, $3, 'gnubok_report', 'working', now() + interval '1 hour') RETURNING id`,
        [k.companyId, k.userId, k.keyId],
      )

    it('is refused once the rotation committed first', async () => {
      const seeded = await seedKey()
      const rotating = await getClient()
      const inserting = await getClient()
      try {
        await rotating.query('BEGIN')
        await rotating.query('SELECT public.rotate_api_key($1, $2, $3, $4)',
          [seeded.keyId, seeded.userId, generateApiKey('test').hash, generateApiKey('test').prefix])
        // The insert waits on the rotation's row lock, then sees the key revoked.
        const insert = insertTask(inserting, seeded)
        const outcome = Promise.allSettled([insert])
        await new Promise((resolve) => setTimeout(resolve, 100))
        await rotating.query('COMMIT')
        const [result] = await outcome
        expect(result).toMatchObject({ status: 'rejected', reason: { message: 'api_key_revoked' } })
      } finally {
        rotating.release()
        inserting.release()
      }
    })

    it('moves to the replacement when the insert committed first', async () => {
      const seeded = await seedKey()
      const inserting = await getClient()
      try {
        await inserting.query('BEGIN')
        const { rows: [task] } = await insertTask(inserting, seeded)
        // The rotation waits on the insert's key share, then hands the committed task over.
        const rotation = rotate(seeded.keyId, seeded.userId, generateApiKey('test'))
        await new Promise((resolve) => setTimeout(resolve, 100))
        await inserting.query('COMMIT')
        const result = await rotation
        const { rows: [row] } = await getPool().query<{ api_key_id: string }>(
          'SELECT api_key_id FROM public.mcp_tasks WHERE id = $1', [task.id])
        expect(row.api_key_id).toBe(result.id)
      } finally {
        inserting.release()
      }
    })
  })

  it('preserves service-account identity when another home-company admin rotates', async () => {
    const { userId, companyId } = await seedCompany()
    const pool = getPool()
    const { rows: [account] } = await pool.query(
      `INSERT INTO public.service_accounts (company_id, sponsor_user_id, created_by, name)
       VALUES ($1, $2, $2, 'Importer') RETURNING id`, [companyId, userId],
    )
    const old = generateApiKey()
    const { rows: [key] } = await pool.query(
      `INSERT INTO public.api_keys (user_id, company_id, service_account_id, key_hash, key_prefix, name, scopes)
       VALUES ($1, $2, $3, $4, $5, 'Import key', ARRAY['reports:read']) RETURNING id, agent_identity_id`,
      [userId, companyId, account.id, old.hash, old.prefix],
    )
    const admin = await insertAuthUser()
    await insertCompanyMember({ userId: admin, companyId, role: 'admin' })
    const result = await rotate(key.id, admin, generateApiKey())
    const { rows: [replacement] } = await pool.query(
      'SELECT user_id, company_id, service_account_id, agent_identity_id FROM public.api_keys WHERE id = $1',
      [result.id],
    )
    expect(replacement).toEqual({
      user_id: userId, company_id: companyId, service_account_id: account.id, agent_identity_id: key.agent_identity_id,
    })
    expect(result.company_ids).toBeNull()
  })

  it('does not disclose a personal key to another admin or permit members or viewers', async () => {
    const { keyId, companyId } = await seedKey()
    for (const role of ['admin', 'member', 'viewer'] as const) {
      const actor = await insertAuthUser()
      await insertCompanyMember({ userId: actor, companyId, role })
      await expect(rotate(keyId, actor, generateApiKey('test'))).rejects.toMatchObject({
        code: role === 'admin' ? 'AK403' : 'PT403',
        message: role === 'admin' ? 'key_owner_required' : 'key_company_admin_required',
      })
    }
  })

  it('refuses OAuth keys and missing ids', async () => {
    const { userId, companyId } = await seedCompany()
    const old = generateApiKey()
    const { rows: [oauth] } = await getPool().query(
      `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, client, refresh_token_hash, scopes)
       VALUES ($1, $2, $3, $4, 'MCP-klient (OAuth)', 'claude', $5, ARRAY['reports:read']) RETURNING id`,
      [userId, companyId, old.hash, old.prefix, generateApiKey().hash],
    )
    await expect(rotate(oauth.id, userId, generateApiKey())).rejects.toMatchObject({ code: 'PT409' })
    await expect(rotate('00000000-0000-4000-8000-000000000001', userId, generateApiKey()))
      .rejects.toMatchObject({ code: 'P0002' })
  })

  it('keeps the original usable if the insert fails', async () => {
    const { keyId, userId, key } = await seedKey()
    await expect(rotate(keyId, userId, key)).rejects.toMatchObject({ code: '23505' })
    expect(await authenticatedKey(key)).toMatchObject({ api_key_id: keyId })
  })

  it('allows exactly one of two concurrent replacements', async () => {
    const { keyId, userId, key } = await seedKey()
    const credentials = [generateApiKey('test'), generateApiKey('test')]
    const results = await Promise.allSettled(credentials.map((credential) => rotate(keyId, userId, credential)))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'P0002' } })
    expect((await authenticatedKey(key))?.api_key_id).toBeFalsy()
    const authenticated = await Promise.all(credentials.map(authenticatedKey))
    expect(authenticated.filter((row) => row?.api_key_id)).toHaveLength(1)
  })

  it('only grants RPC execution to service_role', async () => {
    const { rows: [grants] } = await getPool().query(
      `SELECT has_function_privilege('anon', oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', oid, 'EXECUTE') AS service_role
         FROM pg_proc WHERE oid = 'public.rotate_api_key(uuid,uuid,text,text)'::regprocedure`,
    )
    expect(grants).toEqual({ anon: false, authenticated: false, service_role: true })
  })
})
