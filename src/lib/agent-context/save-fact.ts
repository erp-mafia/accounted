/**
 * Saving a fact an agent learned about the company (agent_memory): the one
 * save behind gnubok_remember_fact, whether it runs at once or at the
 * approval of a staged remember_fact proposal.
 *
 * A company can ask that such facts wait for a person
 * (company_settings.agent_memory_requires_approval, set by an owner or admin
 * in the app only). The tool then writes the fact inactive, so no agent is
 * given it, and stages a remember_fact pending operation; the approval
 * (commitRememberFact) makes it active and retires the fact it updates. A
 * rejected proposal leaves the row inactive, as a forgotten fact. Writing the
 * row at once keeps the tool's answer whole (fact_id, content, created_at),
 * which every connection's copy of its outputSchema requires.
 */
import { isUuid } from '@/lib/invariants/uuid'
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { RememberFactParamsSchema } from '@/lib/pending-operations/schemas/remember-fact'
import { answerQuestion } from '@/lib/questions/answer'

const log = createLogger('agent-context/save-fact')

export const REMEMBER_KINDS = ['fact', 'preference', 'pattern', 'correction'] as const
export type RememberKind = (typeof REMEMBER_KINDS)[number]

/** How a fact reached gnubok_remember_fact (agent_memory.origin, migration 20261029122000). */
export const REMEMBER_ORIGINS = ['conversation', 'session_sync', 'onboarding_import'] as const
export type RememberOrigin = (typeof REMEMBER_ORIGINS)[number]

// ── agent_memory dedup helpers ───────────────────────────────
// Cheap, embedding-free near-duplicate detection. Lowercase, strip
// punctuation, drop very short / stop-ish words, and compare two memories by
// Jaccard similarity over their word sets. Good enough to catch the agent
// re-remembering the same fact in slightly different words; not a substitute
// for semantic embeddings, but zero-cost.
const MEMORY_DEDUP_STOPWORDS = new Set([
  'och', 'att', 'det', 'som', 'en', 'ett', 'är', 'för', 'med', 'på', 'av',
  'till', 'den', 'de', 'i', 'om', 'har', 'var', 'kan', 'ska', 'samt',
  'the', 'a', 'an', 'is', 'are', 'for', 'with', 'of', 'to', 'and', 'in',
])

/** Similarity at or above which a new fact is the one already known. */
export const MEMORY_DUPLICATE_SIMILARITY = 0.82

export function tokenizeForDedup(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !MEMORY_DEDUP_STOPWORDS.has(t))
  return new Set(tokens)
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const t of a) if (b.has(t)) intersection++
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

export interface SavedFact {
  id: string
  kind: string
  content: string
  created_at: string
  /** The older fact this one retired, when it updated one. */
  replaced_fact_id?: string
}

export interface RememberFactInput {
  content: string
  kind: RememberKind
  relevance_score: number
  origin: RememberOrigin
  /** fact_id of the active fact this one updates; it is retired. */
  replaces: string | null
  source_ref: string | null
  /** The agent client that taught it (api_keys.client), recorded on the row. */
  client: string | null
}

/** Whether facts agents save for this company wait for a person's approval. False until the column exists. */
export async function agentMemoryRequiresApproval(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('agent_memory_requires_approval')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    // The column arrives with migration 20261202105500, which applies after
    // the merge deploys: until then every company saves at once, as before.
    if (isMissingColumnError(error)) return false
    throw new Error(`company_settings read failed: ${error.message}`)
  }
  return (data as { agent_memory_requires_approval?: boolean } | null)?.agent_memory_requires_approval === true
}

/**
 * The active fact this one would update must be an active fact of this
 * company: the agent read its fact_id from the briefing. Its content is
 * returned, so a proposal can show what it replaces.
 */
export async function readReplacedFact(supabase: SupabaseClient, companyId: string, factId: string): Promise<{ id: string; content: string } | null> {
  // The agent's fact_id arrives unvalidated: one that is no uuid names no
  // fact, so the caller answers with the guidance to read the fact_ids from
  // the briefing instead of a database error.
  if (!isUuid(factId)) return null
  const { data, error } = await supabase
    .from('agent_memory')
    .select('id, content')
    .eq('id', factId)
    .eq('company_id', companyId)
    .eq('is_active', true)
    .maybeSingle()
  // A failed read is not "no such fact": the agent would save it again as a new one.
  if (error) throw dbError(error, 'agent_memory read failed')
  if (!data) return null
  return data as { id: string; content: string }
}

/**
 * The active fact this one repeats in other words, if any. A repeat is not
 * written again: its relevance is nudged to the higher score and its
 * updated_at refreshed, so recency-ordered recall still surfaces it. Bounded
 * to the 300 most recent active rows: dedup-on-write keeps the working set
 * small enough that this stays cheap.
 */
export async function touchKnownFact(
  supabase: SupabaseClient,
  companyId: string,
  content: string,
  score: number,
): Promise<SavedFact | null> {
  const { data: existing } = await supabase
    .from('agent_memory')
    .select('id, kind, content, created_at, relevance_score')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .order('created_at', { ascending: false })
    .limit(300)
  const incomingTokens = tokenizeForDedup(content)
  const dupe = (existing ?? []).find(
    (m: { content: string }) => jaccardSimilarity(incomingTokens, tokenizeForDedup(m.content)) >= MEMORY_DUPLICATE_SIMILARITY,
  ) as { id: string; kind: string; content: string; created_at: string; relevance_score: number } | undefined
  if (!dupe) return null
  await supabase
    .from('agent_memory')
    .update({
      relevance_score: Math.max(dupe.relevance_score ?? 0, score),
      updated_at: new Date().toISOString(),
    })
    .eq('id', dupe.id)
  return { id: dupe.id, kind: dupe.kind, content: dupe.content, created_at: dupe.created_at }
}

