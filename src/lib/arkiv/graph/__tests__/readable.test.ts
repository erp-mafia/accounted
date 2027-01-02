import { describe, expect, it } from 'vitest'
import { graphAsReadBy } from '../readable'
import type { ClusterId, CompanyGraph, GraphLink, GraphNode, NodeKind } from '../types'

const KEY = ['documents:read', 'companies:read', 'payroll:write']
const PAYROLL = [...KEY, 'payroll:read']

const node = (ref: string, cluster: ClusterId, kind: NodeKind, meta: Record<string, unknown> = {}): GraphNode => ({ ref, cluster, kind, label: ref, weight: 1, meta })
const link = (source: string, target: string, kind: GraphLink['kind'], evidence: Record<string, unknown> = {}): GraphLink => ({ source, target, kind, evidence })

const agreement = (id: string, agreement_kind: string) => node(`agreement:${id}`, 'agreement', 'agreement', { agreement_kind, amount: 43900 })

const graph: CompanyGraph = {
  company: { ref: 'company:co-1', name: 'Testbolaget AB' },
  version: 1,
  computed_at: '2027-01-02T04:00:00Z',
  period: { from: '2026-01-01', to: '2026-12-31' },
  months: ['2026-12'],
  series: { '7010': [43900] },
  clusters: [
    { id: 'ledger', label: 'Bokföring', count: 2 },
    { id: 'agreement', label: 'Avtal', count: 3 },
    { id: 'document', label: 'Dokument', count: 1 },
    { id: 'person', label: 'Personer', count: 1 },
    { id: 'upcoming', label: 'Kommande', count: 2 },
  ],
  nodes: [
    node('account:7010', 'ledger', 'account'),
    node('account:5010', 'ledger', 'account'),
    node('person:anna', 'person', 'person', { role: 'employee' }),
    agreement('rent', 'rental'),
    agreement('by-hand', 'employment'),
    agreement('read', 'employment'),
    node('document:contract', 'document', 'document'),
    node('obligation:rent-1', 'upcoming', 'obligation', { amount: 12500 }),
    node('obligation:pay-1', 'upcoming', 'obligation', { amount: 43900 }),
  ],
  links: [
    link('person:anna', 'account:7010', 'role', { kind: 'derived', amount: 43900, payments: 1 }),
    link('agreement:rent', 'account:5010', 'matched', { amount: 12500 }),
    link('agreement:rent', 'obligation:rent-1', 'upcoming'),
    link('agreement:by-hand', 'obligation:pay-1', 'upcoming'),
    link('agreement:read', 'document:contract', 'source'),
  ],
  truncated: false,
}

const refs = (cut: CompanyGraph) => cut.nodes.map((n) => n.ref)

describe('graphAsReadBy', () => {
  it('leaves out the people, what the salary runs paid them, and an employment agreement registered by hand, for a key without payroll:read', () => {
    const told = graphAsReadBy(KEY, graph)
    expect(refs(told)).toEqual(['account:7010', 'account:5010', 'agreement:rent', 'agreement:read', 'document:contract', 'obligation:rent-1'])
    // No link is left with one end, and no cluster counts what is not there.
    expect(told.links.map((l) => [l.source, l.target])).toEqual([
      ['agreement:rent', 'account:5010'],
      ['agreement:rent', 'obligation:rent-1'],
      ['agreement:read', 'document:contract'],
    ])
    expect(Object.fromEntries(told.clusters.map((c) => [c.id, c.count]))).toEqual({ ledger: 2, agreement: 2, document: 1, person: 0, upcoming: 1 })
    // The ledger is read as it is: an account's movement is not one person's pay.
    expect(told).toMatchObject({ company: graph.company, series: graph.series, months: graph.months, truncated: false })
  })

  it('is the whole graph for a key with payroll:read and for a person in the app', () => {
    for (const reader of [PAYROLL, null, undefined]) expect(graphAsReadBy(reader, graph)).toBe(graph)
  })
})
