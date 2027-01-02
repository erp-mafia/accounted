import { randomUUID } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateApiKey, hashApiKey, validateApiKey } from '@/lib/auth/api-keys'
import { readLiveMembership } from '@/lib/company/company-access'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { insertAuthUser, insertCompany, insertCompanyMember, setActiveCompany } from './fixtures'
import type { PgRest } from './postgrest-over-pg'
import { getPool } from './setup'

/**
 * api_key_caller (migration 20270102100837): who is calling with an API key,
 * in one round trip.
 *
 * What must hold:
 *   1. validateApiKey answers the same through it as on a database without
 *      it, where the key, its limits, the registered client's name and the
 *      membership are read one by one, and it asks once instead of several
 *      times. Each case asks both ways about the same rows;
 *   2. a call is counted once, and not at all with count false;
 *   3. the membership is the one readLiveMembership reads: none in an
 *      archived company, in a company the person left or never was in;
 *   4. only the service role may call it.
 *
 * What is not real: the HTTP hop to PostgREST (./postgrest-over-pg.ts).
 */

const database = vi.hoisted(() => ({ rest: null as PgRest | null, hasCaller: true, requests: [] as string[] }))

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  database.rest ??= createPgRest({ role: 'service_role' })
  const overPg: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace('/rest/v1/', '')
    if (path === 'rpc/api_key_caller' && !database.hasCaller) {
      return Response.json({ code: 'PGRST202', message: 'Could not find the function public.api_key_caller' }, { status: 404 })
    }
    database.requests.push(path)
    return database.rest!.fetch(input, init)
  }
  return {
    ...actual,
    createServiceRoleClient: () =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        global: { fetch: overPg },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})

type Options = Parameters<typeof validateApiKey>[1]

/** What a door learns of the call: validateApiKey's answer and the person's membership in the company it works on. */
async function learn(key: string, options: Options) {
  database.requests = []
  const answer = await validateApiKey(key, options)
  if ('error' in answer) return { answer, requests: database.requests }
  const { membership: known, ...caller } = answer
  const companyId = options?.membershipIn === 'default' ? caller.companyId : options?.membershipIn
  const membership = companyId ? await readLiveMembership(createServiceRoleClient('', ''), caller.userId, companyId, known) : undefined
  return { answer: caller, membership, requests: database.requests }
}

/** The same call on a database with api_key_caller and on one without: what the doors learn must not differ. */
async function bothWays(key: string, options: Options) {
  database.hasCaller = true
  const together = await learn(key, options)
  database.hasCaller = false
  const apart = await learn(key, options)
  database.hasCaller = true
  expect({ ...together, requests: null }).toEqual({ ...apart, requests: null })
  return { ...together, requestsApart: apart.requests }
}

