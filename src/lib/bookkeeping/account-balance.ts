import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { roundOre } from '@/lib/money'
import { findOpeningBalanceFloor, sumAccountBalance } from './ledger-balance'

/**
 * The balance (debit minus credit) of one account at the end of `day`: its
 * latest ingående balans on or before the day plus everything booked from
 * that day on, or all history when the account never had an IB. The one read
 * for "what stands on this account on a day" outside the reports and the pages
 * read beside them (balanceSheetBalanceAt, below). The two parts live in
 * ledger-balance.ts; a reader that needs its own window on top of the floor
 * (the skattekonto reconciliation) composes them there.
 *
 * A sum over every posting counts each year an IB restates once more: the
 * owner loan register read a 50 000 kr loan as 100 000 after the first
 * year-end, and the onboarding summary read a skattekonto of 6 000 kr as
 * 13 000 after two imported years.
 *
 * Null when the lines cannot be read (never 0: 0 is a balance claim). Throws
 * when the IB cannot be read, as findOpeningBalanceFloor does: without the
 * floor there is no balance to state.
 */
export async function accountBalanceThrough(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  day: string,
): Promise<number | null> {
  const floor = await findOpeningBalanceFloor(supabase, companyId, accountNumber, day)
  return sumAccountBalance(supabase, companyId, accountNumber, {
    ...(floor ? { fromDate: floor.date } : {}),
    cutoffDate: day,
  })
}

/**
 * What the balance sheet shows on one class 1-2 account at the end of `day`,
 * debit minus credit (public.account_balance_sheet_balance): the year opens on
 * the IB verifikat it points at, whatever its status, or on what the year
 * before closed with (ÅRL 2 kap. 4 §), plus what is booked in it.
 *
 * For a page a person reads beside the balance sheet. accountBalanceThrough
 * differs where an IB was corrected, was cancelled, left the account out or is
 * one the year does not point at. The bank status reads the same function in
 * SQL (get_bank_reconciliation_facts).
 *
 * Throws when it cannot be read: 0 is a balance claim.
 */
export async function balanceSheetBalanceAt(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  day: string,
): Promise<number> {
  const { data, error } = await supabase.rpc('account_balance_sheet_balance', {
    p_company_id: companyId,
    p_account_number: accountNumber,
    p_through: day,
  })
  if (error) throw dbError(error, `Kunde inte läsa balansräkningens saldo på ${accountNumber}`)
  if (data === null || data === undefined) throw new Error(`Kunde inte läsa balansräkningens saldo på ${accountNumber}`)
  return roundOre(Number(data))
}
