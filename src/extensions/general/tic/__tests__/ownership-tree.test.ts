/**
 * The TIC side of the group map's public tree (lib/ownership-tree.ts): how a
 * Lens ownership-tree answer becomes nodes and links, that no personnummer
 * ever leaves the mapper, and how the service answers core.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const client = vi.hoisted(() => ({ getOwnershipTree: vi.fn(), searchCompanyByOrgNumber: vi.fn() }))
vi.mock('../lib/tic-client', async (importOriginal) => ({ ...(await importOriginal<object>()), ...client }))

import { fetchOwnershipTreeOutcome, mapOwnershipTree } from '../lib/ownership-tree'
import { TICAPIError, type TICOwnershipTreeNode } from '../lib/tic-types'

const PERSONNUMMER = '198001011234'

const root: TICOwnershipTreeNode = {
  companyId: 7,
  name: 'Exempel Holding AB',
  registrationNumber: '165590001003',
  countryCode: 'SE',
  parents: [
    { name: 'Erik Exempel', isPlaceholder: true, numberOfShares: 400, sources: [{ source: 'Minutes', numberOfShares: 400, asOfDate: '2025-09-22T00:00:00', isCurrent: true }] },
    // A sole trader as owner: its registration number is the owner's personnummer.
    { name: 'Sara Berg', registrationNumber: `${PERSONNUMMER}0001`, ownershipPercentage: 10 },
  ],
  children: [
    { companyId: 8, name: 'Exempel Konsult AB', registrationNumber: '165590001110', ownershipPercentage: 100, sources: [{ source: 'AnnualReport', percentage: 100, isCurrent: true }] },
    { name: 'Exempel ApS', countryCode: 'DK', isPlaceholder: true, ownershipPercentage: 100 },
  ],
  beneficialOwners: [
    // The raw answer carries the personnummer; the mapper must never read it.
    { name: 'Erik Exempel', extentCode: 'INTERVALL3', extentDescription: 'Mer än 75 procent', source: 'Bolagsverket', personalIdentityNumber: PERSONNUMMER } as never,
    { name: 'Lina Ek', extentCode: 'INTERVALL1', extentDescription: 'Mer än 25 procent men högst 50 procent', source: 'Bolagsverket', personalIdentityNumber: '197502023456' } as never,
    { name: 'Indirekt Ägare', extentDescription: 'Mer än 50 procent', intermediaryCompanyName: 'Mellan AB' },
  ],
}

describe('mapOwnershipTree', () => {
  const tree = mapOwnershipTree(root)
  const edge = (owner: string, owned: string) => tree.edges.find((e) => e.owner === owner && e.owned === owned)

  it('keys the company by its org number and owners above it', () => {
    expect(tree.nodes.find((n) => n.key === 'org:5590001003')).toMatchObject({ kind: 'company', org_number: '5590001003' })
    expect(edge('person:erik exempel', 'org:5590001003')).toMatchObject({ shares: 400, capital_pct: null, source: 'Minutes', as_of: '2025-09-22' })
  })

  it('reads a holding\'s share from the holding and a foreign company by its name', () => {
    expect(edge('org:5590001003', 'org:5590001110')).toMatchObject({ capital_pct: 100, source: 'AnnualReport' })
    expect(tree.nodes.find((n) => n.key === 'name:exempel aps')).toMatchObject({ kind: 'company', country: 'DK', org_number: null })
  })

  it('turns a sole trader owner into the person by name and drops the number', () => {
    expect(tree.nodes.find((n) => n.key === 'person:sara berg')).toMatchObject({ kind: 'person', org_number: null })
  })

  it('adds a beneficial owner as a band only when no owner link names the person and it is held directly', () => {
    expect(edge('person:lina ek', 'org:5590001003')).toMatchObject({ band: 'Mer än 25 procent men högst 50 procent', source: 'Bolagsverket' })
    // Erik is already an owner by shares: no second link from the register's band.
    expect(edge('person:erik exempel', 'org:5590001003')?.band).toBeNull()
    expect(tree.nodes.find((n) => n.key === 'person:indirekt ägare')).toBeUndefined()
  })

  it('never lets a personnummer through', () => {
    const json = JSON.stringify(tree)
    expect(json).not.toContain(PERSONNUMMER)
    expect(json).not.toContain('197502023456')
    expect(json).not.toContain('personalIdentityNumber')
  })
})

describe('fetchOwnershipTreeOutcome', () => {
  beforeEach(() => vi.clearAllMocks())

  it('uses the known Lens id and charges the group_tree budget', async () => {
    client.getOwnershipTree.mockResolvedValue(root)
    const out = await fetchOwnershipTreeOutcome({ orgNumber: '5590001003', providerCompanyId: '7' }, { purpose: 'group_tree', subject: 'user-1' })
    expect(out.status).toBe('found')
    expect(client.searchCompanyByOrgNumber).not.toHaveBeenCalled()
    expect(client.getOwnershipTree).toHaveBeenCalledWith(7, { purpose: 'group_tree', subject: 'user-1' })
  })

  it('finds the company by org number first when no id is known', async () => {
    client.searchCompanyByOrgNumber.mockResolvedValue({ companyId: 7 })
    client.getOwnershipTree.mockResolvedValue(root)
    await fetchOwnershipTreeOutcome({ orgNumber: '5590001003', providerCompanyId: null }, { purpose: 'group_tree' })
    expect(client.searchCompanyByOrgNumber).toHaveBeenCalledWith('5590001003', { purpose: 'group_tree', subject: null })
  })

  it('answers not_found for a company the register does not know', async () => {
    client.searchCompanyByOrgNumber.mockResolvedValue(null)
    await expect(fetchOwnershipTreeOutcome({ orgNumber: '5590009999', providerCompanyId: null })).resolves.toEqual({ status: 'not_found' })
  })

  it('answers a spent budget as unavailable, never a throw', async () => {
    client.getOwnershipTree.mockRejectedValue(new TICAPIError('budget', 429, 'RATE_LIMIT_EXCEEDED'))
    await expect(fetchOwnershipTreeOutcome({ orgNumber: '5590001003', providerCompanyId: '7' })).resolves.toEqual({ status: 'unavailable', reason: 'rate_limited' })
  })
})
