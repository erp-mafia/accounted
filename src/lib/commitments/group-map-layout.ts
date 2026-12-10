/**
 * Where the Koncern page draws each card and line of the group map: owners
 * above what they own, every owner's holdings side by side under it in a
 * span of their own (so two groups never interleave), and one bent line per
 * ownership link. Pure, so it is tested without a browser; the page only
 * paints what this returns.
 *
 * The tree is laid out along each company's main owner (the largest share);
 * a second owner's link is drawn to the same card.
 */

export const CARD_W = 184
export const CARD_H = 56
const GAP_X = 24
const ROOT_GAP = 48
const ROW_STEP = CARD_H + 80
/** The wash behind a group: this far around its cards, and room for its label above them. */
const BAND_PAD = 16
const BAND_LABEL = 24

export interface LayoutNode {
  key: string
  name: string
}

export interface LayoutEdge {
  key: string
  owner: string
  owned: string
  /** Over 50 %: the owner is the parent and the band takes the child in. */
  majority: boolean
  /** The share, to pick a company's main owner; null when unknown. */
  weight?: number | null
}

export interface PlacedNode {
  key: string
  x: number
  y: number
  level: number
}

export interface PlacedEdge {
  key: string
  /** Straight segments, each [x1, y1, x2, y2]. */
  segments: Array<[number, number, number, number]>
  /** Where the share label sits. */
  label: { x: number; y: number }
}

export interface PlacedBand {
  key: string
  name: string
  x: number
  y: number
  w: number
  h: number
}

export interface GroupMapLayout {
  nodes: PlacedNode[]
  edges: PlacedEdge[]
  bands: PlacedBand[]
  width: number
  height: number
}

const byName = (names: Map<string, string>) => (a: string, b: string) => (names.get(a) ?? '').localeCompare(names.get(b) ?? '', 'sv')

/** Each company's main owner: the largest known share, then the name. A link that would close a cycle is not a main link. */
function mainOwners(nodes: readonly LayoutNode[], links: readonly LayoutEdge[]): Map<string, string> {
  const names = new Map(nodes.map((n) => [n.key, n.name]))
  const parent = new Map<string, string>()
  const isAncestor = (candidate: string, of: string): boolean => {
    let at: string | undefined = candidate
    for (let i = 0; at !== undefined && i <= nodes.length; i++) {
      if (at === of) return true
      at = parent.get(at)
    }
    return false
  }
  for (const n of nodes) {
    const incoming = links
      .filter((e) => e.owned === n.key)
      .sort((a, b) => (b.weight ?? -1) - (a.weight ?? -1) || byName(names)(a.owner, b.owner))
    for (const e of incoming) {
      if (!isAncestor(e.owner, n.key)) {
        parent.set(n.key, e.owner)
        break
      }
    }
  }
  return parent
}

