import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { createServiceClient } from '@/lib/supabase/server'
import { commitmentsEnabledFor } from '@/lib/env/commitments-switch'
import { isBolagetRegistersEnabled } from '@/lib/env/bolaget-switch'
import { isEntityType, keepsShareRegister } from '@/lib/company/entity-type'
import { isLegalPersonOrgNumber, orgNumberKey } from '@/lib/invariants/org-number'
import { aktiebokComplete, loadShareRegisterData } from '@/lib/bolaget/share-register'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { OperationOutcome } from '@/lib/operations/types'
import { readOwnEngagements } from '@/lib/company-lookup/own-engagements'
import type { EnrichmentCompanyRole } from '@/lib/company-lookup/types'
import {
  companyNodeKey,
  loadOwnershipTrees,
  normalizeOwnerName,
  personNodeKey,
  refreshOwnershipTrees,
  treesToFetch,
  type RefreshResult,
  type SavedOwnershipTree,
  type TreeCandidate,
} from './ownership-tree'

const log = createLogger('commitments.group-map')

/**
 * The group map (Företaget > Koncern): the reader's companies, the people and
 * companies that own them and what they own, merged from three sources.
 *
 * - The aktiebok of each company in Accounted: its own register, the record
 *   of who holds its shares (ABL 5 kap).
 * - company_group_links: what a person added that no register here holds (a
 *   company outside Accounted, a foreign company, a share the registers do
 *   not show).
 * - The public ownership tree (ownership-tree.ts): what the public registers
 *   say, fetched once per tree and kept for 30 days.
 *
 * Who owns a company in Accounted comes from one of them: the aktiebok when
 * it holds every share (aktiebokComplete), else the public registers when
 * they name any owner, else what the aktiebok holds; an added link always
 * stays. A link shows the aktiebok's share first, then an added link's, then
 * the public one; it is public_only when only the registers name it. Nothing
 * is posted and nothing is eliminated: this is a map, not group accounts.
 */

/** The most companies one map reads: a person with more is a firm, whose map is the active company's own tree. */
export const GROUP_MAP_MAX_COMPANIES = 40

export type GroupMapSourceKind = 'aktiebok' | 'group_link' | 'public'

export interface GroupMapSource {
  kind: GroupMapSourceKind
  capital_pct: number | null
  votes_pct: number | null
  shares: number | null
  /** The public band of a beneficial owner, when that is all the register says. */
  band: string | null
  /** For a public source: what the provider read (a filing kind, a register), verbatim. */
  label: string | null
  as_of: string | null
  /** The company whose aktiebok or group link holds it, or whose public tree named it. */
  company_id: string
  group_link_id: string | null
}

export interface GroupMapNode {
  key: string
  kind: 'company' | 'person'
  name: string
  /** A Swedish legal person's org number; never a personnummer. */
  org_number: string | null
  country: string | null
  /** The company in Accounted, when the reader is a member of it. */
  company_id: string | null
  entity_type: string | null
  active: boolean
  /**
   * A company not in Accounted that the reader holds a BankID role in: the
   * opaque id the add journey prefills from (`/onboarding?pick=`). Never the
   * org number, which for a sole trader is a personnummer.
   */
  pick?: string | null
}

export interface GroupMapEdge {
  key: string
  owner: string
  owned: string
  capital_pct: number | null
  votes_pct: number | null
  shares: number | null
  band: string | null
  /** No aktiebok entry and no added link: only the public registers name it. */
  public_only: boolean
  sources: GroupMapSource[]
}

export interface GroupMap {
  nodes: GroupMapNode[]
  edges: GroupMapEdge[]
  /** When the oldest saved public tree in the map was fetched; null when none was. */
  public_fetched_at: string | null
  /** Companies whose public tree is missing or older than 30 days. */
  trees_due: number
}

export interface MapCompany {
  id: string
  name: string
  org_number: string | null
  entity_type: string | null
  provider_company_id: string | null
}

export interface MapHolder {
  company_id: string
  name: string
  kind: 'person' | 'company'
  org_number: string | null
  capital_pct: number
  votes_pct: number
  shares: number
}

export interface MapGroupLink {
  id: string
  company_id: string
  relation: 'parent' | 'subsidiary' | 'associate'
  counterparty_name: string
  counterparty_org_number: string | null
  ownership_percent: number | null
  voting_percent: number | null
  valid_from: string | null
}

