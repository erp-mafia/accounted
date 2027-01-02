/**
 * The account a person's next utlägg is booked against, read from the
 * company's books: the rule is claimantLiabilityAccount (./payer.ts), which
 * the forms ask with the claims they already hold. Asked by every door that
 * registers a claim without naming the account, so they all follow the person.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { escapeLikePattern } from '@/lib/supabase/like-pattern'
import { findMissingActiveAccounts } from '@/lib/bookkeeping/account-validation'
import { findCardCashAccount } from '@/lib/cash-accounts/load-card-ledgers'
import { isBasShortTermDebtAccount } from '@/lib/bookkeeping/result-account-ranges'
import { claimantLiabilityAccount, type LiabilityHistoryRow } from './payer'

/** A name is matched loosely in SQL (case, and * as a wildcard) and exactly by the rule: a few rows are enough. */
const LATEST_CLAIMS_READ = 20

/** Throws on a failed read: read as no history, the debt would land on another account than the last time. */
export async function readClaimantLiabilityAccount(
  supabase: SupabaseClient,
  companyId: string,
  claimant: { employee_id: string | null; claimant_name: string },
  formAccount: string,
): Promise<string> {
  // An enskild firma owner's utlägg has one account whatever came before.
  if (!isBasShortTermDebtAccount(formAccount)) return formAccount
  const claims = supabase
    .from('expense_claims')
    .select('employee_id, claimant_name, liability_account, created_at')
    .eq('company_id', companyId)
  const { data, error } = await (claimant.employee_id
    ? claims.eq('employee_id', claimant.employee_id)
    : claims.is('employee_id', null).ilike('claimant_name', escapeLikePattern(claimant.claimant_name.trim()))
  )
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(LATEST_CLAIMS_READ)
  if (error) throw dbError(error, "Failed to read the person's earlier expense claims")
  const account = claimantLiabilityAccount({ formAccount, claimant, claims: (data ?? []) as LiabilityHistoryRow[] })
  if (account === formAccount) return formAccount
  // Closed in the chart since: the claim would be refused on an account nobody named.
  // A company card on the account since: its balance is now the debt to the card's issuer.
  const [closed, card] = await Promise.all([
    findMissingActiveAccounts(supabase, companyId, [account]),
    findCardCashAccount(supabase, companyId, account),
  ])
  return closed.length > 0 || card ? formAccount : account
}
