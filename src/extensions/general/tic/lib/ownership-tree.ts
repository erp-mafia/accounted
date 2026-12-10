import { isLegalPersonOrgNumber } from '@/lib/invariants/org-number'
import {
  companyNodeKey,
  personNodeKey,
  type OwnershipTreeOutcome,
  type OwnershipTreeRequest,
  type PublicOwnershipTree,
  type PublicTreeEdge,
  type PublicTreeNode,
} from '@/lib/commitments/ownership-tree'
import { toTicCallPurpose } from '@/lib/tic-budget/budget'
import { getOwnershipTree, searchCompanyByOrgNumber } from './tic-client'
import { lensRegistrationToOrgNumber, unavailableReason } from './lookup'
import { TICAPIError, type TICOwnershipTreeNode } from './tic-types'

/**
 * A Lens node as a node of the group map. A Swedish legal person keeps its
 * org number; a registration number that is not a legal person's (a sole
 * trader's, which is the owner's personnummer) is never kept, and the node
 * becomes the person by name. A node without a number is a foreign company
 * when Lens names a country other than Sweden, else a person.
 */
function nodeOf(n: TICOwnershipTreeNode): PublicTreeNode | null {
  const name = (n.name ?? '').trim()
  const reg = n.registrationNumber ? lensRegistrationToOrgNumber(n.registrationNumber) : null
  if (reg && isLegalPersonOrgNumber(reg)) {
    return { key: companyNodeKey(reg, name), kind: 'company', name: name || reg, org_number: reg, country: n.countryCode ?? 'SE' }
  }
  if (!name) return null
  if (!reg && n.countryCode && n.countryCode !== 'SE') {
    return { key: companyNodeKey(null, name), kind: 'company', name, org_number: null, country: n.countryCode }
  }
  return { key: personNodeKey(name), kind: 'person', name, org_number: null, country: null }
}

/** The share on a link, read from the node at the other end of it: the owner for an owner, the holding for a holding. */
function linkOf(via: TICOwnershipTreeNode): Omit<PublicTreeEdge, 'owner' | 'owned' | 'band'> {
  const current = (via.sources ?? []).filter((s) => s.isCurrent !== false)
  const first = current[0] ?? null
  const pct = via.ownershipPercentage ?? first?.percentage ?? null
  const shares = via.numberOfShares ?? first?.numberOfShares ?? null
  return {
    capital_pct: pct === null || pct === undefined ? null : Number(pct),
    shares: shares === null || shares === undefined ? null : Number(shares),
    source: first?.source ?? null,
    as_of: first?.asOfDate ? first.asOfDate.slice(0, 10) : null,
  }
}

/**
 * Lens's tree as nodes and links. Owners come from `parents`, holdings from
 * `children`, recursively. A beneficial owner becomes a link with
 * Bolagsverket's band only when no owner link names the same person and it is
 * held directly (an owner through a company is already the chain of links).
 * Reads names, numbers and shares only: the personnummer Lens sends with a
 * beneficial owner never leaves this function.
 */
export function mapOwnershipTree(root: TICOwnershipTreeNode): PublicOwnershipTree {
  const nodes = new Map<string, PublicTreeNode>()
  const edges = new Map<string, PublicTreeEdge>()
  const seen = new Set<TICOwnershipTreeNode>()

  const add = (n: TICOwnershipTreeNode): PublicTreeNode | null => {
    const node = nodeOf(n)
    if (node && !nodes.has(node.key)) nodes.set(node.key, node)
    return node ? nodes.get(node.key)! : null
  }
  const link = (owner: PublicTreeNode, owned: PublicTreeNode, edge: Omit<PublicTreeEdge, 'owner' | 'owned'>) => {
    const key = `${owner.key}>${owned.key}`
    if (owner.key === owned.key || edges.has(key)) return
    edges.set(key, { owner: owner.key, owned: owned.key, ...edge })
  }

  const visit = (n: TICOwnershipTreeNode, self: PublicTreeNode) => {
    if (seen.has(n)) return
    seen.add(n)
    for (const parent of n.parents ?? []) {
      const owner = add(parent)
      if (!owner) continue
      link(owner, self, { band: null, ...linkOf(parent) })
      visit(parent, owner)
    }
    for (const child of n.children ?? []) {
      const owned = add(child)
      if (!owned) continue
      link(self, owned, { band: null, ...linkOf(child) })
      visit(child, owned)
    }
    for (const bo of n.beneficialOwners ?? []) {
      if (bo.isCurrent === false || bo.intermediaryCompanyName) continue
      const name = (bo.name ?? '').trim()
      if (!name) continue
      const person: PublicTreeNode = { key: personNodeKey(name), kind: 'person', name, org_number: null, country: null }
      if (edges.has(`${person.key}>${self.key}`)) continue
      if (!nodes.has(person.key)) nodes.set(person.key, person)
      link(person, self, {
        capital_pct: null,
        shares: null,
        band: bo.extentDescription ?? bo.extentCode ?? null,
        source: bo.source ?? 'Bolagsverket',
        as_of: null,
      })
    }
  }

  const rootNode = add(root)
  if (rootNode) visit(root, rootNode)
  return { nodes: [...nodes.values()], edges: [...edges.values()] }
}

/**
 * The tree as core asks for it (OWNERSHIP_TREE_SERVICE). A known Lens id
 * saves the search call; without one the company is found by its org number
 * first. The register's own failures, a spent budget among them, are an
 * `unavailable` answer with the reason, never a throw.
 */
export async function fetchOwnershipTreeOutcome(
  request: OwnershipTreeRequest,
  charge: { purpose?: unknown; subject?: unknown } = {},
): Promise<OwnershipTreeOutcome> {
  const ctx = {
    purpose: toTicCallPurpose(charge.purpose),
    subject: typeof charge.subject === 'string' ? charge.subject : null,
  }
  try {
    let id = request.providerCompanyId && /^\d{1,15}$/.test(request.providerCompanyId) ? Number(request.providerCompanyId) : null
    if (id === null) {
      const doc = await searchCompanyByOrgNumber(request.orgNumber, ctx)
      if (!doc) return { status: 'not_found' }
      id = doc.companyId
    }
    const root = await getOwnershipTree(id, ctx)
    if (!root) return { status: 'not_found' }
    return { status: 'found', tree: mapOwnershipTree(root) }
  } catch (error) {
    if (error instanceof TICAPIError) return { status: 'unavailable', reason: unavailableReason(error.code) }
    throw error
  }
}