export interface MergeInput {
  /** The companies the map is about, the active one among them. */
  companies: readonly MapCompany[]
  /** Every company the reader is a member of: a node that is one of them opens it. */
  memberCompanies: readonly MapCompany[]
  activeCompanyId: string
  holders: readonly MapHolder[]
  groupLinks: readonly MapGroupLink[]
  trees: readonly SavedOwnershipTree[]
  /** A firm's team: keep only what is linked to the active company. */
  onlyActiveComponent: boolean
  /**
   * The companies whose aktiebok holds every share (aktiebokComplete): their
   * owners come from the aktiebok alone, never from the public registers.
   */
  completeRegisters?: ReadonlySet<string>
}

/** A Swedish legal person's 10-digit number, or null (a sole trader's number is a personnummer and never a key). */
function legalOrg(raw: string | null | undefined): string | null {
  const key = orgNumberKey(raw ?? null)
  return key && isLegalPersonOrgNumber(key) ? key : null
}

function companyKey(c: Pick<MapCompany, 'id' | 'name' | 'org_number'>): string {
  const org = legalOrg(c.org_number)
  return org ? companyNodeKey(org, c.name) : `company:${c.id}`
}

function sourceRank(kind: GroupMapSourceKind): number {
  return kind === 'aktiebok' ? 0 : kind === 'group_link' ? 1 : 2
}

