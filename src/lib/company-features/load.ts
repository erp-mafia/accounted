/**
 * Fills the company_features snapshot that rollout.ts reads, on the server.
 *
 * One query reads every enabled row with the service role (members never read
 * the table: it has no policy for them). The table holds one row per company
 * an operator switched a feature on for, so the whole of it fits in memory.
 *
 * instrumentation.ts calls startCompanyFeatures() once per server process,
 * before the first request is handled, so a request never sees the table
 * unread. After that a switch that finds the snapshot older than
 * COMPANY_FEATURES_TTL_MS starts a refresh in the background and answers from
 * the snapshot it has: a flip reaches every running server within about a
 * minute and costs no request a query.
 *
 * A load that fails (no service key, the table not migrated yet on a
 * self-hosted install, the database down) never throws: the switches keep the
 * last snapshot, or answer from the environment alone before the first one.
 */
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { keepCompanyFeatureRows, registerCompanyFeaturesRefresher, setCompanyFeatureRows } from './rollout'

const log = createLogger('company-features')

/** How long the process start waits for the first load before it lets requests in. */
export const COMPANY_FEATURES_START_TIMEOUT_MS = 1_000

let inflight: Promise<void> | null = null

async function load(): Promise<void> {
  try {
    // Not createServiceClientNoCookies(): every server process waits for this
    // module, and lib/auth/api-keys.ts brings 30 more.
    const supabase = createServiceRoleClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
    const rows = await fetchAllRows<{ company_id: string; feature_key: string }>(({ from, to }) =>
      supabase
        .from('company_features')
        .select('company_id, feature_key')
        .eq('enabled', true)
        .order('company_id')
        .order('feature_key')
        .range(from, to),
    )
    setCompanyFeatureRows(rows)
  } catch (error) {
    keepCompanyFeatureRows()
    log.warn('company features: load failed, the environment allow-lists decide alone', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Reads the enabled rows into the snapshot. One read at a time; never throws. */
export function refreshCompanyFeatures(): Promise<void> {
  // Cleared in a .finally on the stored promise, never inside load(): a load
  // that fails before its first await would otherwise clear the slot before
  // it is assigned, and leave a settled promise in it for good.
  inflight ??= load().finally(() => {
    inflight = null
  })
  return inflight
}

/**
 * Registers the background refresh with the switches and loads the table
 * once, waiting at most COMPANY_FEATURES_START_TIMEOUT_MS: a slow database
 * delays the first request by that much at most, and the load finishes in
 * the background.
 */
export async function startCompanyFeatures(timeoutMs: number = COMPANY_FEATURES_START_TIMEOUT_MS): Promise<void> {
  registerCompanyFeaturesRefresher(() => {
    void refreshCompanyFeatures()
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
  })
  try {
    await Promise.race([refreshCompanyFeatures(), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
