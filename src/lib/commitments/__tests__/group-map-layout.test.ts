/** Where the Koncern page draws the map (lib/commitments/group-map-layout.ts). */
import { describe, expect, it } from 'vitest'
import { CARD_H, CARD_W, layoutGroupMap } from '../group-map-layout'

const nodes = [
  { key: 'person:erik', name: 'Erik' },
  { key: 'org:1', name: 'Holding' },
  { key: 'org:2', name: 'Konsult' },
  { key: 'org:3', name: 'ApS' },
  { key: 'org:4', name: 'Design' },
]
const edges = [
  { key: 'e1', owner: 'person:erik', owned: 'org:1', majority: false },
  { key: 'e2', owner: 'org:1', owned: 'org:2', majority: true },
  { key: 'e3', owner: 'org:1', owned: 'org:3', majority: true },
  { key: 'e4', owner: 'person:erik', owned: 'org:4', majority: false },
]

describe('layoutGroupMap', () => {
  const layout = layoutGroupMap(nodes, edges)
  const at = (k: string) => layout.nodes.find((n) => n.key === k)!

  it('puts owners above what they own', () => {
    expect(at('person:erik').level).toBe(0)
    expect(at('org:1').level).toBe(1)
    expect(at('org:2').level).toBe(2)
    expect(at('org:2').y).toBeGreaterThan(at('org:1').y)
  })

  it('never lets two cards overlap', () => {
    for (const a of layout.nodes) {
      for (const b of layout.nodes) {
        if (a.key === b.key) continue
        const overlap = a.x < b.x + CARD_W && a.x + CARD_W > b.x && a.y < b.y + CARD_H && a.y + CARD_H > b.y
        expect(overlap, `${a.key} and ${b.key}`).toBe(false)
      }
    }
  })

  it('centres an owner over what it owns', () => {
    const kids = [at('org:2'), at('org:3')]
    const middle = (Math.min(...kids.map((k) => k.x)) + Math.max(...kids.map((k) => k.x))) / 2
    expect(at('org:1').x).toBe(Math.round(middle))
  })

  it('draws a group band around a parent and its majority holdings only', () => {
    expect(layout.bands).toHaveLength(1)
    const band = layout.bands[0]!
    expect(band.key).toBe('org:1')
    for (const k of ['org:1', 'org:2', 'org:3']) {
      const p = at(k)
      expect(p.x).toBeGreaterThanOrEqual(band.x)
      expect(p.x + CARD_W).toBeLessThanOrEqual(band.x + band.w)
    }
  })

  it('ends every line on the top edge of the company it owns', () => {
    for (const e of layout.edges) {
      const owned = edges.find((x) => x.key === e.key)!.owned
      const last = e.segments[e.segments.length - 1]!
      expect(last[3]).toBe(at(owned).y)
    }
  })

  it('puts a co-owner near what it owns, outside the group outline', () => {
    const more = layoutGroupMap(
      [...nodes, { key: 'person:anna', name: 'Anna' }, { key: 'org:5', name: 'Partner' }],
      [
        ...edges.map((e) => (e.majority ? { ...e, weight: 70 } : e)),
        { key: 'e5', owner: 'person:anna', owned: 'org:3', majority: false, weight: 30 },
        { key: 'e6', owner: 'org:5', owned: 'org:2', majority: false, weight: 20 },
      ],
    )
    const pos = (k: string) => more.nodes.find((n) => n.key === k)!
    for (const [owner, owned] of [['person:anna', 'org:3'], ['org:5', 'org:2']] as const) {
      expect(pos(owner).level).toBeLessThan(pos(owned).level)
      expect(Math.abs(pos(owner).x - pos(owned).x)).toBeLessThanOrEqual(2 * CARD_W)
    }
    expect(more.bands).toHaveLength(1)
    for (const a of more.nodes) {
      for (const b of more.nodes) {
        if (a.key === b.key) continue
        expect(a.x < b.x + CARD_W && a.x + CARD_W > b.x && a.y < b.y + CARD_H && a.y + CARD_H > b.y, `${a.key} and ${b.key}`).toBe(false)
      }
    }
  })

  it('survives a cycle', () => {
    const out = layoutGroupMap([{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }], [
      { key: 'ab', owner: 'a', owned: 'b', majority: true },
      { key: 'ba', owner: 'b', owned: 'a', majority: true },
    ])
    expect(out.nodes).toHaveLength(2)
  })

  it('puts every other share a row higher when the lines into one card sit close, and keeps one row when they do not', () => {
    const owners = ['o1', 'o2', 'o3', 'o4', 'o5']
    const many = layoutGroupMap(
      [{ key: 'c', name: 'Bolaget AB' }, ...owners.map((k) => ({ key: k, name: k }))],
      owners.map((k, i) => ({ key: `${k}c`, owner: k, owned: 'c', majority: false, weight: 50 - i })),
    )
    const ys = many.edges.map((e) => e.label.y)
    expect(new Set(ys).size).toBe(2)
    const xs = [...many.edges].sort((a, b) => a.label.x - b.label.x)
    for (let i = 1; i < xs.length; i++) expect(xs[i]!.label.y).not.toBe(xs[i - 1]!.label.y)

    const two = layoutGroupMap(
      [{ key: 'c', name: 'Bolaget AB' }, { key: 'o1', name: 'o1' }, { key: 'o2', name: 'o2' }],
      [{ key: 'o1c', owner: 'o1', owned: 'c', majority: false, weight: 60 }, { key: 'o2c', owner: 'o2', owned: 'c', majority: false, weight: 40 }],
    )
    expect(new Set(two.edges.map((e) => e.label.y)).size).toBe(1)
  })

  it('puts companies with no known owner in a row of their own under the map, by name, with room for a caption', () => {
    const out = layoutGroupMap(
      [
        { key: 'p', name: 'Person' },
        { key: 'a', name: 'Ägt AB' },
        { key: 'z', name: 'Zeta AB' },
        { key: 'b', name: 'Beta AB' },
        { key: 'c', name: 'Gamma AB' },
      ],
      [{ key: 'pa', owner: 'p', owned: 'a', majority: false, weight: 100 }],
    )
    const at = new Map(out.nodes.map((n) => [n.key, n]))
    const mapBottom = Math.max(at.get('p')!.y, at.get('a')!.y) + CARD_H
    for (const k of ['z', 'b', 'c']) expect(at.get(k)!.y).toBeGreaterThan(mapBottom)
    expect(['b', 'c', 'z'].map((k) => at.get(k)!.x)).toEqual([...['b', 'c', 'z'].map((k) => at.get(k)!.x)].sort((x1, x2) => x1 - x2))
    expect(new Set(['z', 'b', 'c'].map((k) => at.get(k)!.y)).size).toBe(1)
    expect(out.loose).not.toBeNull()
    expect(out.loose!.y).toBeGreaterThan(mapBottom)
    expect(out.loose!.y).toBeLessThan(at.get('b')!.y)
    expect(out.height).toBeGreaterThanOrEqual(at.get('b')!.y + CARD_H)
  })

  it('has no row of loose companies when everything is linked, or when nothing is', () => {
    const linked = layoutGroupMap([{ key: 'p', name: 'P' }, { key: 'a', name: 'A' }], [{ key: 'pa', owner: 'p', owned: 'a', majority: false, weight: 100 }])
    expect(linked.loose).toBeNull()
    const none = layoutGroupMap([{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }], [])
    expect(none.loose).toBeNull()
  })

  it('never draws a line at a slant, even to a card on the owner\'s own row', () => {
    // b owns 45 % of c, but c's main owner is a, a root: b and c end up on the same row.
    const out = layoutGroupMap(
      [{ key: 'p', name: 'Person' }, { key: 'b', name: 'B AB' }, { key: 'a', name: 'A AB' }, { key: 'c', name: 'C AB' }],
      [
        { key: 'pb', owner: 'p', owned: 'b', majority: true, weight: 100 },
        { key: 'ac', owner: 'a', owned: 'c', majority: true, weight: 55 },
        { key: 'bc', owner: 'b', owned: 'c', majority: false, weight: 45 },
      ],
    )
    for (const e of out.edges) {
      for (const [x1, y1, x2, y2] of e.segments) expect(x1 === x2 || y1 === y2).toBe(true)
    }
  })

  it('keeps a group\'s outline when the parent also owns companies outside the group, and sits over its group', () => {
    // h owns all of a; b and c it owns at a share nobody has stated, so they are outside the group.
    const out = layoutGroupMap(
      [{ key: 'h', name: 'Holding AB' }, { key: 'a', name: 'A AB' }, { key: 'b', name: 'B AB' }, { key: 'c', name: 'C AB' }],
      [
        { key: 'ha', owner: 'h', owned: 'a', majority: true, weight: 100 },
        { key: 'hb', owner: 'h', owned: 'b', majority: false, weight: null },
        { key: 'hc', owner: 'h', owned: 'c', majority: false, weight: null },
      ],
    )
    const at = (k: string) => out.nodes.find((n) => n.key === k)!
    expect(out.bands.map((b) => b.key)).toEqual(['h'])
    const band = out.bands[0]!
    expect(at('h').x).toBe(at('a').x)
    for (const k of ['b', 'c']) expect(at(k).x).toBeGreaterThanOrEqual(band.x + band.w + 16)
  })

  it('leaves room between two group outlines side by side', () => {
    const out = layoutGroupMap(
      [{ key: 'p', name: 'Person' }, { key: 'h1', name: 'Ett AB' }, { key: 'h2', name: 'Två AB' }, { key: 'a', name: 'A AB' }, { key: 'b', name: 'B AB' }],
      [
        { key: 'ph1', owner: 'p', owned: 'h1', majority: false, weight: 100 },
        { key: 'ph2', owner: 'p', owned: 'h2', majority: false, weight: 100 },
        { key: 'h1a', owner: 'h1', owned: 'a', majority: true, weight: 100 },
        { key: 'h2b', owner: 'h2', owned: 'b', majority: true, weight: 100 },
      ],
    )
    expect(out.bands).toHaveLength(2)
    const [left, right] = [...out.bands].sort((x, y) => x.x - y.x)
    expect(right!.x - (left!.x + left!.w)).toBeGreaterThanOrEqual(16)
  })

  it('keeps long shares into one card apart and makes room above the row, so no line runs behind a card or through a group', () => {
    const owners = ['p1', 'p2', 'p3', 'p4']
    const out = layoutGroupMap(
      [{ key: 'h', name: 'Holding AB' }, { key: 'a', name: 'A AB' }, { key: 'c', name: 'C AB' }, ...owners.map((k) => ({ key: k, name: k }))],
      [
        { key: 'ha', owner: 'h', owned: 'a', majority: true, weight: 100 },
        { key: 'ac', owner: 'a', owned: 'c', majority: false, weight: 30, labelWidth: 92 },
        ...owners.map((k, i) => ({ key: `${k}c`, owner: k, owned: 'c', majority: false, weight: 25 - 5 * i, labelWidth: 92 })),
      ],
    )
    const shares = out.edges.filter((e) => e.key.endsWith('c')).map((e) => ({ x: e.label.x + 3, y: e.label.y - 9, w: 92, h: 18 }))
    for (const a of shares) for (const b of shares) {
      if (a === b) continue
      expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false)
    }
    const ends = new Map([['ha', ['h', 'a']], ['ac', ['a', 'c']], ...owners.map((k) => [`${k}c`, [k, 'c']] as [string, string[]])])
    for (const e of out.edges) {
      for (const [x1, y1, x2, y2] of e.segments) {
        for (const n of out.nodes) {
          if (ends.get(e.key)!.includes(n.key)) continue
          const behind = Math.min(x1, x2) < n.x + CARD_W && Math.max(x1, x2) > n.x && Math.min(y1, y2) < n.y + CARD_H && Math.max(y1, y2) > n.y
          expect(behind, `${e.key} behind ${n.key}`).toBe(false)
        }
      }
    }
    const band = out.bands.find((b) => b.key === 'h')!
    for (const k of owners) {
      const across = out.edges.find((e) => e.key === `${k}c`)!.segments.filter(([, y1, , y2]) => y1 === y2)
      for (const [, y] of across) expect(y).toBeGreaterThan(band.y + band.h)
    }
  })

  it('puts a group name beside a line that leaves the group, and over the whole edge when no stretch holds it', () => {
    const shape = (groupNameWidth: number) =>
      layoutGroupMap(
        [{ key: 'h', name: 'H AB', groupNameWidth }, { key: 'a', name: 'A AB' }, { key: 'b', name: 'B AB' }],
        [
          { key: 'ha', owner: 'h', owned: 'a', majority: true, weight: 100 },
          { key: 'ab', owner: 'a', owned: 'b', majority: false, weight: 10 },
        ],
      )
    const short = shape(80)
    const band = short.bands[0]!
    const leaving = short.edges.find((e) => e.key === 'ab')!.segments.find(([x1, y1, x2, y2]) => x1 === x2 && Math.min(y1, y2) < band.y + band.h && Math.max(y1, y2) > band.y + band.h - 26)!
    expect(band.nameW).toBeGreaterThanOrEqual(80)
    expect(leaving[0] < band.x + band.nameX || leaving[0] > band.x + band.nameX + band.nameW).toBe(true)

    const long = shape(400).bands[0]!
    expect(long.nameX).toBe(16)
    expect(long.nameW).toBe(long.w - 32)
  })

  it("takes the shares on the lines into a group's top company inside its outline", () => {
    const out = layoutGroupMap(
      [{ key: 'p', name: 'Person' }, { key: 'h', name: 'Holding AB' }, { key: 'a', name: 'A AB' }],
      [
        { key: 'ph', owner: 'p', owned: 'h', majority: false, weight: 100 },
        { key: 'ha', owner: 'h', owned: 'a', majority: true, weight: 100 },
      ],
    )
    const band = out.bands[0]!
    const line = out.edges.find((e) => e.key === 'ph')!
    expect(line.label.y - 9).toBeGreaterThanOrEqual(band.y)
    expect(Math.min(...line.segments.map(([, y1, , y2]) => Math.min(y1, y2)))).toBeLessThan(band.y)
  })

  it('draws a company under the owner with the most shares when no share is known', () => {
    const out = layoutGroupMap(
      [{ key: 'a', name: 'Alfa AB' }, { key: 'z', name: 'Zeta AB' }, { key: 'c', name: 'Bolaget AB' }],
      [
        { key: 'ac', owner: 'a', owned: 'c', majority: false, weight: null, shares: 1503 },
        { key: 'zc', owner: 'z', owned: 'c', majority: false, weight: null, shares: 20120 },
      ],
    )
    const at = (k: string) => out.nodes.find((n) => n.key === k)!
    expect(at('z').x).toBe(at('c').x)
    expect(at('a').x).not.toBe(at('c').x)
  })

  it('keeps a group\'s outline when a member\'s smaller holding falls inside it, and cuts that card out', () => {
    const kids = ['c1', 'c2', 'c3', 'c4']
    const out = layoutGroupMap(
      [{ key: 'h', name: 'Holding AB' }, { key: 'a', name: 'A AB' }, ...kids.map((k) => ({ key: k, name: `${k} AB` })), { key: 'm', name: 'M AB' }, { key: 's', name: 'S AB' }],
      [
        { key: 'ha', owner: 'h', owned: 'a', majority: true, weight: 100 },
        ...kids.map((k) => ({ key: `a${k}`, owner: 'a', owned: k, majority: true, weight: 100 })),
        { key: 'c2m', owner: 'c2', owned: 'm', majority: true, weight: 100 },
        { key: 'c2s', owner: 'c2', owned: 's', majority: false, weight: null },
      ],
    )
    const band = out.bands.find((b) => b.key === 'h')!
    expect(band).toBeDefined()
    const s = out.nodes.find((n) => n.key === 's')!
    expect(s.x > band.x && s.x < band.x + band.w && s.y > band.y && s.y < band.y + band.h).toBe(true)
    expect(band.holes).toHaveLength(1)
    const hole = band.holes[0]!
    expect(band.x + hole.x).toBeLessThan(s.x)
    expect(band.x + hole.x + hole.w).toBeGreaterThan(s.x + CARD_W)
    expect(band.y + hole.y).toBeLessThan(s.y)
    expect(band.y + hole.y + hole.h).toBeGreaterThan(s.y + CARD_H)
    for (const k of ['h', 'a', 'm', ...kids]) {
      const n = out.nodes.find((x) => x.key === k)!
      expect(band.holes.some((x) => band.x + x.x < n.x + CARD_W && band.x + x.x + x.w > n.x && band.y + x.y < n.y + CARD_H && band.y + x.y + x.h > n.y), k).toBe(false)
    }
  })
})
