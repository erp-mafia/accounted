import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { computeSRUCode } from '@/lib/bookkeeping/bas-data/sru-mapping'

const log = createLogger('account-backfill')

/** What seedStandardBASAccounts did with the numbers it was given. */
export interface SeededBASAccounts {
  /** In the chart and active now, added here or by a concurrent request. */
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
 *    cost the rest. It is present to the caller, whether it came before the
 *    read here or after it: two bookings at once on the same new account are
 *    both booked.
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

  // Never touch a row that already exists. An inactive one is what the caller
  // saw as missing, and that stays its state. An active one was added by
  // another request since the caller read the chart: it is there to book on.
  const { data: existing, error: existingError } = await supabase
    .from('chart_of_accounts')
    .select('account_number, is_active')
    .eq('company_id', companyId)
    .in('account_number', candidates.map((c) => c.num))
  if (existingError) {
    log.error('failed to check existing accounts before backfill', existingError, { companyId })
    return { ...nothing, failed: candidates.map((c) => c.num) }
  }
  const existingRows = (existing ?? []) as Array<{ account_number: string; is_active: boolean | null }>
  const existingNumbers = new Set(existingRows.map((r) => r.account_number))
  const addedMeanwhile = existingRows.filter((r) => r.is_active).map((r) => r.account_number)
  // In account order whatever order the lines name them in: two bookings that
  // add the same accounts the other way round would each wait for the other,
  // and Postgres refuses one of them (40P01).
  const toInsert = candidates
    .filter((c) => !existingNumbers.has(c.num))
    .sort((a, b) => (a.num < b.num ? -1 : 1))
  if (toInsert.length === 0) return { ...nothing, present: addedMeanwhile }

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
    return { ...nothing, present: addedMeanwhile, failed: numbers }
  }
  // The rows a conflict skipped are not answered: somebody else's accounts.
  const added = ((inserted ?? []) as Array<{ account_number: string }>).map((r) => r.account_number)
  log.info('seeded standard BAS accounts on demand', { companyId, accountNumbers: added })
  return { ...nothing, present: [...addedMeanwhile, ...numbers], added }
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
