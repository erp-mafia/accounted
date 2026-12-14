/**
 * The group map's merge (lib/commitments/group-map.ts): which source a link
 * shows, when a link is public only, how nodes from the books and the public
 * trees become one, and what a firm's team keeps.
 */
import { describe, expect, it } from 'vitest'
import { mergeGroupMap, treeCandidates, withAddPicks, type GroupMapNode, type MapCompany, type MergeInput } from '../group-map'
import type { SavedOwnershipTree } from '../ownership-tree'

const holding: MapCompany = { id: 'c-holding', name: 'Exempel Holding AB', org_number: '559000-1000', entity_type: 'aktiebolag', provider_company_id: '111' }
const konsult: MapCompany = { id: 'c-konsult', name: 'Exempel Konsult AB', org_number: '5590001111', entity_type: 'aktiebolag', provider_company_id: null }
const firm: MapCompany = { id: 'c-ef', name: 'Erik Exempel Foto', org_number: '199001011234', entity_type: 'enskild_firma', provider_company_id: null }

function input(over: Partial<MergeInput> = {}): MergeInput {
  return {
    companies: [holding, konsult],
    memberCompanies: [holding, konsult],
    activeCompanyId: holding.id,
    holders: [],
    groupLinks: [],
    trees: [],
    onlyActiveComponent: false,
    ...over,
  }
}

const tree = (companyId: string, edges: SavedOwnershipTree['tree']['edges'], nodes: SavedOwnershipTree['tree']['nodes'], fetchedAt = '2026-12-01T10:00:00Z'): SavedOwnershipTree => ({
  company_id: companyId,
  fetched_at: fetchedAt,
  tree: { nodes, edges },
})