/** The map from its sources. Pure: everything it needs is in `input`. */
export function mergeGroupMap(input: MergeInput): Omit<GroupMap, 'trees_due'> {
  const nodes = new Map<string, GroupMapNode>()
  const edgeSources = new Map<string, { owner: string; owned: string; sources: GroupMapSource[] }>()
  const memberByOrg = new Map<string, MapCompany>()
  for (const c of input.memberCompanies) {
    const org = legalOrg(c.org_number)
    if (org) memberByOrg.set(org, c)
  }

  const addNode = (node: Omit<GroupMapNode, 'company_id' | 'entity_type' | 'active'> & Partial<GroupMapNode>): string => {
    const member = node.org_number ? memberByOrg.get(node.org_number) : undefined
    const existing = nodes.get(node.key)
    const companyId = existing?.company_id ?? node.company_id ?? member?.id ?? null
    nodes.set(node.key, {
      key: node.key,
      kind: node.kind,
      // A company in Accounted keeps the name it has here.
      name: existing?.company_id ? existing.name : member?.name ?? node.name ?? existing?.name,
      org_number: existing?.org_number ?? node.org_number,
      country: existing?.country ?? node.country,
      company_id: companyId,
      entity_type: existing?.entity_type ?? node.entity_type ?? member?.entity_type ?? null,
      active: companyId === input.activeCompanyId,
    })
    return node.key
  }
  const addSource = (owner: string, owned: string, source: GroupMapSource) => {
    if (owner === owned) return
    const key = `${owner}>${owned}`
    const entry = edgeSources.get(key) ?? { owner, owned, sources: [] }
    // One public source per link: two trees that both reach it say the same.
    if (source.kind === 'public' && entry.sources.some((s) => s.kind === 'public')) return
    entry.sources.push(source)
    edgeSources.set(key, entry)
  }

  for (const c of input.companies) {
    addNode({ key: companyKey(c), kind: 'company', name: c.name, org_number: legalOrg(c.org_number), country: 'SE', company_id: c.id, entity_type: c.entity_type })
  }
  const keyOfCompanyId = new Map<string, string>()
  for (const c of input.companies) keyOfCompanyId.set(c.id, companyKey(c))

  for (const h of input.holders) {
    const owned = keyOfCompanyId.get(h.company_id)
    if (!owned) continue
    // A company holder stays a company without a Swedish number (a foreign AG, a Ltd): keyed by its name then.
    const org = h.kind === 'company' ? legalOrg(h.org_number) : null
    const owner = h.kind === 'company'
      ? addNode({ key: companyNodeKey(org, h.name), kind: 'company', name: h.name, org_number: org, country: org ? 'SE' : null })
      : addNode({ key: personNodeKey(h.name), kind: 'person', name: h.name, org_number: null, country: null })
    addSource(owner, owned, { kind: 'aktiebok', capital_pct: h.capital_pct, votes_pct: h.votes_pct, shares: h.shares, band: null, label: null, as_of: null, company_id: h.company_id, group_link_id: null })
  }

  for (const g of input.groupLinks) {
    const self = keyOfCompanyId.get(g.company_id)
    if (!self) continue
    const org = legalOrg(g.counterparty_org_number)
    const other = addNode({ key: companyNodeKey(org, g.counterparty_name), kind: 'company', name: g.counterparty_name, org_number: org, country: org ? 'SE' : null })
    const [owner, owned] = g.relation === 'parent' ? [other, self] : [self, other]
    addSource(owner, owned, {
      kind: 'group_link',
      capital_pct: g.ownership_percent,
      votes_pct: g.voting_percent,
      shares: null,
      band: null,
      label: null,
      as_of: g.valid_from,
      company_id: g.company_id,
      group_link_id: g.id,
    })
  }

  for (const t of input.trees) {
    for (const n of t.tree.nodes) addNode({ key: n.key, kind: n.kind, name: n.name, org_number: n.org_number, country: n.country })
    for (const e of t.tree.edges) {
      // A register that names an owner without a count (SCB's group register) stores 0 shares: that is unknown, not none.
      const shares = e.shares === 0 && e.capital_pct === null ? null : e.shares
      addSource(e.owner, e.owned, { kind: 'public', capital_pct: e.capital_pct, votes_pct: null, shares, band: e.band, label: e.source, as_of: e.as_of, company_id: t.company_id, group_link_id: null })
    }
  }

  // One person named twice as an owner of the same company (a filing with fewer of the names than the
  // register of beneficial owners, often without a first name the person does not go by): every part
  // of the shorter name is in the longer one and the last name is the same. The two become one, under
  // the longer name. Two different people never pass: neither name holds the other's every part
  // (Erik Johan and Erik Peter Andersson), or both state a share and the shares differ.
  const nameParts = (key: string) => normalizeOwnerName(nodes.get(key)?.name ?? '').split(' ').filter(Boolean)
  const sameOwner = (short: string[], long: string[]) =>
    short.length >= 2 && short.length < long.length && short[short.length - 1] === long[long.length - 1] && short.every((p) => long.includes(p))
  const figure = (x: GroupMapSource) => x.capital_pct ?? x.shares
  const sharesAgree = (a: readonly GroupMapSource[], b: readonly GroupMapSource[]) => {
    const fa = a.map(figure).find((v) => v !== null) ?? null
    const fb = b.map(figure).find((v) => v !== null) ?? null
    return fa === null || fb === null || fa === fb
  }
  const informative = (x: GroupMapSource) => (x.capital_pct !== null ? 3 : x.shares !== null ? 2 : x.band ? 1 : 0)
  const personOwners = new Map<string, string[]>()
  for (const e of edgeSources.values()) {
    if (nodes.get(e.owner)?.kind === 'person') personOwners.set(e.owned, [...(personOwners.get(e.owned) ?? []), e.owner])
  }
  for (const [owned, owners] of personOwners) {
    for (const short of owners) {
      const from = edgeSources.get(`${short}>${owned}`)
      if (!from) continue
      const long = owners.find((o) => {
        const other = edgeSources.get(`${o}>${owned}`)
        return o !== short && other !== undefined && sameOwner(nameParts(short), nameParts(o)) && sharesAgree(from.sources, other.sources)
      })
      if (!long) continue
      const into = edgeSources.get(`${long}>${owned}`)!
      const merged = [...into.sources, ...from.sources]
      // Still one public source per link: the one that says the most.
      const publics = merged.filter((x) => x.kind === 'public').sort((a, b) => informative(b) - informative(a))
      into.sources = [...merged.filter((x) => x.kind !== 'public'), ...publics.slice(0, 1)]
      edgeSources.delete(`${short}>${owned}`)
    }
  }

  // Who owns a company of the reader's comes from one source: its aktiebok when that holds every
  // share; else the public registers, when they name any owner; else what the aktiebok holds. A
  // group link (what a person added) always stays. Two sources are never shown side by side, so an
  // owner from an older filing never stands next to the aktiebok's.
  const companyOfKey = new Map<string, string>()
  for (const c of input.companies) companyOfKey.set(companyKey(c), c.id)
  const complete = input.completeRegisters ?? new Set<string>()
  const incoming = new Map<string, string[]>()
  for (const [key, e] of edgeSources) incoming.set(e.owned, [...(incoming.get(e.owned) ?? []), key])
  for (const [owned, keys] of incoming) {
    const companyId = companyOfKey.get(owned)
    if (!companyId) continue
    const hasPublic = keys.some((k) => edgeSources.get(k)!.sources.some((s) => s.kind === 'public'))
    const drop: GroupMapSourceKind | null = complete.has(companyId) ? 'public' : hasPublic ? 'aktiebok' : null
    if (!drop) continue
    for (const k of keys) {
      const entry = edgeSources.get(k)!
      entry.sources = entry.sources.filter((s) => s.kind !== drop)
      if (entry.sources.length === 0) edgeSources.delete(k)
    }
  }

  // A beneficial owner (a band from the register, no count) is about control, which runs through the
  // company's owners: beside an owner with a known share, or a company that owns it, drawing it as one
  // more owner would count the ownership twice. It stays when the bands are all the registers say.
  const bandOnly = (e: { sources: GroupMapSource[] }) => e.sources.every((x) => x.kind === 'public' && x.capital_pct === null && x.shares === null && x.band !== null)
  const into = new Map<string, string[]>()
  for (const [key, e] of edgeSources) into.set(e.owned, [...(into.get(e.owned) ?? []), key])
  for (const keys of into.values()) {
    const owners = keys.map((k) => edgeSources.get(k)!)
    const firmer = owners.some((e) => !bandOnly(e) && (e.sources.some((x) => x.capital_pct !== null || x.shares !== null || x.kind !== 'public') || nodes.get(e.owner)?.kind === 'company'))
    if (!firmer) continue
    for (const k of keys) if (bandOnly(edgeSources.get(k)!)) edgeSources.delete(k)
  }

  // A register that names a company's owner with no figure at all (SCB's group register names the
  // group's top company as the owner of every company in it) says what the chain already shows: when
  // that owner reaches the company through other links, the line would only draw it twice.
  const figureless = (e: { sources: GroupMapSource[] }) => e.sources.every((x) => x.kind === 'public' && x.capital_pct === null && x.shares === null && !x.band)
  const reachesWithout = (from: string, to: string, skip: string): boolean => {
    const seen = new Set<string>([from])
    const queue = [from]
    while (queue.length > 0) {
      const at = queue.shift()!
      for (const [k, e] of edgeSources) {
        if (k === skip || e.owner !== at || seen.has(e.owned)) continue
        if (e.owned === to) return true
        seen.add(e.owned)
        queue.push(e.owned)
      }
    }
    return false
  }
  for (const [k, e] of [...edgeSources]) if (figureless(e) && reachesWithout(e.owner, e.owned, k)) edgeSources.delete(k)

  let edges: GroupMapEdge[] = [...edgeSources.entries()].map(([key, e]) => {
    const sources = [...e.sources].sort((a, b) => sourceRank(a.kind) - sourceRank(b.kind))
    const withPct = sources.find((s) => s.capital_pct !== null)
    return {
      key,
      owner: e.owner,
      owned: e.owned,
      capital_pct: withPct?.capital_pct ?? null,
      votes_pct: sources.find((s) => s.votes_pct !== null)?.votes_pct ?? null,
      shares: withPct ? null : sources.find((s) => s.shares !== null)?.shares ?? null,
      band: withPct || sources.some((s) => s.shares !== null) ? null : sources.find((s) => s.band)?.band ?? null,
      public_only: sources.every((s) => s.kind === 'public'),
      sources,
    }
  })

  // The map keeps what links to the reader's companies (to the active one only in a firm's team):
  // an owner whose every link was left out above, and what only it led to, goes with it.
  const startKeys = input.onlyActiveComponent
    ? [keyOfCompanyId.get(input.activeCompanyId)].filter((k): k is string => Boolean(k))
    : input.companies.map((c) => companyKey(c))
  const reach = new Set<string>(startKeys)
  let grew = true
  while (grew) {
    grew = false
    for (const e of edges) {
      if (reach.has(e.owner) !== reach.has(e.owned)) {
        reach.add(e.owner)
        reach.add(e.owned)
        grew = true
      }
    }
  }
  const kept = [...nodes.values()].filter((n) => reach.has(n.key))
  edges = edges.filter((e) => reach.has(e.owner) && reach.has(e.owned))

  const fetched = input.trees.map((t) => t.fetched_at).sort()
  return { nodes: kept, edges, public_fetched_at: fetched[0] ?? null }
}

