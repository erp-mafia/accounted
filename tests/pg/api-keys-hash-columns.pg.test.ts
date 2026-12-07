import { createHash, randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'

/**
 * pg-real coverage for the api_keys part of
 * 20261130122726_api_keys_hash_columns_and_function_search_path.sql.
 *
 * The credential hash columns of api_keys are withheld from end-user roles
 * with column privileges; every other column stays readable by
 * authenticated, and the rows a session sees are still decided by the
 * api_keys_select policy (own keys, or every key of a company the caller
 * administers). The catalog tests fail in both directions, with the fix in
 * the message:
 *   - a non-hash column the session cannot read: grant it;
 *   - a hash column the session can read: withhold it.
 * The session tests run the reads and writes the settings routes and the
 * agent overview make through a user's session client.
 */
const WITHHELD = ['key_hash', 'refresh_token_hash', 'previous_key_hash', 'previous_refresh_token_hash'] as const

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

async function columnsOfApiKeys(): Promise<string[]> {
  const { rows } = await getPool().query<{ attname: string }>(
    `SELECT attname FROM pg_attribute
      WHERE attrelid = 'public.api_keys'::regclass AND attnum > 0 AND NOT attisdropped
      ORDER BY attnum`,
  )
  return rows.map((r) => r.attname)
}

async function canColumn(role: string, column: string): Promise<boolean> {
  const { rows } = await getPool().query<{ ok: boolean }>(
    `SELECT has_column_privilege($1, 'public.api_keys'::regclass, $2, 'SELECT') AS ok`,
    [role, column],
  )
  return rows[0]!.ok
}

/** One statement per user context: a refused statement aborts the transaction. */
async function expectRefused(userId: string, sql: string, params: unknown[]): Promise<void> {
  await expect(withUserContext(userId, (client) => client.query(sql, params))).rejects.toMatchObject({
    code: '42501',
  })
}

describe('api_keys hash columns: privileges in the catalog', () => {
  it('no end-user role reads a hash column; the service role does', async () => {
    for (const column of WITHHELD) {
      expect(await canColumn('authenticated', column), `api_keys.${column} is readable by authenticated: withhold it`).toBe(false)
      expect(await canColumn('anon', column), `api_keys.${column} is readable by anon`).toBe(false)
      expect(await canColumn('service_role', column), `api_keys.${column} must stay readable by service_role`).toBe(true)
    }
  })

  it('authenticated reads every other column, so a new column needs its grant', async () => {
    const others = (await columnsOfApiKeys()).filter((c) => !(WITHHELD as readonly string[]).includes(c))
    expect(others.length).toBeGreaterThan(10)
    for (const column of others) {
      expect(
        await canColumn('authenticated', column),
        `public.api_keys.${column} is not readable by authenticated: GRANT SELECT (${column}) ON public.api_keys TO authenticated in the migration that adds it, or add it to WITHHELD if it is a credential`,
      ).toBe(true)
    }
  })

  it('no end-user role holds table-level SELECT, and anon reads no column', async () => {
    const { rows } = await getPool().query<{ auth: boolean; anon: boolean; anon_any: boolean }>(
      `SELECT has_table_privilege('authenticated', 'public.api_keys', 'SELECT') AS auth,
              has_table_privilege('anon', 'public.api_keys', 'SELECT') AS anon,
              has_any_column_privilege('anon', 'public.api_keys', 'SELECT') AS anon_any`,
    )
    expect(rows[0]).toEqual({ auth: false, anon: false, anon_any: false })
  })

  it('leaves authenticated its UPDATE grant; minting and deleting are the server\'s (20261207022000)', async () => {
    const { rows } = await getPool().query<{ ins: boolean; upd: boolean; del: boolean }>(
      `SELECT has_table_privilege('authenticated', 'public.api_keys', 'INSERT') AS ins,
              has_table_privilege('authenticated', 'public.api_keys', 'UPDATE') AS upd,
              has_table_privilege('authenticated', 'public.api_keys', 'DELETE') AS del`,
    )
    expect(rows[0]).toEqual({ ins: false, upd: true, del: false })
  })
})

describe('api_keys hash columns: sessions of a company', () => {
  let ownerId: string
  let adminId: string
  let companyId: string
  let ownerKeyId: string
  let adminKeyId: string
  const ownerKey = `gnubok_sk_${randomUUID().replace(/-/g, '')}`
  const ownerRefresh = `rt_${randomUUID()}`

  // The column lists the session reads use (settings list, key lookup,
  // agent overview, connected AI clients, service-account keys).
  const SETTINGS_LIST =
    'id, key_prefix, name, scopes, mode, rate_limit_rpm, unattended_commit_limit, last_used_at, revoked_at, created_at, client, user_id, service_account_id, company_id'
  const CONNECTIONS = 'id, name, client, last_used_at, created_at, user_id, service_account_id, company_id'

  beforeAll(async () => {
    ownerId = await insertAuthUser()
    companyId = await insertCompany({ createdBy: ownerId })
    await insertCompanyMember({ companyId, userId: ownerId, role: 'owner' })
    adminId = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: adminId, role: 'admin' })

    const pool = getPool()
    const owner = await pool.query<{ id: string }>(
      `INSERT INTO public.api_keys
         (user_id, company_id, key_hash, key_prefix, name, scopes, refresh_token_hash,
          previous_key_hash, previous_key_expires_at, previous_refresh_token_hash, previous_refresh_expires_at, client)
       VALUES ($1, $2, $3, 'gnubok_sk_owner000', 'Owner connector', ARRAY['companies:read'], $4,
               $5, now() + interval '2 minutes', $6, now() + interval '2 minutes', 'claude')
       RETURNING id`,
      [ownerId, companyId, sha256(ownerKey), sha256(ownerRefresh), sha256(`prev-${ownerKey}`), sha256(`prev-${ownerRefresh}`)],
    )
    ownerKeyId = owner.rows[0]!.id
    const admin = await pool.query<{ id: string }>(
      `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes)
       VALUES ($1, $2, $3, 'gnubok_sk_admin000', 'Admin key', ARRAY['companies:read'])
       RETURNING id`,
      [adminId, companyId, sha256(randomUUID())],
    )
    adminKeyId = admin.rows[0]!.id
  })

  it("refuses an admin every hash column of a co-member's key, named or through *", async () => {
    for (const column of WITHHELD) {
      await expectRefused(adminId, `SELECT ${column} FROM public.api_keys WHERE id = $1`, [ownerKeyId])
      await expectRefused(adminId, `SELECT id FROM public.api_keys WHERE ${column} IS NOT NULL AND company_id = $1`, [companyId])
    }
    await expectRefused(adminId, `SELECT * FROM public.api_keys WHERE company_id = $1`, [companyId])
    await expectRefused(adminId, `SELECT to_jsonb(k) FROM public.api_keys k WHERE k.id = $1`, [ownerKeyId])
  })

  it('refuses the key owner the hashes of their own key too', async () => {
    for (const column of WITHHELD) {
      await expectRefused(ownerId, `SELECT ${column} FROM public.api_keys WHERE id = $1`, [ownerKeyId])
    }
  })

  it("still lists every key of the company for an admin, the co-member's included", async () => {
    const rows = await withUserContext(adminId, async (client) => {
      const res = await client.query<{ id: string; user_id: string }>(
        `SELECT ${SETTINGS_LIST} FROM public.api_keys WHERE company_id = $1 ORDER BY created_at DESC`,
        [companyId],
      )
      return res.rows
    })
    expect(rows.map((r) => r.id).sort()).toEqual([ownerKeyId, adminKeyId].sort())
  })

  it("lets the key owner run the session reads: own list, lookup, quota count, connections and AI clients", async () => {
    await withUserContext(ownerId, async (client) => {
      const own = await client.query(`SELECT ${SETTINGS_LIST} FROM public.api_keys WHERE user_id = $1 ORDER BY created_at DESC`, [ownerId])
      expect(own.rows).toHaveLength(1)
      expect(own.rows[0]).toMatchObject({ id: ownerKeyId, name: 'Owner connector', client: 'claude', company_id: companyId })

      const lookup = await client.query(
        `SELECT id, user_id, company_id FROM public.api_keys WHERE id = $1 AND revoked_at IS NULL`,
        [ownerKeyId],
      )
      expect(lookup.rows).toEqual([{ id: ownerKeyId, user_id: ownerId, company_id: companyId }])

      const quota = await client.query<{ n: string }>(
        `SELECT count(id) AS n FROM public.api_keys WHERE company_id = $1 AND revoked_at IS NULL`,
        [companyId],
      )
      expect(Number(quota.rows[0]!.n)).toBe(2)

      const connections = await client.query(
        `SELECT ${CONNECTIONS} FROM public.api_keys WHERE user_id = $1 AND revoked_at IS NULL`,
        [ownerId],
      )
      expect(connections.rows).toHaveLength(1)

      const clients = await client.query(
        `SELECT client, company_id FROM public.api_keys WHERE user_id = $1 AND name = 'Owner connector' AND revoked_at IS NULL`,
        [ownerId],
      )
      expect(clients.rows).toEqual([{ client: 'claude', company_id: companyId }])

      const sa = await client.query(
        `SELECT id, name, key_prefix, scopes, mode, created_at, last_used_at, revoked_at, service_account_id
           FROM public.api_keys WHERE company_id = $1 AND service_account_id IS NOT NULL ORDER BY created_at DESC`,
        [companyId],
      )
      expect(sa.rows).toEqual([])
    })
  })

  it('lets the key owner change the unattended limit and revoke a key, reading back the columns the routes return', async () => {
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes)
       VALUES ($1, $2, $3, 'gnubok_sk_second00', 'Second key', ARRAY['companies:read'])
       RETURNING id`,
      [ownerId, companyId, sha256(randomUUID())],
    )
    const keyId = rows[0]!.id
    await withUserContext(ownerId, async (client) => {
      const limit = await client.query(
        `UPDATE public.api_keys SET unattended_commit_limit = 2500
          WHERE id = $1 AND company_id = $2 AND revoked_at IS NULL
          RETURNING id, unattended_commit_limit`,
        [keyId, companyId],
      )
      expect(limit.rows).toEqual([{ id: keyId, unattended_commit_limit: '2500.00' }])

      const revoked = await client.query(
        `UPDATE public.api_keys SET revoked_at = now()
          WHERE id = $1 AND company_id = $2 AND revoked_at IS NULL
          RETURNING id`,
        [keyId, companyId],
      )
      expect(revoked.rows).toEqual([{ id: keyId }])
    })
  })

  it("lets an admin revoke a co-member's key", async () => {
    const revoked = await withUserContext(adminId, async (client) => {
      const res = await client.query(
        `UPDATE public.api_keys SET revoked_at = now()
          WHERE id = $1 AND company_id = $2 AND revoked_at IS NULL
          RETURNING id`,
        [ownerKeyId, companyId],
      )
      return res.rows
    })
    // withUserContext rolls back: the key stays live for the next test.
    expect(revoked).toEqual([{ id: ownerKeyId }])
  })

  it('keeps the service role reading and matching the hashes: key validation and refresh rotation', async () => {
    const validated = await runAsServiceRole(async (client) => {
      const res = await client.query<{ api_key_id: string; user_id: string }>(
        `SELECT api_key_id, user_id FROM public.validate_and_increment_api_key($1)`,
        [sha256(ownerKey)],
      )
      return res.rows
    })
    expect(validated).toEqual([{ api_key_id: ownerKeyId, user_id: ownerId }])

    const newRefresh = sha256(`rt_${randomUUID()}`)
    const newKey = sha256(`gnubok_sk_${randomUUID()}`)
    const rotated = await runAsServiceRole(async (client) => {
      const res = await client.query<{ outcome: string; api_key_id: string }>(
        `SELECT outcome, api_key_id FROM public.rotate_mcp_refresh_token($1, $2, $3, 'gnubok_sk_new', 120)`,
        [sha256(ownerRefresh), newRefresh, newKey],
      )
      return res.rows
    })
    expect(rotated).toEqual([{ outcome: 'rotated', api_key_id: ownerKeyId }])

    const stored = await runAsServiceRole(async (client) => {
      const res = await client.query<{ key_hash: string; refresh_token_hash: string }>(
        `SELECT key_hash, refresh_token_hash FROM public.api_keys WHERE id = $1`,
        [ownerKeyId],
      )
      return res.rows[0]
    })
    expect(stored).toEqual({ key_hash: newKey, refresh_token_hash: newRefresh })
  })
})