describe('mergeGroupMap', () => {
  const publicTree = (owned = 'org:5590001111') => tree(holding.id, [
    { owner: 'org:5590001000', owned, capital_pct: 60, shares: null, band: null, source: 'AnnualReport', as_of: '2025-06-30' },
    { owner: 'person:gammal agare', owned, capital_pct: 40, shares: null, band: null, source: 'Minutes', as_of: '2025-06-30' },
  ], [
    { key: 'org:5590001000', kind: 'company', name: 'EXEMPEL HOLDING AB', org_number: '5590001000', country: 'SE' },
    { key: 'org:5590001111', kind: 'company', name: 'EXEMPEL KONSULT AB', org_number: '5590001111', country: 'SE' },
    { key: 'person:gammal agare', kind: 'person', name: 'Gammal Ägare', org_number: null, country: null },
  ])
  const konsultHolder = { company_id: konsult.id, name: 'Exempel Holding AB', kind: 'company' as const, org_number: '5590001000', capital_pct: 100, votes_pct: 100, shares: 500 }

  it('follows an aktiebok that holds every share alone: the public registers\' owners of that company are left out', () => {
    const map = mergeGroupMap(input({ holders: [konsultHolder], trees: [publicTree()], completeRegisters: new Set([konsult.id]) }))
    expect(map.edges).toHaveLength(1)
    const edge = map.edges[0]!
    expect(edge.capital_pct).toBe(100)
    expect(edge.public_only).toBe(false)
    expect(edge.sources.map((s) => s.kind)).toEqual(['aktiebok'])
    // An owner only an older filing names leaves the map with its link.
    expect(map.nodes.find((n) => n.key === 'person:gammal agare')).toBeUndefined()
    // A company in Accounted keeps the name it has here.
    expect(map.nodes.find((n) => n.key === 'org:5590001000')?.name).toBe('Exempel Holding AB')
    expect(map.nodes.find((n) => n.key === 'org:5590001111')?.company_id).toBe(konsult.id)
  })

  it('follows the public registers over an aktiebok that does not hold every share', () => {
    const map = mergeGroupMap(input({
      holders: [{ company_id: konsult.id, name: 'Någon Annan', kind: 'person', org_number: null, capital_pct: 10, votes_pct: 10, shares: 50 }],
      trees: [publicTree()],
    }))
    expect(map.edges.map((e) => e.owner).sort()).toEqual(['org:5590001000', 'person:gammal agare'])
    expect(map.edges.every((e) => e.public_only)).toBe(true)
    expect(map.nodes.find((n) => n.key === 'person:någon annan')).toBeUndefined()
  })

  it('keeps what the aktiebok holds when the public registers name no owner', () => {
    const map = mergeGroupMap(input({ holders: [konsultHolder] }))
    expect(map.edges).toHaveLength(1)
    expect(map.edges[0]!.sources.map((s) => s.kind)).toEqual(['aktiebok'])
  })

  it('always keeps a link a person added, beside a complete aktiebok', () => {
    const map = mergeGroupMap(input({
      holders: [konsultHolder],
      trees: [publicTree()],
      completeRegisters: new Set([konsult.id]),
      groupLinks: [{ id: 'gl-9', company_id: konsult.id, relation: 'parent', counterparty_name: 'Exempel Holding AB', counterparty_org_number: '559000-1000', ownership_percent: 100, voting_percent: 100, valid_from: null }],
    }))
    expect(map.edges[0]!.sources.map((s) => s.kind)).toEqual(['aktiebok', 'group_link'])
  })

  it('keeps a company holder without a Swedish number a company, by its name', () => {
    const map = mergeGroupMap(input({
      holders: [{ company_id: holding.id, name: 'Exempel AG', kind: 'company', org_number: null, capital_pct: 4.33, votes_pct: 4.33, shares: 433 }],
    }))
    const node = map.nodes.find((n) => n.name === 'Exempel AG')!
    expect(node.kind).toBe('company')
    expect(node.key).toBe('name:exempel ag')
    expect(node.org_number).toBeNull()
  })

  it('marks a link only the public registers name as public only, with the band when that is all they say', () => {
    const map = mergeGroupMap(input({
      trees: [tree(holding.id, [{ owner: 'person:erik exempel', owned: 'org:5590001000', capital_pct: null, shares: null, band: 'Mer än 50 procent', source: 'Bolagsverket', as_of: null }], [
        { key: 'person:erik exempel', kind: 'person', name: 'Erik Exempel', org_number: null, country: null },
        { key: 'org:5590001000', kind: 'company', name: 'Exempel Holding AB', org_number: '5590001000', country: 'SE' },
      ])],
    }))
    const edge = map.edges[0]!
    expect(edge.public_only).toBe(true)
    expect(edge.band).toBe('Mer än 50 procent')
    expect(edge.capital_pct).toBeNull()
  })

  it('merges an aktiebok holder and a public owner of the same name into one person', () => {
    // Erik holds the holding (its aktiebok) and, by a public tree, a company outside Accounted.
    const map = mergeGroupMap(input({
      holders: [{ company_id: holding.id, name: 'Erik  Exempel', kind: 'person', org_number: null, capital_pct: 100, votes_pct: 100, shares: 1000 }],
      completeRegisters: new Set([holding.id]),
      trees: [tree(holding.id, [{ owner: 'person:erik exempel', owned: 'org:5590009999', capital_pct: 50, shares: null, band: null, source: 'AnnualReport', as_of: '2025-09-22' }], [
        { key: 'person:erik exempel', kind: 'person', name: 'Erik Exempel', org_number: null, country: null },
        { key: 'org:5590009999', kind: 'company', name: 'Annat AB', org_number: '5590009999', country: 'SE' },
      ])],
    }))
    expect(map.nodes.filter((n) => n.kind === 'person')).toHaveLength(1)
    expect(map.edges.filter((e) => e.owner === 'person:erik exempel')).toHaveLength(2)
  })

  it('makes one owner of a person the public data names twice for the same company, under the longer name', () => {
    const map = mergeGroupMap(input({
      trees: [tree(holding.id, [
        { owner: 'person:anna lisa exempel', owned: 'org:5590001000', capital_pct: null, shares: 400, band: null, source: 'Minutes', as_of: '2025-09-22' },
        { owner: 'person:anna maria lisa exempel', owned: 'org:5590001000', capital_pct: null, shares: null, band: 'Mer än 50 procent', source: 'Bolagsverket', as_of: null },
      ], [
        { key: 'person:anna lisa exempel', kind: 'person', name: 'Anna Lisa Exempel', org_number: null, country: null },
        { key: 'person:anna maria lisa exempel', kind: 'person', name: 'Anna Maria Lisa Exempel', org_number: null, country: null },
      ])],
    }))
    const persons = map.nodes.filter((n) => n.kind === 'person')
    expect(persons.map((n) => n.name)).toEqual(['Anna Maria Lisa Exempel'])
    expect(map.edges).toHaveLength(1)
    // The source that says the most stays: the shares over the band.
    expect(map.edges[0]!.shares).toBe(400)
  })

  it('makes one owner of a name without the first name the person does not go by', () => {
    const map = mergeGroupMap(input({
      trees: [tree(holding.id, [
        { owner: 'person:emil exempel', owned: 'org:5590001000', capital_pct: 40, shares: null, band: null, source: 'Minutes', as_of: '2025-09-22' },
        { owner: 'person:carl emil exempel', owned: 'org:5590001000', capital_pct: null, shares: null, band: 'Mer än 25 procent', source: 'Bolagsverket', as_of: null },
      ], [
        { key: 'person:emil exempel', kind: 'person', name: 'Emil Exempel', org_number: null, country: null },
        { key: 'person:carl emil exempel', kind: 'person', name: 'Carl Emil Exempel', org_number: null, country: null },
      ])],
    }))
    expect(map.nodes.filter((n) => n.kind === 'person').map((n) => n.name)).toEqual(['Carl Emil Exempel'])
    expect(map.edges[0]!.capital_pct).toBe(40)
  })

  it('keeps two people apart when both state a share and the shares differ', () => {
    const map = mergeGroupMap(input({
      trees: [tree(holding.id, [
        { owner: 'person:erik exempel', owned: 'org:5590001000', capital_pct: 30, shares: null, band: null, source: 'AnnualReport', as_of: null },
        { owner: 'person:erik johan exempel', owned: 'org:5590001000', capital_pct: 20, shares: null, band: null, source: 'AnnualReport', as_of: null },
      ], [
        { key: 'person:erik exempel', kind: 'person', name: 'Erik Exempel', org_number: null, country: null },
        { key: 'person:erik johan exempel', kind: 'person', name: 'Erik Johan Exempel', org_number: null, country: null },
      ])],
    }))
    expect(map.nodes.filter((n) => n.kind === 'person')).toHaveLength(2)
  })

  it('keeps two people apart when neither name holds the other\'s every part', () => {
    const map = mergeGroupMap(input({
      trees: [tree(holding.id, [
        { owner: 'person:erik johan exempel', owned: 'org:5590001000', capital_pct: 50, shares: null, band: null, source: 'AnnualReport', as_of: null },
        { owner: 'person:erik peter exempel', owned: 'org:5590001000', capital_pct: 50, shares: null, band: null, source: 'AnnualReport', as_of: null },
      ], [
        { key: 'person:erik johan exempel', kind: 'person', name: 'Erik Johan Exempel', org_number: null, country: null },
        { key: 'person:erik peter exempel', kind: 'person', name: 'Erik Peter Exempel', org_number: null, country: null },
      ])],
    }))
    expect(map.nodes.filter((n) => n.kind === 'person')).toHaveLength(2)
  })

  it('reads a count of 0 from a register that names an owner without one as unknown', () => {
    const map = mergeGroupMap(input({
      trees: [tree(holding.id, [{ owner: 'org:5590002000', owned: 'org:5590001000', capital_pct: null, shares: 0, band: null, source: 'SCB', as_of: null }], [
        { key: 'org:5590002000', kind: 'company', name: 'Moder AB', org_number: '5590002000', country: 'SE' },
      ])],
    }))
    expect(map.edges[0]!.shares).toBeNull()
  })

  it('leaves out a beneficial owner beside an owner with a known share or a company that owns the company', () => {
    const bo = { owner: 'person:erik exempel', owned: 'org:5590001000', capital_pct: null, shares: null, band: '100 %', source: 'Bolagsverket', as_of: null }
    const nodes = [
      { key: 'person:erik exempel', kind: 'person' as const, name: 'Erik Exempel', org_number: null, country: null },
      { key: 'org:5590002000', kind: 'company' as const, name: 'Moder AB', org_number: '5590002000', country: 'SE' },
    ]
    const besideCompany = mergeGroupMap(input({ trees: [tree(holding.id, [{ owner: 'org:5590002000', owned: 'org:5590001000', capital_pct: null, shares: 0, band: null, source: 'SCB', as_of: null }, bo], nodes)] }))
    expect(besideCompany.edges.map((e) => e.owner)).toEqual(['org:5590002000'])
    expect(besideCompany.nodes.find((n) => n.key === 'person:erik exempel')).toBeUndefined()

    const besideShare = mergeGroupMap(input({ trees: [tree(holding.id, [{ owner: 'person:anna exempel', owned: 'org:5590001000', capital_pct: 60, shares: null, band: null, source: 'AnnualReport', as_of: null }, bo], [...nodes, { key: 'person:anna exempel', kind: 'person' as const, name: 'Anna Exempel', org_number: null, country: null }])] }))
    expect(besideShare.edges.map((e) => e.owner)).toEqual(['person:anna exempel'])
  })

  it('keeps the beneficial owners when the bands are all the registers say', () => {
    const map = mergeGroupMap(input({
      trees: [tree(holding.id, [
        { owner: 'person:erik exempel', owned: 'org:5590001000', capital_pct: null, shares: null, band: 'Mer än 25 % men inte mer än 50 %', source: 'Bolagsverket', as_of: null },
        { owner: 'person:anna exempel', owned: 'org:5590001000', capital_pct: null, shares: null, band: 'Mer än 50 % men inte mer än 75 %', source: 'Bolagsverket', as_of: null },
      ], [
        { key: 'person:erik exempel', kind: 'person', name: 'Erik Exempel', org_number: null, country: null },
        { key: 'person:anna exempel', kind: 'person', name: 'Anna Exempel', org_number: null, country: null },
      ])],
    }))
    expect(map.edges).toHaveLength(2)
  })

  it('leaves out a line with no figure when its owner already reaches the company through others', () => {
    const map = mergeGroupMap(input({
      trees: [tree(holding.id, [
        { owner: 'org:5590001000', owned: 'org:5590003000', capital_pct: 90, shares: null, band: null, source: 'AnnualReport', as_of: null },
        { owner: 'org:5590003000', owned: 'org:5590004000', capital_pct: 100, shares: null, band: null, source: 'AnnualReport', as_of: null },
        { owner: 'org:5590001000', owned: 'org:5590004000', capital_pct: null, shares: 0, band: null, source: 'SCB', as_of: null },
      ], [
        { key: 'org:5590003000', kind: 'company', name: 'Dotter AB', org_number: '5590003000', country: 'SE' },
        { key: 'org:5590004000', kind: 'company', name: 'Dotterdotter AB', org_number: '5590004000', country: 'SE' },
      ])],
    }))
    expect(map.edges.map((e) => `${e.owner}>${e.owned}`).sort()).toEqual(['org:5590001000>org:5590003000', 'org:5590003000>org:5590004000'])
  })

  it('draws a group link from the company that holds it, parent above, subsidiary below', () => {
    const map = mergeGroupMap(input({
      groupLinks: [
        { id: 'gl-1', company_id: holding.id, relation: 'subsidiary', counterparty_name: 'Exempel ApS', counterparty_org_number: null, ownership_percent: 100, voting_percent: 100, valid_from: '2026-11-02' },
        { id: 'gl-2', company_id: konsult.id, relation: 'parent', counterparty_name: 'Exempel Holding AB', counterparty_org_number: '559000-1000', ownership_percent: 100, voting_percent: 100, valid_from: null },
      ],
    }))
    const aps = map.edges.find((e) => e.owned === 'name:exempel aps')
    expect(aps?.owner).toBe('org:5590001000')
    expect(aps?.sources[0]).toMatchObject({ kind: 'group_link', group_link_id: 'gl-1', company_id: holding.id })
    expect(map.edges.find((e) => e.owner === 'org:5590001000' && e.owned === 'org:5590001111')).toBeDefined()
  })

  it('never keys or shows a sole trader by its number, which is a personnummer', () => {
    const map = mergeGroupMap(input({ companies: [holding, firm], memberCompanies: [holding, firm] }))
    const node = map.nodes.find((n) => n.company_id === firm.id)!
    expect(node.key).toBe('company:c-ef')
    expect(node.org_number).toBeNull()
    expect(JSON.stringify(map)).not.toContain('199001011234')
  })

  it('keeps one public source per link when two saved trees both reach it', () => {
    const edge = { owner: 'org:5590001000', owned: 'org:5590001111', capital_pct: 100, shares: null, band: null, source: 'AnnualReport', as_of: null }
    const nodes = [{ key: 'org:5590001000', kind: 'company' as const, name: 'H', org_number: '5590001000', country: 'SE' }, { key: 'org:5590001111', kind: 'company' as const, name: 'K', org_number: '5590001111', country: 'SE' }]
    const map = mergeGroupMap(input({ trees: [tree(holding.id, [edge], nodes), tree(konsult.id, [edge], nodes, '2026-11-01T10:00:00Z')] }))
    expect(map.edges[0]!.sources).toHaveLength(1)
    expect(map.public_fetched_at).toBe('2026-11-01T10:00:00Z')
  })

  it('in a firm\'s team keeps only what links to the active company', () => {
    const other: MapCompany = { id: 'c-client', name: 'Klient AB', org_number: '5590009999', entity_type: 'aktiebolag', provider_company_id: null }
    const map = mergeGroupMap(input({
      companies: [holding, konsult, other],
      memberCompanies: [holding, konsult, other],
      holders: [{ company_id: konsult.id, name: 'Exempel Holding AB', kind: 'company', org_number: '5590001000', capital_pct: 100, votes_pct: 100, shares: 500 }],
      onlyActiveComponent: true,
    }))
    expect(map.nodes.map((n) => n.company_id).sort()).toEqual([holding.id, konsult.id].sort())
  })

  it('marks the active company', () => {
    const map = mergeGroupMap(input())
    expect(map.nodes.find((n) => n.active)?.company_id).toBe(holding.id)
  })
})

