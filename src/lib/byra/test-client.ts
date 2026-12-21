/**
 * A byrå's test client: a client company whose books are made up, that the
 * byrå's people and keys reach like any other client, and from which nothing
 * leaves. It is a sandbox (company_settings.is_sandbox): every gate that keeps
 * the anonymous demo from sending, filing, paying or calling a paid service
 * holds for it, whatever door asks, and its books come from the demo's own
 * seed (lib/sandbox/seed).
 *
 * One definition, also held in SQL (create_byra_test_client, migration
 * 20261221223000): a live company on the byrå team whose settings say
 * is_sandbox. One per byrå. Its maker owns it; the team sync gives the rest of
 * the byrå its access, as for every client the byrå makes.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { ofLiveCompanies } from '@/lib/company/live-company'

/** What the test client is called: the name says what it is wherever it is listed. */
export const TEST_CLIENT_NAME = 'Testklient Demo Konsult'

export interface TestClient {
  companyId: string
  name: string
}

/** The byrå's live test client, or null. SERVICE client: the caller has checked the team. Throws on a failed read. */
export async function loadTestClient(service: SupabaseClient, teamId: string): Promise<TestClient | null> {
  const { data, error } = await ofLiveCompanies(
    service
      .from('company_settings')
      .select('company_id, company_name, companies!inner(team_id, archived_at)')
      .eq('is_sandbox', true)
      .eq('companies.team_id', teamId),
  )
    .order('created_at', { ascending: true })
    .limit(1)
  if (error) throw new Error(`test client read failed: ${error.message}`)
  const row = (data ?? [])[0] as { company_id: string; company_name: string | null } | undefined
  return row ? { companyId: row.company_id, name: row.company_name ?? TEST_CLIENT_NAME } : null
}

/** Archives the byrå's test client. False when the company is not the team's test client. */
export async function removeTestClient(service: SupabaseClient, teamId: string, userId: string, companyId: string): Promise<boolean> {
  const { data, error } = await service.rpc('remove_byra_test_client', { p_team_id: teamId, p_actor: userId, p_company_id: companyId })
  if (error) throw error
  return data === true
}
