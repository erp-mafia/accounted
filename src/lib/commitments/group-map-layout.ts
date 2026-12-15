/**
 * Where the Koncern page draws each card and line of the group map: owners
 * above what they own, every owner's holdings side by side under it in a
 * span of their own (so two groups never interleave), and one bent line per
 * ownership link. Pure, so it is tested without a browser; the page only
 * paints what this returns.
 *
 * The tree is laid out along each company's main owner (the largest share);
 * a second owner's link is drawn to the same card on a line of its own, a
 * little higher than the main owner's, so no two owners share a line. An
 * owner that is nobody's main owner (a co-owner, a second shareholder) joins
 * the top row last, on the free spot nearest above what it owns. The space
 * above a row grows with the lines and shares it holds, so a line never runs
 * behind the row above or through a group's name.
 */

import { byHolding } from './group-map-view'

export const CARD_W = 224
export const CARD_H = 60
const GAP_X = 40
const ROOT_GAP = 80
/** The outline around a group: this far around its cards, and room for its name on the bottom edge, where no line comes in. */
const BAND_PAD = 24
const BAND_LABEL = 20
/** A group's name sits this far in from the outline's sides, in the strip this far above its bottom edge, and keeps this far from a line that leaves the group there. */
const NAME_INSET = 16
const NAME_STRIP: readonly [number, number] = [26, 10]
const NAME_CLEAR = 8
/** A card inside a group's outline that is not in the group is cut out of it with this much room around it. */
const HOLE_PAD = 12
/** Two cards side by side with a group's outline running between them sit this far apart, so the outline clears both. */
const BAND_GAP = 2 * BAND_PAD + GAP_X / 2
/** The main owner's line turns this far above the card it owns (a row of shares higher for each extra row of shares); each other owner's runs a track higher. */
const BUS = 44
const TRACK = 16
/** The highest line above a row clears the row above by this much: room for a group's outline and name there. */
const LANE_CLEAR = BAND_PAD + BAND_LABEL + 8
/** A group's outline reaches up to this far under where the lines into its top cards turn, so the shares on them sit inside it. */
const BAND_UNDER_BUS = 8
/** The share sits this far above the card, on the line's last leg; a share that would overlap the one to its left goes a row higher. */
const LABEL_RISE = 22
/** A share's width when the page does not give one (a percentage), and the room kept between two shares on one row. */
const LABEL_W = 60
const LABEL_SEP = 4
/** The row of companies with no known owner: this far below the map, its caption above it, cards this far apart. */
const LOOSE_GAP = 40
const LOOSE_ROW = CARD_H + 20
const LABEL_STEP = 18

export interface LayoutNode {
  key: string
  name: string
  /** How wide the name of the group this company heads is drawn, in px; estimated from the name when left out. */
  groupNameWidth?: number
}

export interface LayoutEdge {
  key: string
  owner: string
  owned: string
  /** Over 50 %: the owner is the parent and the band takes the child in. */
  majority: boolean
  /** The share, to pick a company's main owner; null when unknown. */
  weight?: number | null
  /** The holding in shares, to pick the main owner among owners whose share is unknown. */
  shares?: number | null
  /** How wide the share on this line is drawn, in px; a percentage's width when left out. */
  labelWidth?: number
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
  /** Where the group's name starts, from the outline's left, and the room it has: clear of the lines that leave the group when a stretch between them holds it, else the outline's whole width with a line passing behind it. A longer name is cut short. */
  nameX: number
  nameW: number
  /** Cards inside the outline that are not in the group (a member's holding of under half), from the outline's corner: the page cuts them out of it. */
  holes: Array<{ x: number; y: number; w: number; h: number }>
}

export interface GroupMapLayout {
  nodes: PlacedNode[]
  edges: PlacedEdge[]
  bands: PlacedBand[]
  /** Where the caption over the companies with no known owner sits; null when there are none apart from a map. */
  loose: { x: number; y: number } | null
  width: number
  height: number
}

