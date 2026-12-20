/**
 * How one connection's calls went at the byrå's clients over the last day,
 * for its drawer on Åtkomst: how many it made, how many were refused, and
 * how many waited because the key was over its per-minute limit. Counted
 * from the MCP tool call log (event_log mcp.tool_called, keyed by the key
 * id in actorId); calls through the REST API are not in that log.
 *
 * Read on the person's session: RLS keeps the log to the clients they are a
 * member of, and the count is further kept to the byrå team's live clients.
 * Only counts are read, never a row.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'

export interface ConnectionCalls {
  /** Every call in the last 24 hours. */
  calls: number
  /** Refused for any reason but the per-minute limit. */
  failed: number
  /** Over the per-minute limit: nothing ran, and the call could be sent again after a minute. */
  waited: number
}

/** The window of the counts. */
export const CALLS_WINDOW_HOURS = 24

type CountFilter = 'all' | 'failed' | 'waited'

/** Throws when a read fails. */
export async function loadConnectionCalls(
  supabase: SupabaseClient,
  input: { teamId: string; keyId: string },
  now: Date = new Date(),
): Promise<ConnectionCalls> {
  const companies = await fetchAllRows<{ id: string }>(({ from, to }) =>
    supabase.from('companies').select('id').eq('team_id', input.teamId).is('archived_at', null).order('id', { ascending: true }).range(from, to),
  )
  const companyIds = companies.map((c) => c.id)
  if (companyIds.length === 0) return { calls: 0, failed: 0, waited: 0 }
  const since = new Date(now.getTime() - CALLS_WINDOW_HOURS * 60 * 60 * 1000).toISOString()

  const count = async (filter: CountFilter): Promise<number> => {
    const counts = await readInSlices<number>(companyIds, async (slice) => {
      let query = supabase
        .from('event_log')
        .select('sequence', { count: 'exact', head: true })
        .in('company_id', slice)
        .eq('event_type', 'mcp.tool_called')
        .gte('created_at', since)
        .eq('data->>actorId', input.keyId)
      if (filter === 'failed') query = query.eq('data->>isError', 'true').or('data->>errorKind.is.null,data->>errorKind.neq.rate_limited')
      if (filter === 'waited') query = query.eq('data->>errorKind', 'rate_limited')
      const { count: n, error } = await query
      return { data: [n ?? 0], error }
    })
    if (counts.error) throw counts.error
    return counts.data.reduce((sum, n) => sum + n, 0)
  }

  const [calls, failed, waited] = await Promise.all([count('all'), count('failed'), count('waited')])
  return { calls, failed, waited }
}
