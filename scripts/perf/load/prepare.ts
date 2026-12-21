/**
 * Readies the local stack for the API load test (README.md in this folder):
 * two users who can sign in, a read-only API key for each, and the open work
 * the hot endpoints count and list. Run once, after `npm run local:up -- --sim`
 * and the report benchmark's seed (scripts/perf/bench/seed.sql) on the same
 * database:
 *
 *   npx tsx scripts/perf/load/prepare.ts
 *
 * The users:
 *   A  bench@bench.invalid, owner of Prestanda AB (150 000 verifikat, the
 *      largest companies' shape): one company, so MCP answers it in
 *      single-company mode.
 *   B  the local:up seed user, member of Lokalt Testbolag AB and of the
 *      simulated company (three years of books built through the MCP tools):
 *      two companies, so MCP answers in multi-company mode.
 *
 * Each key has every read scope and nothing else, so nothing the load test
 * sends through MCP or v1 can write business data. The
 * keys' per-minute limit is lifted: the load test measures the endpoints, not
 * the limiter. Writes here go to the local database only (readLocalStack
 * refuses any other).
 */
import { createHash, randomBytes } from 'node:crypto'
import { Client } from 'pg'
import { createClient } from '@supabase/supabase-js'
import { ALL_SCOPES } from '../../../src/lib/auth/scope-catalog'
import { readLocalStack, SECRETS_FILE, writeJson } from './stack'

export const USER_A = {
  id: 'a0000000-0000-4000-8000-000000000001',
  email: 'bench@bench.invalid',
  companyId: 'c0000000-0000-4000-8000-000000000001',
}

/** Every scope that only reads. */
const READ_SCOPES = ALL_SCOPES.filter((s) => s.endsWith(':read'))

export interface LoadSecrets {
  a: { userId: string; email: string; password: string; companyId: string; apiKey: string }
  b: { userId: string; email: string; password: string; companyId: string; otherCompanyId: string; apiKey: string }
}

function newApiKey(): { key: string; hash: string; prefix: string } {
  const key = `gnubok_sk_${randomBytes(32).toString('base64url')}`
  return { key, hash: createHash('sha256').update(key).digest('hex'), prefix: key.slice(0, 18) }
}