const byName = (names: Map<string, string>) => (a: string, b: string) => (names.get(a) ?? '').localeCompare(names.get(b) ?? '', 'sv')

/** Each company's main owner: the largest known holding (byHolding), then the name. A link that would close a cycle is not a main link. */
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
      .sort((a, b) => byHolding({ capital_pct: a.weight ?? null, shares: a.shares ?? null }, { capital_pct: b.weight ?? null, shares: b.shares ?? null }) || byName(names)(a.owner, b.owner))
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
  const width = new Map<string, number>()
  const majorityLink = new Set(links.filter((e) => e.majority).map((e) => `${e.owner}>${e.owned}`))
  const inGroupOf = (p: string, k: string) => majorityLink.has(`${p}>${k}`)
  const headsGroup = (k: string) => links.some((e) => e.majority && e.owner === k)
  // A parent's majority holdings come first and side by side, so its group's outline takes in them
  // and nothing else; the parent sits over them, and what it owns less of follows to the right.
  for (const [p, list] of children) list.sort((a, b) => Number(inGroupOf(p, b)) - Number(inGroupOf(p, a)) || weightOf(p, b) - weightOf(p, a) || byName(names)(a, b))
  // Which outline a card sits in, seen from its owner: the owner's group (''), one it heads itself, or none.
  const zone = (p: string, k: string) => (inGroupOf(p, k) ? '' : headsGroup(k) ? k : null)
  const gap = (p: string, a: string, b: string) => (zone(p, a) === zone(p, b) ? GAP_X : BAND_GAP)
  const spanOf = (p: string, kids: readonly string[]) => kids.reduce((sum, c, i) => sum + width.get(c)! + (i > 0 ? gap(p, kids[i - 1]!, c) : 0), 0)

  // A company with no known owner and nothing it owns is not part of the map: it waits in a row of
  // its own below it, so a person's other companies never stretch the map's top row.
  const isolated = new Set(links.length === 0 ? [] : nodes.map((n) => n.key).filter((k) => !links.some((e) => e.owner === k || e.owned === k)))

  // Roots: owners first (they head the map), then companies nobody owns. A co-owner waits until the rest is placed.
  const coOwner = (k: string) => !parent.has(k) && !children.has(k) && links.some((e) => e.owner === k)
  const roots = nodes
    .map((n) => n.key)
    .filter((k) => !parent.has(k) && !coOwner(k) && !isolated.has(k))
    .sort((a, b) => Number(children.has(b)) - Number(children.has(a)) || byName(names)(a, b))

  const measure = (k: string): number => {
    const kids = children.get(k) ?? []
    kids.forEach(measure)
    const w = Math.max(CARD_W, spanOf(k, kids))
    width.set(k, w)
    return w
  }
  roots.forEach(measure)

  const top = BAND_LABEL + BAND_PAD + 12
  const x = new Map<string, number>()
  const level = new Map<string, number>()
  const place = (k: string, left: number, depth: number) => {
    level.set(k, depth)
    const kids = children.get(k) ?? []
    if (kids.length === 0) {
      x.set(k, left + (width.get(k)! - CARD_W) / 2)
      return
    }
    let at = left + (width.get(k)! - spanOf(k, kids)) / 2
    kids.forEach((c, i) => {
      if (i > 0) at += gap(k, kids[i - 1]!, c)
      place(c, at, depth + 1)
      at += width.get(c)!
    })
    const group = kids.filter((c) => inGroupOf(k, c))
    const over = group.length > 0 ? group : kids
    x.set(k, (x.get(over[0]!)! + x.get(over[over.length - 1]!)!) / 2)
  }
  let left = 0
  for (const r of roots) {
    place(r, left, 0)
    left += width.get(r)! + ROOT_GAP
  }

  // A group: a parent company and what it owns over 50 %, down the chain.
  const majorityChildren = new Map<string, string[]>()
  for (const e of links) if (e.majority) majorityChildren.set(e.owner, [...(majorityChildren.get(e.owner) ?? []), e.owned])
  const ownedByMajority = new Set(links.filter((e) => e.majority).map((e) => e.owned))
  const groups: Array<{ key: string; members: Set<string>; x1: number; x2: number; lo: number; hi: number }> = []
  for (const n of nodes) {
    if (!majorityChildren.has(n.key) || ownedByMajority.has(n.key) || !level.has(n.key)) continue
    const members = new Set<string>([n.key])
    const queue = [n.key]
    while (queue.length > 0) {
      for (const child of majorityChildren.get(queue.shift()!) ?? []) {
        if (!members.has(child) && level.has(child)) {
          members.add(child)
          queue.push(child)
        }
      }
    }
    const ks = [...members]
    groups.push({
      key: n.key,
      members,
      x1: Math.min(...ks.map((k) => x.get(k)!)) - BAND_PAD,
      x2: Math.max(...ks.map((k) => x.get(k)!)) + CARD_W + BAND_PAD,
      lo: Math.min(...ks.map((k) => level.get(k)!)),
      hi: Math.max(...ks.map((k) => level.get(k)!)),
    })
  }

  // Each co-owner joins the top row, with the people and companies that head the map, on the free
  // spot nearest above what it owns: never inside a group's outline, and never where its line down
  // would run behind a card on the rows between.
  const coOwners = nodes
    .map((n) => n.key)
    .filter(coOwner)
    .map((k) => {
      const owned = links.filter((e) => e.owner === k && level.has(e.owned)).map((e) => e.owned)
      const lvl = owned.length > 0 ? Math.min(...owned.map((o) => level.get(o)!)) : 1
      const near = owned.filter((o) => level.get(o) === lvl).map((o) => x.get(o)!)
      return { k, lvl, want: near.length > 0 ? near.reduce((a, b) => a + b, 0) / near.length : left }
    })
    .sort((a, b) => a.want - b.want || byName(names)(a.k, b.k))
  const free = (cx: number, lvl: number) => {
    for (const [k, l] of level) {
      if (l === 0 && Math.abs(x.get(k)! - cx) < CARD_W + GAP_X) return false
      // The line runs down from the card's middle through the rows above what it owns.
      if (l > 0 && l < lvl && Math.abs(x.get(k)! + CARD_W / 2 - (cx + CARD_W / 2)) < CARD_W / 2 + 12) return false
    }
    return !groups.some((g) => g.lo === 0 && cx < g.x2 + GAP_X / 2 && cx + CARD_W > g.x1 - GAP_X / 2)
  }
  const step = (CARD_W + GAP_X) / 4
  for (const c of coOwners) {
    let spot = left
    for (let i = 0; i < 400; i++) {
      if (free(c.want + i * step, c.lvl)) { spot = c.want + i * step; break }
      if (free(c.want - i * step, c.lvl)) { spot = c.want - i * step; break }
    }
    x.set(c.k, spot)
    level.set(c.k, 0)
  }

  const mainKeys = nodes.map((n) => n.key).filter((k) => !isolated.has(k))
  const mainLevel = Math.max(0, ...mainKeys.map((k) => level.get(k)!))
  const px = (k: string) => Math.round(x.get(k)!)
  const fromAbove = (e: LayoutEdge) => level.get(e.owner)! < level.get(e.owned)!

  // Incoming links share the child's top edge, spread in the order of their owners.
  const incoming = new Map<string, LayoutEdge[]>()
  for (const e of links) incoming.set(e.owned, [...(incoming.get(e.owned) ?? []), e])
  for (const list of incoming.values()) list.sort((a, b) => px(a.owner) - px(b.owner))
  const entryX = (e: LayoutEdge) => {
    const list = incoming.get(e.owned)!
    return Math.round(px(e.owned) + (CARD_W * (list.indexOf(e) + 1)) / (list.length + 1))
  }

  // Each share sits on the lowest row where it clears the share to its left; a row of cards is as
  // tall above as its most crowded card needs.
  const labelRow = new Map<LayoutEdge, number>()
  const labelRows = new Map<number, number>()
  for (const [owned, list] of incoming) {
    const ends: number[] = []
    for (const e of list.filter(fromAbove)) {
      const from = entryX(e) + 3
      const free = ends.findIndex((end) => from >= end + LABEL_SEP)
      const row = free < 0 ? ends.length : free
      ends[row] = from + (e.labelWidth ?? LABEL_W)
      labelRow.set(e, row)
    }
    labelRows.set(level.get(owned)!, Math.max(labelRows.get(level.get(owned)!) ?? 1, ends.length))
  }

  // Every owner that is not a company's main owner gets a track of its own in that row. The one
  // that reaches farthest runs lowest, so the shorter lines pass over it instead of crossing it.
  const track = new Map<string, number>()
  const others = new Map<number, Map<string, number>>()
  for (const e of links) {
    if (parent.get(e.owned) === e.owner || !fromAbove(e)) continue
    const row = level.get(e.owned)!
    const reach = Math.abs(px(e.owner) - px(e.owned))
    const owners = others.get(row) ?? new Map<string, number>()
    owners.set(e.owner, Math.max(owners.get(e.owner) ?? 0, reach))
    others.set(row, owners)
  }
  for (const [row, owners] of others) {
    ;[...owners].sort((a, b) => b[1] - a[1]).forEach(([owner], i) => track.set(`${row}:${owner}`, i + 1))
  }

  // How far down each row sits: the space above it holds its shares, the main owners' lines, one
  // track per other owner, and the outline of a group on the row above.
  const busOf = (lvl: number) => BUS + ((labelRows.get(lvl) ?? 1) - 1) * LABEL_STEP
  const rowY: number[] = [top]
  for (let l = 1; l <= mainLevel; l++) rowY.push(rowY[l - 1]! + CARD_H + busOf(l) + (others.get(l)?.size ?? 0) * TRACK + LANE_CLEAR)

  // The row of companies with no known owner: under the map, as wide as it, wrapped, by name.
  const mainLeft = Math.min(...mainKeys.map((k) => x.get(k)!))
  const mainRight = Math.max(...mainKeys.map((k) => x.get(k)! + CARD_W))
  const looseTop = rowY[mainLevel]! + CARD_H + BAND_PAD + BAND_LABEL + LOOSE_GAP
  const perRow = Math.max(3, Math.floor((mainRight - mainLeft + GAP_X) / (CARD_W + GAP_X)))
  const looseY = new Map<string, number>()
  ;[...isolated].sort(byName(names)).forEach((k, i) => {
    x.set(k, mainLeft + (i % perRow) * (CARD_W + GAP_X))
    level.set(k, mainLevel + 1 + Math.floor(i / perRow))
    looseY.set(k, looseTop + Math.floor(i / perRow) * LOOSE_ROW)
  })

  const placed: PlacedNode[] = nodes.map((n) => ({ key: n.key, x: px(n.key), y: looseY.get(n.key) ?? rowY[level.get(n.key)!]!, level: level.get(n.key)! }))
  const at = new Map(placed.map((p) => [p.key, p]))

  const placedEdges: PlacedEdge[] = links.map((e) => {
    const o = at.get(e.owner)!
    const c = at.get(e.owned)!
    const entry = entryX(e)
    const startX = Math.round(o.x + CARD_W / 2)
    const startY = o.y + CARD_H
    if (c.y <= o.y) {
      // The owned card sits on the owner's row or above it (another owner placed it there): the line
      // runs under both cards and comes up into the owned card's bottom edge, never at a slant.
      const below = Math.max(o.y, c.y) + CARD_H + BUS / 2
      const up = c.y + CARD_H
      return {
        key: e.key,
        segments: [
          [startX, startY, startX, below],
          [startX, below, entry, below],
          [entry, below, entry, up],
        ],
        label: { x: entry, y: up + LABEL_RISE },
      }
    }
    const lane = track.get(`${c.level}:${e.owner}`) ?? 0
    const midY = Math.max(startY + 8, c.y - busOf(c.level) - lane * TRACK)
    const segments: Array<[number, number, number, number]> = [
      [startX, startY, startX, midY],
      [startX, midY, entry, midY],
      [entry, midY, entry, c.y],
    ]
    return { key: e.key, segments: segments.filter(([x1, y1, x2, y2]) => x1 !== x2 || y1 !== y2), label: { x: entry, y: c.y - LABEL_RISE - (labelRow.get(e) ?? 0) * LABEL_STEP } }
  })

  // A group's name goes on the outline's bottom edge, in the first stretch no line crosses that holds
  // it; when none does, at the left over the whole width (the page draws it over the lines then).
  const nameSpot = (x1: number, x2: number, y2: number, want: number) => {
    const crossing = placedEdges
      .flatMap((pe) => pe.segments)
      .filter(([, sy1, , sy2]) => Math.min(sy1, sy2) < y2 - NAME_STRIP[1] && Math.max(sy1, sy2) > y2 - NAME_STRIP[0])
      .map(([sx1, , sx2]) => [Math.min(sx1, sx2) - NAME_CLEAR, Math.max(sx1, sx2) + NAME_CLEAR] as const)
      .sort((a, b) => a[0] - b[0])
    const stretches: Array<readonly [number, number]> = []
    let from = x1 + NAME_INSET
    for (const [lo, hi] of crossing) {
      if (lo > from) stretches.push([from, Math.min(lo, x2 - NAME_INSET)])
      from = Math.max(from, hi)
    }
    stretches.push([from, x2 - NAME_INSET])
    const spot = stretches.find(([a, b]) => b - a >= want) ?? [x1 + NAME_INSET, x2 - NAME_INSET]
    return { nameX: Math.round(spot[0] - x1), nameW: Math.round(spot[1] - spot[0]) }
  }

  // A card that falls inside a group's outline without being in the group is cut out of it.
  const groupNameWidth = new Map(nodes.map((n) => [n.key, n.groupNameWidth ?? Math.ceil((n.name.length + 10) * 6.5)]))
  const bands: PlacedBand[] = []
  for (const g of groups) {
    const y1 = rowY[g.lo]! - busOf(g.lo) + BAND_UNDER_BUS
    const y2 = rowY[g.hi]! + CARD_H + BAND_PAD + BAND_LABEL
    const x1 = Math.round(g.x1)
    const strangers = placed.filter((p) => !g.members.has(p.key) && p.x < g.x2 && p.x + CARD_W > g.x1 && p.y < y2 && p.y + CARD_H > y1)
    const holes = strangers.map((p) => ({ x: p.x - HOLE_PAD - x1, y: p.y - HOLE_PAD - y1, w: CARD_W + 2 * HOLE_PAD, h: CARD_H + 2 * HOLE_PAD }))
    bands.push({ key: g.key, name: names.get(g.key) ?? '', x: x1, y: y1, w: Math.round(g.x2) - x1, h: y2 - y1, ...nameSpot(x1, Math.round(g.x2), y2, groupNameWidth.get(g.key)!), holes })
  }

  const shift = -Math.min(0, ...bands.map((b) => b.x), ...placed.map((p) => p.x))
  const right = Math.max(CARD_W, ...placed.map((p) => p.x + CARD_W), ...bands.map((b) => b.x + b.w))
  const bottom = Math.max(rowY[mainLevel]! + CARD_H + BAND_PAD + BAND_LABEL, ...placed.map((p) => p.y + CARD_H), ...bands.map((b) => b.y + b.h))
  return {
    nodes: placed.map((p) => ({ ...p, x: p.x + shift })),
    edges: placedEdges.map((e) => ({
      ...e,
      segments: e.segments.map(([a, b, c, d]) => [a + shift, b, c + shift, d] as [number, number, number, number]),
      label: { x: e.label.x + shift, y: e.label.y },
    })),
    bands: bands.map((b) => ({ ...b, x: b.x + shift })),
    loose: isolated.size > 0 ? { x: Math.round(mainLeft) + shift, y: looseTop - 18 } : null,
    width: right + shift,
    height: bottom + 2,
  }
}
