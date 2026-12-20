/**
 * A session client that names its company keeps acting there after the person
 * switched company in another tab, end to end over HTTP: the application's
 * own fetch (withCompanyHeader), a real supabase-js, a real PostgREST and
 * current_active_company_id() of migration 20261220171500. The pg-real test
 * (tests/pg/request-company-pin.pg.test.ts) sets request.headers by hand;
 * this one proves that the header the client sends is the one the database
 * reads.
 */
import { createHmac } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  insertAuthUser,
  insertBalancedLines,
  insertCompany,
  insertCompanyMember,
  insertDraftJournalEntry,
  seedCompany,
  setActiveCompany,
} from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { withCompanyHeader } from '@/lib/supabase/company-pin'
import { TOOL_PG_JWT_SECRET, TOOL_PG_REST_URL } from './client'

// The Postgres image ships the legacy auth.uid(), which reads only the
// one-claim setting PostgREST stopped sending; a hosted project's reads the
// claims object too, and a user's session over HTTP needs it. Service role
// requests carry no sub, so nothing changes for the other suites.
beforeAll(async () => {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL ROLE supabase_auth_admin')
    await client.query(`CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT COALESCE(
        NULLIF(current_setting('request.jwt.claim.sub', true), ''),
        NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
      )::uuid
    $$`)
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
})

/** Realtime is never used here; Node 20 has no WebSocket to resolve (see ./client.ts). */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('tool-pg: realtime is not used by these tests')
  }
}

function signUserJwt(userId: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: userId, role: 'authenticated', exp: 4102444800 })}`
  return `${body}.${createHmac('sha256', TOOL_PG_JWT_SECRET).update(body).digest('base64url')}`
}

/** The person's own session, with the fetch createClient({ actsInCompany }) gives it. */
function sessionClient(userId: string, actsInCompany?: string): SupabaseClient {
  const token = signUserJwt(userId)
  // A bare PostgREST serves at the root, not under /rest/v1 (see ./client.ts).
  const toBarePostgrest: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return fetch(url.replace('/rest/v1/', '/'), init)
  }
  return createClient(TOOL_PG_REST_URL, token, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: UnusedRealtimeTransport as never },
    global: { fetch: actsInCompany ? withCompanyHeader(actsInCompany, toBarePostgrest) : toBarePostgrest },
  })
}

async function switchedMidApproval() {
  const { userId: authorId, companyId, fiscalPeriodId } = await seedCompany()
  const approverId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: approverId, role: 'member' })
  const otherCompanyId = await insertCompany({ createdBy: approverId, name: 'Andra AB' })
  await insertCompanyMember({ companyId: otherCompanyId, userId: approverId, role: 'owner' })
  await setActiveCompany(approverId, otherCompanyId)
  const entryId = await insertDraftJournalEntry({ userId: authorId, companyId, fiscalPeriodId })
  await insertBalancedLines(entryId, 1250)
  return { approverId, companyId, otherCompanyId, entryId }
}

describe('a session client that names its company (x-accounted-company)', () => {
  it('reads and writes there after the switch; the plain client is refused', async () => {
    const { approverId, companyId, otherCompanyId } = await switchedMidApproval()
    const row = (company: string) => ({ user_id: approverId, company_id: company, name: 'Kund AB', customer_type: 'swedish_business' })

    const plain = await sessionClient(approverId).from('customers').insert(row(companyId))
    expect(plain.error?.code).toBe('42501')

    const pinned = sessionClient(approverId, companyId)
    expect((await pinned.from('customers').insert(row(companyId))).error).toBeNull()
    expect((await pinned.from('customers').insert(row(otherCompanyId))).error?.code).toBe('42501')
  })

  it('posts a verifikat after the switch in the name of the person', async () => {
    const { approverId, companyId, entryId } = await switchedMidApproval()
    const { error } = await sessionClient(approverId, companyId).rpc('commit_journal_entry', { p_company_id: companyId, p_entry_id: entryId })
    expect(error).toBeNull()
    const { rows } = await getPool().query(
      `SELECT status, committed_by, committed_auth_uid, committed_auth_role FROM public.journal_entries WHERE id = $1`,
      [entryId],
    )
    expect(rows).toEqual([{ status: 'posted', committed_by: approverId, committed_auth_uid: approverId, committed_auth_role: 'authenticated' }])
  })
})