/** A company that can have a public ownership tree: a Swedish legal person whose form keeps an aktiebok. */
export function treeCandidates(companies: readonly MapCompany[], activeCompanyId: string): TreeCandidate[] {
  const out: TreeCandidate[] = []
  for (const c of companies) {
    const org = legalOrg(c.org_number)
    if (!org || !isEntityType(c.entity_type) || !keepsShareRegister(c.entity_type)) continue
    out.push({ company_id: c.id, org_number: org, provider_company_id: c.provider_company_id })
  }
  // The active company first: its tree usually covers the rest.
  return out.sort((a, b) => Number(b.company_id === activeCompanyId) - Number(a.company_id === activeCompanyId))
}

interface MembershipCompany {
  id: string
  name: string | null
  org_number: string | null
  entity_type: string | null
  team_id: string | null
  archived_at: string | null
  provider_company_id: string | number | null
}

/** PostgREST types a to-one embed as a list when the client has no schema types; one company either way. */
interface MembershipRow {
  company: MembershipCompany | MembershipCompany[] | null
}

interface Scope {
  companies: MapCompany[]
  memberCompanies: MapCompany[]
  onlyActiveComponent: boolean
}

export interface GroupMapContext {
  supabase: SupabaseClient
  companyId: string
  userId: string
}

