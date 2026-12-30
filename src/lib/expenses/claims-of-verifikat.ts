/**
 * The utlägg a verifikat registered that the company still owes: what a
 * supplier invoice somebody paid with their own money reads beside "Betald
 * privat" (lib/supplier-invoices/payment-facts.ts).
 *
 * Owed as every payout list asks it: registered and booked, on no payslip and in no bank
 * payment (lib/salary/expense-claim-payout-state.ts), and a debt to a person
 * at all (groupExpenseClaimsByPerson leaves out an enskild firma owner's egen
 * insättning).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { withExpenseClaimPayoutState, type WithClaimVerifikat } from '@/lib/salary/expense-claim-payout-state'
import { groupExpenseClaimsByPerson, type ExpenseClaimRowForGrouping } from './expense-payout-candidates'

type ClaimRow = ExpenseClaimRowForGrouping & WithClaimVerifikat & { status: string; journal_entry_id: string | null }

/** By verifikat id, who the claim it registered is still owed to. Throws on a failed read. */
export async function owedClaimsByVerifikat(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryIds: readonly string[],
): Promise<Map<string, { claimant_name: string }>> {
  const owed = new Map<string, { claimant_name: string }>()
  if (journalEntryIds.length === 0) return owed
  const { data, error } = await readInSlices<ClaimRow>(journalEntryIds, (ids) =>
    supabase
      .from('expense_claims')
      .select('id, status, employee_id, claimant_name, liability_account, amount_sek, expense_date, journal_entry_id, entry:journal_entries!expense_claims_journal_entry_id_fkey(status)')
      .eq('company_id', companyId)
      .eq('status', 'registered')
      .in('journal_entry_id', ids),
  )
  if (error) throw new Error(`Failed to read the claims of the verifikat: ${error.message}`)
  const debts = new Set(groupExpenseClaimsByPerson(data).flatMap((person) => person.claim_ids))
  const withState = await withExpenseClaimPayoutState(supabase, companyId, data.filter((claim) => debts.has(claim.id)))
  for (const claim of withState) {
    if (claim.awaits_payout && claim.journal_entry_id) owed.set(claim.journal_entry_id, { claimant_name: claim.claimant_name })
  }
  return owed
}
