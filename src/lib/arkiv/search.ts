import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { PREDICATES, predicateDef, type FactSubjectKind } from '@/lib/arkiv/facts/predicates'
import { isArkivBrainEnabled } from '@/lib/arkiv/flag'
import { withheldInArchive } from '@/lib/auth/readable-agreement'
import { originalsOf } from '@/lib/arkiv/list-records'
import { searchDocumentPages } from '@/lib/documents/read/search'
import { NOT_STRUCTURED_MIME_FILTER } from '@/lib/documents/read/types'

/**
 * Arkiv phase 9c: one search over the record, shared by the page and the
 * agent tool. Documents are found by page text (best page first, with the
 * matching passage) and by file name (any part of it, so a half-typed word
 * or a document nobody has read yet is found too), agreements by title or counterparty, facts by value or
 * by the Swedish name of the predicate. Every hit carries a record_ref and,
 * where it was read from a page, the page: the person opens it, the agent
 * passes it to gnubok_get_record. Retrieval only; how a hit is titled for a
 * person is the route's job. searchArchive below is the answer an agent or an
 * integration gets (gnubok_search_records, GET /documents/search).
 */
export const SEARCH_KINDS = ['document', 'agreement', 'fact'] as const
export type SearchKind = (typeof SEARCH_KINDS)[number]

export interface SearchItem {
  record_ref: string
  kind: SearchKind
  title: string
  snippet: string | null
  document_id: string | null
  page: number | null
}

export interface SearchOptions {
  kinds?: readonly SearchKind[]
  limit?: number
  /** The asking key's: a fact about an employment agreement registered by hand takes payroll:read (lib/auth/readable-agreement.ts). None for a person in the app. */
  keyScopes?: readonly string[] | null
}

export const SEARCH_QUERY_MIN = 2
export const SEARCH_QUERY_MAX = 200
export const SEARCH_LIMIT_DEFAULT = 10
export const SEARCH_LIMIT_MAX = 50

export function isSearchKind(value: unknown): value is SearchKind {
  return typeof value === 'string' && (SEARCH_KINDS as readonly string[]).includes(value)
}

/** The user's words as a LIKE pattern: wildcards in the query are plain spaces. */
export const likePattern = (query: string): string => `%${query.replace(/[%_]/g, ' ')}%`

export async function searchRecords(
  supabase: SupabaseClient,
  companyId: string,
  rawQuery: string,
  opts: SearchOptions = {},
): Promise<SearchItem[]> {
  const query = rawQuery.trim()
  if (query.length < SEARCH_QUERY_MIN) throw new Error(`query must be at least ${SEARCH_QUERY_MIN} characters`)
  const kinds = new Set<SearchKind>(opts.kinds && opts.kinds.length ? opts.kinds : SEARCH_KINDS)
  const limit = Math.min(SEARCH_LIMIT_MAX, Math.max(1, Math.floor(opts.limit ?? SEARCH_LIMIT_DEFAULT)))
  const like = likePattern(query)
  const items: SearchItem[] = []

  if (kinds.has('document')) {
    // Page text is matched on whole words; the file name on any part of it. The same documents the Arkiv table lists.
    const [hits, named] = await Promise.all([
      searchDocumentPages(supabase, companyId, query, limit),
      supabase
        .from('document_attachments')
        .select('id, file_name')
        .eq('company_id', companyId)
        .in('admission_state', ['admitted', 'held'])
        .or(NOT_STRUCTURED_MIME_FILTER)
        .ilike('file_name', like)
        .order('created_at', { ascending: false })
        .limit(limit),
    ])
    if (named.error) throw dbError(named.error)
    for (const hit of hits) {
      items.push({ record_ref: `document:${hit.document_id}`, kind: 'document', title: hit.file_name, snippet: hit.headline, document_id: hit.document_id, page: hit.page_no })
    }
    // A document whose pages matched is already there, with the passage; a name-only match follows, with no page.
    const byPage = new Set(hits.map((hit) => hit.document_id))
    for (const doc of (named.data ?? []) as Array<{ id: string; file_name: string }>) {
      if (byPage.has(doc.id)) continue
      items.push({ record_ref: `document:${doc.id}`, kind: 'document', title: doc.file_name, snippet: null, document_id: doc.id, page: null })
    }
  }

  if (kinds.has('agreement')) {
    const { data, error } = await supabase
      .from('agreements')
      .select('id, title, counterparty_name, kind, ends_on')
      .eq('company_id', companyId)
      // The archive's agreements: read from its documents. Manual ones are
      // listed by gnubok_list_agreements (Avtal och åtaganden).
      .not('source_document_id', 'is', null)
      .or(`title.ilike.${like},counterparty_name.ilike.${like}`)
      .limit(limit)
    if (error) throw dbError(error)
    for (const a of (data ?? []) as Array<{ id: string; title: string; counterparty_name: string | null; kind: string; ends_on: string | null }>) {
      items.push({
        record_ref: `agreement:${a.id}`,
        kind: 'agreement',
        title: a.title,
        snippet: [a.kind, a.counterparty_name, a.ends_on ? `till ${a.ends_on}` : null].filter(Boolean).join(' · '),
        document_id: null,
        page: null,
      })
    }
  }

  if (kinds.has('fact')) {
    // "momsperiod" is the Swedish label of vat_period: a query that names a predicate the way people do finds its facts.
    const labelled = Object.values(PREDICATES)
      .filter((p) => p.label.toLowerCase().includes(query.toLowerCase()))
      .map((p) => p.predicate)
    const factFilter = labelled.length ? `value_text.ilike.${like},predicate.ilike.${like},predicate.in.(${labelled.join(',')})` : `value_text.ilike.${like},predicate.ilike.${like}`
    const { data, error } = await supabase
      .from('company_facts')
      .select('id, predicate, value_text, subject_kind, subject_id, source_document_id')
      .eq('company_id', companyId)
      .is('sys_to', null)
      .neq('rank', 'deprecated')
      .or(factFilter)
      .limit(limit)
    if (error) throw dbError(error)
    const facts = (data ?? []) as Array<{ id: string; predicate: string; value_text: string; subject_kind: FactSubjectKind; subject_id: string; source_document_id: string | null }>
    const aboutAgreements = facts.filter((f) => f.subject_kind === 'agreement').map((f) => f.subject_id)
    const withheld = await withheldInArchive(supabase, companyId, opts.keyScopes, [...new Set(aboutAgreements)])
    for (const f of facts) {
      if (withheld.has(f.subject_id)) continue
      items.push({
        record_ref: `fact:${f.id}`,
        kind: 'fact',
        title: `${predicateDef(f.predicate)?.label ?? f.predicate}: ${f.value_text}`,
        snippet: `${f.subject_kind}:${f.subject_id}`,
        document_id: f.source_document_id,
        page: null,
      })
    }
  }

  return items
}