/**
 * The companies the map covers: every company of the active company's team
 * the reader is a member of (one owner's companies), or, in a firm's team,
 * the active company and what links to it. Without a team, the reader's
 * companies.
 */
async function loadScope(ctx: GroupMapContext): Promise<Scope> {
  const [memberships, team] = await Promise.all([
    fetchAllRows<MembershipRow>((range) =>
      ctx.supabase
        .from('company_members')
        .select('company:company_id ( id, name, org_number, entity_type, team_id, archived_at, provider_company_id:tic_snapshot->>companyId )')
        .eq('user_id', ctx.userId)
        .order('company_id', { ascending: true })
        .range(range.from, range.to),
    ),
    ctx.supabase.from('companies').select('team_id, team:team_id ( kind )').eq('id', ctx.companyId).maybeSingle(),
  ])
  if (team.error) throw new Error(`companies read failed: ${team.error.message}`)
  const teamRow = team.data as { team_id: string | null; team: { kind: string | null } | null } | null
  const rows = memberships
    .map((m) => (Array.isArray(m.company) ? m.company[0] ?? null : m.company))
    .filter((c): c is MembershipCompany => Boolean(c) && !c!.archived_at)
  const toCompany = (c: MembershipCompany): MapCompany => ({
    id: c.id,
    name: c.name ?? '',
    org_number: c.org_number,
    entity_type: c.entity_type,
    provider_company_id: c.provider_company_id === null || c.provider_company_id === undefined ? null : String(c.provider_company_id),
  })
  const memberCompanies = rows.map(toCompany)
  const teamId = teamRow?.team_id ?? null
  const inScope = rows.filter((c) => c.id === ctx.companyId || (teamId !== null && c.team_id === teamId) || teamId === null)
  const ordered = [...inScope].sort((a, b) => Number(b.id === ctx.companyId) - Number(a.id === ctx.companyId)).slice(0, GROUP_MAP_MAX_COMPANIES)
  return { companies: ordered.map(toCompany), memberCompanies, onlyActiveComponent: teamRow?.team?.kind === 'byra' }
}

async function loadHolders(ctx: GroupMapContext, companies: readonly MapCompany[]): Promise<{ holders: MapHolder[]; completeRegisters: Set<string> }> {
  const readable = companies.filter((c) => isEntityType(c.entity_type) && keepsShareRegister(c.entity_type) && isBolagetRegistersEnabled(c.id))
  const today = todayIsoStockholm(new Date())
  const perCompany = await Promise.all(
    readable.map(async (c) => {
      const data = await loadShareRegisterData({ supabase: ctx.supabase, companyId: c.id, userId: ctx.userId, log }, today)
      const holders = data.summary.holders.flatMap((h): MapHolder[] => {
        const party = data.parties.get(h.party_id)
        if (!party) return []
        return [{
          company_id: c.id,
          name: party.name,
          kind: party.kind === 'person' ? 'person' : 'company',
          org_number: party.org_number,
          capital_pct: h.capital_pct,
          votes_pct: h.votes_pct,
          shares: h.shares,
        }]
      })
      return { companyId: c.id, holders, complete: aktiebokComplete(data) }
    }),
  )
  return {
    holders: perCompany.flatMap((p) => p.holders),
    completeRegisters: new Set(perCompany.filter((p) => p.complete).map((p) => p.companyId)),
  }
}

