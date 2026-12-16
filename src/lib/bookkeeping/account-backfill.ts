import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { computeSRUCode } from '@/lib/bookkeeping/bas-data/sru-mapping'

const log = createLogger('account-backfill')

/** What seedStandardBASAccounts did with the numbers it was given. */
export interface SeededBASAccounts {
  /** Were missing and are there now, added here or by a concurrent request. */
  present: string[]
  /** The ones of them this call added. */
  added: string[]
  /** Standard accounts that could not be inserted (a failed read, a refused write). */
  failed: string[]
}

/**
 * Seed missing standard BAS accounts into a company's chart on demand.
 *
 * A company chart starts minimal, and legitimate engine flows routinely reach
 * accounts that exist in BAS 2026 but were never added: öresavrundning on
 * 3740 the first time a Bankgiro payment lands a sub-krona off, a first legal
 * invoice on 6580. Failing the whole entry for that (AccountsNotInChartError)
 * turns a standard account into a dead end, so the engine backfills instead.
 *
 * Deliberately conservative:
 *  - Only accounts present in BAS_REFERENCE are seeded: unknown numbers stay
 *    missing and surface as AccountsNotInChartError in the caller.
 *  - An account that exists but is INACTIVE is never touched: deactivation is
 *    a deliberate user choice, and silently reactivating would override it.
 *  - An account a concurrent request adds first is left as that request made
 *    it, and the others are added all the same: one shared account must not
 *    cost the rest.
 */
export async function seedStandardBASAccounts(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  accountNumbers: readonly string[],
): Promise<SeededBASAccounts> {
  const nothing: SeededBASAccounts = { present: [], added: [], failed: [] }
  if (accountNumbers.length === 0) return nothing

  // Only standard BAS accounts qualify.
  const candidates = accountNumbers
    .map((num) => ({ num, basRef: getBASReference(num) }))
    .filter((c): c is { num: string; basRef: NonNullable<ReturnType<typeof getBASReference>> } =>
      Boolean(c.basRef),
    )
  if (candidates.length === 0) return nothing

  // Never resurrect rows that already exist (active or inactive): the caller
  // saw them as missing because they are inactive, and that stays their state.
  const { data: existing, error: existingError } = await supabase
    .from('chart_of_accounts')
    .select('account_number')
    .eq('company_id', companyId)
    .in('account_number', candidates.map((c) => c.num))
  if (existingError) {
    log.error('failed to check existing accounts before backfill', existingError, { companyId })
    return { ...nothing, failed: candidates.map((c) => c.num) }
  }
  const existingNumbers = new Set((existing ?? []).map((r) => r.account_number))
  const toInsert = candidates.filter((c) => !existingNumbers.has(c.num))
  if (toInsert.length === 0) return nothing

  const numbers = toInsert.map((c) => c.num)
  const rows = toInsert.map(({ num, basRef }) => ({
    user_id: userId,
    company_id: companyId,
    account_number: num,
    account_name: basRef.account_name,
    account_class: basRef.account_class,
    account_group: basRef.account_group,
    account_type: basRef.account_type,
    normal_balance: basRef.normal_balance,
    sru_code: basRef.sru_code ?? computeSRUCode(num),
    k2_excluded: basRef.k2_excluded,
    plan_type: 'full_bas' as const,
    is_active: true,
    is_system_account: false,
    description: basRef.description,
    sort_order: /^\d+$/.test(num) ? parseInt(num, 10) : null,
  }))

  const { data: inserted, error: insertError } = await supabase
    .from('chart_of_accounts')
    .upsert(rows, { onConflict: 'company_id,account_number', ignoreDuplicates: true })
    .select('account_number')
  if (insertError) {
    log.error('failed to backfill standard BAS accounts', insertError, { companyId, accountNumbers: numbers })
    return { ...nothing, failed: numbers }
  }
  // The rows a conflict skipped are not answered: somebody else's accounts.
  const added = ((inserted ?? []) as Array<{ account_number: string }>).map((r) => r.account_number)
  log.info('seeded standard BAS accounts on demand', { companyId, accountNumbers: added })
  return { ...nothing, present: numbers, added }
}

/** seedStandardBASAccounts for the engine: the account numbers that are now present and active. */
export async function backfillStandardBASAccounts(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  accountNumbers: string[],
): Promise<string[]> {
  return (await seedStandardBASAccounts(supabase, companyId, userId, accountNumbers)).present
}
