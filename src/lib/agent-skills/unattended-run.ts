import type { SupabaseClient } from '@supabase/supabase-js'

/** How long a scheduled run that reached Accounted vouches for a weekly schedule: a week and a day to spare. */
export const RUN_SEEN_DAYS = 8

/**
 * Whether a scheduled bookkeeping run this person started in their AI has
 * reached the company lately. The AI holds the schedule and says nothing
 * about it, so the run itself, recorded when it asks for its task
 * (mcp.workflow_started with `unattended`), is the only sign that one exists.
 * Served by idx_event_log_company_type_sequence. Throws on a failed read.
 */
export async function hasRecentUnattendedRun(supabase: SupabaseClient, companyId: string, userId: string, now: Date): Promise<boolean> {
  const { data, error } = await bookkeepRuns(supabase, companyId, userId, now.getTime() - RUN_SEEN_DAYS * 86_400_000)
    .eq('data->>unattended', 'true')
    .limit(1)
  if (error) throw new Error(`Scheduled runs read failed: ${error.message}`)
  return (data ?? []).length > 0
}

/** The time a hand-off was pressed comes from the person's own clock, which may run ahead of ours. */
const CLOCK_MARGIN_MS = 10 * 60_000

/**
 * Whether the person's AI has begun the bookkeeping since they pressed the
 * hand-off (`askedAt`, ISO): the text was sent, not only copied or typed in.
 * Throws on a failed read.
 */
export async function hasBookkeepRunSince(supabase: SupabaseClient, companyId: string, userId: string, askedAt: string): Promise<boolean> {
  const { data, error } = await bookkeepRuns(supabase, companyId, userId, Date.parse(askedAt) - CLOCK_MARGIN_MS).limit(1)
  if (error) throw new Error(`Bookkeeping runs read failed: ${error.message}`)
  return (data ?? []).length > 0
}

/** This person's bookkeeping runs in the company from `sinceMs` on, scheduled or not. */
function bookkeepRuns(supabase: SupabaseClient, companyId: string, userId: string, sinceMs: number) {
  return supabase
    .from('event_log')
    .select('sequence')
    .eq('company_id', companyId)
    .eq('event_type', 'mcp.workflow_started')
    .eq('user_id', userId)
    .eq('data->>slug', 'task/bookkeep')
    .gte('created_at', new Date(sinceMs).toISOString())
}
