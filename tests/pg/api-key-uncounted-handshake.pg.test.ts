import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember } from './fixtures'
import { getPool } from './setup'

/**
 * validate_and_increment_api_key with p_count false (migration
 * 20261201214500): the MCP server authenticates its protocol handshake and
 * catalog (initialize, tools/list, ping, ...) without counting them against
 * the key's per-minute limit.
 *
 * What must hold:
 *   1. one signature, (text, boolean), executable by service_role only;
 *   2. p_count false answers the key's row, not limited, with its limit, and
 *      leaves request_count, the window and last_used_at as they were;
 *   3. it answers so while the key's minute is used up;
 *   4. it refuses what the counted call refuses: a revoked key answers no row;
 *   5. the one-argument call counts and limits as before.
 */
describe('validate_and_increment_api_key uncounted call (pg)', () => {
  interface Row {
    api_key_id: string
    rate_limited: boolean
    rate_limit_per_minute: number | null
    retry_after_seconds: number | null
  }
  interface Counter {
    request_count: number
    rate_limit_window_start: Date | null
    last_used_at: Date | null
  }

  async function seedKey(rpm: number) {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    const apiKeyId = randomUUID()
    const keyHash = randomUUID().replaceAll('-', '')
    await getPool().query(
      `INSERT INTO public.api_keys
         (id, user_id, company_id, key_hash, key_prefix, name, scopes, rate_limit_rpm)
       VALUES ($1, $2, $3, $4, 'gnubok_sk_test', 'Handshake key', $5, $6)`,
      [apiKeyId, userId, companyId, keyHash, ['reports:read'], rpm],
    )
    return { apiKeyId, keyHash }
  }

  async function counted(keyHash: string): Promise<Row[]> {
    const { rows } = await getPool().query<Row>(
      `SELECT api_key_id, rate_limited, rate_limit_per_minute, retry_after_seconds
       FROM public.validate_and_increment_api_key($1)`,
      [keyHash],
    )
    return rows
  }

  async function uncounted(keyHash: string): Promise<Row[]> {
    const { rows } = await getPool().query<Row>(
      `SELECT api_key_id, rate_limited, rate_limit_per_minute, retry_after_seconds
       FROM public.validate_and_increment_api_key($1, p_count => false)`,
      [keyHash],
    )
    return rows
  }

  async function counter(apiKeyId: string): Promise<Counter> {
    const { rows } = await getPool().query<Counter>(
      `SELECT request_count, rate_limit_window_start, last_used_at FROM public.api_keys WHERE id = $1`,
      [apiKeyId],
    )
    return rows[0]!
  }

  it('has one signature, (text, boolean), executable by service_role only', async () => {
    const { rows } = await getPool().query<{ signature: string; anon: boolean; authenticated: boolean; service: boolean }>(
      `SELECT pg_get_function_identity_arguments(p.oid) AS signature,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'validate_and_increment_api_key'`,
    )
    expect(rows).toEqual([
      {
        signature: 'p_key_hash text, p_count boolean',
        anon: false,
        authenticated: false,
        service: true,
      },
    ])
  })

  it('authenticates without counting: the counter, the window and last_used_at stay as they were', async () => {
    const { apiKeyId, keyHash } = await seedKey(2)
    await counted(keyHash)
    const before = await counter(apiKeyId)

    for (let i = 0; i < 5; i++) {
      expect(await uncounted(keyHash)).toEqual([
        { api_key_id: apiKeyId, rate_limited: false, rate_limit_per_minute: 2, retry_after_seconds: null },
      ])
    }

    const after = await counter(apiKeyId)
    expect(after.request_count).toBe(before.request_count)
    expect(after.rate_limit_window_start?.getTime()).toBe(before.rate_limit_window_start?.getTime())
    expect(after.last_used_at?.getTime()).toBe(before.last_used_at?.getTime())
  })

  it('answers while the minute is used up, and the counted call is still limited', async () => {
    const { apiKeyId, keyHash } = await seedKey(1)
    expect((await counted(keyHash))[0]!.rate_limited).toBe(false)
    expect((await counted(keyHash))[0]!.rate_limited).toBe(true)

    expect(await uncounted(keyHash)).toEqual([
      { api_key_id: apiKeyId, rate_limited: false, rate_limit_per_minute: 1, retry_after_seconds: null },
    ])
    expect((await counted(keyHash))[0]!.rate_limited).toBe(true)
  })

  it('leaves the uncounted calls out of the count: a tool call after a burst of them is the first of its minute', async () => {
    const { apiKeyId, keyHash } = await seedKey(1)
    for (let i = 0; i < 10; i++) await uncounted(keyHash)
    expect((await counted(keyHash))[0]!.rate_limited).toBe(false)
    expect((await counter(apiKeyId)).request_count).toBe(1)
  })

  it('refuses a revoked key and an unknown hash, as the counted call does', async () => {
    const { apiKeyId, keyHash } = await seedKey(5)
    await getPool().query(`UPDATE public.api_keys SET revoked_at = now() WHERE id = $1`, [apiKeyId])
    expect(await uncounted(keyHash)).toEqual([])
    expect(await uncounted(randomUUID().replaceAll('-', ''))).toEqual([])
  })
})
