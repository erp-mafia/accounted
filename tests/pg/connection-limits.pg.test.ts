import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember } from './fixtures'
import { getPool, withUserContext } from './setup'

/**
 * What a byrå lets a connection do at its clients (migration 20261220194217).
 *
 * Locks in:
 *   - a team row applies to every company of the team, the levels of a company
 *     row replace its levels there, and neither reaches a company outside the
 *     team;
 *   - a pause for the whole team holds at every company, one with a row of its
 *     own included;
 *   - limits follow the agent identity: a key minted by a reconnect is under
 *     them, a revoked key answers nothing;
 *   - only an owner or admin of the team sets them, and never for a company
 *     that is not on the team;
 *   - every change is kept with who made it, and a save that changes nothing
 *     is not a change;
 *   - no user session reads or writes the tables or calls the functions.
 */

type Limit = { company_id: string | null; paused: boolean; levels: Record<string, string> }

const hash = () => randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')

async function mintKey(userId: string, companyId: string): Promise<string> {
  const keyHash = hash()
  await getPool().query(
    `SELECT public.create_api_key_with_allowlist($1, $2, $3, 'gnubok_sk_abcdefgh', 'MCP-klient (OAuth)', ARRAY['companies:read'], NULL, 'claude', $4, NULL, NULL, NULL, NULL, NULL)`,
    [userId, companyId, keyHash, hash()],
  )
  return keyHash
}

async function limitsFor(keyHash: string) {
  const { rows } = await getPool().query<{ company_id: string; paused: boolean; levels: Record<string, string> }>(
    `SELECT * FROM public.connection_limits_for_key($1)`,
    [keyHash],
  )
  return new Map(rows.map((row) => [row.company_id, row]))
}

async function set(teamId: string, identityId: string, actor: string, limits: Limit[]) {
  const { rows } = await getPool().query<{ set: Limit[] }>(`SELECT public.set_connection_limits($1, $2, $3, $4::jsonb) AS set`, [
    teamId,
    identityId,
    actor,
    JSON.stringify(limits),
  ])
  return rows[0]!.set
}

const changes = async (identityId: string) =>
  (await getPool().query<{ changed_by: string; before: Limit[]; after: Limit[] }>(
    `SELECT changed_by, before, after FROM public.connection_limit_changes WHERE agent_identity_id = $1 ORDER BY created_at`,
    [identityId],
  )).rows

