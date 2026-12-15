import type { GroupMapEdge, GroupMapNode } from './group-map'

/**
 * What the Koncern map draws of a company with many owners: its largest
 * owners one by one, and the rest on one card that opens them as a list. The
 * list view and the details show every owner; only the map groups. Pure.
 */

/** Owners of one company the map draws one by one, besides the reader's own companies and a majority owner. */
export const MAP_OWNERS_SHOWN = 4

export interface OwnersGroup {
  /** The card's key: one per company whose smaller owners it stands for. */
  key: string
  /** The company they own. */
  owned: string
  /** The owners it stands for, largest share first. */
  owners: string[]
  /** The links it stands for, in the same order. */
  edges: string[]
  /** Their capital shares added up; null when none is known. */
  capital_pct: number | null
  /** Every link it stands for is public data only. */
  public_only: boolean
}

export interface MapView {
  /** The cards drawn one by one. */
  nodes: GroupMapNode[]
  /** The lines drawn one by one. */
  edges: GroupMapEdge[]
  groups: OwnersGroup[]
}

/**
 * Which of two owners of one company holds more: the larger capital share, and where neither share is
 * known, the larger number of shares (a register that lists shares only). Owners of one company only:
 * share counts in different companies do not compare.
 */
export function byHolding(a: Pick<GroupMapEdge, 'capital_pct' | 'shares'>, b: Pick<GroupMapEdge, 'capital_pct' | 'shares'>): number {
  return (b.capital_pct ?? -1) - (a.capital_pct ?? -1) || (b.shares ?? -1) - (a.shares ?? -1)
}

export function groupSmallOwners(nodes: readonly GroupMapNode[], edges: readonly GroupMapEdge[], shown: number = MAP_OWNERS_SHOWN): MapView {
  const byKey = new Map(nodes.map((n) => [n.key, n]))
  const incoming = new Map<string, GroupMapEdge[]>()
  for (const e of edges) incoming.set(e.owned, [...(incoming.get(e.owned) ?? []), e])

  const hiddenEdges = new Set<string>()
  const groups: OwnersGroup[] = []
  for (const [owned, list] of incoming) {
    // Grouping one owner saves nothing: a company shows every owner up to one past the limit.
    if (list.length <= shown + 1) continue
    const name = (e: GroupMapEdge) => byKey.get(e.owner)?.name ?? ''
    const sorted = [...list].sort((a, b) => byHolding(a, b) || name(a).localeCompare(name(b), 'sv'))
    const keep = new Set(sorted.slice(0, shown).map((e) => e.key))
    // The reader's own companies and a majority owner always keep their card: they make the group.
    for (const e of sorted) if (byKey.get(e.owner)?.company_id || (e.capital_pct ?? 0) > 50) keep.add(e.key)
    const rest = sorted.filter((e) => !keep.has(e.key))
    if (rest.length < 2) continue
    for (const e of rest) hiddenEdges.add(e.key)
    const known = rest.filter((e) => e.capital_pct !== null)
    groups.push({
      key: `owners:${owned}`,
      owned,
      owners: rest.map((e) => e.owner),
      edges: rest.map((e) => e.key),
      capital_pct: known.length > 0 ? known.reduce((sum, e) => sum + e.capital_pct!, 0) : null,
      public_only: rest.every((e) => e.public_only),
    })
  }

  const visibleEdges = edges.filter((e) => !hiddenEdges.has(e.key))
  const linked = new Set(visibleEdges.flatMap((e) => [e.owner, e.owned]))
  // A card goes only when every line it had went into a group; one with no lines at all stays.
  const hadLines = new Set(edges.flatMap((e) => [e.owner, e.owned]))
  const visibleNodes = nodes.filter((n) => linked.has(n.key) || !hadLines.has(n.key))
  return { nodes: visibleNodes, edges: visibleEdges, groups }
}

/** How a share prints on a line of the map, short enough to sit beside it: the details show it in full. */
export function mapShareDigits(value: number): Intl.NumberFormatOptions {
  // Just over half keeps two decimals, so a majority never reads as an even 50.
  if (value >= 10) return { maximumFractionDigits: value > 50 && value < 51 ? 2 : 0 }
  if (value >= 1) return { maximumFractionDigits: 1 }
  return { maximumSignificantDigits: 1 }
}

/**
 * The companies the map offers to add to Accounted: not in it yet, with a
 * Swedish number, and part of the reader's group: owned by one of the
 * reader's companies, owning over half of one, or a company the reader has a
 * role in by BankID (its pick). An investor's company with a small stake is
 * not the reader's to add.
 */
export function companiesToAdd(nodes: readonly GroupMapNode[], edges: readonly GroupMapEdge[]): GroupMapNode[] {
  const byKey = new Map(nodes.map((n) => [n.key, n]))
  const inGroup = new Set<string>()
  for (const e of edges) {
    if (byKey.get(e.owner)?.company_id) inGroup.add(e.owned)
    if (byKey.get(e.owned)?.company_id && (e.capital_pct ?? 0) > 50) inGroup.add(e.owner)
  }
  return nodes.filter((n) => n.kind === 'company' && !n.company_id && n.org_number !== null && (inGroup.has(n.key) || Boolean(n.pick)))
}
