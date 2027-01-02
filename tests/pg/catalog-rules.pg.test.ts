import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { getPool } from '@/tests/pg/setup'

/**
 * Rules the whole database keeps, asked of every table there is instead of the
 * one a fix was about. Each was broken once by a table whose author had no
 * reason to know the rule, and each says in its message what to write instead.
 *
 * A list below holds what is allowed to differ, with the reason, and fails in
 * both directions: something new that is not on it, and an entry that no
 * longer differs.
 */

/** What is left over on each side: `extra` breaks the rule unlisted, `gone` is listed for nothing. */
function against(found: string[], listed: string[]): { extra: string[]; gone: string[] } {
  return { extra: found.filter((one) => !listed.includes(one)), gone: listed.filter((one) => !found.includes(one)) }
}

async function names(sql: string): Promise<string[]> {
  const { rows } = await getPool().query<{ name: string }>(sql)
  return rows.map((row) => row.name)
}

/** The row policies of a table that let an end-user role do `commands`. */
const policyFor = (commands: string) => `EXISTS (
  SELECT 1 FROM pg_policies p
   WHERE p.schemaname = 'public' AND p.tablename = c.relname
     AND p.cmd IN (${commands}) AND p.roles && ARRAY['anon', 'authenticated', 'public']::name[])`

describe('a reference between two rows that both belong to a company', () => {
  // Both rows hold a company_id, and only the key can hold them to the same
  // one: the row policies see each row by itself, and the service role sees
  // no policy at all.
  const listed: string[] = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'keys-without-company.json'), 'utf8'))

  it('compares the company as well as the id', async () => {
    const holdsCompany = (oid: string) =>
      `EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = ${oid} AND x.attname = 'company_id' AND NOT x.attisdropped)`
    const found = await names(`
      SELECT a.relname || '.' || con.conname AS name
        FROM pg_constraint con
        JOIN pg_class a ON a.oid = con.conrelid AND a.relnamespace = 'public'::regnamespace
        JOIN pg_class b ON b.oid = con.confrelid AND b.relnamespace = 'public'::regnamespace
       WHERE con.contype = 'f'
         AND ${holdsCompany('a.oid')} AND ${holdsCompany('b.oid')}
         AND NOT EXISTS (
           SELECT 1 FROM unnest(con.conkey) AS k
             JOIN pg_attribute x ON x.attrelid = a.oid AND x.attnum = k
            WHERE x.attname = 'company_id')
       ORDER BY 1`)
    const { extra, gone } = against(found, listed)
    expect(
      extra,
      'these keys compare the id alone, so a row can name a record of another company: FOREIGN KEY (company_id, x_id) REFERENCES the_table (company_id, id)',
    ).toEqual([])
    expect(gone, 'these keys compare the company now, or are gone: take them off tests/pg/keys-without-company.json').toEqual([])
  })
})