async function main(): Promise<void> {
  const stack = readLocalStack()
  const db = new Client({ connectionString: stack.databaseUrl })
  await db.connect()
  const admin = createClient(stack.supabaseUrl, stack.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  const seeded = await db.query('SELECT 1 FROM companies WHERE id = $1', [USER_A.companyId])
  if (seeded.rowCount === 0) throw new Error('Prestanda AB is missing: run scripts/perf/bench/seed.sql on this database first')

  // User A was written straight into auth.users by the seed. GoTrue reads its
  // token columns as strings, so NULLs there fail every sign-in; then the
  // password goes through GoTrue itself.
  await db.query(
    `UPDATE auth.users SET confirmation_token = '', recovery_token = '', email_change_token_new = '',
       email_change = '', email_change_token_current = '', phone_change = '', phone_change_token = '',
       reauthentication_token = '', raw_app_meta_data = '{"provider":"email","providers":["email"]}',
       raw_user_meta_data = '{}', email_confirmed_at = coalesce(email_confirmed_at, now()),
       created_at = coalesce(created_at, now()), updated_at = now()
     WHERE id = $1`,
    [USER_A.id],
  )
  await db.query(
    `INSERT INTO auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
     VALUES ($1::text, $2::uuid, jsonb_build_object('sub', $1::text, 'email', $3::text), 'email', now(), now())
     ON CONFLICT DO NOTHING`,
    [USER_A.id, USER_A.id, USER_A.email],
  )
  const passwordA = randomBytes(18).toString('base64url')
  const { error: pwError } = await admin.auth.admin.updateUserById(USER_A.id, { password: passwordA, email_confirm: true })
  if (pwError) throw new Error(`setting user A's password failed: ${pwError.message}`)

  const userB = await db.query<{ id: string }>('SELECT id FROM auth.users WHERE email = $1', [stack.seedEmail])
  if (userB.rowCount !== 1) throw new Error(`the local:up seed user ${stack.seedEmail} is missing`)
  const userBId = userB.rows[0].id
  const otherB = await db.query<{ company_id: string }>(
    'SELECT company_id FROM company_members WHERE user_id = $1 AND company_id <> $2 ORDER BY company_id LIMIT 1',
    [userBId, stack.simCompanyId],
  )
  if (otherB.rowCount !== 1) throw new Error('user B should be a member of two companies (local:up -- --sim)')

  // Both users start on the company the load test reads.
  for (const [userId, companyId] of [
    [USER_A.id, USER_A.companyId],
    [userBId, stack.simCompanyId],
  ]) {
    await db.query(
      `INSERT INTO user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = EXCLUDED.active_company_id`,
      [userId, companyId],
    )
  }

  // Read-only keys, minted the way the settings route mints one.
  const keys: Record<'a' | 'b', string> = { a: '', b: '' }
  for (const [slot, userId, companyId] of [
    ['a', USER_A.id, USER_A.companyId],
    ['b', userBId, stack.simCompanyId],
  ] as const) {
    await db.query("UPDATE api_keys SET revoked_at = now() WHERE user_id = $1 AND name = 'load-test' AND revoked_at IS NULL", [userId])
    const { key, hash, prefix } = newApiKey()
    const { data: keyId, error } = await admin.rpc('create_api_key_with_allowlist', {
      p_user_id: userId,
      p_company_id: companyId,
      p_key_hash: hash,
      p_key_prefix: prefix,
      p_name: 'load-test',
      p_scopes: READ_SCOPES,
      p_mode: 'live',
      p_client: null,
      p_refresh_token_hash: null,
      p_sod_acknowledged_at: null,
      p_sod_acknowledged_by: null,
      p_unattended_commit_limit: null,
      p_company_ids: null,
      p_read_only_company_ids: null,
    })
    if (error || typeof keyId !== 'string') throw new Error(`creating the ${slot} key failed: ${error?.message}`)
    await db.query('UPDATE api_keys SET rate_limit_rpm = 1000000 WHERE id = $1', [keyId])
    keys[slot] = key
  }

  // Open work for the counts and lists: inbox items on documents no verifikat
  // holds yet (the benchmark seed has none; the simulated company has its own
  // staged operations already). Deterministic, and only added once.
  for (const [companyId, userId, n] of [
    [USER_A.companyId, USER_A.id, 160],
    [stack.simCompanyId, userBId, 40],
  ] as const) {
    const existing = await db.query("SELECT count(*)::int AS n FROM document_attachments WHERE company_id = $1 AND file_name LIKE 'load-%'", [companyId])
    if (existing.rows[0].n > 0) continue
    await db.query(
      `WITH docs AS (
         INSERT INTO document_attachments (id, company_id, user_id, storage_path, file_name, file_size_bytes, mime_type,
                                           sha256_hash, upload_source, created_at)
         SELECT md5($1::text || ':load-doc:' || g)::uuid, $1::uuid, $2::uuid,
                $1::text || '/load/' || g || '.pdf', 'load-' || g || '.pdf', 40000 + g * 13, 'application/pdf',
                encode(sha256(($1::text || ':load-doc:' || g)::bytea), 'hex'), 'file_upload',
                timestamptz '2026-10-01 08:00+02' + g * interval '3 hours'
         FROM generate_series(1, $3::int) g
         RETURNING id, created_at)
       INSERT INTO invoice_inbox_items (id, company_id, user_id, status, source, document_id, created_at, updated_at)
       SELECT md5(d.id::text || ':inbox')::uuid, $1::uuid, $2::uuid, 'received', 'upload', d.id, d.created_at, d.created_at
       FROM docs d`,
      [companyId, userId, n],
    )
  }

  await db.query('ANALYZE invoice_inbox_items, document_attachments, api_keys, user_preferences')
  await db.end()

  const secrets: LoadSecrets = {
    a: { userId: USER_A.id, email: USER_A.email, password: passwordA, companyId: USER_A.companyId, apiKey: keys.a },
    b: {
      userId: userBId,
      email: stack.seedEmail,
      password: stack.seedPassword,
      companyId: stack.simCompanyId,
      otherCompanyId: otherB.rows[0].company_id,
      apiKey: keys.b,
    },
  }
  writeJson(SECRETS_FILE, secrets)
  console.log(`prepared: users A (${USER_A.email}) and B (${stack.seedEmail}), read-only keys, open inbox items; secrets in ${SECRETS_FILE}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
