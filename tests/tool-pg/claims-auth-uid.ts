/**
 * The Postgres image ships the legacy auth.uid(), which reads only the
 * one-claim setting PostgREST stopped sending; a hosted project's reads the
 * claims object too, and a request that names its user over HTTP needs it.
 * Requests that carry no sub read null as before, so nothing changes for the
 * other suites. Run in a beforeAll by a suite whose requests carry a sub.
 */
import { getPool } from '@/tests/pg/setup'

export async function installClaimsAuthUid(): Promise<void> {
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
}
