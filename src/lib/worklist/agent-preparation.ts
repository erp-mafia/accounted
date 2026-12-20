import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { CLAIMING_TYPES, claimedTransactionIds } from '@/lib/pending-operations/claimed-rows'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { RHYTHM_MIN_DAYS, RHYTHM_WINDOW_DAYS, type AgentPreparation } from './hem-step'

const log = createLogger('worklist-agent-preparation')

/** The proposals read to see which days had work: a company past it works often. */
const PROPOSALS_READ = 500
/** The open proposals read for the bank rows they would book. */
const CLAIMS_READ = 500

/**
 * When the company's agents last prepared proposals, and whether they do it
 * regularly. Read off the proposals themselves, so an agent that only looked
 * something up does not count. A failed read answers "regular": Hem then asks
 * for nothing rather than asking somebody whose AI works every day.
 */
export async function readAgentPreparation(supabase: SupabaseClient, companyId: string, now: Date): Promise<AgentPreparation> {
  const from = new Date(now.getTime() - RHYTHM_WINDOW_DAYS * 86_400_000).toISOString()
  const { data, error } = await supabase
    .from('pending_operations')
    .select('created_at')
    .eq('company_id', companyId)
    .in('actor_type', ['mcp_oauth', 'api_key'])
    .gte('created_at', from)
    .order('created_at', { ascending: false })
    .limit(PROPOSALS_READ)
  if (error) {
    log.warn('agent preparation read failed, asking for nothing', { companyId, error: error.message })
    return { lastPreparedAt: now.toISOString(), regular: true }
  }
  const rows = (data ?? []) as { created_at: string }[]
  const days = new Set(rows.map((row) => todayIsoStockholm(new Date(row.created_at))))
  return {
    lastPreparedAt: rows[0]?.created_at ?? null,
    regular: rows.length >= PROPOSALS_READ || days.size >= RHYTHM_MIN_DAYS,
  }
}

/**
 * How many open bank rows a waiting proposal would already book
 * (claimedTransactionIds, the claim the staging doors hold): the rows Hem
 * must not ask the person to book by hand as well. A failed read answers 0,
 * the count Hem had without it.
 */
export async function countPreparedBankRows(supabase: SupabaseClient, companyId: string): Promise<number> {
  const { data, error } = await supabase
    .from('pending_operations')
    .select('operation_type, params')
    .eq('company_id', companyId)
    .eq('status', 'pending')
    .in('operation_type', CLAIMING_TYPES)
    .limit(CLAIMS_READ)
  if (error) {
    log.warn('prepared bank rows read failed, counting none', { companyId, error: error.message })
    return 0
  }
  const claims = (data ?? []) as { operation_type: string; params: Record<string, unknown> | null }[]
  const ids = [...new Set(claims.flatMap((op) => claimedTransactionIds(op.operation_type, op.params)))]
  let prepared = 0
  for (let i = 0; i < ids.length; i += ID_READ_CHUNK) {
    const { count, error: rowError } = await supabase
      .from('open_bank_rows')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', companyId)
      .in('id', ids.slice(i, i + ID_READ_CHUNK))
    if (rowError) {
      log.warn('prepared bank rows count failed, counting none', { companyId, error: rowError.message })
      return 0
    }
    prepared += count ?? 0
  }
  return prepared
}
