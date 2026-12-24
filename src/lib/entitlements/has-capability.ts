import { chunk as chunksOf } from '@/lib/utils'
import type { SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { isSelfHosted } from '@/lib/env/public-flags'
import { CAPABILITY, PAID_CAPABILITIES, isConnectorCapability, type CapabilityKey } from './keys'
import { grantCoverage, isLiveGrant, latestTrialExpiryOf, trialEndsAtOf } from './grant-coverage'
import { hasOwnCredentialsFor } from './own-credentials'
import {
  computeMultiUserState,
  type MultiUserAccess,
  type MultiUserGrantRow,
} from './multi-user-state'
import { isUuid } from '@/lib/invariants/uuid'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { credentialUnread } from '@/lib/auth/credential-unread'
import { createLogger } from '@/lib/logger'

const log = createLogger('entitlements')

/**
 * Entitlement gate: the single primitive behind the paywall ("non-payer loses
 * functionality") AND the vision's modularity-out ("hide a module this company
 * doesn't need"). Both are the same question: does this company hold the
 * capability, fail-closed, resolved server-side?
 *
 * Two orthogonal axes, AND-ed together (see migration
 * 20260628140000_capability_grants_and_metered_events):
 *   ENTITLEMENT: an unexpired capability_grant on the company OR its firm/team.
 *   ENABLEMENT : not explicitly disabled in company_capability_config (absent == enabled).
 *
 * Mirrors the shape of lib/sandbox/guard.ts so it drops in at the same call
 * sites. The company is resolved by the CALLER (requireCompanyId for web, the
 * validated API key for MCP): never taken from untrusted input here.
 */

/**
 * Self-hosted deployments are all-on for everything the instance runs itself:
 * the gate never withholds a local feature. The one exception is the
 * CONNECTOR_CAPABILITIES (bank sync, Skatteverket, org lookup, migration):
 * those run on services Accounted operates, so on a self-host they fall
 * through to the normal grant lookup, where the hourly connector sync writes
 * `source = 'connector'` grants from the instance's connector key.
 *
 * Read through lib/env/public-flags: comparing process.env.NEXT_PUBLIC_* in
 * place gets constant-folded out of the Docker build, which is exactly how
 * every self-hosted install ended up running behind this paywall.
 */

/**
 * Local development is all-on so every gated feature is testable without a
 * subscription. Two triggers, both fail-safe for prod:
 *   - NODE_ENV === 'development' (i.e. `npm run dev`). NOT 'test': the
 *     entitlement suite must still exercise the real gate, and NOT
 *     'production'.
 *   - DISABLE_PAYWALL === 'true': explicit escape hatch for a local
 *     production build. Never set this in a hosted environment.
 */
function isDevBypass(): boolean {
  // Escape hatch to exercise the REAL gate in local dev, where the paywall is
  // otherwise all-on so every paid feature is testable without a subscription.
  // Set FORCE_PAYWALL=true to see the paid/non-paid UX (nav hiding, page upsells)
  // exactly as a non-payer would. Fail-safe: it can only make gating stricter, so
  // it is harmless if it ever leaks into a hosted env. Wins over the dev bypass.
  if (process.env.FORCE_PAYWALL === 'true') return false
  return (
    process.env.NODE_ENV === 'development' ||
    process.env.DISABLE_PAYWALL === 'true'
  )
}

/**
 * Whether the gate is bypassed for ONE capability.
 *
 *   hosted          : dev / DISABLE_PAYWALL bypass, FORCE_PAYWALL wins (unchanged).
 *   self-hosted     : local capabilities are always on (FORCE_PAYWALL included:
 *                     an AGPL operator's own instance is never gated on what it
 *                     runs itself); connector capabilities served from the
 *                     instance's OWN credentials count as local (the operator
 *                     runs that upstream themselves; see own-credentials.ts);
 *                     the remaining connector capabilities behave like hosted
 *                     (dev bypass, FORCE_PAYWALL, otherwise the grant lookup).
 */
function isBypassedFor(key: CapabilityKey): boolean {
  if (isSelfHosted() && (!isConnectorCapability(key) || hasOwnCredentialsFor(key))) return true
  return isDevBypass()
}

/**
 * Whether only the connector sync's own grants may unlock a capability.
 *
 * The trial-seed trigger (seed_trial_capability_grants) writes 30-day
 * source = 'trial' rows for bank_sync and skatteverket on EVERY company
 * insert, self-hosts included, and a self-host has no trial: without this
 * predicate a fresh self-host company would hold every connector capability
 * for a month with no connector key. Hosted keeps reading every source.
 */
function connectorGrantsOnly(): boolean {
  return isSelfHosted()
}

/**
 * Whether the gate is bypassed for EVERY capability at once (the bulk
 * entitlement shape). True on hosted dev; on a self-host only under the dev
 * bypass, since connector capabilities otherwise need the grant lookup.
 */
function isPaywallBypassed(): boolean {
  return isDevBypass()
}

// Only server-resolved UUIDs may be interpolated into the PostgREST `.or()`
// filter below: commas/dots/parens are filter syntax. companyId/teamId always
// come from the DB, but we validate with isUuid at this boundary as defense
// in depth.

const CAPABILITY_SCOPE_CHUNK_SIZE = 100


function grantIsActive(expiresAt: string | null, now: number): boolean {
  return expiresAt === null || new Date(expiresAt).getTime() > now
}

/**
 * Which grants count. `excludeTrial` leaves out the 30-day trial every company
 * is seeded with (source = 'trial'), so only a paid grant answers: Stripe
 * (including a card entered during the trial, which Stripe keeps 'trialing'),
 * or a manual, comp or team agreement. For services that cost Accounted per
 * company, such as an Open Payments bank consent.
 */
export interface CapabilityGrantOptions {
  excludeTrial?: boolean
}

function grantCounts(source: string | null | undefined, options: CapabilityGrantOptions): boolean {
  return !(options.excludeTrial && source === 'trial')
}

/**
 * Resolve a cron or batch work list before applying its processing limit.
 *
 * This is the bulk counterpart to hasCapability(): company grants and firm
 * grants both cascade, expired grants do not, and an explicit company-level
 * disable wins. Queries are chunked to keep PostgREST URLs bounded. Any query
 * failure throws so background jobs report a failed run instead of silently
 * treating every paying company as ineligible.
 *
 * A deleted company (archived_at set) is entitled to nothing, bypass
 * included: the bank-sync, Open Payments and skattekonto crons take this list
 * as their work list, and a trial or a byrå team grant outlives the delete
 * (accounted#198). A restored company (archived_at back to null) is entitled
 * again with no other step.
 */
export async function getCompanyIdsWithCapability(
  supabase: SupabaseClient,
  companyIds: readonly string[],
  key: CapabilityKey,
  options: CapabilityGrantOptions = {},
): Promise<Set<string>> {
  const validCompanyIds = [...new Set(companyIds.filter(isUuid))]
  if (validCompanyIds.length === 0) return new Set()
  const bypassed = isBypassedFor(key)

  type CompanyScope = { id: string; team_id: string | null }
  type GrantScope = {
    company_id: string | null
    team_id: string | null
    expires_at: string | null
    source: string | null
  }
  type DisabledConfig = { company_id: string }

  const companies: CompanyScope[] = []
  const disabledConfigs: DisabledConfig[] = []

  for (const chunk of chunksOf(validCompanyIds, CAPABILITY_SCOPE_CHUNK_SIZE)) {
    const [{ data: companyRows, error: companiesError }, { data: configRows, error: configError }] =
      await Promise.all([
        supabase.from('companies').select('id, team_id').in('id', chunk).is('archived_at', null),
        bypassed
          ? Promise.resolve({ data: [], error: null })
          : supabase
              .from('company_capability_config')
              .select('company_id')
              .eq('capability_key', key)
              .eq('enabled', false)
              .in('company_id', chunk),
      ])

    if (companiesError) throw new Error(`Failed to resolve capability company scopes: ${companiesError.message}`)
    if (configError) throw new Error(`Failed to resolve capability config: ${configError.message}`)
    companies.push(...((companyRows ?? []) as CompanyScope[]))
    disabledConfigs.push(...((configRows ?? []) as DisabledConfig[]))
  }
  if (bypassed) return new Set(companies.map(company => company.id))

  const teamIds = [...new Set(companies.map(company => company.team_id).filter((id): id is string => !!id))]
  const grants: GrantScope[] = []
  const onlyConnectorGrants = connectorGrantsOnly()

  for (const chunk of chunksOf(validCompanyIds, CAPABILITY_SCOPE_CHUNK_SIZE)) {
    let companyGrantsQuery = supabase
      .from('capability_grants')
      .select('company_id, team_id, expires_at, source')
      .eq('capability_key', key)
      .in('company_id', chunk)
    if (onlyConnectorGrants) companyGrantsQuery = companyGrantsQuery.eq('source', 'connector')
    const { data, error } = await companyGrantsQuery
    if (error) throw new Error(`Failed to resolve company capability grants: ${error.message}`)
    grants.push(...((data ?? []) as GrantScope[]))
  }

  for (const chunk of chunksOf(teamIds, CAPABILITY_SCOPE_CHUNK_SIZE)) {
    let firmGrantsQuery = supabase
      .from('capability_grants')
      .select('company_id, team_id, expires_at, source')
      .eq('capability_key', key)
      .in('team_id', chunk)
    if (onlyConnectorGrants) firmGrantsQuery = firmGrantsQuery.eq('source', 'connector')
    const { data, error } = await firmGrantsQuery
    if (error) throw new Error(`Failed to resolve firm capability grants: ${error.message}`)
    grants.push(...((data ?? []) as GrantScope[]))
  }

  const now = Date.now()
  const activeCompanyGrants = new Set<string>()
  const activeTeamGrants = new Set<string>()
  for (const grant of grants) {
    if (!grantIsActive(grant.expires_at, now)) continue
    if (!grantCounts(grant.source, options)) continue
    if (grant.company_id) activeCompanyGrants.add(grant.company_id)
    if (grant.team_id) activeTeamGrants.add(grant.team_id)
  }

  const disabledCompanyIds = new Set(disabledConfigs.map(config => config.company_id))
  return new Set(
    companies
      .filter(company =>
        !disabledCompanyIds.has(company.id) &&
        (activeCompanyGrants.has(company.id) ||
          (company.team_id !== null && activeTeamGrants.has(company.team_id))),
      )
      .map(company => company.id),
  )
}

export async function hasCapability(
  supabase: SupabaseClient,
  companyId: string,
  key: CapabilityKey,
  options: CapabilityGrantOptions = {},
): Promise<boolean> {
  const { held, unread } = await askGate(supabase, companyId, key, options)
  if (unread) {
    // Fail closed, but say so: callers (the webshop/Stripe runner, the AGI and
    // VAT receipt crons) read false as "not entitled" and silently skip the
    // company (accounted#115).
    const err = unread as { code?: string; message?: string }
    log.error('capability grants read failed; failing closed', {
      companyId,
      capability: key,
      code: err.code ?? null,
      reason: err.message ?? String(unread),
    })
  }
  return held
}

/**
 * hasCapability for a caller that acts on the no for good: throws when the
 * grants could not be read. A gate is asked again at the next call, but a
 * client's connect link ends for good once nothing it asks for can be offered
 * (lib/clients/connect-link), and ended on a read that failed for a moment.
 */
export async function hasCapabilityOrThrow(
  supabase: SupabaseClient,
  companyId: string,
  key: CapabilityKey,
  options: CapabilityGrantOptions = {},
): Promise<boolean> {
  const { held, unread } = await askGate(supabase, companyId, key, options)
  if (unread) throw credentialUnread("The company's plan", unread)
  return held
}

/** The gate's answer, and the error when it is a no because the grants could not be read. */
async function askGate(
  supabase: SupabaseClient,
  companyId: string,
  key: CapabilityKey,
  options: CapabilityGrantOptions,
): Promise<{ held: boolean; unread?: unknown }> {
  if (isBypassedFor(key)) return { held: true }
  if (!isUuid(companyId)) return { held: false } // fail-closed: never interpolate a non-UUID

  // ENTITLEMENT axis: any unexpired grant on the company or its team.
  const { data: grants, error: grantsError } = await readGrants(supabase, companyId, [key])
  if (grantsError) return { held: false, unread: grantsError }
  const now = Date.now()
  const entitled = (grants ?? []).some((g) => {
    const row = g as { expires_at: string | null; source?: string | null }
    return grantIsActive(row.expires_at, now) && grantCounts(row.source, options)
  })
  if (!entitled) return { held: false }

  // ENABLEMENT axis: explicitly turned off for this company? (absence == enabled)
  const { data: config } = await supabase
    .from('company_capability_config')
    .select('enabled')
    .eq('company_id', companyId)
    .eq('capability_key', key)
    .maybeSingle()
  return { held: (config as { enabled: boolean } | null)?.enabled !== false }
}

/**
 * The two axes hasCapability() ANDs together, kept apart: which keys the
 * company is ENTITLED to (an unexpired grant on the company or its team, or a
 * bypass, decided exactly as hasCapability decides it) and which it has
 * DISABLED (a company_capability_config row with enabled = false).
 */
export interface CapabilityAxes {
  entitled: ReadonlySet<CapabilityKey>
  disabled: ReadonlySet<CapabilityKey>
  /**
   * Of the extra `configKeys` (readCapabilityAxes options), the ones a
   * company_capability_config row turns off: read in the same config query,
   * never looked up as grants. Empty when none were asked for.
   */
  disabledConfigKeys: ReadonlySet<string>
  /**
   * Of the extra `configKeys`, the ones a row explicitly turns on (enabled =
   * true): a package switched on wins over a profile that leaves it off.
   */
  enabledConfigKeys: ReadonlySet<string>
}

export interface CapabilityAxesOptions {
  /**
   * Config keys that are not capability keys, read on the enablement axis
   * only: the package switches (lib/modules/packages.ts) share the table.
   */
  configKeys?: readonly string[]
}

/**
 * Both axes for several keys in one grant read and one config read, run in
 * parallel. For a caller that has to say WHY a capability is unavailable, not
 * only whether it is: the capabilities report (lib/modules/capabilities.ts).
 *
 * Unlike the gate, a failed read throws instead of failing closed: a report
 * that says "needs a plan" because a query failed would tell the company to
 * pay for something it may already have.
 */
export async function readCapabilityAxes(
  supabase: SupabaseClient,
  companyId: string,
  keys: readonly CapabilityKey[],
  options: CapabilityAxesOptions = {},
): Promise<CapabilityAxes> {
  if (!isUuid(companyId)) throw new Error('readCapabilityAxes: companyId is not a uuid')
  const unique = [...new Set(keys)]
  const configOnly = [...new Set(options.configKeys ?? [])].filter((key) => !(unique as string[]).includes(key))
  if (unique.length === 0 && configOnly.length === 0) {
    return { entitled: new Set(), disabled: new Set(), disabledConfigKeys: new Set(), enabledConfigKeys: new Set() }
  }
  const queried = unique.filter((key) => !isBypassedFor(key))

  const [grants, configs] = await Promise.all([
    queried.length > 0
      ? readGrants(supabase, companyId, queried)
      : Promise.resolve({ data: [] as GrantRow[], error: null }),
    // Every row of these keys, on or off: a row that is not enabled = true
    // turns its key off; a config-only key turned on is a package switch.
    supabase
      .from('company_capability_config')
      .select('capability_key, enabled')
      .eq('company_id', companyId)
      .in('capability_key', [...unique, ...configOnly]),
  ])
  if (grants.error) {
    const message = (grants.error as { message?: string }).message ?? String(grants.error)
    throw new Error(`Failed to read capability grants: ${message}`)
  }
  if (configs.error) throw new Error(`Failed to read capability config: ${configs.error.message}`)

  const now = Date.now()
  const entitled = new Set<CapabilityKey>(unique.filter((key) => isBypassedFor(key)))
  for (const row of grants.data ?? []) {
    if (grantIsActive(row.expires_at, now)) entitled.add(row.capability_key as CapabilityKey)
  }
  const configOnlySet = new Set(configOnly)
  const rows = (configs.data ?? []) as Array<{ capability_key: string; enabled?: boolean | null }>
  const disabledKeys = rows.filter((row) => row.enabled !== true).map((row) => row.capability_key)
  const disabled = new Set<CapabilityKey>(
    disabledKeys.filter((key) => !configOnlySet.has(key)).map((key) => key as CapabilityKey),
  )
  const disabledConfigKeys = new Set(disabledKeys.filter((key) => configOnlySet.has(key)))
  const enabledConfigKeys = new Set(
    rows.filter((row) => row.enabled === true && configOnlySet.has(row.capability_key)).map((row) => row.capability_key),
  )
  return { entitled, disabled, disabledConfigKeys, enabledConfigKeys }
}

/** Bilingual paywall copy, shared by every transport (HTTP route, MCP tool, commit executor). */
export const CAPABILITY_BLOCKED_MESSAGE_SV =
  'Den här funktionen kräver en betald prenumeration. Uppgradera för att fortsätta använda externa tjänster.'
export const CAPABILITY_BLOCKED_MESSAGE_EN =
  'This feature requires a paid subscription. Upgrade to keep using external services.'

/**
 * Self-host variant: the remedy there is a connector key (or the instance's
 * own upstream credentials), never a hosted subscription, so the hosted
 * upsell copy would mislead the operator.
 */
export const CAPABILITY_BLOCKED_MESSAGE_SELF_HOSTED_SV =
  'Den här funktionen kräver en connector-nyckel från Accounted (GNUBOK_CONNECTOR_KEY) eller instansens egna API-uppgifter för tjänsten.'
export const CAPABILITY_BLOCKED_MESSAGE_SELF_HOSTED_EN =
  'This feature requires an Accounted connector key (GNUBOK_CONNECTOR_KEY) or the instance\'s own API credentials for the service.'

function blockedMessageSv(): string {
  return isSelfHosted() ? CAPABILITY_BLOCKED_MESSAGE_SELF_HOSTED_SV : CAPABILITY_BLOCKED_MESSAGE_SV
}
function blockedMessageEn(): string {
  return isSelfHosted() ? CAPABILITY_BLOCKED_MESSAGE_SELF_HOSTED_EN : CAPABILITY_BLOCKED_MESSAGE_EN
}

/**
 * Standard bilingual 403 for a capability-blocked endpoint. Matches the
 * sandbox/guard envelope so the UI surfaces the upsell consistently.
 */
export function capabilityBlockedResponse(key: CapabilityKey): NextResponse {
  return NextResponse.json(
    {
      error: blockedMessageSv(),
      error_en: blockedMessageEn(),
      capability_blocked: true,
      capability: key,
    },
    { status: 403 },
  )
}

export interface CapabilityBlockedError {
  code: 'capability_blocked'
  capability_blocked: true
  capability: CapabilityKey
  message_sv: string
  message_en: string
  /** The same call is refused until the plan (or the self-host's setup) changes. */
  retryable: false
  /** Who lifts the block and where, for an agent to tell the user. */
  remediation: { description: string }
}

/**
 * What lifts the block. An agent told only that a plan is needed has no next
 * step: a person upgrades
 * under Inställningar → Abonnemang, or on a self-host the operator adds the
 * connector key, and the call waits for that.
 */
function blockedRemediation(key: CapabilityKey): { description: string } {
  return {
    description: isSelfHosted()
      ? `This installation has no connector key or own API credentials for ${key}. Tell the user: the operator sets GNUBOK_CONNECTOR_KEY or the service's own credentials. Do not retry until they confirm.`
      : `The company's plan does not include ${key}. Tell the user: a person upgrades in Accounted under Inställningar → Abonnemang (/settings/billing). Do not retry until they confirm the upgrade.`,
  }
}

/**
 * Transport-free counterpart to capabilityBlockedResponse, for call sites that
 * don't return a NextResponse: the MCP dispatcher (folded into the JSON-RPC
 * `isError` envelope) and the pending-operation commit executor. Same copy and
 * the same `capability_blocked: true` marker so every surface upsells alike.
 */
export function capabilityBlockedError(key: CapabilityKey): CapabilityBlockedError {
  return {
    code: 'capability_blocked',
    capability_blocked: true,
    capability: key,
    message_sv: blockedMessageSv(),
    message_en: blockedMessageEn(),
    retryable: false,
    remediation: blockedRemediation(key),
  }
}

/**
 * capabilityBlockedError as a thrown value, for a tool that refuses by
 * throwing (a cross-company inner call, a feed backfill). The MCP toToolError
 * answers it with the envelope the dispatcher's gate answers: its lowercase
 * code is no registry code, so it read as UNKNOWN_ERROR before.
 */
export function capabilityBlockedRefusal(key: CapabilityKey): Error & CapabilityBlockedError {
  const blocked = capabilityBlockedError(key)
  return Object.assign(new Error(blocked.message_en), blocked)
}

/**
 * Convenience wrapper: check + return the 403 in one call. Returns the
 * NextResponse to return from the route, or null when the company has the
 * capability and the route should proceed.
 *
 *   const blocked = await requireCapability(supabase, companyId, CAPABILITY.ai)
 *   if (blocked) return blocked
 */
export async function requireCapability(
  supabase: SupabaseClient,
  companyId: string,
  key: CapabilityKey,
): Promise<NextResponse | null> {
  if (await hasCapability(supabase, companyId, key)) return null
  return capabilityBlockedResponse(key)
}

/**
 * Where the company sits in the paid lifecycle, derived from the same grant
 * rows that produce `capabilities`:
 *   'paid'                : an active non-trial grant (stripe/comp/manual/team)
 *                           on any key except multi_user: a seat grant alone
 *                           is not the paid product.
 *   'trial'               : the trial is the sole source of paid access.
 *   'lapsed_subscription' : no active grants, but a company_subscriptions row
 *                           in a non-paying status: a churned payer, so copy
 *                           says "abonnemang", not "provperiod".
 *   'trial_expired'       : no active grants, only expired trial rows.
 *   'none'                : no grant rows at all (effectively unreachable on
 *                           hosted: every company is seeded with trial rows).
 */
export type EntitlementState =
  | 'trial'
  | 'trial_expired'
  | 'lapsed_subscription'
  | 'paid'
  | 'none'

/**
 * HOW a paid company is covered, so every surface shares one definition of
 * "paid" and none of them re-derives it from its own query:
 *   'subscription' : a live Stripe subscription (status or stripe grant).
 *   'team'         : an active team-scoped grant (byrå agreement).
 *   'agreement'    : an active company-scoped manual/comp grant (invoice
 *                    customers, comped accounts). `coveredUntil` is the
 *                    earliest dated expiry among those grants, null when all
 *                    of them are open-ended.
 * multi_user grants never count here, same as for `entitlementState`.
 */
export interface EntitlementCoverage {
  kind: 'subscription' | 'team' | 'agreement'
  coveredUntil: string | null
}

export interface CompanyEntitlements {
  capabilities: CapabilityKey[]
  /**
   * Expiry of the company's trial, present only while the trial is the SOLE
   * source of paid access: null once any non-trial grant (stripe/comp/team)
   * is active, and null after the trial has lapsed. Drives the trial
   * countdown touchpoint in the dashboard chrome.
   */
  trialEndsAt: string | null
  entitlementState: EntitlementState
  /**
   * When the lapsed trial ran out (latest trial expires_at), set only while
   * entitlementState is 'trial_expired'. Drives the expired-trial notice.
   */
  trialExpiredAt: string | null
  /**
   * Multi-user access state (entitled / grace / frozen) derived from the same
   * multi_user grant rows, with the end of the 20-day grace window while in
   * grace. Drives the countdown banner and the invite upsell; the server-side
   * dormancy enforcement recomputes it independently (lib/entitlements/
   * multi-user.ts and the resolve_active_company_gated RPC).
   */
  multiUser: MultiUserAccess
  /** Null unless the company is covered by something other than the trial. */
  coverage: EntitlementCoverage | null
  /**
   * The paid capabilities the company is entitled to before the enablement
   * axis applies: `capabilities` plus the ones company_capability_config
   * turns off. The capabilities resolver (lib/modules/capabilities.ts) needs
   * the two apart to say why a module is unavailable.
   */
  entitledCapabilities: CapabilityKey[]
  /**
   * Every company_capability_config key with enabled = false, as read:
   * capability keys and package switches (lib/modules/packages.ts) alike.
   * Empty when the paywall is bypassed, which reads no config.
   */
  disabledConfigKeys: string[]
  /**
   * Every company_capability_config key with enabled = true: for the
   * capabilities resolver, where a package switched on wins over a profile
   * that leaves it off. Empty when the paywall is bypassed.
   */
  enabledConfigKeys: string[]
}

/** company_subscriptions.status values that count as a live subscription. */
const PAYING_SUBSCRIPTION_STATUSES = ['active', 'trialing', 'past_due']

function normalizeTeamId(raw: string | null | undefined): string | null {
  return raw && isUuid(raw) ? raw : null
}

type GrantRow = {
  capability_key: string
  expires_at: string | null
  source: string | null
  team_id: string | null
}

/**
 * Every grant row that applies to a company (its own and its firm/team's),
 * narrowed to `keys` and, on a self-host, to the connector sync's own rows
 * (see connectorGrantsOnly()). Shared by hasCapability and
 * getCompanyEntitlements.
 *
 * Read through company_capability_grant_rows (SECURITY DEFINER, answers
 * members of the company only): the capability_grants SELECT
 * policy shows team rows only to TEAM members, so a byrå client company read
 * through its own user's client never saw the team grant that covers it.
 * The direct read below runs only when the function does not exist yet
 * (PGRST202: deploy race, self-host mid-migration) and behaves as before.
 * `teamId` feeds that fallback; undefined means look it up.
 */
async function readGrants(
  supabase: SupabaseClient,
  companyId: string,
  keys: readonly CapabilityKey[],
  teamId?: string | null,
): Promise<{ data: GrantRow[] | null; error: unknown }> {
  const onlyConnectorGrants = connectorGrantsOnly()
  const { data, error } = await supabase.rpc('company_capability_grant_rows', {
    p_company_id: companyId,
    p_capability_keys: keys,
    p_connector_only: onlyConnectorGrants,
  })
  if ((error as { code?: string } | null)?.code !== 'PGRST202') {
    return { data: (data as GrantRow[] | null) ?? null, error }
  }

  let resolvedTeamId = teamId
  if (resolvedTeamId === undefined) {
    const { data: company } = await supabase
      .from('companies')
      .select('team_id')
      .eq('id', companyId)
      .maybeSingle()
    resolvedTeamId = (company as { team_id: string | null } | null)?.team_id ?? null
  }
  const validTeamId = normalizeTeamId(resolvedTeamId)
  const scopeFilter = validTeamId
    ? `company_id.eq.${companyId},team_id.eq.${validTeamId}`
    : `company_id.eq.${companyId}`
  let grantsQuery = supabase
    .from('capability_grants')
    .select('capability_key, expires_at, source, team_id')
    .in('capability_key', keys as unknown as string[])
    .or(scopeFilter)
  if (onlyConnectorGrants) grantsQuery = grantsQuery.eq('source', 'connector')
  const fallback = await grantsQuery
  return { data: (fallback.data as GrantRow[] | null) ?? null, error: fallback.error }
}

export interface GetCompanyEntitlementsOptions {
  /**
   * The company's team_id when the caller already has it (the dashboard
   * layout reads it off the membership join). Only the direct-read fallback
   * in readGrants uses it, to skip its companies lookup. Pass null for a
   * company without a team.
   */
  teamId?: string | null
}

/**
 * Resolve which PAID capabilities a company currently holds (entitled AND
 * enabled) plus its trial state, in two queries. Used to seed the client
 * CompanyContext so the UI can hide/disable/upsell gated features.
 * Self-hosted holds every local capability outright; the
 * CONNECTOR_CAPABILITIES are read from `source = 'connector'` grants only
 * (see connectorGrantsOnly()).
 */
export async function getCompanyEntitlements(
  supabase: SupabaseClient,
  companyId: string,
  options: GetCompanyEntitlementsOptions = {},
): Promise<CompanyEntitlements> {
  if (isPaywallBypassed()) {
    return {
      capabilities: [...PAID_CAPABILITIES],
      trialEndsAt: null,
      entitlementState: 'paid',
      trialExpiredAt: null,
      multiUser: { state: 'entitled', graceEndsAt: null },
      coverage: null,
      entitledCapabilities: [...PAID_CAPABILITIES],
      disabledConfigKeys: [],
      enabledConfigKeys: [],
    }
  }
  // Fail-closed: never interpolate a non-UUID.
  if (!isUuid(companyId)) {
    return {
      capabilities: [],
      trialEndsAt: null,
      entitlementState: 'none',
      trialExpiredAt: null,
      multiUser: { state: 'frozen', graceEndsAt: null },
      coverage: null,
      entitledCapabilities: [],
      disabledConfigKeys: [],
      enabledConfigKeys: [],
    }
  }
  // Self-hosted: every local capability is held outright; only the connector
  // capabilities among the paid keys are read from grants (written with
  // `source = 'connector'` by the instance's connector sync). Same query
  // below, narrowed to those keys.
  const selfHosted = isSelfHosted()
  // Own-credentials connector keys count as local: the operator runs that
  // upstream themselves (see own-credentials.ts), so they are held outright
  // and never read from grants.
  const selfHostLocal = (k: CapabilityKey) => !isConnectorCapability(k) || hasOwnCredentialsFor(k)
  const localPaid = selfHosted ? PAID_CAPABILITIES.filter(selfHostLocal) : []
  const queriedKeys = selfHosted ? PAID_CAPABILITIES.filter((k) => !selfHostLocal(k)) : PAID_CAPABILITIES

  // All three reads need only companyId, so they run in one wave: this
  // function sits on the dashboard layout's critical path, where each
  // serialized round-trip is latency. The subscription row (members-readable
  // per RLS) distinguishes a churned payer from an expired trial: cancelled
  // subscriptions have their stripe grants deleted, so the grants alone
  // cannot tell the two apart.
  const [{ data: configRows }, { data: subscription }, { data: grants }] = await Promise.all([
    // Every config row, on or off (a handful per company at most): the rows
    // turned off subtract below, the rows turned on reach the capabilities
    // resolver as package switches.
    supabase
      .from('company_capability_config')
      .select('capability_key, enabled')
      .eq('company_id', companyId),
    supabase
      .from('company_subscriptions')
      .select('status')
      .eq('company_id', companyId)
      .maybeSingle(),
    // A self-host serving every connector upstream from its own credentials
    // has nothing to read from grants: skip the read.
    queriedKeys.length > 0
      ? readGrants(supabase, companyId, queriedKeys, options.teamId)
      : Promise.resolve({ data: [] as GrantRow[] }),
  ])

  const now = Date.now()
  const entitled = new Set<string>(localPaid)
  let hasActiveNonTrialGrant = false
  let hasActiveConnectorGrant = false
  let hasActiveStripeGrant = false
  let hasActiveTeamGrant = false
  let hasActiveAgreementGrant = false
  let agreementCoveredUntil: string | null = null
  // multi_user rows feed the derived grace/frozen state below; the rows are
  // already in this read (multi_user is a PAID key), so the state costs no
  // extra query. Self-host never reaches this (multi_user is held outright).
  const multiUserRows: MultiUserGrantRow[] = []
  for (const g of grants ?? []) {
    const row = g as {
      capability_key: string
      expires_at: string | null
      source: string | null
      team_id?: string | null
    }
    // Self-host: a trial-seeded (or any non-connector) row never unlocks a
    // connector capability; see connectorGrantsOnly().
    if (selfHosted && row.source !== 'connector') continue
    if (row.capability_key === CAPABILITY.multi_user) {
      multiUserRows.push({ expires_at: row.expires_at })
    }
    if (!isLiveGrant(row, now)) continue
    entitled.add(row.capability_key)
    if (row.source === 'connector') hasActiveConnectorGrant = true
    // A multi_user grant alone is a seat, not the paid product: it entitles
    // the capability above but never marks the company as paid or covered.
    const covers = grantCoverage(row)
    if (covers === 'trial' || covers === 'seat') continue
    hasActiveNonTrialGrant = true
    if (covers === 'subscription') {
      hasActiveStripeGrant = true
    } else if (covers === 'team') {
      hasActiveTeamGrant = true
    } else {
      hasActiveAgreementGrant = true
      if (row.expires_at && (!agreementCoveredUntil || row.expires_at < agreementCoveredUntil)) {
        agreementCoveredUntil = row.expires_at
      }
    }
  }

  // A row that is not enabled = true turns its key off, as the
  // enabled = false filter this read had before decided.
  const allConfigs = (configRows ?? []) as Array<{ capability_key: string; enabled?: boolean | null }>
  const configs = allConfigs.filter((c) => c.enabled !== true)
  const disabledConfigKeys = configs.map((c) => c.capability_key)
  const enabledConfigKeys = allConfigs.filter((c) => c.enabled === true).map((c) => c.capability_key)
  const entitledCapabilities = PAID_CAPABILITIES.filter((k) => entitled.has(k))

  if (selfHosted) {
    // No trial on a self-host: 'paid' while a connector grant is active,
    // 'none' otherwise (never the hosted trial copy). Explicit disables still
    // apply.
    for (const c of configs) {
      entitled.delete((c as { capability_key: string }).capability_key)
    }
    return {
      capabilities: PAID_CAPABILITIES.filter((k) => entitled.has(k)),
      trialEndsAt: null,
      entitlementState: hasActiveConnectorGrant ? 'paid' : 'none',
      trialExpiredAt: null,
      // multi_user is a local capability: a self-host is never seat-gated.
      multiUser: { state: 'entitled', graceEndsAt: null },
      coverage: null,
      entitledCapabilities,
      disabledConfigKeys,
      enabledConfigKeys,
    }
  }
  // Latest trial expiry across ALL trial rows, expired ones included: this is
  // what tells the UI the trial ENDED. Paying/comped companies are not "on
  // trial" even if the seeded trial rows haven't expired yet: the countdown
  // would nag someone who already converted (trialEndsAtOf).
  const latestTrialExpiry = latestTrialExpiryOf(grants ?? [])
  const trialEndsAt = trialEndsAtOf(grants ?? [], now)

  const subscriptionStatus = (subscription as { status: string | null } | null)?.status ?? null
  let entitlementState: EntitlementState
  let trialExpiredAt: string | null = null
  if (hasActiveNonTrialGrant) {
    entitlementState = 'paid'
  } else if (trialEndsAt) {
    entitlementState = 'trial'
  } else if (subscriptionStatus && !PAYING_SUBSCRIPTION_STATUSES.includes(subscriptionStatus)) {
    entitlementState = 'lapsed_subscription'
  } else if (latestTrialExpiry) {
    entitlementState = 'trial_expired'
    trialExpiredAt = latestTrialExpiry
  } else {
    entitlementState = 'none'
  }

  const multiUser = computeMultiUserState(multiUserRows, now)

  // Subscription first: a Stripe customer who also holds a manual grant still
  // manages their plan in the portal. A live subscription status counts even
  // before its stripe grants land (deferred first charge: status 'trialing').
  let coverage: EntitlementCoverage | null = null
  if (
    hasActiveStripeGrant ||
    (subscriptionStatus !== null && PAYING_SUBSCRIPTION_STATUSES.includes(subscriptionStatus))
  ) {
    coverage = { kind: 'subscription', coveredUntil: null }
  } else if (hasActiveTeamGrant) {
    coverage = { kind: 'team', coveredUntil: null }
  } else if (hasActiveAgreementGrant) {
    coverage = { kind: 'agreement', coveredUntil: agreementCoveredUntil }
  }

  if (entitled.size === 0) {
    return {
      capabilities: [],
      trialEndsAt: null,
      entitlementState,
      trialExpiredAt,
      multiUser,
      coverage,
      entitledCapabilities,
      disabledConfigKeys,
      enabledConfigKeys,
    }
  }

  // Subtract any explicitly-disabled (enablement axis). multi_user is exempt
  // from the config axis by design (see lib/entitlements/multi-user-state.ts),
  // but it is also never written to company_capability_config, so the plain
  // subtraction stays correct for the capabilities list.
  for (const c of configs) {
    entitled.delete((c as { capability_key: string }).capability_key)
  }

  return {
    capabilities: PAID_CAPABILITIES.filter((k) => entitled.has(k)),
    trialEndsAt,
    entitlementState,
    trialExpiredAt,
    multiUser,
    coverage,
    entitledCapabilities,
    disabledConfigKeys,
    enabledConfigKeys,
  }
}

/**
 * When each company's trial ends: CompanyEntitlements.trialEndsAt for many
 * companies at once, read as company_capability_grant_rows reads one (the
 * company's own grants and its team's, paid keys only) but in grouped reads,
 * never one getCompanyEntitlements per company. The caller passes each
 * company's team as it read it. Only the companies on a trial are in the
 * map; none where getCompanyEntitlements gives no trial date (the bypassed
 * paywall, a self-host). A failed read throws.
 */
export async function getCompanyTrialEnds(
  supabase: SupabaseClient,
  companies: ReadonlyArray<{ companyId: string; teamId: string | null }>,
  now = Date.now(),
): Promise<Map<string, string>> {
  const ends = new Map<string, string>()
  if (isPaywallBypassed() || isSelfHosted()) return ends
  const scoped = companies.filter((c) => isUuid(c.companyId))
  const companyIds = [...new Set(scoped.map((c) => c.companyId))]
  const teamIds = [...new Set(scoped.map((c) => normalizeTeamId(c.teamId)).filter((id): id is string => id !== null))]
  if (companyIds.length === 0) return ends

  type Row = GrantRow & { id: string; company_id: string | null }
  const paidKeys = PAID_CAPABILITIES as unknown as string[]
  const pages = await Promise.all([
    ...chunksOf(companyIds, CAPABILITY_SCOPE_CHUNK_SIZE).map((ids) =>
      fetchAllRows<Row>(({ from, to }) =>
        supabase
          .from('capability_grants')
          .select('id, company_id, team_id, capability_key, expires_at, source')
          .in('company_id', ids)
          .in('capability_key', paidKeys)
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ),
    ...chunksOf(teamIds, CAPABILITY_SCOPE_CHUNK_SIZE).map((ids) =>
      fetchAllRows<Row>(({ from, to }) =>
        supabase
          .from('capability_grants')
          .select('id, company_id, team_id, capability_key, expires_at, source')
          .in('team_id', ids)
          .in('capability_key', paidKeys)
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ),
  ])
  // A row that carries both a company and its team comes back from both reads: one copy.
  const rows = new Map(pages.flat().map((row) => [row.id, row]))
  const byCompany = new Map<string, Row[]>()
  const byTeam = new Map<string, Row[]>()
  for (const row of rows.values()) {
    if (row.company_id) byCompany.set(row.company_id, [...(byCompany.get(row.company_id) ?? []), row])
    if (row.team_id) byTeam.set(row.team_id, [...(byTeam.get(row.team_id) ?? []), row])
  }
  for (const company of scoped) {
    const teamId = normalizeTeamId(company.teamId)
    const own = [...(byCompany.get(company.companyId) ?? []), ...(teamId ? (byTeam.get(teamId) ?? []) : [])]
    const endsAt = trialEndsAtOf(own, now)
    if (endsAt) ends.set(company.companyId, endsAt)
  }
  return ends
}