export interface ArchiveSearchItem extends SearchItem {
  /**
   * On a later copy of a document (the same file or the same text archived
   * again), the earliest one's record_ref (originalsOf): a sum counts each
   * document once.
   */
  duplicate_of: string | null
}

export interface ArchiveSearch {
  items: ArchiveSearchItem[]
  /** Documents not read yet: their page text is not searched, only their file names. */
  unread: number
}

/** Documents not read yet, among the ones search reaches. */
export async function countUnreadDocuments(supabase: SupabaseClient, companyId: string): Promise<number> {
  const { count, error } = await supabase
    .from('document_attachments')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .in('admission_state', ['admitted', 'held'])
    .is('pages_read_at', null)
    .or(NOT_STRUCTURED_MIME_FILTER)
  if (error) throw dbError(error)
  return count ?? 0
}

/**
 * The archive searched for an agent or an integration, one answer for both
 * doors (gnubok_search_records, GET /documents/search; each door words its own
 * hint): searchRecords' hits, a later copy of a document marked with the
 * original it copies, and how many documents are not read yet, so an empty
 * answer from an archive nobody has read yet is not taken for "no such
 * document". Agreements and facts are the brain's interpretations: outside
 * it the documents are the archive, whatever kinds were asked for.
 */
export async function searchArchive(
  supabase: SupabaseClient,
  companyId: string,
  query: string,
  opts: SearchOptions = {},
): Promise<ArchiveSearch> {
  const kinds = isArkivBrainEnabled(companyId) ? (opts.kinds ?? []) : (['document'] as const)
  const items = await searchRecords(supabase, companyId, query, { ...opts, kinds })
  // Each hit counted once (seen 2026-09-25: one invoice archived twice summed twice).
  const hitIds = [...new Set(items.map((i) => i.document_id).filter((id): id is string => !!id))]
  let originals = new Map<string, string>()
  if (hitIds.length) {
    const { data: hitDocs, error: hitError } = await supabase.from('document_attachments').select('id, created_at, sha256_hash').eq('company_id', companyId).in('id', hitIds)
    if (hitError) throw dbError(hitError)
    originals = await originalsOf(supabase, companyId, (hitDocs ?? []) as Array<{ id: string; created_at: string; sha256_hash: string | null }>)
  }
  const marked = items.map((i) => ({ ...i, duplicate_of: i.document_id && originals.has(i.document_id) ? `document:${originals.get(i.document_id)}` : null }))
  return { items: marked, unread: await countUnreadDocuments(supabase, companyId) }
}