export function layoutGroupMap(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[]): GroupMapLayout {
  const known = new Set(nodes.map((n) => n.key))
  const names = new Map(nodes.map((n) => [n.key, n.name]))
  const links = edges.filter((e) => known.has(e.owner) && known.has(e.owned) && e.owner !== e.owned)
  const parent = mainOwners(nodes, links)

  const children = new Map<string, string[]>()
  for (const [child, p] of parent) children.set(p, [...(children.get(p) ?? []), child])
  const weightOf = (owner: string, owned: string) => links.find((e) => e.owner === owner && e.owned === owned)?.weight ?? -1
  for (const [p, list] of children) list.sort((a, b) => weightOf(p, b) - weightOf(p, a) || byName(names)(a, b))

  // Roots: owners first (they head the map), then companies nobody owns.
  const roots = nodes
    .map((n) => n.key)
    .filter((k) => !parent.has(k))
    .sort((a, b) => Number(children.has(b)) - Number(children.has(a)) || byName(names)(a, b))

  const width = new Map<string, number>()
  const measure = (k: string): number => {
    const kids = children.get(k) ?? []
    const span = kids.reduce((sum, c, i) => sum + measure(c) + (i > 0 ? GAP_X : 0), 0)
    const w = Math.max(CARD_W, span)
    width.set(k, w)
    return w
  }
  roots.forEach(measure)

  const top = BAND_LABEL + BAND_PAD
  const x = new Map<string, number>()
  const level = new Map<string, number>()
  const place = (k: string, left: number, depth: number) => {
    level.set(k, depth)
    const kids = children.get(k) ?? []
    if (kids.length === 0) {
      x.set(k, left + (width.get(k)! - CARD_W) / 2)
      return
    }
    const span = kids.reduce((sum, c, i) => sum + width.get(c)! + (i > 0 ? GAP_X : 0), 0)
    let at = left + (width.get(k)! - span) / 2
    for (const c of kids) {
      place(c, at, depth + 1)
      at += width.get(c)! + GAP_X
    }
    const first = x.get(kids[0]!)!
    const last = x.get(kids[kids.length - 1]!)!
    x.set(k, (first + last) / 2)
  }
  let left = 0
  for (const r of roots) {
    place(r, left, 0)
    left += width.get(r)! + ROOT_GAP
  }

  const placed: PlacedNode[] = nodes.map((n) => ({ key: n.key, x: Math.round(x.get(n.key)!), y: top + level.get(n.key)! * ROW_STEP, level: level.get(n.key)! }))
  const at = new Map(placed.map((p) => [p.key, p]))

  // Incoming links share the child's top edge, spread in the order of their owners.
  const incoming = new Map<string, LayoutEdge[]>()
  for (const e of links) incoming.set(e.owned, [...(incoming.get(e.owned) ?? []), e])
  for (const list of incoming.values()) list.sort((a, b) => at.get(a.owner)!.x - at.get(b.owner)!.x)

  const placedEdges: PlacedEdge[] = links.map((e) => {
    const o = at.get(e.owner)!
    const c = at.get(e.owned)!
    const list = incoming.get(e.owned)!
    const entryX = Math.round(c.x + (CARD_W * (list.indexOf(e) + 1)) / (list.length + 1))
    const startX = Math.round(o.x + CARD_W / 2)
    const startY = o.y + CARD_H
    if (c.y <= o.y) {
      return { key: e.key, segments: [[startX, startY, entryX, c.y]], label: { x: (startX + entryX) / 2, y: (startY + c.y) / 2 } }
    }
    const midY = c.y - 40
    const segments: Array<[number, number, number, number]> = [
      [startX, startY, startX, midY],
      [startX, midY, entryX, midY],
      [entryX, midY, entryX, c.y],
    ]
    return { key: e.key, segments: segments.filter(([x1, y1, x2, y2]) => x1 !== x2 || y1 !== y2), label: { x: entryX, y: midY + 20 } }
  })

  // A group: a parent company and what it owns over 50 %, down the chain.
  // Drawn only when no other card falls inside its wash.
  const majorityChildren = new Map<string, string[]>()
  for (const e of links) if (e.majority) majorityChildren.set(e.owner, [...(majorityChildren.get(e.owner) ?? []), e.owned])
  const ownedByMajority = new Set(links.filter((e) => e.majority).map((e) => e.owned))
  const bands: PlacedBand[] = []
  for (const n of nodes) {
    if (!majorityChildren.has(n.key) || ownedByMajority.has(n.key)) continue
    const members = new Set<string>([n.key])
    const queue = [n.key]
    while (queue.length > 0) {
      for (const child of majorityChildren.get(queue.shift()!) ?? []) {
        if (!members.has(child)) {
          members.add(child)
          queue.push(child)
        }
      }
    }
    const ps = [...members].map((k) => at.get(k)!)
    const x1 = Math.min(...ps.map((p) => p.x)) - BAND_PAD
    const y1 = Math.min(...ps.map((p) => p.y)) - BAND_PAD - BAND_LABEL
    const x2 = Math.max(...ps.map((p) => p.x + CARD_W)) + BAND_PAD
    const y2 = Math.max(...ps.map((p) => p.y + CARD_H)) + BAND_PAD
    const stranger = placed.some((p) => !members.has(p.key) && p.x < x2 && p.x + CARD_W > x1 && p.y < y2 && p.y + CARD_H > y1)
    if (!stranger) bands.push({ key: n.key, name: names.get(n.key) ?? '', x: x1, y: y1, w: x2 - x1, h: y2 - y1 })
  }

  const shift = -Math.min(0, ...bands.map((b) => b.x))
  const maxLevel = Math.max(0, ...placed.map((p) => p.level))
  const right = Math.max(CARD_W, ...placed.map((p) => p.x + CARD_W), ...bands.map((b) => b.x + b.w))
  return {
    nodes: placed.map((p) => ({ ...p, x: p.x + shift })),
    edges: placedEdges.map((e) => ({
      ...e,
      segments: e.segments.map(([a, b, c, d]) => [a + shift, b, c + shift, d] as [number, number, number, number]),
      label: { x: e.label.x + shift, y: e.label.y },
    })),
    bands: bands.map((b) => ({ ...b, x: b.x + shift })),
    width: right + shift,
    height: top + maxLevel * ROW_STEP + CARD_H + BAND_PAD,
  }
}
