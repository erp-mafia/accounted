import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser } from './fixtures'

/**
 * The push tokens of a person's phones (migration
 * 20261209163000_device_push_tokens.sql, src/lib/notifications/push-devices.ts):
 * a person reads (all but the token itself) and removes only their own, never
 * writes one (the server does), one row per token, and a token goes with the
 * key it was registered through.
 */

async function insertToken(userId: string, overrides: { token?: string; apiKeyId?: string | null; platform?: string } = {}): Promise<{ id: string; token: string }> {
  const token = overrides.token ?? `ExponentPushToken[${randomUUID()}]`
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.device_push_tokens (user_id, token, platform, app_version, api_key_id)
     VALUES ($1, $2, $3, '1.0.0', $4) RETURNING id`,
    [userId, token, overrides.platform ?? 'ios', overrides.apiKeyId ?? null],
  )
  return { id: rows[0]!.id, token }
}

async function insertApiKey(userId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes)
     VALUES ($1, NULL, $2, 'gnubok_sk_test', 'Appen', ARRAY['companies:read'])
     RETURNING id`,
    [userId, createHash('sha256').update(randomUUID()).digest('hex')],
  )
  return rows[0]!.id
}

describe('device_push_tokens (pg)', () => {
  it('lets a person read only their own tokens', async () => {
    const me = await insertAuthUser()
    const other = await insertAuthUser()
    const mine = await insertToken(me)
    await insertToken(other)

    const seen = await withUserContext(me, async (client) => {
      const { rows } = await client.query<{ id: string; user_id: string }>(`SELECT id, user_id FROM public.device_push_tokens`)
      return rows
    })
    expect(seen).toEqual([{ id: mine.id, user_id: me }])
  })

  it('lets a person remove their own token and never another person\'s', async () => {
    const me = await insertAuthUser()
    const other = await insertAuthUser()
    const mine = await insertToken(me)
    const theirs = await insertToken(other)

    const removed = await withUserContext(me, async (client) => {
      const own = await client.query(`DELETE FROM public.device_push_tokens WHERE id = $1`, [mine.id])
      const foreign = await client.query(`DELETE FROM public.device_push_tokens WHERE id = $1`, [theirs.id])
      return { own: own.rowCount, foreign: foreign.rowCount }
    })
    expect(removed).toEqual({ own: 1, foreign: 0 })
    const { rows } = await getPool().query(`SELECT id FROM public.device_push_tokens WHERE id = $1`, [theirs.id])
    expect(rows).toHaveLength(1)
  })

  it('withholds the token itself from a person\'s session', async () => {
    const me = await insertAuthUser()
    await insertToken(me)
    await expect(withUserContext(me, (client) => client.query(`SELECT token FROM public.device_push_tokens`))).rejects.toMatchObject({
      code: '42501',
    })
  })

  it('refuses a person\'s own insert and update: the server writes the tokens', async () => {
    const me = await insertAuthUser()
    const mine = await insertToken(me)

    await expect(
      withUserContext(me, (client) =>
        client.query(`INSERT INTO public.device_push_tokens (user_id, token, platform) VALUES ($1, 'ExponentPushToken[x]', 'ios')`, [me]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
    await expect(
      withUserContext(me, (client) => client.query(`UPDATE public.device_push_tokens SET app_version = '9.9.9' WHERE id = $1`, [mine.id])),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('gives anon nothing', async () => {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE anon')
      await expect(client.query(`SELECT id FROM public.device_push_tokens`)).rejects.toMatchObject({ code: '42501' })
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('holds one row per token and a known platform', async () => {
    const me = await insertAuthUser()
    const other = await insertAuthUser()
    const { token } = await insertToken(me)

    await expect(insertToken(other, { token })).rejects.toMatchObject({ code: '23505' })
    await expect(insertToken(me, { platform: 'windows' })).rejects.toMatchObject({ code: '23514' })
  })

  it('removes a token with the key it was registered through', async () => {
    const me = await insertAuthUser()
    const apiKeyId = await insertApiKey(me)
    const viaKey = await insertToken(me, { apiKeyId })
    const withoutKey = await insertToken(me)

    await getPool().query(`DELETE FROM public.api_keys WHERE id = $1`, [apiKeyId])

    const { rows } = await getPool().query<{ id: string }>(`SELECT id FROM public.device_push_tokens WHERE user_id = $1`, [me])
    expect(rows.map((row) => row.id)).toEqual([withoutKey.id])
    expect(rows.map((row) => row.id)).not.toContain(viaKey.id)
  })
})