describe('treeCandidates', () => {
  it('takes the legal persons that keep an aktiebok, the active company first', () => {
    const out = treeCandidates([konsult, firm, holding], holding.id)
    expect(out.map((c) => c.company_id)).toEqual([holding.id, konsult.id])
    expect(out[0]).toEqual({ company_id: holding.id, org_number: '5590001000', provider_company_id: '111' })
  })
})

describe('withAddPicks', () => {
  const node = (over: Partial<GroupMapNode>): GroupMapNode => ({ key: 'k', kind: 'company', name: 'X AB', org_number: '5590002222', country: 'SE', company_id: null, entity_type: 'aktiebolag', active: false, ...over })

  it('gives a company not in Accounted the pick of the reader\'s role in it, matched on the org number in any spelling', () => {
    const [n] = withAddPicks([node({})], [{ companyId: 4711, companyRegistrationNumber: '559000-2222' }])
    expect(n!.pick).toBe('4711')
  })

  it('leaves the pick empty without a role, and never touches a company in Accounted or a person', () => {
    const out = withAddPicks(
      [node({ key: 'a' }), node({ key: 'b', company_id: 'c-1' }), node({ key: 'p', kind: 'person', org_number: null })],
      [{ companyId: 1, companyRegistrationNumber: '5560000000' }],
    )
    expect(out[0]!.pick).toBeNull()
    expect(out[1]!.pick).toBeUndefined()
    expect(out[2]!.pick).toBeUndefined()
  })
})
