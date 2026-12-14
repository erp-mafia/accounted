/**
 * The public ownership trees (lib/commitments/ownership-tree.ts): which trees
 * a refresh fetches, that one fetched tree covers the companies in it, and
 * that a spent budget stops the run.
 */
import { describe, expect, it, vi } from 'vitest'
import { normalizeOwnerName, refreshOwnershipTrees, treesToFetch, type SavedOwnershipTree, type TreeCandidate } from '../ownership-tree'

const NOW = new Date('2026-12-10T12:00:00Z')
const holding: TreeCandidate = { company_id: 'c-holding', org_number: '5590001000', provider_company_id: '111' }
const konsult: TreeCandidate = { company_id: 'c-konsult', org_number: '5590001111', provider_company_id: null }

const savedTree = (companyId: string, fetchedAt: string, orgs: string[]): SavedOwnershipTree => ({
  company_id: companyId,
  fetched_at: fetchedAt,
  tree: { nodes: orgs.map((o) => ({ key: `org:${o}`, kind: 'company', name: o, org_number: o, country: 'SE' })), edges: [] },
})

function serviceClient() {
  const upsert = vi.fn().mockResolvedValue({ error: null })
  return { client: { from: vi.fn(() => ({ upsert })) } as never, upsert }
}

describe('treesToFetch', () => {
  it('skips a company with a tree younger than 30 days and one a fresh tree already reaches', () => {
    const saved = [savedTree(holding.company_id, '2026-12-01T00:00:00Z', ['5590001000', '5590001111'])]
    expect(treesToFetch([holding, konsult], saved, NOW)).toEqual([])
  })

  it('fetches again a tree older than 30 days', () => {
    const saved = [savedTree(holding.company_id, '2026-10-01T00:00:00Z', ['5590001000'])]
    expect(treesToFetch([holding], saved, NOW)).toEqual([holding])
  })
})

describe('refreshOwnershipTrees', () => {
  it('fetches the holding once and lets its tree cover the subsidiary', async () => {
    const { client, upsert } = serviceClient()
    const fetchTree = vi.fn().mockResolvedValue({
      status: 'found',
      tree: { nodes: [{ key: 'org:5590001000', kind: 'company', name: 'H', org_number: '5590001000', country: 'SE' }, { key: 'org:5590001111', kind: 'company', name: 'K', org_number: '5590001111', country: 'SE' }], edges: [] },
    })
    const result = await refreshOwnershipTrees(client, [holding, konsult], [], { now: NOW, subject: 'user-1', fetchTree })
    expect(result).toEqual({ fetched: 1, skipped: 1, stopped: null })
    expect(fetchTree).toHaveBeenCalledWith({ orgNumber: '5590001000', providerCompanyId: '111' }, { purpose: 'group_tree', subject: 'user-1' })
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ company_id: holding.company_id, source: 'tic', fetched_at: NOW.toISOString() }), { onConflict: 'company_id' })
  })

  it('saves an empty tree for a company the register does not know, so it is not asked again for 30 days', async () => {
    const { client, upsert } = serviceClient()
    const fetchTree = vi.fn().mockResolvedValue({ status: 'not_found' })
    await refreshOwnershipTrees(client, [konsult], [], { now: NOW, subject: null, fetchTree })
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ tree: { nodes: [], edges: [] } }), { onConflict: 'company_id' })
  })

  it('stops at a spent budget and saves nothing', async () => {
    const { client, upsert } = serviceClient()
    const fetchTree = vi.fn().mockResolvedValue({ status: 'unavailable', reason: 'rate_limited' })
    const result = await refreshOwnershipTrees(client, [holding, konsult], [], { now: NOW, subject: null, fetchTree })
    expect(result).toEqual({ fetched: 0, skipped: 0, stopped: 'rate_limited' })
    expect(fetchTree).toHaveBeenCalledTimes(1)
    expect(upsert).not.toHaveBeenCalled()
  })
})

describe('normalizeOwnerName', () => {
  it('lowercases, drops (publ) and collapses spaces', () => {
    expect(normalizeOwnerName('  Exempel   Holding AB (publ) ')).toBe('exempel holding ab')
  })
})
