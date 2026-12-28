import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { creatorOf, resolveCreators, type Creator } from '@/lib/attribution/person-names'
import { withoutAnswersToBookedPayments, type SavedAnswer } from '@/lib/questions/payment-answers'

/**
 * Every fact agents were told about a company (agent_memory, written by
 * gnubok_remember_fact), for the two places an agent reads them: the MCP
 * briefing and the bundle a curated workflow starts with. The bank rows'
 * proposals read the same facts' words (loadGivenFactTexts below).
 *
 * All of them, newest first, instead of a ranked top few: a company holds a
 * handful (median 4 in seen 2026-10; the largest about 48k characters), so a
 * cap only hid facts. Newest first so a later fact can settle an earlier one.
 * A fact retired by `replaces` (is_active false, superseded_by set) is left
 * out: filterGivenFacts is the rule, and the memory list a person reads
 * beside the agent picture (GET /api/agent/memory?given=true) applies it too.
 * So is a person's answer about a payment that is booked since: the verifikat
 * says it, and it is no fact about the company (lib/questions/payment-answers).
 *
 * The character budget only guards an outlier: when the facts pass it, the
 * newest that fit are kept and `truncated` says so.
 */
export const REMEMBERED_FACTS_CHAR_BUDGET = 60_000

/**
 * The PostgREST filters the rule needs. The constraint names the methods
 * only: checking their full signatures against a PostgrestFilterBuilder makes
 * tsc give up (TS2589), the same reason lib/deadlines/open.ts does this.
 */
interface FactFilterQuery {
  eq(column: string, value: boolean): FactFilterQuery
  is(column: string, value: null): FactFilterQuery
}

type FilterableQuery = { [K in keyof FactFilterQuery]: unknown }

/**
 * Narrows an `agent_memory` query to the rows no later fact has replaced.
 * gnubok_remember_fact with `replaces` points the old row at the new one
 * (superseded_by) and hides it. The pointer stays when the row is shown
 * again, so such a row is replaced whether it is hidden or not, and no agent
 * is given it.
 */
export function filterNotReplacedFacts<Q extends FilterableQuery>(query: Q): Q {
  return (query as unknown as FactFilterQuery).is('superseded_by', null) as unknown as Q
}

/**
 * Narrows an `agent_memory` query to the facts an agent is given: the ones
 * that are not hidden (is_active) and that no later fact has replaced.
 */
export function filterGivenFacts<Q extends FilterableQuery>(query: Q): Q {
  return filterNotReplacedFacts((query as unknown as FactFilterQuery).eq('is_active', true)) as unknown as Q
}

/** Upper bound on rows read, far above any company today. */
const ROW_BOUND = 500

export interface RememberedFact {
  fact_id: string
  kind: string
  content: string
  relevance_score: number | null
  saved_at: string | null
  /** conversation, session_sync or onboarding_import; null on older rows and in-app writes. */
  origin: string | null
  /** MCP client label of the connection that wrote it; null outside MCP. */
  client: string | null
  /** Who saved it (the person, or the person the agent acted for); null when the row records no one. Never an e-mail. */
  created_by: Creator | null
}

export interface RememberedFacts {
  facts: RememberedFact[]
  truncated: boolean
}

interface Row {
  id: string
  kind: string
  content: string
  source_ref?: string | null
  is_pinned?: boolean | null
  relevance_score: number | null
  created_at: string | null
  created_by_user_id?: string | null
  origin?: string | null
  client?: string | null
}

/**
 * Reads the company's active facts. Throws when the read fails. The creators'
 * names are read with the same client (profiles RLS is self-only): both
 * callers, the MCP briefing and the agent bundle, pass the service-role client.
 */
export async function loadRememberedFacts(supabase: SupabaseClient, companyId: string): Promise<RememberedFacts> {
  // Literal selects, twice, so the schema guard (tests/schema) can check them.
  let result: { data: unknown; error: { code?: string; message: string } | null } = await filterGivenFacts(
    supabase
      .from('agent_memory')
      .select('id, kind, content, source_ref, is_pinned, relevance_score, created_at, created_by_user_id, origin, client')
      .eq('company_id', companyId),
  )
    .order('created_at', { ascending: false, nullsFirst: false })
    .limit(ROW_BOUND)
  // origin and client arrive with migration 20261029122000, which applies
  // after the merge deploys: until then the read goes without them.
  if (isMissingColumnError(result.error)) {
    result = await filterGivenFacts(
      supabase
        .from('agent_memory')
        .select('id, kind, content, source_ref, is_pinned, relevance_score, created_at, created_by_user_id')
        .eq('company_id', companyId),
    )
      .order('created_at', { ascending: false, nullsFirst: false })
      .limit(ROW_BOUND)
  }
  if (result.error) throw new Error(`Failed to load agent memory: ${result.error.message}`)

  const kept: Row[] = []
  let used = 0
  let truncated = false
  for (const row of await withoutAnswersToBookedPayments(supabase, companyId, (result.data ?? []) as unknown as Row[])) {
    used += row.content.length
    if (used > REMEMBERED_FACTS_CHAR_BUDGET) {
      truncated = true
      break
    }
    kept.push(row)
  }
  const creators = await resolveCreators(supabase, kept.map((row) => row.created_by_user_id))
  const facts: RememberedFact[] = kept.map((row) => ({
    fact_id: row.id,
    kind: row.kind,
    content: row.content,
    relevance_score: row.relevance_score,
    saved_at: row.created_at,
    origin: row.origin ?? null,
    client: row.client ?? null,
    created_by: creatorOf(creators, row.created_by_user_id),
  }))
  return { facts, truncated }
}

/**
 * The id and text of every fact an agent is given, newest first, for a reader
 * that needs the words only: the bank rows' proposals, which weigh a fact that
 * names an account (lib/transactions/memory-account.ts, through
 * lib/composition/saved-facts.ts). Throws when the read fails.
 */
export async function loadGivenFactTexts(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Array<{ id: string; content: string }>> {
  const { data, error } = await filterGivenFacts(
    supabase.from('agent_memory').select('id, content, source_ref, is_pinned').eq('company_id', companyId),
  )
    .order('created_at', { ascending: false, nullsFirst: false })
    .limit(ROW_BOUND)
  if (error) throw new Error(`Failed to load agent memory: ${error.message}`)
  const facts = ((data ?? []) as Array<SavedAnswer & { content: string | null }>).filter((row) => typeof row.content === 'string')
  return (await withoutAnswersToBookedPayments(supabase, companyId, facts)).map(({ id, content }) => ({ id, content }))
}

/** How many facts an agent is given; null when the read fails, never a made-up zero. */
export async function countGivenFacts(supabase: SupabaseClient, companyId: string): Promise<number | null> {
  const { data, error } = await filterGivenFacts(
    supabase.from('agent_memory').select('id, content, source_ref, is_pinned').eq('company_id', companyId),
  )
    .order('created_at', { ascending: false, nullsFirst: false })
    .limit(ROW_BOUND)
  if (error) return null
  return (await withoutAnswersToBookedPayments(supabase, companyId, (data ?? []) as SavedAnswer[])).length
}

/** When the AI last offered facts from its own memory (origin session_sync), or null. */
export function lastSessionSync(facts: readonly RememberedFact[]): string | null {
  let latest: string | null = null
  for (const fact of facts) {
    if (fact.origin === 'session_sync' && fact.saved_at && (!latest || fact.saved_at > latest)) latest = fact.saved_at
  }
  return latest
}
