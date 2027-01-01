import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { insertCompany, insertCompanyMember } from './fixtures'

/**
 * Merging one login into another (migration *_account_merge.sql).
 *
 * A person invited at a second address gets a second account; the merge moves
 * that account's access and the person's own connections into the signed-in
 * one and retires it. These tests run the functions as the routes do, on the
 * service role, against the real triggers that guard memberships, teams,
 * agent identities and task rules.
 */

const DAY_MS = 24 * 60 * 60 * 1000

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

async function insertUser(email: string, fullName?: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO auth.users (id, email, instance_id, raw_app_meta_data)
     VALUES ($1, $2, '00000000-0000-0000-0000-000000000000'::uuid, '{"has_password": true}'::jsonb)`,
    [id, email],
  )
  if (fullName) await getPool().query(`UPDATE public.profiles SET full_name = $2 WHERE id = $1`, [id, fullName])
  return id
}

function uniqueEmail(label: string): string {
  return `${label}-${randomUUID().slice(0, 8)}@merge.test.invalid`
}

/** Run a query as the service role, the way the routes call these functions. */
async function asService<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`)
    await client.query('SET LOCAL ROLE service_role')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

async function request(into: string, email: string, token: string, expiresAt = new Date(Date.now() + DAY_MS)) {
  return asService(async (c) => {
    const { rows } = await c.query<{ r: Record<string, unknown> }>(
      `SELECT public.create_account_merge_request($1, $2, $3, $4) AS r`,
      [into, email, tokenHash(token), expiresAt.toISOString()],
    )
    return rows[0]!.r
  })
}

async function preview(token: string, into: string) {
  return asService(async (c) => {
    const { rows } = await c.query<{ r: Record<string, unknown> }>(
      `SELECT public.account_merge_preview($1, $2) AS r`,
      [tokenHash(token), into],
    )
    return rows[0]!.r
  })
}

async function merge(token: string, into: string) {
  return asService(async (c) => {
    const { rows } = await c.query<{ r: Record<string, unknown> }>(
      `SELECT public.merge_user_accounts($1, $2) AS r`,
      [tokenHash(token), into],
    )
    return rows[0]!.r
  })
}

async function mergeRefusal(token: string, into: string): Promise<{ code?: string; detail?: string }> {
  try {
    await merge(token, into)
  } catch (error) {
    const e = error as { code?: string; detail?: string }
    return { code: e.code, detail: e.detail }
  }
  throw new Error('expected the merge to be refused')
}

async function membership(companyId: string, userId: string) {
  const { rows } = await getPool().query<{ role: string; source: string }>(
    `SELECT role, source FROM public.company_members WHERE company_id = $1 AND user_id = $2`,
    [companyId, userId],
  )
  return rows[0] ?? null
}

