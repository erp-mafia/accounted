import type { SupabaseClient } from '@supabase/supabase-js'
import { effectiveOrgNumber } from '@/lib/company/org-number'
import { CONNECTOR_CAPABILITIES } from '@/lib/entitlements/keys'
import { orgNumberKey } from '@/lib/invariants/org-number'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk as inSlices } from '@/lib/utils'
import {
  CONNECTOR_ENTITLEMENTS_PATH,
  type ConnectorEntitlements,
  type ConnectorSyncReport,
} from '../contract'
import { getConnectorConfig, type ConnectorConfig } from './config'
import { connectorHeaders } from './connector-fetch'

const log = createLogger('connector-sync')

/**
 * Grant rows ARE the offline cache. Each sync re-stamps the connector grants
 * to expire at min(now + 72h, period_end + 3d): the hosted service only has
 * to be reachable once in three days, and a lapsed subscription freezes the
 * connector capabilities within days even if the sync keeps running. Uses
 * the existing expiry check in lib/entitlements, zero new cache code.
 */
export const CONNECTOR_GRANT_TTL_MS = 72 * 60 * 60 * 1000
export const CONNECTOR_PERIOD_GRACE_MS = 3 * 24 * 60 * 60 * 1000
const UPSERT_CHUNK = 500

export type ConnectorSyncOutcome =
  | 'not_configured'
  | 'synced'
  | 'revoked'
  | 'network_error'
  | 'server_error'

export interface ConnectorSyncResult {
  outcome: ConnectorSyncOutcome
  companies: number
  /**
   * How many of them are on the key's company list, when the service told
   * one: only those hold the connector grants. Absent when the key is not
   * held to a list or the service did not say.
   */
  listedCompanies?: number
  grantsUpserted: number
  grantsDeleted: number
  status?: string
  httpStatus?: number
  scopes?: string[]
  expiresAt?: string
  message?: string
}

export interface ConnectorSyncOptions {
  fetchImpl?: typeof fetch
  now?: Date
  config?: ConnectorConfig | null
  instanceUrl?: string | null
  appVersion?: string | null
}

export function connectorGrantExpiry(now: Date, currentPeriodEnd: string | null): string {
  const ttl = now.getTime() + CONNECTOR_GRANT_TTL_MS
  if (!currentPeriodEnd) return new Date(ttl).toISOString()
  const periodGrace = new Date(currentPeriodEnd).getTime() + CONNECTOR_PERIOD_GRACE_MS
  return new Date(Math.min(ttl, periodGrace)).toISOString()
}

/**
 * Drop the connector grants of companies the key does not cover. The service
 * refuses their requests whatever this installation holds, so a grant here
 * would only offer a connection that cannot be made.
 */
async function deleteConnectorGrantsOf(supabase: SupabaseClient, companyIds: string[]): Promise<number> {
  let deleted = 0
  // The ids ride in the request's query string: a slice of ID_READ_CHUNK
  // stays under what a self-hosted gateway takes (lib/supabase/read-in-slices.ts).
  for (const slice of inSlices(companyIds, ID_READ_CHUNK)) {
    const { error, count } = await supabase
      .from('capability_grants')
      .delete({ count: 'exact' })
      .eq('source', 'connector')
      .in('company_id', slice)
    if (error) throw new Error(`Failed to delete connector grants: ${error.message}`)
    deleted += count ?? 0
  }
  return deleted
}

/**
 * Each company's organisation number as the ten-digit key the service lists
 * companies by; null when the company holds none that reads as one. The
 * settings copy leads, the company row stands in (effectiveOrgNumber).
 */
async function companyOrgKeys(supabase: SupabaseClient, companies: Array<{ id: string; org_number?: string | null }>): Promise<Map<string, string | null>> {
  const settings = await fetchAllRows<{ company_id: string; org_number: string | null }>(({ from, to }) =>
    supabase
      .from('company_settings')
      .select('company_id, org_number')
      .order('company_id', { ascending: true })
      .range(from, to),
  )
  const bySettings = new Map(settings.map((row) => [row.company_id, row.org_number]))
  return new Map(companies.map((company) => [company.id, orgNumberKey(effectiveOrgNumber(bySettings.get(company.id), company.org_number))]))
}

async function deleteConnectorGrants(supabase: SupabaseClient, keepKeys: string[] | null): Promise<number> {
  let query = supabase.from('capability_grants').delete({ count: 'exact' }).eq('source', 'connector')
  if (keepKeys && keepKeys.length > 0) {
    query = query.not('capability_key', 'in', `(${keepKeys.join(',')})`)
  }
  const { error, count } = await query
  if (error) throw new Error(`Failed to delete connector grants: ${error.message}`)
  return count ?? 0
}

