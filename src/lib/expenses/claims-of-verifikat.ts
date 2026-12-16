/**
 * The utlägg a verifikat registered that the company still owes: what a
 * supplier invoice somebody paid with their own money reads beside "Betald
 * privat" (lib/supplier-invoices/payment-facts.ts).
 *
 * Owed as every payout list asks it (lib/salary/expense-claim-payout-state.ts:
 * registered, on no payslip and in no bank payment). An enskild firma owner's
 * claim on 2018 is an egen insättning, never a debt, as the payout rows leave
 * it out (expense-payout-candidates.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { withExpenseClaimPayoutState } from '@/lib/salary/expense-claim-payout-state'

interface ClaimRow {
  id: string
  status: string
  claimant_name: string | null
  liability_account: string
  journal_entry_id: string | null
}

/** By verifikat id, who the claim it registered is still owed to. Throws on a failed read. */
export async function owedClaimsByVerifikat(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryIds: readonly string[],
): Promise<Map<string, { claimant_name: string | null }>> {
  const owed = new Map<string, { claimant_name: string | null }>()
  if (journalEntryIds.length === 0) return owed
  const { data, error } = await readInSlices<ClaimRow>(journalEntryIds, (ids) =>
    supabase
      .from('expense_claims')
      .select('id, status, claimant_name, liability_account, journal_entry_id')
      .eq('company_id', companyId)
      .eq('status', 'registered')
      .in('journal_entry_id', ids),
  )
  if (error) throw new Error(`Failed to read the claims of the verifikat: ${error.message}`)
  const debts = data.filter((claim) => claim.liability_account !== '2018')
  for (const claim of await withExpenseClaimPayoutState(supabase, companyId, debts)) {
    if (claim.awaits_payout && claim.journal_entry_id) owed.set(claim.journal_entry_id, { claimant_name: claim.claimant_name })
  }
  return owed
}
