import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { RegistryUnavailableReason } from '@/lib/company-lookup/types'

const log = createLogger('commitments.ownership-tree')

/**
 * The public ownership tree of a company: who owns it and what it owns, as
 * the public registers say (shareholders read from filings, beneficial owners
 * as Bolagsverket's bands), asked of the extension that provides
 * OWNERSHIP_TREE_SERVICE (the TIC extension today). Core never imports the
 * extension, so the provider is found in the extension registry, as the
 * company lookup finds its provider (lib/company-lookup/registry-lookup.ts).
 *
 * One call answers a whole connected tree, so the group map fetches it once
 * per tree, keeps it in company_ownership_trees and fetches it again only
 * after TREE_REFRESH_DAYS. Nothing here carries a personnummer: the provider
 * drops it before the tree reaches core.
 */
export const OWNERSHIP_TREE_SERVICE = 'fetchOwnershipTree'

/** Days a saved tree is used before the group map fetches it again. */
export const TREE_REFRESH_DAYS = 30

export type PublicTreeNodeKind = 'company' | 'person'

export interface PublicTreeNode {
  /**
   * The node's identity across trees and the books: `org:<10 digits>` for a
   * Swedish legal person, `name:<normalized name>` for any other company,
   * `person:<normalized name>` for a natural person.
   */
  key: string
  kind: PublicTreeNodeKind
  name: string
  /** 10 digits, a Swedish legal person only; never a personnummer. */
  org_number: string | null
  country: string | null
}

export interface PublicTreeEdge {
  owner: string
  owned: string
  capital_pct: number | null
  shares: number | null
  /** Bolagsverket's band for a beneficial owner, when that is all the register says. */
  band: string | null
  /** Where the provider read it, verbatim (a filing kind, a register). */
  source: string | null
  as_of: string | null
}

export interface PublicOwnershipTree {
  nodes: PublicTreeNode[]
  edges: PublicTreeEdge[]
}

export type OwnershipTreeOutcome =
  | { status: 'found'; tree: PublicOwnershipTree }
  | { status: 'not_found' }
  | { status: 'unavailable'; reason: RegistryUnavailableReason }

/** What the provider needs: the org number, and the provider's own id when a snapshot already holds it (saves a search call). */
export interface OwnershipTreeRequest {
  orgNumber: string
  providerCompanyId: string | null
}

/** Lowercase, single spaces, no "(publ)": the key a name merges on. */
export function normalizeOwnerName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\(publ\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function companyNodeKey(orgNumber: string | null, name: string): string {
  return orgNumber ? `org:${orgNumber}` : `name:${normalizeOwnerName(name)}`
}

export function personNodeKey(name: string): string {
  return `person:${normalizeOwnerName(name)}`
}

/** Asks the provider for one company's tree. No provider (extension off, a self-hosted install without it) is not_configured. */
export async function fetchOwnershipTreeFromRegistry(
  request: OwnershipTreeRequest,
  charge: { purpose: 'group_tree'; subject: string | null },
): Promise<OwnershipTreeOutcome> {
  // Loaded on use, as in registry-lookup.ts: a static registry import would
  // pull lib/init toward every importer of this module.
  const { extensionRegistry } = await import('@/lib/extensions/registry')
  const provider = (await extensionRegistry.getAll()).find(
    (ext) => typeof ext.services?.[OWNERSHIP_TREE_SERVICE] === 'function',
  )
  if (!provider) return { status: 'unavailable', reason: 'not_configured' }
  try {
    return (await provider.services![OWNERSHIP_TREE_SERVICE](request, charge)) as OwnershipTreeOutcome
  } catch (err) {
    log.error('ownership tree fetch failed', { provider: provider.id, error: err instanceof Error ? err.message : String(err) })
    return { status: 'unavailable', reason: 'registry_error' }
  }
}

export interface SavedOwnershipTree {
  company_id: string
  fetched_at: string
  tree: PublicOwnershipTree
}

/** The saved trees of these companies, readable by their members (RLS). */
export async function loadOwnershipTrees(supabase: SupabaseClient, companyIds: string[]): Promise<SavedOwnershipTree[]> {
  if (companyIds.length === 0) return []
  return fetchAllRows<SavedOwnershipTree>((range) =>
    supabase
      .from('company_ownership_trees')
      .select('company_id, fetched_at, tree')
      .in('company_id', companyIds)
      .order('company_id', { ascending: true })
      .range(range.from, range.to),
  )
}

export function treeIsFresh(fetchedAt: string, now: Date): boolean {
  return now.getTime() - new Date(fetchedAt).getTime() < TREE_REFRESH_DAYS * 24 * 60 * 60 * 1000
}

/** A company whose tree the group map may fetch: a Swedish legal person that keeps an aktiebok. */
export interface TreeCandidate {
  company_id: string
  org_number: string
  provider_company_id: string | null
}

/**
 * Which candidates need a fetch: no saved tree or one older than
 * TREE_REFRESH_DAYS, and not already a node of a fresh tree (one call answers
 * the whole connected tree, so a subsidiary of a fetched holding is covered).
 */
export function treesToFetch(candidates: readonly TreeCandidate[], saved: readonly SavedOwnershipTree[], now: Date): TreeCandidate[] {
  const fresh = saved.filter((t) => treeIsFresh(t.fetched_at, now))
  const freshCompanies = new Set(fresh.map((t) => t.company_id))
  const covered = new Set(fresh.flatMap((t) => t.tree.nodes.map((n) => n.org_number).filter((o): o is string => Boolean(o))))
  return candidates.filter((c) => !freshCompanies.has(c.company_id) && !covered.has(c.org_number))
}

export type RefreshResult = { fetched: number; skipped: number; stopped: RegistryUnavailableReason | null }

/**
 * Fetches the trees the candidates need, one after the other, so a fetched
 * tree covers the candidates that follow in it. Saved with the service client
 * (members may read a tree, nobody writes one but this). Stops at the first
 * unavailable answer: a spent budget or a provider that is down answers every
 * following call the same way.
 */
export async function refreshOwnershipTrees(
  service: SupabaseClient,
  candidates: readonly TreeCandidate[],
  saved: readonly SavedOwnershipTree[],
  options: { now: Date; subject: string | null; fetchTree?: typeof fetchOwnershipTreeFromRegistry },
): Promise<RefreshResult> {
  const fetchTree = options.fetchTree ?? fetchOwnershipTreeFromRegistry
  const known = [...saved]
  let fetched = 0
  let skipped = 0
  for (const candidate of candidates) {
    if (treesToFetch([candidate], known, options.now).length === 0) {
      skipped++
      continue
    }
    const outcome = await fetchTree(
      { orgNumber: candidate.org_number, providerCompanyId: candidate.provider_company_id },
      { purpose: 'group_tree', subject: options.subject },
    )
    if (outcome.status === 'unavailable') return { fetched, skipped, stopped: outcome.reason }
    const tree: PublicOwnershipTree = outcome.status === 'found' ? outcome.tree : { nodes: [], edges: [] }
    const fetchedAt = options.now.toISOString()
    const { error } = await service
      .from('company_ownership_trees')
      .upsert({ company_id: candidate.company_id, source: 'tic', fetched_at: fetchedAt, tree }, { onConflict: 'company_id' })
    if (error) throw new Error(`company_ownership_trees write failed: ${error.message}`)
    known.push({ company_id: candidate.company_id, fetched_at: fetchedAt, tree })
    fetched++
  }
  return { fetched, skipped, stopped: null }
}
