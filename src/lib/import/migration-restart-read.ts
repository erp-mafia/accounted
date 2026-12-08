/**
 * The server read of the clean restart (migration-restart.ts) for the
 * signed-in owner.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import type { CompanyMigrationResetRpcResult } from '@/types'
import { migrationRestartFrom, type MigrationRestart } from './migration-restart'

const log = createLogger('import.migration-restart')

/**
 * The restart for the signed-in owner, or null when it cannot be read: the
 * caller is not the owner (the eligibility RPC answers owners only), the
 * call has no signed-in user (an API key, a cron), or the read failed. A
 * refusal never waits on this or fails because of it.
 */
export async function readMigrationRestart(
  supabase: SupabaseClient,
  companyId: string,
): Promise<MigrationRestart | null> {
  try {
    const { data, error } = await supabase.rpc('get_company_migration_reset_eligibility', {
      p_company_id: companyId,
    })
    if (error) {
      log.warn('migration restart could not be read', { companyId, reason: error.message })
      return null
    }
    const result = data as CompanyMigrationResetRpcResult | null
    if (!result?.ok || !result.eligibility) return null
    return migrationRestartFrom(result.eligibility)
  } catch (err) {
    log.warn('migration restart could not be read', { companyId, reason: err instanceof Error ? err.message : String(err) })
    return null
  }
}