async function loadGroupLinks(ctx: GroupMapContext, companies: readonly MapCompany[]): Promise<MapGroupLink[]> {
  const ids = companies.filter((c) => commitmentsEnabledFor(c.id)).map((c) => c.id)
  if (ids.length === 0) return []
  const today = todayIsoStockholm()
  const rows = await fetchAllRows<MapGroupLink & { valid_to: string | null; ownership_percent: number | string | null; voting_percent: number | string | null }>((range) =>
    ctx.supabase
      .from('company_group_links')
      .select('id, company_id, relation, counterparty_name, counterparty_org_number, ownership_percent, voting_percent, valid_from, valid_to')
      .in('company_id', ids)
      .order('id', { ascending: true })
      .range(range.from, range.to),
  )
  return rows
    .filter((r) => !r.valid_to || r.valid_to >= today)
    .map((r) => ({
      ...r,
      ownership_percent: r.ownership_percent === null ? null : Number(r.ownership_percent),
      voting_percent: r.voting_percent === null ? null : Number(r.voting_percent),
    }))
}

/** Each company not in Accounted gets the pick of the reader's BankID role in it, when there is one. */
export function withAddPicks(nodes: readonly GroupMapNode[], roles: ReadonlyArray<Pick<EnrichmentCompanyRole, 'companyId' | 'companyRegistrationNumber'>>): GroupMapNode[] {
  const pickByOrg = new Map<string, string>()
  for (const r of roles) {
    const key = orgNumberKey(r.companyRegistrationNumber)
    if (key) pickByOrg.set(key, String(r.companyId))
  }
  return nodes.map((n) => {
    if (n.kind !== 'company' || n.company_id || !n.org_number) return n
    const key = orgNumberKey(n.org_number)
    return { ...n, pick: (key && pickByOrg.get(key)) ?? null }
  })
}

/** The group map for the reader, from the active company. */
export async function loadGroupMap(ctx: GroupMapContext, now: Date = new Date()): Promise<OperationOutcome<GroupMap>> {
  if (!commitmentsEnabledFor(ctx.companyId)) return { ok: false, code: 'COMMITMENTS_UNAVAILABLE' }
  const scope = await loadScope(ctx)
  const ids = scope.companies.map((c) => c.id)
  const [{ holders, completeRegisters }, groupLinks, trees] = await Promise.all([
    loadHolders(ctx, scope.companies),
    loadGroupLinks(ctx, scope.companies),
    loadOwnershipTrees(ctx.supabase, ids),
  ])
  const merged = mergeGroupMap({ ...scope, activeCompanyId: ctx.companyId, holders, groupLinks, trees, completeRegisters })
  const due = treesToFetch(treeCandidates(scope.companies, ctx.companyId), trees, now).length
  // The roles came with the reader's BankID and are stored: no Lens call.
  const outside = merged.nodes.some((n) => n.kind === 'company' && !n.company_id && n.org_number)
  const roles = outside ? (await readOwnEngagements(createServiceClient(), ctx.userId)).roles : []
  return { ok: true, data: { ...merged, nodes: withAddPicks(merged.nodes, roles), trees_due: due } }
}

/**
 * Fetches the public trees the map is missing or holds for more than 30
 * days, then answers the map. Each tree is one Lens call under the group_tree
 * budget (lib/tic-budget); a fetched tree covers the companies in it.
 */
export async function refreshGroupMap(
  ctx: GroupMapContext,
  now: Date = new Date(),
  options: { refresh?: typeof refreshOwnershipTrees } = {},
): Promise<OperationOutcome<GroupMap & { refresh: RefreshResult }>> {
  if (!commitmentsEnabledFor(ctx.companyId)) return { ok: false, code: 'COMMITMENTS_UNAVAILABLE' }
  const scope = await loadScope(ctx)
  const saved = await loadOwnershipTrees(ctx.supabase, scope.companies.map((c) => c.id))
  const refresh = options.refresh ?? refreshOwnershipTrees
  const result = await refresh(createServiceClient(), treeCandidates(scope.companies, ctx.companyId), saved, { now, subject: ctx.userId })
  const map = await loadGroupMap(ctx, now)
  if (!map.ok) return map
  if (map.dryRun) throw new Error('group map read without data')
  return { ok: true, data: { ...map.data, refresh: result } }
}
