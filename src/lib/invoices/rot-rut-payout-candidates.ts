import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { createLogger } from '@/lib/logger'
import {
  OPEN_ROT_RUT_PAYOUT_STATUSES,
  type RotRutPayoutRequestCandidate,
} from './rot-rut-payout-matching'

const log = createLogger('invoices/rot-rut-payout-candidates')

/**
 * Open, unsettled ROT/RUT begäran for a company: the candidate pool for
 * matching Skatteverkets utbetalning against a bank row. Throws when the read
 * fails, for a caller whose answer books something (the skattekonto set-off).
 */
export async function readOpenRotRutPayoutRequests(
  supabase: SupabaseDataClient,
  companyId: string,
): Promise<RotRutPayoutRequestCandidate[]> {
  const { data, error } = await supabase
    .from('rot_rut_payout_requests')
    .select('id, name, deduction_type, status, requested_total, decided_total, settlement_journal_entry_id')
    .eq('company_id', companyId)
    .in('status', [...OPEN_ROT_RUT_PAYOUT_STATUSES])
    .is('settlement_journal_entry_id', null)
  if (error) throw new Error(`rot/rut payout requests could not be read: ${error.message}`)
  return (data ?? []) as RotRutPayoutRequestCandidate[]
}

/**
 * readOpenRotRutPayoutRequests for the callers that only propose a match.
 *
 * Own module so import-time callers (bank ingest, the batch re-suggest route)
 * can be unit-tested with the pool mocked, the same way loadInvoiceMatchPool
 * is. Non-fatal: any error is logged and yields an empty pool, so matching is
 * skipped and the row waits for the user.
 */
export async function loadOpenRotRutPayoutRequests(
  supabase: SupabaseDataClient,
  companyId: string,
): Promise<RotRutPayoutRequestCandidate[]> {
  try {
    return await readOpenRotRutPayoutRequests(supabase, companyId)
  } catch (err) {
    log.warn('open rot/rut payout requests could not be read; no payout is proposed', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}