/**
 * One sync run: report the active company count to the hosted service, then
 * translate the answer into source='connector' capability grants for every
 * company on this instance.
 *
 *   200 active        -> upsert grants for scopes, drop grants for scopes no
 *                        longer covered                                   (synced)
 *                        A key that is held to a company list
 *                        (`company_org_numbers` in the answer) grants only
 *                        the companies on it, by organisation number, and
 *                        drops the grants of the rest. The service checks
 *                        every request against that list itself; the grants
 *                        only keep the screens from offering what it refuses.
 *   200 non-active    -> delete all connector grants (freeze-and-retain)  (revoked)
 *   401 / 403         -> delete all connector grants                      (revoked)
 *   network error,
 *   429, 5xx, other   -> leave grants alone, they expire on their own     (network_error / server_error)
 */
export async function syncConnectorEntitlements(
  supabase: SupabaseClient,
  options: ConnectorSyncOptions = {},
): Promise<ConnectorSyncResult> {
  const config = options.config === undefined ? getConnectorConfig() : options.config
  if (!config) return { outcome: 'not_configured', companies: 0, grantsUpserted: 0, grantsDeleted: 0 }

  const now = options.now ?? new Date()
  const fetchImpl = options.fetchImpl ?? fetch

  const companies = await fetchAllRows<{ id: string; org_number?: string | null }>(({ from, to }) =>
    supabase
      .from('companies')
      .select('id, org_number')
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const companyIds = companies.map((c) => c.id)

  const report: ConnectorSyncReport = {
    active_company_count: companyIds.length,
    ...(options.instanceUrl ? { instance_url: options.instanceUrl } : {}),
    ...(options.appVersion ? { app_version: options.appVersion } : {}),
  }

  let response: Response
  try {
    response = await fetchImpl(`${config.baseUrl}${CONNECTOR_ENTITLEMENTS_PATH}`, {
      method: 'POST',
      headers: connectorHeaders({ key: config.key, json: true }),
      body: JSON.stringify(report),
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn('connector sync: hosted service unreachable, keeping existing grants', { message })
    return { outcome: 'network_error', companies: companyIds.length, grantsUpserted: 0, grantsDeleted: 0, message }
  }

  if (response.status === 401 || response.status === 403) {
    // Delete the grant cache ONLY on a genuine connector rejection, proven by
    // the service's own JSON body code (its key check always sends one). A
    // bare-status 401/403 also comes from layers where the app never
    // ran: a Vercel WAF challenge page, edge deployment protection, an egress
    // proxy at the self-host. Trusting the status alone let any of those wipe
    // a paying instance's 72h offline grace within the hour: the same failure
    // class as the RPC-error-to-401 mapping, one layer up. Anything without a
    // known rejection code keeps the grants and expires naturally.
    let rejectionCode: string | null = null
    try {
      const body = (await response.clone().json()) as { code?: string }
      if (typeof body.code === 'string') rejectionCode = body.code
    } catch {
      // Non-JSON body (challenge/error page): not a connector rejection.
    }
    const isConnectorRejection =
      rejectionCode === 'CONNECTOR_KEY_MISSING' ||
      rejectionCode === 'CONNECTOR_KEY_INVALID' ||
      rejectionCode === 'CONNECTOR_KEY_SUSPENDED'
    if (isConnectorRejection) {
      const grantsDeleted = await deleteConnectorGrants(supabase, null)
      log.warn('connector sync: key rejected by hosted service, connector grants removed', {
        httpStatus: response.status,
        code: rejectionCode,
        grantsDeleted,
      })
      return { outcome: 'revoked', companies: companyIds.length, grantsUpserted: 0, grantsDeleted, httpStatus: response.status }
    }
    log.warn('connector sync: 401/403 without a connector rejection code (edge/proxy?), keeping existing grants', {
      httpStatus: response.status,
      code: rejectionCode,
    })
    return { outcome: 'server_error', companies: companyIds.length, grantsUpserted: 0, grantsDeleted: 0, httpStatus: response.status }
  }
  if (!response.ok) {
    log.warn('connector sync: hosted service error, keeping existing grants', { httpStatus: response.status })
    return { outcome: 'server_error', companies: companyIds.length, grantsUpserted: 0, grantsDeleted: 0, httpStatus: response.status }
  }

  let entitlements: ConnectorEntitlements
  try {
    const body = (await response.json()) as { data?: ConnectorEntitlements }
    // Full shape validation, not just presence: an UNKNOWN status string must
    // land in keep-grants (server_error), not fall through to the
    // "status !== 'active'" delete below (contract drift or a tampering
    // middlebox must never wipe the cache), and a malformed
    // current_period_end would make connectorGrantExpiry throw mid-write.
    if (
      !body.data ||
      !['active', 'suspended', 'revoked'].includes(body.data.status as string) ||
      !Array.isArray(body.data.scopes) ||
      !body.data.scopes.every((s) => typeof s === 'string') ||
      !(
        body.data.current_period_end === null ||
        body.data.current_period_end === undefined ||
        (typeof body.data.current_period_end === 'string' &&
          Number.isFinite(new Date(body.data.current_period_end).getTime()))
      ) ||
      // The company list: left out, null, or organisation numbers, every
      // one of which reads as one. Anything else is not a list this sync may
      // act on: an entry it cannot read would silently drop the grants of
      // the company it was meant for.
      !(
        body.data.company_org_numbers === undefined ||
        body.data.company_org_numbers === null ||
        (Array.isArray(body.data.company_org_numbers) &&
          body.data.company_org_numbers.every((n) => typeof n === 'string' && orgNumberKey(n) !== null))
      )
    ) {
      throw new Error('unexpected entitlements payload')
    }
    entitlements = body.data
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn('connector sync: unreadable entitlements payload, keeping existing grants', { message })
    return { outcome: 'server_error', companies: companyIds.length, grantsUpserted: 0, grantsDeleted: 0, httpStatus: response.status, message }
  }

  if (entitlements.status !== 'active') {
    const grantsDeleted = await deleteConnectorGrants(supabase, null)
    log.warn('connector sync: key not active, connector grants removed', { status: entitlements.status, grantsDeleted })
    return { outcome: 'revoked', companies: companyIds.length, grantsUpserted: 0, grantsDeleted, status: entitlements.status }
  }

  const scopes = entitlements.scopes.filter((s) => (CONNECTOR_CAPABILITIES as readonly string[]).includes(s))
  const expiresAt = connectorGrantExpiry(now, entitlements.current_period_end)

  // The key's company list, when the service told one: only those companies
  // hold the grants. The numbers are compared as the ten-digit key, so a
  // hyphen or a century here or there changes nothing.
  let grantedIds = companyIds
  let unlistedIds: string[] = []
  const listed = Array.isArray(entitlements.company_org_numbers)
    ? new Set(entitlements.company_org_numbers.map((n) => orgNumberKey(n)).filter((n): n is string => n !== null))
    : null
  if (listed) {
    const keys = await companyOrgKeys(supabase, companies)
    grantedIds = companyIds.filter((id) => {
      const key = keys.get(id)
      return key !== null && key !== undefined && listed.has(key)
    })
    const granted = new Set(grantedIds)
    unlistedIds = companyIds.filter((id) => !granted.has(id))
  }

  let grantsUpserted = 0
  if (scopes.length > 0 && grantedIds.length > 0) {
    const rows = grantedIds.flatMap((companyId) =>
      scopes.map((capabilityKey) => ({
        company_id: companyId,
        team_id: null,
        capability_key: capabilityKey,
        source: 'connector',
        expires_at: expiresAt,
      })),
    )
    for (let i = 0; i < rows.length; i += UPSERT_CHUNK) {
      const chunk = rows.slice(i, i + UPSERT_CHUNK)
      const { error } = await supabase
        .from('capability_grants')
        .upsert(chunk, { onConflict: 'company_id,team_id,capability_key,source' })
      if (error) throw new Error(`Failed to upsert connector grants: ${error.message}`)
      grantsUpserted += chunk.length
    }
  }
  // Scopes the subscription no longer covers (or none at all): drop them.
  let grantsDeleted = await deleteConnectorGrants(supabase, scopes.length > 0 ? scopes : null)
  // Companies the key does not cover (never listed, or taken off the list).
  if (unlistedIds.length > 0) grantsDeleted += await deleteConnectorGrantsOf(supabase, unlistedIds)

  log.info('connector sync complete', {
    companies: companyIds.length,
    ...(listed ? { listedCompanies: grantedIds.length } : {}),
    scopes,
    grantsUpserted,
    grantsDeleted,
    expiresAt,
  })
  return {
    outcome: 'synced',
    companies: companyIds.length,
    ...(listed ? { listedCompanies: grantedIds.length } : {}),
    grantsUpserted,
    grantsDeleted,
    status: entitlements.status,
    scopes,
    expiresAt,
    httpStatus: response.status,
  }
}