describe('account merge (pg)', () => {
  it('only the service role runs the merge functions, and no session reads the requests', async () => {
    const { rows } = await getPool().query<{ fn: string; anon: boolean; authenticated: boolean; service: boolean }>(
      `SELECT p.oid::regprocedure::text AS fn,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('account_merge_blocker', 'create_account_merge_request', 'account_merge_request_state',
                            'account_merge_preview', 'merge_user_accounts')`,
    )
    expect(rows).toHaveLength(5)
    for (const row of rows) {
      expect({ fn: row.fn, anon: row.anon, authenticated: row.authenticated, service: row.service }).toEqual({
        fn: row.fn,
        anon: false,
        authenticated: false,
        service: true,
      })
    }
    const { rows: table } = await getPool().query<{ authenticated: boolean; anon: boolean }>(
      `SELECT has_table_privilege('authenticated', 'public.account_merges', 'SELECT') AS authenticated,
              has_table_privilege('anon', 'public.account_merges', 'SELECT') AS anon`,
    )
    expect(table[0]).toEqual({ authenticated: false, anon: false })
  })

  it('moves the other login\'s companies and connections, revokes its agent keys and frees its address', async () => {
    const owner = await insertUser(uniqueEmail('client-owner'))
    const mainEmail = uniqueEmail('main')
    const otherEmail = uniqueEmail('other')
    const main = await insertUser(mainEmail, 'Kim Konsult')
    const other = await insertUser(otherEmail, 'Kim Konsult')

    // The main login's own company stays as it is.
    const own = await insertCompany({ createdBy: main, name: 'Kims Byrå AB' })
    await insertCompanyMember({ companyId: own, userId: main, role: 'owner' })
    // Two client companies that invited the other address as admin.
    const client1 = await insertCompany({ createdBy: owner, name: 'Klient Ett AB' })
    const client2 = await insertCompany({ createdBy: owner, name: 'Klient Två AB' })
    for (const c of [client1, client2]) {
      await insertCompanyMember({ companyId: c, userId: owner, role: 'owner' })
      await insertCompanyMember({ companyId: c, userId: other, role: 'admin' })
    }

    await getPool().query(
      `INSERT INTO public.api_keys (user_id, company_id, key_prefix, key_hash, name, scopes)
       VALUES ($1, $2, 'gnubok_sk_t', $3, 'Agent', ARRAY['bookkeeping:read'])`,
      [other, client1, tokenHash(randomUUID())],
    )
    await getPool().query(
      `INSERT INTO public.skatteverket_tokens (user_id, company_id, access_token, expires_at)
       VALUES ($1, $2, 'enc', now() + interval '1 hour')`,
      [other, client1],
    )
    await getPool().query(
      `INSERT INTO public.mail_connections (company_id, provider, email_address, encrypted_refresh_token, connected_by)
       VALUES ($1, 'gmail', $2, 'enc', $3)`,
      [client2, otherEmail, other],
    )
    await getPool().query(`INSERT INTO public.user_preferences (user_id) VALUES ($1)`, [other])

    const token = randomUUID()
    // The address is matched whatever its case.
    const opened = await request(main, otherEmail.toUpperCase(), token)
    expect(opened).toMatchObject({ status: 'created', from_email: otherEmail })

    const shown = await preview(token, main)
    expect(shown).toMatchObject({ state: 'ready', from_email: otherEmail, agent_keys: 1 })
    expect((shown.companies as Array<{ name: string; role: string }>).map((c) => [c.name, c.role])).toEqual([
      ['Klient Ett AB', 'admin'],
      ['Klient Två AB', 'admin'],
    ])

    const outcome = await merge(token, main)
    expect(outcome).toMatchObject({
      companies: 2,
      skatteverket_tokens: 1,
      mailboxes: 1,
      agent_keys_revoked: 1,
      from_user_id: other,
      from_email: otherEmail,
    })

    expect(await membership(client1, main)).toEqual({ role: 'admin', source: 'direct' })
    expect(await membership(client2, main)).toEqual({ role: 'admin', source: 'direct' })
    expect(await membership(own, main)).toEqual({ role: 'owner', source: 'direct' })
    const { rows: left } = await getPool().query(`SELECT 1 FROM public.company_members WHERE user_id = $1`, [other])
    expect(left).toHaveLength(0)

    const { rows: keys } = await getPool().query<{ revoked: boolean }>(
      `SELECT revoked_at IS NOT NULL AS revoked FROM public.api_keys WHERE user_id = $1`,
      [other],
    )
    expect(keys).toEqual([{ revoked: true }])
    const { rows: skv } = await getPool().query(`SELECT user_id FROM public.skatteverket_tokens WHERE company_id = $1`, [client1])
    expect(skv).toEqual([{ user_id: main }])
    const { rows: mail } = await getPool().query(`SELECT connected_by FROM public.mail_connections WHERE company_id = $1`, [client2])
    expect(mail).toEqual([{ connected_by: main }])

    // The other login: no way in, no settings, its name kept for its history.
    const { rows: retired } = await getPool().query(
      `SELECT u.email, u.raw_app_meta_data ? 'has_password' AS has_password, p.full_name, p.email AS profile_email,
              p.anonymized_at,
              (SELECT count(*)::int FROM public.user_preferences up WHERE up.user_id = u.id) AS preferences
         FROM auth.users u JOIN public.profiles p ON p.id = u.id WHERE u.id = $1`,
      [other],
    )
    expect(retired[0]).toEqual({
      email: null,
      has_password: false,
      full_name: 'Kim Konsult',
      profile_email: null,
      anonymized_at: null,
      preferences: 0,
    })

    // The record holds counts and ids, not the address.
    const { rows: record } = await getPool().query(
      `SELECT status, from_email, merged_at IS NOT NULL AS merged FROM public.account_merges WHERE into_user_id = $1`,
      [main],
    )
    expect(record).toEqual([{ status: 'merged', from_email: null, merged: true }])

    // The address is free: the survivor's change of sign-in address can take it.
    const { rows: free } = await getPool().query(`SELECT count(*)::int AS n FROM auth.users WHERE lower(email) = $1`, [otherEmail])
    expect(free[0]).toEqual({ n: 0 })

    // The page reloaded after the merge says so; a second merge is refused.
    expect(await preview(token, main)).toEqual({ state: 'merged' })
    expect(await mergeRefusal(token, main)).toEqual({ code: '22023', detail: 'merged' })
    // A merged login takes part in no other merge, and its old address now
    // names no login at all.
    const { rows: closed } = await asService((c) =>
      c.query<{ b: string | null }>(`SELECT public.account_merge_blocker($1, $2) AS b`, [main, other]),
    )
    expect(closed[0]).toEqual({ b: 'account_closed' })
    const third = await insertUser(uniqueEmail('third'))
    expect(await request(third, otherEmail, randomUUID())).toEqual({ status: 'no_account' })
    // The survivor itself may still be merged into another login later.
    expect(await request(third, mainEmail, randomUUID())).toMatchObject({ status: 'created', from_email: mainEmail })
  })

  it('keeps the stronger company role, and a direct membership over a team one', async () => {
    const owner = await insertUser(uniqueEmail('owner'))
    const main = await insertUser(uniqueEmail('main'))
    const otherEmail = uniqueEmail('other')
    const other = await insertUser(otherEmail)

    const upgrade = await insertCompany({ createdBy: owner })
    const incomparable = await insertCompany({ createdBy: owner })
    const keep = await insertCompany({ createdBy: owner })
    const direct = await insertCompany({ createdBy: owner })
    for (const c of [upgrade, incomparable, keep, direct]) await insertCompanyMember({ companyId: c, userId: owner })

    await insertCompanyMember({ companyId: upgrade, userId: main, role: 'member' })
    await insertCompanyMember({ companyId: upgrade, userId: other, role: 'admin' })
    // Viewer and invoicer include neither each other: the survivor's stays.
    await insertCompanyMember({ companyId: incomparable, userId: main, role: 'viewer' })
    await insertCompanyMember({ companyId: incomparable, userId: other, role: 'invoicer' })
    await insertCompanyMember({ companyId: keep, userId: main, role: 'admin' })
    await insertCompanyMember({ companyId: keep, userId: other, role: 'member' })
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'admin', 'team')`,
      [direct, main],
    )
    await insertCompanyMember({ companyId: direct, userId: other, role: 'admin' })

    const token = randomUUID()
    expect(await request(main, otherEmail, token)).toMatchObject({ status: 'created' })
    await merge(token, main)

    expect(await membership(upgrade, main)).toEqual({ role: 'admin', source: 'direct' })
    expect(await membership(incomparable, main)).toEqual({ role: 'viewer', source: 'direct' })
    expect(await membership(keep, main)).toEqual({ role: 'admin', source: 'direct' })
    expect(await membership(direct, main)).toEqual({ role: 'admin', source: 'direct' })
  })

  it('moves a byrå team membership with the clients it reaches', async () => {
    const lead = await insertUser(uniqueEmail('lead'))
    const main = await insertUser(uniqueEmail('main'))
    const otherEmail = uniqueEmail('other')
    const other = await insertUser(otherEmail)

    const { rows: team } = await getPool().query<{ id: string }>(
      `INSERT INTO public.teams (name, created_by, kind) VALUES ('Byrån', $1, 'byra') RETURNING id`,
      [lead],
    )
    const teamId = team[0]!.id
    await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [teamId, lead])
    const clientId = randomUUID()
    await getPool().query(
      `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
      [clientId, lead, teamId],
    )
    await insertCompanyMember({ companyId: clientId, userId: lead })
    // Joining the team gives the client to the member (sync_team_member_to_companies).
    await getPool().query(
      `INSERT INTO public.team_members (team_id, user_id, role, all_companies) VALUES ($1, $2, 'admin', true)`,
      [teamId, other],
    )
    expect(await membership(clientId, other)).toEqual({ role: 'admin', source: 'team' })

    const token = randomUUID()
    await request(main, otherEmail, token)
    expect(await preview(token, main)).toMatchObject({ teams: [{ id: teamId, name: 'Byrån', role: 'admin' }] })
    expect(await merge(token, main)).toMatchObject({ teams: 1 })

    const { rows: tm } = await getPool().query(
      `SELECT user_id, role, all_companies FROM public.team_members WHERE team_id = $1 AND user_id IN ($2, $3)`,
      [teamId, main, other],
    )
    expect(tm).toEqual([{ user_id: main, role: 'admin', all_companies: true }])
    expect(await membership(clientId, main)).toEqual({ role: 'admin', source: 'team' })
    expect(await membership(clientId, other)).toBeNull()
  })

  it.each(['the limited admin', 'the member'])(
    'does not lift the limit of a byrå admin whose other login is a member of every client, merged into %s',
    async (survivor) => {
      const lead = await insertUser(uniqueEmail('lead'))
      const emails = { admin: uniqueEmail('admin'), member: uniqueEmail('member') }
      const admin = await insertUser(emails.admin)
      const member = await insertUser(emails.member)
      const { rows: team } = await getPool().query<{ id: string }>(
        `INSERT INTO public.teams (name, created_by, kind) VALUES ('Byrån', $1, 'byra') RETURNING id`,
        [lead],
      )
      const teamId = team[0]!.id
      await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [teamId, lead])
      const [open, hidden, added, read] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
      for (const id of [open, hidden, added, read]) {
        await getPool().query(
          `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Klient AB', 'aktiebolag', $2, $3)`,
          [id, lead, teamId],
        )
        await insertCompanyMember({ companyId: id, userId: lead })
      }
      await getPool().query(
        `INSERT INTO public.team_members (team_id, user_id, role, all_companies) VALUES ($1, $2, 'admin', false), ($1, $3, 'member', true)`,
        [teamId, admin, member],
      )
      await asService((c) =>
        c.query(
          `SELECT public.set_team_member_companies(id, $3::uuid[]) FROM public.team_members WHERE team_id = $1 AND user_id = $2`,
          [teamId, admin, [open]],
        ),
      )
      // Added on the client itself, not through the team: the merge keeps it.
      await getPool().query(
        `UPDATE public.company_members SET source = 'direct' WHERE company_id = $1 AND user_id = $2`,
        [added, member],
      )
      // The admin only reads this one: the member's team row there is no way to more.
      await insertCompanyMember({ companyId: read, userId: admin, role: 'viewer' })
      expect(await membership(hidden, member)).toEqual({ role: 'member', source: 'team' })
      expect(await membership(read, member)).toEqual({ role: 'member', source: 'team' })

      const [into, fromEmail] = survivor === 'the member' ? [member, emails.admin] : [admin, emails.member]
      const token = randomUUID()
      await request(into, fromEmail, token)
      await merge(token, into)

      const { rows } = await getPool().query(
        `SELECT user_id, role, all_companies FROM public.team_members WHERE team_id = $1 AND user_id IN ($2, $3)`,
        [teamId, admin, member],
      )
      expect(rows).toEqual([{ user_id: into, role: 'admin', all_companies: false }])
      expect(await membership(open, into)).toEqual({ role: 'admin', source: 'team' })
      expect(await membership(hidden, into)).toBeNull()
      expect(await membership(added, into)).toEqual({ role: 'member', source: 'direct' })
      expect(await membership(read, into)).toEqual({ role: 'viewer', source: 'direct' })
    },
  )

  it("the retired login leaves no role on the signup list, and its open invitations are the surviving one's", async () => {
    const main = await insertUser(uniqueEmail('main'))
    const otherEmail = uniqueEmail('other')
    const other = await insertUser(otherEmail)
    const [teamId, brandId] = [randomUUID(), randomUUID()]
    await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrån', $2, 'byra')`, [teamId, main])
    await getPool().query(
      `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'admin')`,
      [teamId, main, other],
    )
    await getPool().query(
      `INSERT INTO public.brands (id, team_id, domain, app_name, brand_color, support_email)
       VALUES ($1, $2, $3, 'Testbrand', '#2563eb', 'support@testbrand.example')`,
      [brandId, teamId, `${randomUUID().slice(0, 8)}.accounted.se`],
    )
    await getPool().query(`INSERT INTO public.brand_signup_allowlist (brand_id, email, team_role) VALUES ($1, $2, 'admin')`, [
      brandId,
      otherEmail,
    ])
    const companyId = await insertCompany({ createdBy: main })
    const invited: Record<string, string> = {}
    for (const status of ['pending', 'accepted']) {
      const { rows: toTeam } = await getPool().query<{ id: string }>(
        `INSERT INTO public.team_invitations (team_id, email, role, token_hash, invited_by, expires_at, status)
         VALUES ($1, $2, 'member', $3, $4, now() + interval '1 day', $5) RETURNING id`,
        [teamId, uniqueEmail('invited'), randomUUID(), other, status],
      )
      const { rows: toCompany } = await getPool().query<{ id: string }>(
        `INSERT INTO public.company_invitations (company_id, email, role, token_hash, invited_by, expires_at, status)
         VALUES ($1, $2, 'viewer', $3, $4, now() + interval '1 day', $5) RETURNING id`,
        [companyId, uniqueEmail('invited'), randomUUID(), other, status],
      )
      for (const row of [toTeam[0]!, toCompany[0]!]) invited[row.id] = status === 'pending' ? main : other
    }

    const token = randomUUID()
    await request(main, otherEmail, token)
    await merge(token, main)

    const { rows: senders } = await getPool().query<{ id: string; invited_by: string }>(
      `SELECT id, invited_by FROM public.team_invitations WHERE id = ANY ($1)
       UNION ALL SELECT id, invited_by FROM public.company_invitations WHERE id = ANY ($1)`,
      [Object.keys(invited)],
    )
    expect(Object.fromEntries(senders.map((r) => [r.id, r.invited_by]))).toEqual(invited)
    const { rows: listed } = await getPool().query(
      `SELECT email, team_role FROM public.brand_signup_allowlist WHERE brand_id = $1`,
      [brandId],
    )
    expect(listed).toEqual([{ email: otherEmail, team_role: null }])
  })

  it('tells nobody about the other login before the link proves the mailbox, then refuses a second factor or BankID', async () => {
    const main = await insertUser(uniqueEmail('main'))
    const totpEmail = uniqueEmail('totp')
    const totp = await insertUser(totpEmail)
    await getPool().query(
      `INSERT INTO auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at)
       VALUES ($1, $2, 'totp', 'verified', now(), now())`,
      [randomUUID(), totp],
    )
    const bankidEmail = uniqueEmail('bankid')
    const bankid = await insertUser(bankidEmail)
    await getPool().query(
      `INSERT INTO public.bankid_identities (user_id, personal_number_hash, personal_number_enc) VALUES ($1, $2, '\\x00')`,
      [bankid, tokenHash(randomUUID())],
    )
    const mainEmail = (await getPool().query<{ email: string }>(`SELECT email FROM auth.users WHERE id = $1`, [main])).rows[0]!.email

    // The request answers the same for a protected login as for any other: the
    // link goes out, and the reason is told only to whoever opens it here.
    expect(await request(main, mainEmail, randomUUID())).toEqual({ status: 'same_account' })
    expect(await request(main, uniqueEmail('nobody'), randomUUID())).toEqual({ status: 'no_account' })
    const { rows: none } = await getPool().query(`SELECT 1 FROM public.account_merges WHERE into_user_id = $1`, [main])
    expect(none).toHaveLength(0)

    const totpToken = randomUUID()
    expect(await request(main, totpEmail, totpToken)).toMatchObject({ status: 'created' })
    expect(await preview(totpToken, main)).toEqual({ state: 'other_has_second_factor' })
    expect(await mergeRefusal(totpToken, main)).toEqual({ code: '22023', detail: 'other_has_second_factor' })

    await getPool().query(`UPDATE public.account_merges SET created_at = now() - interval '2 minutes' WHERE into_user_id = $1`, [main])
    const bankidToken = randomUUID()
    expect(await request(main, bankidEmail, bankidToken)).toMatchObject({ status: 'created' })
    expect(await preview(bankidToken, main)).toEqual({ state: 'other_has_bankid' })
    expect(await mergeRefusal(bankidToken, main)).toEqual({ code: '22023', detail: 'other_has_bankid' })
    // Nothing moved for either.
    const { rows: still } = await getPool().query<{ id: string; email: string | null }>(
      `SELECT id, email FROM auth.users WHERE id IN ($1, $2) ORDER BY email`,
      [bankid, totp],
    )
    expect(still.map((r) => r.email).sort()).toEqual([bankidEmail, totpEmail].sort())
  })

  it('answers the link only for the login that asked, before it expires, and once', async () => {
    const main = await insertUser(uniqueEmail('main'))
    const stranger = await insertUser(uniqueEmail('stranger'))
    const otherEmail = uniqueEmail('other')
    const other = await insertUser(otherEmail)

    const first = randomUUID()
    await request(main, otherEmail, first)
    // A second ask within the minute sends nothing new.
    expect(await request(main, otherEmail, randomUUID())).toEqual({ status: 'too_soon' })

    expect(await preview(first, stranger)).toEqual({ state: 'wrong_account' })
    expect(await mergeRefusal(first, stranger)).toEqual({ code: '42501', detail: 'wrong_account' })
    expect(await preview(randomUUID(), main)).toEqual({ state: 'not_found' })
    expect(await mergeRefusal(randomUUID(), main)).toEqual({ code: 'P0002', detail: 'not_found' })

    // A newer request replaces the open one: the first link is spent.
    await getPool().query(`UPDATE public.account_merges SET created_at = now() - interval '2 minutes' WHERE into_user_id = $1`, [main])
    const second = randomUUID()
    expect(await request(main, otherEmail, second)).toMatchObject({ status: 'created' })
    expect(await preview(first, main)).toEqual({ state: 'used' })

    // Past its time the link does nothing.
    await getPool().query(`UPDATE public.account_merges SET expires_at = now() - interval '1 second' WHERE token_hash = $1`, [tokenHash(second)])
    expect(await mergeRefusal(second, main)).toEqual({ code: '22023', detail: 'expired' })

    // The other login changed its address after the link went out.
    await getPool().query(`UPDATE public.account_merges SET created_at = now() - interval '2 minutes' WHERE into_user_id = $1`, [main])
    const third = randomUUID()
    await request(main, otherEmail, third)
    await getPool().query(`UPDATE auth.users SET email = $2 WHERE id = $1`, [other, uniqueEmail('moved')])
    expect(await preview(third, main)).toEqual({ state: 'used' })
    expect(await mergeRefusal(third, main)).toEqual({ code: '22023', detail: 'used' })
  })

  it('sends at most five links an hour from one login', async () => {
    const main = await insertUser(uniqueEmail('main'))
    for (let i = 0; i < 5; i += 1) {
      const target = uniqueEmail(`other${i}`)
      await insertUser(target)
      expect(await request(main, target, randomUUID())).toMatchObject({ status: 'created' })
      await getPool().query(
        `UPDATE public.account_merges SET created_at = now() - interval '2 minutes' WHERE into_user_id = $1`,
        [main],
      )
    }
    const sixth = uniqueEmail('other5')
    await insertUser(sixth)
    expect(await request(main, sixth, randomUUID())).toEqual({ status: 'too_soon' })
  })

  it('deleting the surviving account erases the login merged into it', async () => {
    const main = await insertUser(uniqueEmail('main'), 'Sam Survivor')
    const otherEmail = uniqueEmail('other')
    const other = await insertUser(otherEmail, 'Sam Survivor')
    const token = randomUUID()
    await request(main, otherEmail, token)
    await merge(token, main)

    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: main, role: 'authenticated' })])
      await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [main])
      await client.query('SET LOCAL ROLE authenticated')
      await client.query(`SELECT public.anonymize_user_account($1)`, [main])
      await client.query('SET LOCAL ROLE postgres')
      const { rows } = await client.query<{ id: string; full_name: string | null; anonymized: boolean }>(
        `SELECT id, full_name, anonymized_at IS NOT NULL AS anonymized FROM public.profiles WHERE id IN ($1, $2) ORDER BY id`,
        [main, other],
      )
      expect(rows.map((r) => ({ full_name: r.full_name, anonymized: r.anonymized }))).toEqual([
        { full_name: null, anonymized: true },
        { full_name: null, anonymized: true },
      ])
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })
})
