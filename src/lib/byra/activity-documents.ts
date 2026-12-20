/**
 * What the drawers of the byrå's Aktivitet share: whether a company is a live
 * client of the team, and the underlag files shown beside a line.
 *
 * The files' rows are read on the person's session, so RLS decides; only then
 * are they signed, with the service role, as GET /api/documents/:id signs
 * them (the storage policy covers the uploader's folder only), and each
 * signing is logged as document.accessed.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isDocumentKeyOfCompany, signDocumentObject } from '@/lib/core/documents/storage-key'
import { eventBus } from '@/lib/events'

/** How long a signed underlag link lives: as long as the document route's. */
const SIGNED_URL_SECONDS = 3600

export interface ActivityDocument {
  id: string
  fileName: string
  mime: string | null
  /** A signed link, null when the file could not be signed. */
  url: string | null
}

/** Whether the company is a live client of the team that the person reaches (RLS). Throws when the read fails. */
export async function isLiveClient(supabase: SupabaseClient, teamId: string, companyId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('companies')
    .select('id')
    .eq('id', companyId)
    .eq('team_id', teamId)
    .is('archived_at', null)
    .maybeSingle()
  if (error) throw error
  return data !== null
}

/** The company's documents with these ids, in the ids' order, each with a signed link. Throws when the read fails. */
export async function signedDocuments(
  supabase: SupabaseClient,
  service: SupabaseClient,
  input: { companyId: string; userId: string; ids: readonly string[] },
): Promise<ActivityDocument[]> {
  const { companyId, userId } = input
  const ids = [...new Set(input.ids)]
  if (ids.length === 0) return []
  const { data, error } = await supabase
    .from('document_attachments')
    .select('id, file_name, mime_type, storage_path')
    .eq('company_id', companyId)
    .in('id', ids)
  if (error) throw error
  const rows = (data ?? []) as Array<{ id: string; file_name: string; mime_type: string | null; storage_path: string }>
  rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
  return Promise.all(
    rows.map(async (doc): Promise<ActivityDocument> => {
      const shown = { id: doc.id, fileName: doc.file_name, mime: doc.mime_type }
      if (!isDocumentKeyOfCompany(doc.storage_path, companyId)) return { ...shown, url: null }
      const [signed] = await Promise.all([
        signDocumentObject(service, doc.storage_path, companyId, SIGNED_URL_SECONDS),
        eventBus.emit({ type: 'document.accessed', payload: { document: { id: doc.id, file_name: doc.file_name }, userId, companyId } }),
      ])
      return { ...shown, url: signed.error || !signed.data ? null : signed.data.signedUrl }
    }),
  )
}

/** The client's own names for these accounts, by number. Throws when the read fails. */
export async function accountNamesOf(supabase: SupabaseClient, companyId: string, accountNumbers: readonly string[]): Promise<Record<string, string>> {
  const numbers = [...new Set(accountNumbers)]
  if (numbers.length === 0) return {}
  const { data, error } = await supabase.from('chart_of_accounts').select('account_number, account_name').eq('company_id', companyId).in('account_number', numbers)
  if (error) throw error
  return Object.fromEntries(((data ?? []) as Array<{ account_number: string; account_name: string }>).map((a) => [a.account_number, a.account_name]))
}
