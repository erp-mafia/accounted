/**
 * The utlägg behind verifikat: owedClaimsByVerifikat, the ones a verifikat
 * registered that the company still owes (what a supplier invoice somebody
 * paid with their own money reads beside "Betald privat",
 * lib/supplier-invoices/payment-facts.ts), and what a reset of the fiscal year
 * does to them: countClaimsBookedInYear, the ones it leaves without one, and
 * countClaimsPaidOutInYear, the ones it makes unpaid.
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

/**
 * How many utlägg, paid or not, have their verifikat in the fiscal year: what
 * a reset of the year takes out of the books while the claims stay in the
 * register, without a verifikat. Throws on a failed read, so that the reset
 * never says none.
 */
export async function countClaimsBookedInYear(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<number> {
  const { count, error } = await supabase
    .from('expense_claims')
    .select('id, entry:journal_entries!expense_claims_journal_entry_id_fkey!inner(id)', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('entry.fiscal_period_id', fiscalPeriodId)
  if (error) throw new Error(`Failed to count the claims booked in the year: ${error.message}`)
  if (count === null) throw new Error('Failed to count the claims booked in the year: no count in the answer')
  return count
}

/**
 * How many utlägg a payout booked in the fiscal year paid, whichever year
 * books the utlägg itself. A reset of the year deletes the payout's verifikat,
 * and the claims are registered again (expense_payout_verifikat_deleted,
 * migration 20261226230500) though the person has the money. A payout linked
 * to a verifikat booked some other way, and one with the salary, keeps its
 * claims paid and is not counted. Throws on a failed read.
 */
export async function countClaimsPaidOutInYear(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<number> {
  const { count, error } = await supabase
    .from('expense_claims')
    .select('id, payout:expense_payout_batches!inner(id, entry:journal_entries!inner(id))', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('payout.entry.fiscal_period_id', fiscalPeriodId)
    .eq('payout.entry.source_type', 'expense_payout')
    .eq('payout.entry.status', 'posted')
  if (error) throw new Error(`Failed to count the claims paid out in the year: ${error.message}`)
  if (count === null) throw new Error('Failed to count the claims paid out in the year: no count in the answer')
  return count
}
