/**
 * How long a person's work took the last time, by client and activity: what
 * the task list asks beside when a task is ticked. Their own hours, on their
 * own session.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { isTimeRegisterMissing } from './load'
import { lineKey } from './week'
import { timeEntriesOf, type TimeEntryRow } from './write'

/** A yearly task was last done a year ago, and some weeks. */
const LOOK_BACK_DAYS = 400
const ROWS = 1000

/** Hours by lineKey(); null for a person who does not register client hours, who is not asked. */
export async function loadLastHours(supabase: SupabaseClient, teamId: string, userId: string): Promise<Record<string, number> | null> {
  const { data, error } = await timeEntriesOf(supabase, teamId)
    .eq('user_id', userId)
    .eq('kind', 'client')
    .gte('worked_on', addDaysIso(todayIsoStockholm(), -LOOK_BACK_DAYS))
    .order('worked_on', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(ROWS)
  if (error) {
    if (isTimeRegisterMissing(error)) return null
    throw error
  }
  const rows = (data ?? []) as TimeEntryRow[]
  if (rows.length === 0) return null
  const last: Record<string, number> = {}
  for (const row of rows) last[lineKey(row)] ??= row.hours
  return last
}
