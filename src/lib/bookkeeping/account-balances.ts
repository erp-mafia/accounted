import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { accountBalanceThrough } from './account-balance'

const log = createLogger('bookkeeping/account-balances')

/**
 * accountBalanceThrough for several accounts. A failed read answers null for
 * that account, so one of them never hides the rest.
 */
export async function accountBalancesThrough(supabase: SupabaseClient, companyId: string, accounts: readonly string[], day: string): Promise<Map<string, number | null>> {
  const unique = [...new Set(accounts)]
  const balances = await Promise.all(
    unique.map((account) =>
      accountBalanceThrough(supabase, companyId, account, day).catch((err: unknown) => {
        log.warn('account balance read failed', {
          companyId,
          account,
          day,
          error: err instanceof Error ? err.message : String(err),
        })
        return null
      }),
    ),
  )
  return new Map(unique.map((account, i): [string, number | null] => [account, balances[i]]))
}