describe('a stored hash that lets its holder in', () => {
  // The hash of a key, token or password the app hands out and checks itself.
  const isCredentialHash = `a.attname ~ '(^|_)(token|secret|key|password|passphrase|pin|code)_hash$'`

  it('is not a column a session reads', async () => {
    const ONE_TIME_LINK = 'the hash of a random link that stops working once it is used or runs out; its table is read whole by the people who sent it'
    const listed: Record<string, string> = {
      'bank_connect_invites.token_hash': ONE_TIME_LINK,
      'company_invitations.token_hash': ONE_TIME_LINK,
      'employee_logins.token_hash': ONE_TIME_LINK,
      'salary_payslip_links.token_hash': ONE_TIME_LINK,
      'team_invitations.token_hash': ONE_TIME_LINK,
    }
    const found = await names(`
      SELECT c.relname || '.' || a.attname AS name
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
         AND a.attnum > 0 AND NOT a.attisdropped AND ${isCredentialHash}
         AND (has_column_privilege('anon', c.oid, a.attnum, 'SELECT') OR has_column_privilege('authenticated', c.oid, a.attnum, 'SELECT'))
         AND ${policyFor(`'SELECT', 'ALL'`)}
       ORDER BY 1`)
    const { extra, gone } = against(found, Object.keys(listed))
    expect(
      extra,
      'a row policy decides whose rows a person sees, not which columns: revoke SELECT on the table from anon and authenticated, and grant it back column by column without the hash',
    ).toEqual([])
    expect(gone, 'no session reads these any longer: take them off the list').toEqual([])
  })

  it('is written by the server, where the rules for handing one out live', async () => {
    const OWN_POLICY = 'handed out from the member session: its own insert policy says who may send one'
    const listed: Record<string, string> = {
      bank_connect_invites: OWN_POLICY,
      client_connect_links: OWN_POLICY,
      company_invitations: OWN_POLICY,
      salary_payslip_links: OWN_POLICY,
      team_invitations: OWN_POLICY,
    }
    const found = await names(`
      SELECT DISTINCT c.relname AS name
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
         AND a.attnum > 0 AND NOT a.attisdropped AND ${isCredentialHash}
         AND (has_any_column_privilege('anon', c.oid, 'INSERT') OR has_any_column_privilege('authenticated', c.oid, 'INSERT'))
         AND ${policyFor(`'INSERT', 'ALL'`)}
       ORDER BY 1`)
    const { extra, gone } = against(found, Object.keys(listed))
    expect(
      extra,
      'whoever may insert a row here makes a working key past every rule the app has for new ones: revoke INSERT from anon and authenticated, drop the insert policy, and write the row on the service role',
    ).toEqual([])
    expect(gone, 'no session inserts these any longer: take them off the list').toEqual([])
  })
})

describe('file storage', () => {
  it('is open to the internet only where that is the point', async () => {
    const listed: Record<string, string> = { logos: 'a company logo is shown on invoices, in mails and on the pages customers open' }
    const found = await names(`SELECT id AS name FROM storage.buckets WHERE public ORDER BY 1`)
    const { extra, gone } = against(found, Object.keys(listed))
    expect(extra, 'anyone with the address reads every file in these buckets: make them private and hand files out through a route').toEqual([])
    expect(gone, 'these buckets are private now: take them off the list').toEqual([])
  })

  it('takes no file that can carry a script into a public bucket, and lets no session write there', async () => {
    const { rows } = await getPool().query<{ id: string; types: string[] | null }>(
      `SELECT id, allowed_mime_types AS types FROM storage.buckets WHERE public ORDER BY 1`,
    )
    for (const { id, types } of rows) {
      expect(types, `the public bucket ${id} takes any file type: name the ones it is for`).not.toBeNull()
      expect(types!.filter((type) => /svg|html|xml|javascript|\*/.test(type)), `the public bucket ${id} takes files a browser runs scripts from`).toEqual([])
    }
    const writable = await names(`
      SELECT DISTINCT b.id AS name
        FROM storage.buckets b
        JOIN pg_policies p ON p.schemaname = 'storage' AND p.tablename = 'objects' AND p.cmd <> 'SELECT'
         AND p.roles && ARRAY['anon', 'authenticated', 'public']::name[]
         AND coalesce(p.qual, '') || coalesce(p.with_check, '') LIKE '%' || quote_literal(b.id) || '%'
       WHERE b.public ORDER BY 1`)
    expect(writable, 'a session writes straight into these public buckets, past the checks of the upload route').toEqual([])
  })

  it('has no write policy for a bucket no code uses', async () => {
    const written = await names(`
      SELECT DISTINCT m[1] AS name
        FROM pg_policies p, regexp_matches(coalesce(p.qual, '') || ' ' || coalesce(p.with_check, ''), 'bucket_id = ''([a-z0-9_-]+)''', 'g') AS m
       WHERE p.schemaname = 'storage' AND p.tablename = 'objects' AND p.cmd <> 'SELECT'
       ORDER BY 1`)
    expect(against(written, ['documents', 'sie-files']), 'a session may write to a bucket that is not one of the app\'s own: drop the policy, or add the bucket here with the code that uses it').toEqual({ extra: [], gone: [] })
  })
})
