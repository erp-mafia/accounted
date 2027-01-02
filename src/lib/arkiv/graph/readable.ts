import { readsArchivedAgreement } from '@/lib/auth/readable-agreement'
import { readsPayroll } from '@/lib/auth/scope-catalog'
import type { CompanyGraph } from './types'

/**
 * The company graph as a caller with these scopes reads it. The people in it
 * are the employees, each tied to the accounts by what the salary runs paid
 * them: a key reads that with payroll:read, as it reads the employees and the
 * runs themselves. So does an employment agreement registered by hand, with
 * the payments it expects (lib/auth/readable-agreement.ts). Everything
 * else is the same picture. No key scopes means a person in the app.
 */
export function graphAsReadBy(keyScopes: readonly string[] | null | undefined, graph: CompanyGraph): CompanyGraph {
  if (readsPayroll(keyScopes)) return graph
  // An agreement the archive read is drawn with the document it was read from.
  const documentOf = new Map(graph.links.filter((l) => l.kind === 'source').map((l) => [l.source, l.target]))
  const cut = new Set<string>()
  for (const { ref, kind, meta } of graph.nodes) {
    const readable =
      kind === 'agreement' ? readsArchivedAgreement(keyScopes, { kind: meta.agreement_kind, source_document_id: documentOf.get(ref) }) : kind !== 'person'
    if (!readable) cut.add(ref)
  }
  for (const l of graph.links) if (l.kind === 'upcoming' && cut.has(l.source)) cut.add(l.target)
  const nodes = graph.nodes.filter((n) => !cut.has(n.ref))
  return {
    ...graph,
    clusters: graph.clusters.map((c) => ({ ...c, count: nodes.filter((n) => n.cluster === c.id).length })),
    nodes,
    links: graph.links.filter((l) => !cut.has(l.source) && !cut.has(l.target)),
  }
}
