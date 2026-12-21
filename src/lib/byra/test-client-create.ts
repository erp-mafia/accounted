/**
 * Making a byrå's test client (lib/byra/test-client.ts) and seeding its books
 * with the demo's own seed. Apart from the definition so that a page that only
 * shows the test client never loads the seed.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { seedDemoCompany } from '@/lib/sandbox/seed/seed-company'
import { TEST_CLIENT_NAME, type TestClient } from './test-client'

export interface CreateTestClientInput {
  /** Service role: the only caller of create_byra_test_client and remove_byra_test_client. */
  service: SupabaseClient
  /** The maker's own session: the seed writes as the company's owner, under RLS, as the demo's does. */
  session: SupabaseClient
  teamId: string
  userId: string
  log: Logger
}

/**
 * The byrå's test client: the live one, or a new one with its books seeded.
 * A seed that fails takes the half-made company away again (archived) and
 * throws, so the next press starts clean.
 */
export async function createTestClient({ service, session, teamId, userId, log }: CreateTestClientInput): Promise<{ client: TestClient; created: boolean }> {
  const { data, error } = await service.rpc('create_byra_test_client', { p_team_id: teamId, p_actor: userId, p_name: TEST_CLIENT_NAME })
  if (error) throw error
  const made = data as { company_id: string; created: boolean }
  const client = { companyId: made.company_id, name: TEST_CLIENT_NAME }
  if (!made.created) return { client, created: false }

  try {
    await seedDemoCompany({ supabase: session, companyId: client.companyId, userId, companyName: TEST_CLIENT_NAME, log })
  } catch (seedError) {
    log.error('test client seed failed; the half-made company is archived', { error: seedError, teamId, companyId: client.companyId })
    const { error: removeError } = await service.rpc('remove_byra_test_client', { p_team_id: teamId, p_actor: userId, p_company_id: client.companyId })
    if (removeError) log.error('half-made test client could not be archived', { error: removeError, teamId, companyId: client.companyId })
    throw seedError
  }
  log.info('test client created', { teamId, companyId: client.companyId })
  return { client, created: true }
}
