import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { accountSuitsPurpose } from './vat-registration-rules'
import { fetchRegisteredVatAccounts } from './vat-registrations'

const log = createLogger('vat/registered-vat-accounts')

/**
 * Which of these accounts hold VAT under a registration in another country.
 * That VAT is declared there, so advice about the Swedish return leaves it
 * out. Reads the database only for a number a registration can have, so a
 * company without one pays no query. For advice only: a failed read is logged
 * and answers none, and the advice reads as it does for a Swedish account.
 */
export async function registeredVatAccountsAmong(
  supabase: SupabaseClient,
  companyId: string,
  accountNumbers: readonly string[],
): Promise<ReadonlySet<string>> {
  const possible = accountNumbers.filter((account) => accountSuitsPurpose(account, 'output_vat'))
  if (possible.length === 0) return new Set()
  try {
    const registered = await fetchRegisteredVatAccounts(supabase, companyId)
    return new Set(possible.filter((account) => registered.has(account)))
  } catch (error) {
    log.warn('the accounts of the VAT registrations could not be read; the advice reads them as Swedish', {
      companyId,
      error: error instanceof Error ? error.message : String(error),
    })
    return new Set()
  }
}
