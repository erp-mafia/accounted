/**
 * The partner connection that wrote a draft verifikat, by the name the
 * records give it, or null when a person, an agent or a key of the company's
 * own did.
 *
 * journal_entries names who committed a verifikat, never who drafted it. The
 * audit log's INSERT row does (write_audit_log reads the request's actor,
 * lib/supabase/actor-header.ts), so the answer is the same at every door that
 * posts the draft: the partner's own commit and the person who opens the
 * draft in the app.
 *
 * Read with the service role: the partner table is readable by nothing else.
 * The company id always narrows the audit row.
 */
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { isPartnerClientName } from '@/lib/auth/oauth-partner-clients'

export async function partnerBehindDraft(companyId: string, journalEntryId: string): Promise<string | null> {
  const service = createServiceClientNoCookies()
  const { data, error } = await service
    .from('audit_log')
    .select('actor_type, actor_label')
    .eq('table_name', 'journal_entries')
    .eq('record_id', journalEntryId)
    .eq('company_id', companyId)
    .eq('action', 'INSERT')
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`draft author: ${error.message}`)
  const author = data as { actor_type: string | null; actor_label: string | null } | null
  // Every OAuth connection acts as mcp_oauth (credentialActor); the partner table says which are partners.
  if (author?.actor_type !== 'mcp_oauth' || !author.actor_label) return null
  return (await isPartnerClientName(service, author.actor_label)) ? author.actor_label : null
}
