/**
 * Whether a feature that rolls out per company is on for a company: the one
 * definition every switch asks (registry.ts lists them).
 *
 * On when the feature's environment allow-list names the company or is `*`,
 * OR when company_features holds an enabled row for the company under the
 * feature's key. The variable is the default and the table only adds: a row
 * never switches off a company the variable names, and with the table empty
 * every switch answers as its variable alone says.
 *
 * The table is read from a snapshot in memory, so a switch stays a
 * synchronous call and a request costs no query. load.ts fills it on the
 * server: once when the server process starts (instrumentation.ts), then
 * again in the background whenever a read finds it older than
 * COMPANY_FEATURES_TTL_MS. A flip in the table therefore reaches every
 * running server within about a minute, and no deploy. Where nothing loads it
 * (a browser bundle, a script, a unit test) the snapshot stays empty and the
 * variables decide alone.
 *
 * The snapshot and the loader live on globalThis (lib/global-singleton.ts):
 * the instrumentation hook loads the table through its own copy of this
 * module, and a route reads through another, so module-level state filled at
 * start was never seen by a route and every row read as off.
 *
 * Isomorphic: this file imports nothing from the server.
 */
import { globalSingleton } from '@/lib/global-singleton'
import { COMPANY_FEATURES, type CompanyFeatureKey } from './registry'

type Env = Readonly<Record<string, string | undefined>>

/** `'all'` for every company, else the company ids (lowercased, each once). */
export type CompanyRollout = 'all' | string[]

/** How old the snapshot may be before a read asks for a fresh one. */
export const COMPANY_FEATURES_TTL_MS = 60_000

/**
 * The one parse of a company allow-list variable: unset or blank = nobody,
 * one of `allTokens` (default `*`) = every company, else the comma-separated
 * ids, lowercased and each once.
 */
export function parseCompanyAllowlist(raw: string | undefined, allTokens: readonly string[] = ['*']): CompanyRollout {
  const value = raw?.trim().toLowerCase()
  if (!value) return []
  if (allTokens.includes(value)) return 'all'
  return [...new Set(value.split(',').map((id) => id.trim()).filter(Boolean))]
}

/** What the feature's environment variable alone says. */
export function envCompanyRollout(key: CompanyFeatureKey, env: Env = process.env): CompanyRollout {
  const feature: { env: string; allTokens?: readonly string[] } = COMPANY_FEATURES[key]
  return parseCompanyAllowlist(env[feature.env], feature.allTokens)
}

// ---------------------------------------------------------------------------
// The table snapshot
// ---------------------------------------------------------------------------

interface Snapshot {
  byFeature: ReadonlyMap<string, ReadonlySet<string>>
  loadedAt: number
}

const NONE: ReadonlySet<string> = new Set()

interface SnapshotState {
  snapshot: Snapshot | null
  refresher: (() => void) | null
}

/** One per process, shared by every copy of this module. */
const state = globalSingleton<SnapshotState>('companyFeatures', () => ({ snapshot: null, refresher: null }))

/** Replaces the snapshot with the enabled rows of company_features. */
export function setCompanyFeatureRows(
  rows: ReadonlyArray<{ company_id: string; feature_key: string }>,
  now: number = Date.now(),
): void {
  const byFeature = new Map<string, Set<string>>()
  for (const row of rows) {
    const companies = byFeature.get(row.feature_key) ?? new Set<string>()
    companies.add(row.company_id.toLowerCase())
    byFeature.set(row.feature_key, companies)
  }
  state.snapshot = { byFeature, loadedAt: now }
}

/**
 * A load that failed: keep what the snapshot holds (nothing, before the first
 * load) and wait a full TTL before the next try, so a missing table or a
 * database that is down is not asked on every read.
 */
export function keepCompanyFeatureRows(now: number = Date.now()): void {
  state.snapshot = { byFeature: state.snapshot?.byFeature ?? new Map(), loadedAt: now }
}

/** The server's loader (load.ts), called when a read finds the snapshot stale. It must not throw. */
export function registerCompanyFeaturesRefresher(refresh: (() => void) | null): void {
  state.refresher = refresh
}

/** For tests: forget the snapshot and the loader. */
export function resetCompanyFeatureSnapshot(): void {
  state.snapshot = null
  state.refresher = null
}

/** Whether the snapshot is missing or older than the TTL. */
export function companyFeaturesStale(now: number = Date.now()): boolean {
  return !state.snapshot || now - state.snapshot.loadedAt > COMPANY_FEATURES_TTL_MS
}

/** The companies the table switched the feature on for (lowercased ids). */
function tableCompanies(key: CompanyFeatureKey): ReadonlySet<string> {
  if (state.refresher && companyFeaturesStale()) state.refresher()
  return state.snapshot?.byFeature.get(key) ?? NONE
}

/** Whether company_features alone switched the feature on for this company. */
export function companyFeatureInTable(key: CompanyFeatureKey, companyId: string | null | undefined): boolean {
  if (!companyId) return false
  return tableCompanies(key).has(companyId.toLowerCase())
}

// ---------------------------------------------------------------------------
// The answers
// ---------------------------------------------------------------------------

/** Whether the feature is on for this company: its variable names it (or is `*`), or the table does. */
export function companyFeatureOn(
  key: CompanyFeatureKey,
  companyId: string | null | undefined,
  env: Env = process.env,
): boolean {
  if (!companyId) return false
  const rollout = envCompanyRollout(key, env)
  if (rollout === 'all' || rollout.includes(companyId.toLowerCase())) return true
  return companyFeatureInTable(key, companyId)
}

/**
 * Every company the feature is on for: `'all'` when the variable is `*`,
 * else the variable's companies and the table's, each once. Crons walk this
 * list; "does any company have it" is `rollout === 'all' || rollout.length > 0`.
 */
export function companyFeatureRollout(key: CompanyFeatureKey, env: Env = process.env): CompanyRollout {
  const rollout = envCompanyRollout(key, env)
  if (rollout === 'all') return 'all'
  const table = tableCompanies(key)
  if (table.size === 0) return rollout
  return [...new Set([...rollout, ...table])]
}

/** Whether the feature is on for any company. */
export function companyFeatureConfigured(key: CompanyFeatureKey, env: Env = process.env): boolean {
  const rollout = companyFeatureRollout(key, env)
  return rollout === 'all' || rollout.length > 0
}
