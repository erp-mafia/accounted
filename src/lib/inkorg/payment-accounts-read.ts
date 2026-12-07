/**
 * The company's cards and other accounts no bank row comes in for
 * (./payment-accounts.ts), read once per Inkorg page load: its cash
 * accounts, and for each candidate whether it holds a bank row (one indexed
 * read per candidate, limit 1; a company has a handful of accounts).
 *
 * Server only. Throws on a failed read: the page then offers none of them,
 * so a purchase is never offered a direct booking beside a row it could not
 * see.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { listForCompany } from '@/lib/cash-accounts/service'
import { inkorgPaymentAccounts, type InkorgPaymentAccount } from './payment-accounts'

export async function readInkorgPaymentAccounts(
  supabase: SupabaseClient,
  companyId: string,
): Promise<InkorgPaymentAccount[]> {
  // Every account, switched-off ones included: a switched-off card keeps its
  // numbers, and a number it shares with a card offered here picks neither.
  const rows = await listForCompany(supabase, companyId)
  const candidates = inkorgPaymentAccounts(rows, new Set())
  if (candidates.length === 0) return []
  const withRows = new Set<string>()
  await Promise.all(
    candidates.map(async (account) => {
      const { data, error } = await supabase
        .from('transactions')
        .select('id')
        .eq('company_id', companyId)
        .eq('cash_account_id', account.id)
        .limit(1)
      if (error) throw new Error(`inkorg payment accounts: bank row read failed: ${error.message}`)
      if ((data ?? []).length > 0) withRows.add(account.id)
    }),
  )
  return candidates.filter((account) => !withRows.has(account.id))
}
