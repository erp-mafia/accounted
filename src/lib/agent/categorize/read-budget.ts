import type { SupabaseClient } from '@supabase/supabase-js'
import { stockholmWallTimeToUtc, todayIsoStockholm } from '@/lib/dates/iso'
import { isSelfHosted } from '@/lib/env/public-flags'

/**
 * How many reads the assistant may make ahead of people in a day.
 *
 * Every read is reserved here before the model is asked, one unit in
 * external_call_budget through `reserve_external_call`: the RPC counts and
 * checks in one transaction under the day's row lock, so two runs that
 * overlap, or an old and a new deploy side by side, can never both take the
 * last unit. A unit is spent when it is reserved, also when the read then
 * fails: the count can only be at or above what the model was asked.
 *
 * Reads a person asks for (POST /api/agent/categorize) are not counted or
 * refused here. A self-hosted installation asks its own AI account, so it has
 * no day's ceiling: its volume is what each run may read, as set on the route.
 */

/** The hosted ceiling: reads ahead of people per Swedish day, across every company. */
export const ASSISTANT_READS_PER_DAY = 400

/** One company's share of that day at most, so a long backlog cannot take it. */
export const ASSISTANT_READS_PER_COMPANY_PER_DAY = 40

/**
 * Kept out of reach of rows without a read document, so a receipt that
 * arrives in the evening still finds room.
 */
export const ASSISTANT_READS_KEPT_FOR_DOCUMENTS = 100

/** document: the row's document has been read. bank_line: only the bank's own text. */
export type AssistantReadKind = 'document' | 'bank_line'

const PROVIDER = 'assistant_reads'
const PURPOSE = 'ahead'
const TOTAL = '_total'

/** The share of the Swedish day that has passed at `now`, 0 to 1. */
function dayPassed(now: Date): number {
  const midnight = stockholmWallTimeToUtc(todayIsoStockholm(now), '00:00')
  return Math.min(1, Math.max(0, (now.getTime() - midnight.getTime()) / 86_400_000))
}

/**
 * The day's count a read of this kind may bring the total up to. Rows without
 * a read document share theirs out over the day: without it the whole day
 * went in the first hours after midnight, and a purchase that arrived at
 * noon waited for the next one.
 */
export function assistantReadCap(kind: AssistantReadKind, now: Date): number {
  if (isSelfHosted()) return Infinity
  if (kind === 'document') return ASSISTANT_READS_PER_DAY
  return Math.floor((ASSISTANT_READS_PER_DAY - ASSISTANT_READS_KEPT_FOR_DOCUMENTS) * dayPassed(now))
}

/** The day's count a company may be brought up to. */
export function assistantReadCompanyCap(): number {
  return isSelfHosted() ? Infinity : ASSISTANT_READS_PER_COMPANY_PER_DAY
}

/** What the day had spent when a run looked: for choosing rows, never for granting one. */
export interface AssistantReadBudget {
  used: number
  usedByCompany: ReadonlyMap<string, number>
}

/** Throws when the count cannot be read: a run that does not know the day's spend reads nothing. */
export async function loadAssistantReadBudget(supabase: SupabaseClient, now: Date = new Date()): Promise<AssistantReadBudget> {
  if (isSelfHosted()) return { used: 0, usedByCompany: new Map() }
  const day = todayIsoStockholm(now)
  const [total, companies] = await Promise.all([
    supabase
      .from('external_call_budget')
      .select('calls')
      .eq('provider', PROVIDER)
      .eq('cycle_start', day)
      .eq('purpose', TOTAL)
      .maybeSingle(),
    // At most one row per read of the day, so never more than the ceiling.
    supabase
      .from('external_call_subject_daily')
      .select('subject, calls')
      .eq('provider', PROVIDER)
      .eq('purpose', PURPOSE)
      .eq('day', day),
  ])
  const error = total.error ?? companies.error
  if (error) throw new Error(`assistant read budget failed: ${error.message}`)
  const rows = (companies.data ?? []) as Array<{ subject: string; calls: number }>
  return {
    used: (total.data as { calls: number } | null)?.calls ?? 0,
    usedByCompany: new Map(rows.map((row) => [row.subject, row.calls])),
  }
}

/**
 * Takes one read of the day for the company, or says no. Anything but a
 * definite yes is no read: an answer that cannot be read as one refuses, and
 * a failed call throws.
 */
export async function reserveAssistantRead(
  supabase: SupabaseClient,
  companyId: string,
  kind: AssistantReadKind,
  now: Date = new Date(),
): Promise<boolean> {
  if (isSelfHosted()) return true
  const { data, error } = await supabase.rpc('reserve_external_call', {
    p_provider: PROVIDER,
    p_cycle_start: todayIsoStockholm(now),
    p_purpose: PURPOSE,
    p_purpose_cap: null,
    p_total_cap: assistantReadCap(kind, now),
    p_subject: companyId,
    p_subject_day_cap: ASSISTANT_READS_PER_COMPANY_PER_DAY,
  })
  if (error) throw new Error(`assistant read could not be reserved: ${error.message}`)
  return (data as { ok?: unknown } | null)?.ok === true
}