/**
 * Writes the fact, and retires the one it replaces. The caller has checked
 * that `replaces` is an active fact of the company and that the fact is no
 * repeat (an update is never a repeat: a reworded rent is the point).
 * `awaitingApproval` writes it inactive and retires nothing: the approval of
 * its remember_fact proposal does both (commitRememberFact).
 */
export async function insertAgentFact(
  supabase: SupabaseClient,
  params: { companyId: string; userId: string; fact: RememberFactInput; awaitingApproval?: boolean },
): Promise<SavedFact> {
  const { companyId, userId, fact } = params
  const active = params.awaitingApproval !== true
  // Literal payloads, twice, so the schema guard (tests/schema) can check them.
  let { data, error } = await supabase
    .from('agent_memory')
    .insert({
      company_id: companyId,
      kind: fact.kind,
      content: fact.content,
      source: 'agent_learned',
      source_ref: fact.source_ref,
      relevance_score: fact.relevance_score,
      is_active: active,
      created_by_user_id: userId,
      origin: fact.origin,
      client: fact.client,
    })
    .select('id, kind, content, created_at')
    .single()
  // origin and client arrive with migration 20261029122000, which applies
  // after the merge deploys: until then the fact is saved without them.
  if (isMissingColumnError(error)) {
    ({ data, error } = await supabase
      .from('agent_memory')
      .insert({
        company_id: companyId,
        kind: fact.kind,
        content: fact.content,
        source: 'agent_learned',
        source_ref: fact.source_ref,
        relevance_score: fact.relevance_score,
        is_active: active,
        created_by_user_id: userId,
      })
      .select('id, kind, content, created_at')
      .single())
  }
  if (error || !data) throw new Error(`Failed to remember fact: ${error?.message ?? 'no row returned'}`)
  const saved = data as SavedFact

  if (fact.replaces && active) {
    const { error: retireErr } = await supabase
      .from('agent_memory')
      .update({ is_active: false, superseded_by: saved.id, updated_at: new Date().toISOString() })
      .eq('id', fact.replaces)
      .eq('company_id', companyId)
    if (retireErr) throw new Error(`Saved fact ${saved.id} but could not retire ${fact.replaces}: ${retireErr.message}`)
    return { ...saved, replaced_fact_id: fact.replaces }
  }
  return saved
}

export type RememberFactCommitResult = { data: Record<string, unknown> } | { error: string; status: number }

/**
 * The commit of an approved remember_fact proposal: the fact the tool wrote
 * inactive becomes active, the fact it updates is retired (when it is still
 * active), and the question it answers is marked answered. A fact that is
 * gone, or that a person or another approval already made active, refuses
 * the commit instead of changing anything.
 */
export async function commitRememberFact(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  params: Record<string, unknown>,
): Promise<RememberFactCommitResult> {
  const parsed = RememberFactParamsSchema.safeParse(params)
  if (!parsed.success) return { error: `Invalid remember_fact params: ${parsed.error.message}`, status: 400 }
  const { fact_id: factId, replaces, answers_question_id: questionId, client } = parsed.data

  const { data: activated, error } = await supabase
    .from('agent_memory')
    .update({ is_active: true, updated_at: new Date().toISOString() })
    .eq('id', factId)
    .eq('company_id', companyId)
    .eq('is_active', false)
    .is('superseded_by', null)
    .select('id, kind, content, created_at')
    .maybeSingle()
  if (error) throw new Error(`remember_fact activate failed: ${error.message}`)
  if (!activated) return { error: 'The proposed fact is no longer waiting: it was removed or is active already.', status: 409 }
  const saved = activated as SavedFact

  let replaced: { replaced_fact_id: string } | Record<string, never> = {}
  if (replaces) {
    const { data: retired, error: retireErr } = await supabase
      .from('agent_memory')
      .update({ is_active: false, superseded_by: factId, updated_at: new Date().toISOString() })
      .eq('id', replaces)
      .eq('company_id', companyId)
      .eq('is_active', true)
      .select('id')
    if (retireErr) throw new Error(`Activated fact ${factId} but could not retire ${replaces}: ${retireErr.message}`)
    if ((retired ?? []).length > 0) replaced = { replaced_fact_id: replaces }
  }

  const answered = questionId ? await answerWithFact(supabase, { companyId, userId, questionId, factId, via: client }) : {}
  return { data: { ...saved, fact_id: saved.id, ...replaced, ...answered } }
}

/** Marks the question answered by the saved fact; never fails the save (the fact stands either way). */
async function answerWithFact(
  supabase: SupabaseClient,
  input: { companyId: string; userId: string; questionId: string; factId: string; via: string | null },
): Promise<{ answered_question_id: string } | { question_not_answered: string }> {
  try {
    const answered = await answerQuestion(supabase, {
      companyId: input.companyId,
      questionId: input.questionId,
      factId: input.factId,
      userId: input.userId,
      via: input.via ?? 'mcp',
    })
    return { answered_question_id: answered.question_id }
  } catch (error) {
    log.warn('an approved fact could not mark its question answered', {
      companyId: input.companyId,
      questionId: input.questionId,
      error: error instanceof Error ? error.message : String(error),
    })
    return { question_not_answered: error instanceof Error ? error.message : 'The question could not be marked answered.' }
  }
}
