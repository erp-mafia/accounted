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
  const { data, error } = await supabase
    .from('event_log')
    .select('sequence')
    .eq('company_id', companyId)
    .eq('event_type', 'mcp.workflow_started')
    .eq('user_id', userId)
    .eq('data->>slug', 'task/bookkeep')
    .eq('data->>unattended', 'true')
    .gte('created_at', new Date(now.getTime() - RUN_SEEN_DAYS * 86_400_000).toISOString())
    .limit(1)
  if (error) throw new Error(`Scheduled runs read failed: ${error.message}`)
  return (data ?? []).length > 0
}
