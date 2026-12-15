import { describe, it, expect } from 'vitest'
import type { GroupMapEdge, GroupMapNode } from '../group-map'
import { MAP_OWNERS_SHOWN, companiesToAdd, groupSmallOwners, mapShareDigits } from '../group-map-view'

const node = (key: string, over: Partial<GroupMapNode> = {}): GroupMapNode => ({
  key,
  kind: 'person',
  name: key,
  org_number: null,
  country: null,
  company_id: null,
  entity_type: null,
  active: false,
  ...over,
})

const edge = (owner: string, owned: string, pct: number | null, over: Partial<GroupMapEdge> = {}): GroupMapEdge => ({
  key: `${owner}>${owned}`,
  owner,
  owned,
  capital_pct: pct,
  votes_pct: pct,
  shares: null,
  band: null,
  public_only: false,
  sources: [],
  ...over,
})

const company = node('org:5590000001', { kind: 'company', name: 'Exempel AB', org_number: '5590000001', company_id: 'c-1', active: true })

describe('groupSmallOwners', () => {
  it('draws every owner of a company with no more than one past the limit', () => {
    const owners = Array.from({ length: MAP_OWNERS_SHOWN + 1 }, (_, i) => node(`person:o${i}`))
    const view = groupSmallOwners([company, ...owners], owners.map((o, i) => edge(o.key, company.key, 10 + i)))
    expect(view.groups).toEqual([])
    expect(view.nodes).toHaveLength(owners.length + 1)
  })

  it('draws the largest owners and groups the rest on one card with their shares added up', () => {
    const shares = [43.03, 41.34, 4.33, 3.51, 2.16, 1.08, 1.08, 0.22]
    const owners = shares.map((_, i) => node(`person:o${i}`, { name: `Ägare ${i}` }))
    const edges = owners.map((o, i) => edge(o.key, company.key, shares[i]!))
    const view = groupSmallOwners([company, ...owners], edges)
    expect(view.edges.map((e) => e.owner)).toEqual(['person:o0', 'person:o1', 'person:o2', 'person:o3'])
    expect(view.groups).toHaveLength(1)
    const group = view.groups[0]!
    expect(group).toMatchObject({ key: `owners:${company.key}`, owned: company.key, owners: ['person:o4', 'person:o5', 'person:o6', 'person:o7'] })
    expect(group.capital_pct).toBeCloseTo(4.54, 2)
    expect(view.nodes.map((n) => n.key)).not.toContain('person:o7')
  })

  it('ranks owners by their number of shares when the register gives no share, not by name', () => {
    const counts = [10, 15031, 20120, 1503, 5781, 300, 40]
    const owners = counts.map((_, i) => node(`person:o${i}`, { name: `Ägare ${String.fromCharCode(65 + i)}` }))
    const edges = owners.map((o, i) => edge(o.key, company.key, null, { shares: counts[i]! }))
    const view = groupSmallOwners([company, ...owners], edges)
    expect(view.edges.map((e) => e.owner).sort()).toEqual(['person:o1', 'person:o2', 'person:o3', 'person:o4'])
    expect(view.groups[0]!.owners).toEqual(['person:o5', 'person:o6', 'person:o0'])
  })

  it('keeps a card for the reader\'s own company and for a majority owner, whatever their share', () => {
    const own = node('org:5590000002', { kind: 'company', name: 'Eget AB', company_id: 'c-2' })
    const small = Array.from({ length: 6 }, (_, i) => node(`person:s${i}`))
    const edges = [
      ...small.map((o, i) => edge(o.key, company.key, 10 - i)),
      edge(own.key, company.key, 0.5),
    ]
    const view = groupSmallOwners([company, own, ...small], edges)
    expect(view.edges.map((e) => e.owner)).toContain(own.key)
    expect(view.groups[0]!.owners).not.toContain(own.key)
  })

  it('keeps an owner\'s card when it also owns something drawn, and groups only its line here', () => {
    const other = node('org:5590000003', { kind: 'company', name: 'Annat AB', company_id: 'c-3' })
    const owners = Array.from({ length: 7 }, (_, i) => node(`person:p${i}`))
    const edges = [...owners.map((o, i) => edge(o.key, company.key, 20 - i)), edge('person:p6', other.key, 100)]
    const view = groupSmallOwners([company, other, ...owners], edges)
    expect(view.groups[0]!.owners).toContain('person:p6')
    expect(view.nodes.map((n) => n.key)).toContain('person:p6')
    expect(view.edges.map((e) => e.key)).toContain(`person:p6>${other.key}`)
  })

  it('adds up no share when none is known, and marks the card public only when every line is', () => {
    const owners = Array.from({ length: 7 }, (_, i) => node(`person:q${i}`))
    const edges = owners.map((o, i) => edge(o.key, company.key, i < 4 ? 10 : null, { public_only: i >= 4 }))
    const group = groupSmallOwners([company, ...owners], edges).groups[0]!
    expect(group.capital_pct).toBeNull()
    expect(group.public_only).toBe(true)
  })

  it('keeps a company with no lines at all', () => {
    const view = groupSmallOwners([company], [])
    expect(view.nodes).toEqual([company])
  })
})

describe('mapShareDigits', () => {
  const fmt = (v: number) => new Intl.NumberFormat('sv-SE', mapShareDigits(v)).format(v)

  it('prints a share short: whole from 10, one decimal below, one figure under 1', () => {
    expect(fmt(43.03)).toBe('43')
    expect(fmt(100)).toBe('100')
    expect(fmt(4.33)).toBe('4,3')
    expect(fmt(0.22)).toBe('0,2')
    expect(fmt(0.04)).toBe('0,04')
  })

  it('never prints a majority just over half as an even 50', () => {
    expect(fmt(50.04)).toBe('50,04')
    expect(fmt(50.4)).toBe('50,4')
  })
})

describe('companiesToAdd', () => {
  const outside = (key: string, over: Partial<GroupMapNode> = {}) => node(key, { kind: 'company', name: key, org_number: key.slice(4), ...over })

  it('offers a subsidiary and a majority owner outside Accounted, not an investor with a small stake', () => {
    const sub = outside('org:5590000010')
    const parent = outside('org:5590000011')
    const investor = outside('org:5590000012')
    const added = companiesToAdd([company, sub, parent, investor], [
      edge(company.key, sub.key, 100),
      edge(parent.key, company.key, 60),
      edge(investor.key, company.key, 3.5),
    ])
    expect(added.map((n) => n.key).sort()).toEqual([sub.key, parent.key].sort())
  })

  it('offers a company the reader has a role in by BankID, and never one without a Swedish number or already in Accounted', () => {
    const picked = outside('org:5590000013', { pick: '4711' })
    const foreign = node('name:exempel ag', { kind: 'company', name: 'Exempel AG' })
    const added = companiesToAdd([company, picked, foreign], [edge(picked.key, company.key, 1), edge(foreign.key, company.key, 60)])
    expect(added.map((n) => n.key)).toEqual([picked.key])
  })
})

