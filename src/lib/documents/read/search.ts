import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'

/**
 * Page text search for people and agents alike. The function behind it
 * (search_document_pages, websearch_to_tsquery in Swedish) wants every word;
 * "Almi lån" finds nothing when the pages say "Almi" and "kredit". A query of
 * several words that finds nothing is retried with the words joined by "or",
 * so the reader gets the pages that mention any of them, best first.
 */
export interface PageHit {
  document_id: string
  page_no: number
  file_name: string
  headline: string | null
  rank: number
}

export async function searchDocumentPages(supabase: SupabaseClient, companyId: string, query: string, limit: number): Promise<PageHit[]> {
  return retriedWithOr(query, (words) => run(supabase, companyId, words, limit))
}

/**
 * The documents on no verifikat with a page that matches, read off at most
 * `limit` such pages, the newest first. Its own read: search_document_pages
 * answers at most 100 pages, booked documents included, so a word that many
 * booked documents carry would hide the one that is still on no verifikat.
 */
export async function searchUnlinkedDocumentIds(supabase: SupabaseClient, companyId: string, query: string, limit: number): Promise<string[]> {
  const pages = await retriedWithOr(query, async (words) => {
    const { data, error } = await supabase
      .from('document_pages')
      .select('document_id, document_attachments!inner(journal_entry_id)')
      .eq('company_id', companyId)
      .is('document_attachments.journal_entry_id', null)
      .textSearch('tsv', words, { type: 'websearch', config: 'swedish' })
      .order('created_at', { ascending: false })
      .limit(limit)
    if (error) throw dbError(error, 'page search failed')
    return (data ?? []) as Array<{ document_id: string }>
  })
  return [...new Set(pages.map((page) => page.document_id))]
}

async function retriedWithOr<Hit>(query: string, search: (query: string) => Promise<Hit[]>): Promise<Hit[]> {
  const hits = await search(query)
  if (hits.length > 0) return hits
  const words = query.split(/\s+/).filter((w) => w.length >= 2 && !/^(or|and|och|eller)$/i.test(w))
  if (words.length < 2) return hits
  return search(words.join(' or '))
}

async function run(supabase: SupabaseClient, companyId: string, query: string, limit: number): Promise<PageHit[]> {
  const { data, error } = await supabase.rpc('search_document_pages', { p_company_id: companyId, p_query: query, p_limit: limit })
  if (error) throw new Error(`page search failed: ${error.message}`)
  return (data ?? []) as PageHit[]
}