describe('connection limits', () => {
  let owner: string
  let staff: string
  let teamId: string
  let clientA: string
  let clientB: string
  let outside: string
  let keyHash: string
  let identityId: string

  beforeAll(async () => {
    owner = await insertAuthUser()
    staff = await insertAuthUser()
    const { rows } = await getPool().query<{ id: string }>(`INSERT INTO public.teams (name, created_by) VALUES ('Byrån', $1) RETURNING id`, [owner])
    teamId = rows[0]!.id
    await getPool().query(
      `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member') ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [teamId, owner, staff],
    )
    ;[clientA, clientB, outside] = [await insertCompany({ createdBy: owner }), await insertCompany({ createdBy: owner }), await insertCompany({ createdBy: staff })]
    await getPool().query(`UPDATE public.companies SET team_id = $1 WHERE id = ANY($2)`, [teamId, [clientA, clientB]])
    for (const companyId of [clientA, clientB, outside]) await insertCompanyMember({ companyId, userId: staff, role: 'member' })
    keyHash = await mintKey(staff, clientA)
    identityId = (await getPool().query<{ id: string }>(`SELECT agent_identity_id AS id FROM public.api_keys WHERE key_hash = $1`, [keyHash])).rows[0]!.id
  })

  it('answers nothing for a connection without limits', async () => {
    expect((await limitsFor(keyHash)).size).toBe(0)
  })

  it('applies a team row to every client, a client row in its place, and neither outside the team', async () => {
    await set(teamId, identityId, owner, [
      { company_id: null, paused: false, levels: { 'bookkeeping.write': 'propose' } },
      { company_id: clientB, paused: true, levels: {} },
    ])
    const limits = await limitsFor(keyHash)
    expect(limits.get(clientA)).toEqual({ company_id: clientA, paused: false, levels: { 'bookkeeping.write': 'propose' } })
    expect(limits.get(clientB)).toEqual({ company_id: clientB, paused: true, levels: {} })
    expect(limits.has(outside)).toBe(false)
  })

  it('an empty client row is an exception without levels', async () => {
    await set(teamId, identityId, owner, [
      { company_id: null, paused: false, levels: { invoicing: 'never' } },
      { company_id: clientA, paused: false, levels: {} },
    ])
    const limits = await limitsFor(keyHash)
    expect(limits.get(clientA)).toEqual({ company_id: clientA, paused: false, levels: {} })
    expect(limits.get(clientB)?.levels).toEqual({ invoicing: 'never' })
  })

  it('a pause for every client holds where a client has a row of its own', async () => {
    await set(teamId, identityId, owner, [
      { company_id: null, paused: true, levels: {} },
      { company_id: clientA, paused: false, levels: { invoicing: 'never' } },
    ])
    const limits = await limitsFor(keyHash)
    expect(limits.size).toBe(2)
    expect([limits.get(clientA)?.paused, limits.get(clientB)?.paused]).toEqual([true, true])
    expect(limits.get(clientA)?.levels).toEqual({ invoicing: 'never' })
  })

  it('holds for a key minted by a reconnect, and answers nothing for a revoked one', async () => {
    const again = await mintKey(staff, clientA)
    expect((await limitsFor(again)).get(clientB)?.paused).toBe(true)
    await getPool().query(`UPDATE public.api_keys SET revoked_at = now() WHERE key_hash = $1`, [again])
    expect((await limitsFor(again)).size).toBe(0)
  })

  it('keeps every change with who made it, and none for a save that changes nothing', async () => {
    const before = await changes(identityId)
    const limits: Limit[] = [{ company_id: null, paused: false, levels: { invoicing: 'never' } }]
    await set(teamId, identityId, owner, limits)
    await set(teamId, identityId, owner, limits)
    const after = await changes(identityId)
    expect(after).toHaveLength(before.length + 1)
    expect(after.at(-1)).toEqual(expect.objectContaining({ changed_by: owner, after: limits }))
    // Taking every limit away leaves no rows, and is a change too.
    expect(await set(teamId, identityId, owner, [{ company_id: null, paused: false, levels: {} }])).toEqual([])
    expect((await limitsFor(keyHash)).size).toBe(0)
    expect(await changes(identityId)).toHaveLength(after.length + 1)
  })

  it('refuses a team member who does not manage it, and a company that is not on the team', async () => {
    await expect(set(teamId, identityId, staff, [])).rejects.toThrow(/CONNECTION_LIMITS_FORBIDDEN/)
    await expect(set(teamId, identityId, owner, [{ company_id: outside, paused: true, levels: {} }])).rejects.toThrow(/CONNECTION_LIMITS_FOREIGN_COMPANY/)
  })

  it('refuses a level that is not never or propose', async () => {
    await expect(set(teamId, identityId, owner, [{ company_id: null, paused: false, levels: { invoicing: 'self' } }])).rejects.toThrow(/connection_limits_levels_check/)
  })

  it.each([
    [`SELECT * FROM public.connection_limits`],
    [`SELECT * FROM public.connection_limit_changes`],
    [`SELECT * FROM public.connection_limits_for_key('x')`],
    [`SELECT public.set_connection_limits('${randomUUID()}', '${randomUUID()}', '${randomUUID()}', '[]'::jsonb)`],
  ])('refuses a user session: %s', async (sql) => {
    await expect(withUserContext(owner, (client) => client.query(sql))).rejects.toThrow(/permission denied/)
  })
})
