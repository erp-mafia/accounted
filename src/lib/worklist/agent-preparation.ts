import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { CLAIMING_TYPES, ROW_SETTLING_TYPES, settledTransactionIds } from '@/lib/pending-operations/claimed-rows'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { RHYTHM_MIN_DAYS, RHYTHM_WINDOW_DAYS, type AgentPreparation } from './hem-step'

const log = createLogger('worklist-agent-preparation')

/** The proposals read to see which days had work: a company past it works often. */
const PROPOSALS_READ = 500
/** The open proposals read for the bank rows they would book. */
const CLAIMS_READ = 500
/** The most rows looked up, ten reads side by side: one proposal can name hundreds. */
const ROWS_COUNTED = 1000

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
 * How many open bank rows a waiting proposal would already take off the list
 * (settledTransactionIds): the rows Hem must not ask the person to book by
 * hand as well. `untriagedOnly`: count as the triage count does
 * (countUnbookedTransactions), for a company whose Hem shows that one. A
 * failed read answers 0, the count Hem had without it, and so do the rows
 * past ROWS_COUNTED: too few prepared leaves Hem as it was, never too quiet.
 */
export async function countPreparedBankRows(
  supabase: SupabaseClient,
  companyId: string,
  { untriagedOnly = false }: { untriagedOnly?: boolean } = {},
): Promise<number> {
  const { data, error } = await supabase
    .from('pending_operations')
    .select('operation_type, params')
    .eq('company_id', companyId)
    .eq('status', 'pending')
    .in('operation_type', [...CLAIMING_TYPES, ...ROW_SETTLING_TYPES])
    .limit(CLAIMS_READ)
  if (error) {
    log.warn('prepared bank rows read failed, counting none', { companyId, error: error.message })
    return 0
  }
  const open = (data ?? []) as { operation_type: string; params: Record<string, unknown> | null }[]
  const ids = [...new Set(open.flatMap((op) => settledTransactionIds(op.operation_type, op.params)))].slice(0, ROWS_COUNTED)
  const counts = await Promise.all(
    chunk(ids, ID_READ_CHUNK).map((slice) => {
      const rows = supabase.from('open_bank_rows').select('id', { count: 'exact', head: true }).eq('company_id', companyId).in('id', slice)
      return untriagedOnly ? rows.is('is_business', null) : rows
    }),
  )
  const failed = counts.find((read) => read.error)
  if (failed?.error) {
    log.warn('prepared bank rows count failed, counting none', { companyId, error: failed.error.message })
    return 0
  }
  return counts.reduce((sum, read) => sum + (read.count ?? 0), 0)
}
