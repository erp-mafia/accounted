import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readOnlyResponse } from '@/lib/auth/require-write'
import { roleMayWrite } from '@/lib/auth/role-may-write'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { filterGivenFacts, filterNotReplacedFacts } from '@/lib/agent-context/remembered-facts'
import { creatorOf, resolveCreators, type Creator } from '@/lib/attribution/person-names'
import { answeredQuestionsOfFacts } from '@/lib/questions/fact-questions'
import { answersToBookedPayments } from '@/lib/questions/payment-answers'
import { createServiceClient } from '@/lib/supabase/server'

// GET /api/agent/memory
//
// Lists memory entries for the active company, ordered by pin > relevance >
// recency. Powers /settings/assistant?view=memory (transparency UI per plan §11).
//
// A row that answered a question carries `answered_question`: the question's
// text and the answer as the person gave it ({ question, answer }), read with
// the caller's own client; null on every other row.
//
// A person's answer about a payment that is booked since is no longer given to
// any agent (lib/questions/payment-answers.ts): it is left out, as a hidden
// row is, and comes with include_dismissed, marked `payment_booked`.
//
// Query params:
//   include_dismissed: 'true' includes is_active=false rows (audit view).
//   given:             'true' leaves out every row a later fact replaced, by
//                      the rule the agent briefing reads its facts with
//                      (lib/agent-context/remembered-facts.ts): the list is
//                      then the facts an agent is given, and with
//                      include_dismissed also the rows a person hid. A
//                      replaced row is in neither.
//   kind:              filter by kind.
//   limit:             1..200, default 200 (matches the storage cap).
//
// POST /api/agent/memory
//
// Inserts a memory entry for the company. Used by Phase B's free-text seed
// memory field ("Lägg till om ditt företag (valfritt)") to capture
// foundational facts as `kind=fact`, `source=user_taught` with an elevated
// relevance score so they land in the top-30 prompt block.
//
// Also usable from /settings/assistant?view=memory ("Lägg till minne" affordance) and
// post-Phase 4 explicit "Kom ihåg det här" surfaces.

const KIND = ['fact', 'preference', 'pattern', 'correction'] as const
const SOURCE = ['composer', 'user_taught', 'agent_learned', 'derived'] as const

const MEMORY_COLUMNS =
  'id, kind, content, source, source_ref, relevance_score, is_pinned, is_active, last_accessed_at, created_at, updated_at, created_by_user_id, client'

/**
 * Adds who saved each row as `created_by` ({ name, deleted }, null when the
 * row records no one): the name, never the e-mail; the UI words the rest.
 * profiles RLS is self-only, so the names are read with the service-role
 * client, for exactly the ids on rows this company's read returned.
 */
async function withCreators<T extends { created_by_user_id?: string | null }>(rows: T[]): Promise<Array<T & { created_by: Creator | null }>> {
  const creators = await resolveCreators(createServiceClient(), rows.map((row) => row.created_by_user_id))
  return rows.map((row) => ({ ...row, created_by: creatorOf(creators, row.created_by_user_id) }))
}

const ListQuerySchema = z.object({
  include_dismissed: z.enum(['true', 'false']).optional(),
  given: z.enum(['true', 'false']).optional(),
  kind: z.enum(KIND).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(200),
})

const BodySchema = z.object({
  company_id: z.string().uuid().optional(),
  content: z.string().min(2).max(2000),
  kind: z.enum(KIND).default('fact'),
  source: z.enum(SOURCE).default('user_taught'),
  source_ref: z.string().max(200).optional(),
  // Default 1.0 keeps user-taught entries above composer-derived (0.5) by
  // default; conversation-time captures can land anywhere in [0, 1].
  relevance_score: z.number().min(0).max(1).default(1.0),
})

export const GET = withRouteContext('agent.memory.list', async (request, ctx) => {
  const { supabase, companyId, log } = ctx

  const validated = validateQuery(request, ListQuerySchema, {
    log,
    operation: 'agent.memory.list',
  })
  if (!validated.success) return validated.response
  const { include_dismissed, given, kind, limit } = validated.data

  let query = supabase
    .from('agent_memory')
    .select(MEMORY_COLUMNS)
    .eq('company_id', companyId)

  if (given === 'true') query = include_dismissed === 'true' ? filterNotReplacedFacts(query) : filterGivenFacts(query)
  else if (include_dismissed !== 'true') query = query.eq('is_active', true)
  if (kind) query = query.eq('kind', kind)

  query = query
    .order('is_active', { ascending: false })
    .order('is_pinned', { ascending: false })
    .order('relevance_score', { ascending: false })
    .order('last_accessed_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .limit(limit)

  const { data, error } = await query
  if (error) throw error
  const settled = await answersToBookedPayments(supabase, companyId, data ?? [])
  const rows = (data ?? []).filter((row) => include_dismissed === 'true' || !settled.has(row.id))
  const [named, answered] = await Promise.all([
    withCreators(rows),
    answeredQuestionsOfFacts(
      supabase,
      companyId,
      rows.map((row) => row.id),
    ),
  ])
  return NextResponse.json({ data: named.map((row) => ({ ...row, answered_question: answered.get(row.id) ?? null, payment_booked: settled.has(row.id) })) })
})

export const POST = withRouteContext(
  'agent.memory.create',
  async (request, ctx) => {
    const { supabase, companyId: activeCompanyId, user, log, requestId } = ctx

    const validation = await validateBody(request, BodySchema, {
      log,
      operation: 'agent.memory.create',
    })
    if (!validation.success) return validation.response
    const body = validation.data

    const companyId = body.company_id ?? activeCompanyId

    // requireWrite (wrapper option) checks the *active* company's role; if
    // the caller passes a different company_id in the body, re-check
    // membership + a role that writes for THAT company specifically.
    const { data: bodyMembership } = await supabase
      .from('company_members')
      .select('role')
      .eq('company_id', companyId)
      .eq('user_id', user.id)
      .maybeSingle()
    if (!roleMayWrite(bodyMembership?.role)) return readOnlyResponse(log, requestId)

    const { data, error } = await supabase
      .from('agent_memory')
      .insert({
        company_id: companyId,
        kind: body.kind,
        content: body.content,
        source: body.source,
        source_ref: body.source_ref ?? null,
        relevance_score: body.relevance_score,
        is_active: true,
        created_by_user_id: user.id,
      })
      .select(MEMORY_COLUMNS)
      .single()
    if (error) throw error

    return NextResponse.json({ data: (await withCreators([data]))[0] })
  },
  { requireWrite: true },
)
