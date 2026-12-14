import type { SupabaseClient } from '@supabase/supabase-js'
import { commitmentsEnabledFor } from '@/lib/env/commitments-switch'
import { ENTITY_TYPES, keepsShareRegister } from '@/lib/company/entity-type'
import { K2_BR_MAPPINGS, K2_RR_MAPPINGS } from '@/lib/bokslut/ixbrl/k2-mapper'
import { refreshOwnershipTrees, type RefreshResult, type TreeCandidate } from './ownership-tree'

/**
 * Fetches public ownership trees before anyone opens the group map, so the
 * map is ready on its first open where it has a group to show. A tree costs
 * a register call, so the cron picks few companies and each only once
 * (group_tree_prefetch_candidates, 20261214173000): in use in the last
 * PREFETCH_ACTIVE_DAYS, with a sign of a group (accounts for koncernföretag
 * in the books, a company among the aktiebok's holders, a group link, a
 * holding name), never fetched and not already in a tree their members see.
 * Every other company keeps the map's own fetch on first open.
 *
 * The calls go under the group_tree budget like the map's own (lib/tic-budget),
 * and the run stops at the first answer that says the budget is spent or the
 * register is down.
 */

/** A company counts as in use when a member signed in, or a verifikat is dated, within this many days. */
export const PREFETCH_ACTIVE_DAYS = 30

/** Companies a run fetches when GROUP_TREE_PREFETCH_PER_RUN is not set. */
export const DEFAULT_PREFETCH_PER_RUN = 25

/** The most a run may fetch: the cron's 300 seconds hold this many calls with room to spare. */
const MAX_PREFETCH_PER_RUN = 100

/** GROUP_TREE_PREFETCH_PER_RUN: how many companies a run fetches; 0 stops the prefetch. */
export function prefetchPerRun(env: Record<string, string | undefined> = process.env): number {
  const raw = env.GROUP_TREE_PREFETCH_PER_RUN
  if (raw === undefined || raw.trim() === '') return DEFAULT_PREFETCH_PER_RUN
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) return DEFAULT_PREFETCH_PER_RUN
  return Math.min(n, MAX_PREFETCH_PER_RUN)
}

/**
 * The account ranges that say a company belongs to a group: every post of
 * the årsredovisning's K2 mapping for koncernföretag (shares in, receivables
 * from and debts to group companies, their results and koncernbidrag), so
 * the BAS ranges have one definition.
 */
export function groupAccountRanges(): Array<{ start: string; end: string }> {
  return [...K2_RR_MAPPINGS, ...K2_BR_MAPPINGS]
    .filter((m) => /Koncern/.test(m.concept))
    .flatMap((m) => m.ranges)
}

/** Companies one database call scores: far inside PostgREST's statement timeout even with a cold cache. */
export const SCAN_BATCH = 250

/** The most batches a run reads, a guard against a cursor that never ends (20,000 companies). */
const MAX_SCAN_BATCHES = 80

const BEFORE_EVERY_ID = '00000000-0000-0000-0000-000000000000'

interface CandidateRow {
  company_id: string
  org_number: string
  provider_company_id: string | number | null
  created_at: string
  signals: number
}

/** Most signs first, then a known register id (one call instead of two), then the newest company. */
function byPriority(a: CandidateRow, b: CandidateRow): number {
  return (
    b.signals - a.signals ||
    Number(b.provider_company_id !== null) - Number(a.provider_company_id !== null) ||
    b.created_at.localeCompare(a.created_at)
  )
}

export type PrefetchResult = RefreshResult & { candidates: number }

export async function prefetchGroupTrees(
  service: SupabaseClient,
  options: { now: Date; perRun: number; refresh?: typeof refreshOwnershipTrees },
): Promise<PrefetchResult> {
  if (options.perRun <= 0) return { candidates: 0, fetched: 0, skipped: 0, stopped: null }
  const ranges = groupAccountRanges()
  const activeSince = new Date(options.now.getTime() - PREFETCH_ACTIVE_DAYS * 24 * 60 * 60 * 1000)
  // The function scores SCAN_BATCH companies a call (20261214173000) and
  // answers every one, a company without signs as 0, so the run pages on
  // with the last id until a short batch says it reached the end.
  const found: CandidateRow[] = []
  let after = BEFORE_EVERY_ID
  for (let batch = 0; batch < MAX_SCAN_BATCHES; batch++) {
    const { data, error } = await service.rpc('group_tree_prefetch_candidates', {
      p_entity_types: ENTITY_TYPES.filter((t) => keepsShareRegister(t)),
      p_range_starts: ranges.map((r) => r.start),
      p_range_ends: ranges.map((r) => r.end),
      p_active_since: activeSince.toISOString(),
      p_after: after,
      p_batch: SCAN_BATCH,
    })
    if (error) throw new Error(`group_tree_prefetch_candidates failed: ${error.message}`)
    const rows = (data ?? []) as CandidateRow[]
    for (const row of rows) if (row.signals > 0 && commitmentsEnabledFor(row.company_id)) found.push(row)
    if (rows.length < SCAN_BATCH) break
    after = rows[rows.length - 1].company_id
  }
  const candidates: TreeCandidate[] = found
    .sort(byPriority)
    .slice(0, options.perRun)
    .map((row) => ({
      company_id: row.company_id,
      org_number: row.org_number,
      provider_company_id: row.provider_company_id === null ? null : String(row.provider_company_id),
    }))
  if (candidates.length === 0) return { candidates: 0, fetched: 0, skipped: 0, stopped: null }
  // One call for the batch: a tree fetched for one candidate covers the
  // candidates after it in the same group.
  const refresh = options.refresh ?? refreshOwnershipTrees
  const result = await refresh(service, candidates, [], { now: options.now, subject: null })
  return { candidates: candidates.length, ...result }
}