describe('api_key_caller (pg)', () => {
  let person: string
  let named: string
  let unnamed: string
  let archived: string
  let others: string

  async function seedKey(
    params: { userId?: string; companyId?: string | null; rpm?: number; client?: string; only?: string[]; readOnly?: string[] } = {},
  ) {
    const { key, hash, prefix } = generateApiKey()
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes, rate_limit_rpm, client, refresh_token_hash)
       VALUES ($1, $2, $3, $4, 'Nyckel', ARRAY['companies:read'], $5, $6, $7) RETURNING id`,
      [
        params.userId ?? person,
        params.companyId === undefined ? named : params.companyId,
        hash,
        prefix,
        params.rpm ?? 1000,
        params.client ?? null,
        params.client ? hashApiKey(randomUUID()) : null,
      ],
    )
    for (const companyId of params.only ?? []) {
      await getPool().query(`INSERT INTO public.api_key_companies (api_key_id, company_id, access) VALUES ($1, $2, $3)`, [
        rows[0]!.id,
        companyId,
        params.readOnly?.includes(companyId) ? 'read' : 'write',
      ])
    }
    return { key, id: rows[0]!.id }
  }

  const count = async (id: string) =>
    (await getPool().query<{ n: number }>(`SELECT request_count AS n FROM public.api_keys WHERE id = $1`, [id])).rows[0]!.n

  beforeAll(async () => {
    person = await insertAuthUser()
    const stranger = await insertAuthUser()
    named = await insertCompany({ createdBy: person, name: 'Registrerat AB' })
    unnamed = await insertCompany({ createdBy: person, name: 'Utan uppgifter AB' })
    archived = await insertCompany({ createdBy: person, name: 'Arkiverat AB' })
    others = await insertCompany({ createdBy: stranger, name: 'Annans AB' })
    await insertCompanyMember({ companyId: named, userId: person, role: 'owner' })
    await insertCompanyMember({ companyId: unnamed, userId: person, role: 'viewer' })
    await insertCompanyMember({ companyId: archived, userId: person, role: 'owner' })
    await insertCompanyMember({ companyId: others, userId: stranger, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, company_name, org_number) VALUES ($1, $2, 'Visat namn AB', '5560360793')`,
      [person, named],
    )
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [archived])
  })

  beforeEach(() => {
    database.hasCaller = true
  })

  it('answers the key and the membership in one request instead of three', async () => {
    const { key } = await seedKey()
    const answer = await bothWays(key, { membershipIn: 'default' })
    expect(answer.answer).toMatchObject({ userId: person, companyId: named, scopes: ['companies:read'], connectionLimits: null })
    expect(answer.membership).toEqual({ role: 'owner', companyName: 'Visat namn AB', orgNumber: '5560360793' })
    expect(answer.requests).toEqual(['rpc/api_key_caller'])
    expect(answer.requestsApart.sort()).toEqual(['company_members', 'rpc/connection_limits_for_key', 'rpc/validate_and_increment_api_key'])
  })

  it('reads the membership in the company named, whatever its case, and not in the default', async () => {
    const { key } = await seedKey()
    for (const companyId of [unnamed, unnamed.toUpperCase()]) {
      const answer = await bothWays(key, { membershipIn: companyId })
      expect(answer.membership).toEqual({ role: 'viewer', companyName: 'Utan uppgifter AB', orgNumber: null })
      expect(answer.requests).toEqual(['rpc/api_key_caller'])
    }
  })

  it.each([
    ['an archived company', () => archived],
    ['a company the person is no member of', () => others],
    ['a company that does not exist', () => randomUUID()],
  ])('finds no membership in %s', async (_case, companyId) => {
    const { key } = await seedKey()
    const answer = await bothWays(key, { membershipIn: companyId() })
    expect(answer.membership).toBeNull()
    expect(answer.requests).toEqual(['rpc/api_key_caller'])
  })

  it('finds none once the person has left the company', async () => {
    const leaver = await insertAuthUser()
    const own = await insertCompany({ createdBy: leaver })
    await insertCompanyMember({ companyId: own, userId: leaver, role: 'owner' })
    await insertCompanyMember({ companyId: named, userId: leaver, role: 'member' })
    const { key } = await seedKey({ userId: leaver, companyId: own })
    expect((await bothWays(key, { membershipIn: named })).membership).toMatchObject({ role: 'member' })
    await getPool().query(`DELETE FROM public.company_members WHERE company_id = $1 AND user_id = $2`, [named, leaver])
    expect((await bothWays(key, { membershipIn: named })).membership).toBeNull()
  })

  it('answers a key limited to companies with its list and its read-only companies', async () => {
    const { key } = await seedKey({ only: [named, unnamed], readOnly: [unnamed] })
    const { answer } = await bothWays(key, { membershipIn: unnamed })
    expect(answer).toMatchObject({ allowedCompanyIds: [named, unnamed], readOnlyCompanyIds: [unnamed] })
  })

  it('answers what the byrå limits and where it paused the key', async () => {
    const { rows } = await getPool().query<{ id: string }>(`INSERT INTO public.teams (name, created_by) VALUES ('Byrån', $1) RETURNING id`, [person])
    const clients = [await insertCompany({ createdBy: person }), await insertCompany({ createdBy: person })]
    for (const companyId of clients) await insertCompanyMember({ companyId, userId: person, role: 'owner' })
    await getPool().query(`UPDATE public.companies SET team_id = $1 WHERE id = ANY($2)`, [rows[0]!.id, clients])
    const { key, id } = await seedKey({ companyId: clients[0], client: 'claude' })
    await getPool().query(
      `INSERT INTO public.connection_limits (team_id, agent_identity_id, company_id, paused, levels)
       SELECT $1, k.agent_identity_id, c.id, c.id = $3, CASE WHEN c.id = $3 THEN '{}'::jsonb ELSE '{"invoicing": "never"}'::jsonb END
       FROM public.api_keys k, unnest($4::uuid[]) AS c(id) WHERE k.id = $2`,
      [rows[0]!.id, id, clients[1], clients],
    )
    const { answer } = await bothWays(key, { membershipIn: 'default' })
    expect(answer).toMatchObject({ connectionLimits: new Map([[clients[0], { invoicing: 'never' }]]), pausedCompanyIds: [clients[1]] })
  })

  it('names a registered client, and no other', async () => {
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.oauth_client_registrations (user_id, client_name, redirect_uri) VALUES ($1, 'Egen app', $2) RETURNING id`,
      [person, `https://app.example/${randomUUID()}`],
    )
    const named = await bothWays((await seedKey({ client: `registered:${rows[0]!.id}` })).key, { membershipIn: 'default' })
    expect(named.answer).toMatchObject({ clientName: 'Egen app (registered client)' })
    expect(named.requests).toEqual(['rpc/api_key_caller'])
    for (const client of [`registered:${randomUUID()}`, 'claude']) {
      expect((await bothWays((await seedKey({ client })).key, {})).answer).toMatchObject({ client, clientName: null })
    }
  })

  it('answers a service account key with its account and company', async () => {
    const account = (
      await getPool().query<{ id: string }>(`SELECT id FROM public.create_service_account($1, 'Nattlig synk', $2, $2, NULL, NULL)`, [named, person])
    ).rows[0]!.id
    const { key, hash, prefix } = generateApiKey()
    await getPool().query(
      `SELECT public.create_service_account_key($1, $2, $3, $4, 'Nyckel 1', ARRAY['invoices:read'], 'live', false, NULL, $5, 'api_key', 'Admin')`,
      [named, account, hash, prefix, person],
    )
    const answer = await bothWays(key, { membershipIn: 'default' })
    expect(answer.answer).toMatchObject({ allowedCompanyIds: [named], serviceAccount: { id: account, name: 'Nattlig synk' } })
    expect(answer.membership).toMatchObject({ role: 'owner' })
  })

  it('binds a key minted before the first company, and answers a person without one without a company', async () => {
    const early = await insertAuthUser()
    const { key, id } = await seedKey({ userId: early, companyId: null })
    expect((await bothWays(key, { membershipIn: 'default' })).answer).toMatchObject({ userId: early, companyId: null })
    const first = await insertCompany({ createdBy: early })
    await insertCompanyMember({ companyId: first, userId: early, role: 'owner' })
    await setActiveCompany(early, first)
    const bound = await learn(key, { membershipIn: 'default' })
    expect(bound).toMatchObject({ answer: { companyId: first }, membership: { role: 'owner' } })
    expect(bound.requests).toContain('rpc/api_key_caller')
    expect((await getPool().query(`SELECT company_id FROM public.api_keys WHERE id = $1`, [id])).rows).toEqual([{ company_id: first }])
  })

  it('refuses the same keys in the same words', async () => {
    expect((await bothWays(generateApiKey().key, { membershipIn: 'default' })).answer).toEqual({ error: 'Invalid API key', status: 401 })

    const revoked = await seedKey()
    await getPool().query(`UPDATE public.api_keys SET revoked_at = now() WHERE id = $1`, [revoked.id])
    expect((await bothWays(revoked.key, {})).answer).toEqual({ error: 'Invalid API key', status: 401 })

    // A client of its own: the pause holds for every key of the same agent.
    const paused = await seedKey({ client: 'paused-agent' })
    await getPool().query(
      `UPDATE public.agent_identities SET paused_at = now() WHERE id = (SELECT agent_identity_id FROM public.api_keys WHERE id = $1)`,
      [paused.id],
    )
    expect((await bothWays(paused.key, {})).answer).toMatchObject({ status: 403, code: 'AGENT_PAUSED' })
  })

  it('refuses a key over its limit with the same wait, and answers it nothing more', async () => {
    const { key, id } = await seedKey({ rpm: 1 })
    await learn(key, {})
    const { answer } = await bothWays(key, { membershipIn: 'default' })
    expect(answer).toMatchObject({ status: 429, rateLimit: { limitPerMinute: 1, apiKeyId: id, userId: person, companyId: named } })
    const { rows } = await getPool().query<{ caller: Record<string, unknown> }>(`SELECT public.api_key_caller($1, true, true) AS caller`, [hashApiKey(key)])
    expect(Object.keys(rows[0]!.caller)).toEqual(['key'])
  })

  it('counts a call once, and not at all with count false', async () => {
    const { key, id } = await seedKey()
    await learn(key, { membershipIn: 'default' })
    expect(await count(id)).toBe(1)
    await learn(key, { count: false, membershipIn: 'default' })
    expect(await count(id)).toBe(1)
    await learn(key, {})
    expect(await count(id)).toBe(2)
  })

  it('reads a client of an unknown shape as a client without a name', async () => {
    const { key } = await seedKey({ client: 'registered:------------------------------------' })
    expect((await learn(key, {})).answer).toMatchObject({ userId: person, clientName: null })
  })

  it('may be called by the service role only', async () => {
    const { rows } = await getPool().query(
      `SELECT r AS role, has_function_privilege(r, 'public.api_key_caller(text, boolean, boolean, uuid)', 'EXECUTE') AS may
       FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r`,
    )
    expect(rows).toEqual([
      { role: 'anon', may: false },
      { role: 'authenticated', may: false },
      { role: 'service_role', may: true },
    ])
    expect(database.rest!.unsupported).toEqual([])
  })
})
