/**
 * What the supplier invoice list says about the attest of each open invoice,
 * for a company the attest policy governs (companyAttestsSupplierInvoices):
 * who attested it and when ("Anna 3 nov."), who it waits for ("Väntar på
 * Anna"), that it is below the policy's threshold ("Under gränsen") or that
 * the policy never asks attest for its supplier, that the
 * latest decision was a rejection, or that nobody can attest it under the
 * rules. A settled invoice and a credit note say nothing: attest is the gate
 * before payment, and the invoice page keeps the whole trail.
 *
 * The standing is the attest mail's (attestMailStanding): the list names the
 * people the mail asks, at the step the invoice is at. Pure; the reads are
 * list-attest-read.ts.
 */

import { attestMailStanding, type AttestMailCompany } from './attest-mail-plan'
import { invoiceNeedsAttest, latestRejection, supplierAttestRule, type AttestInvoiceFacts } from './attest-policy'
import { companyAttestsSupplierInvoices } from './lifecycle'
import { SETTLED_SUPPLIER_INVOICE_STATUSES } from './stages'
import type { ListAttest } from './list-attest-line'

// The list's display helpers live apart, with no imports, so the page that
// shows them does not load the attest rules (list-attest-line.ts).
export { attestWaitCount, listAttestLine, listTabCarriesAttestMark } from './list-attest-line'
export type { ListAttest, ListAttestLine } from './list-attest-line'

/** A list row as the rules read it (GET /api/supplier-invoices selects every column). */
export type ListAttestRow = AttestInvoiceFacts & {
  id: string
  status: string
  approved_at: string | null
  /** Who gave the attest that set approved_at; null on rows attested before it was recorded. */
  approved_by?: string | null
  due_date?: string | null
}

/** The row's attest, by user id, or null when the list says nothing about it. */
export function listAttestOf(company: AttestMailCompany, invoice: ListAttestRow): ListAttest | null {
  if (!companyAttestsSupplierInvoices(company.accountingMethod, company.policy.enabled)) return null
  if (invoice.is_credit_note || SETTLED_SUPPLIER_INVOICE_STATUSES.has(invoice.status)) return null
  if (invoice.approved_at) return { kind: 'attested', by: invoice.approved_by ?? null, at: invoice.approved_at }
  if (!invoiceNeedsAttest(company.policy, company.accountingMethod, invoice)) {
    return supplierAttestRule(company.policy, invoice.supplier_id) === 'never' ? { kind: 'supplier_never' } : { kind: 'below_threshold' }
  }
  // The mail's standing reads no due date; the list's rows may lack one.
  const standing = attestMailStanding(company, { ...invoice, due_date: invoice.due_date ?? '' })
  if (standing.kind === 'waiting') return { kind: 'waiting', on: standing.attesters }
  if (standing.kind === 'rejected') {
    return { kind: 'rejected', by: latestRejection(company.attestations.get(invoice.id) ?? [])?.user_id ?? null }
  }
  if (standing.kind === 'blocked') return { kind: 'blocked' }
  return null
}

/** Every user id the row names, for one read of their names. */
export function listAttestPeople(attest: ListAttest | null): string[] {
  if (!attest) return []
  if (attest.kind === 'waiting') return attest.on
  if ((attest.kind === 'attested' || attest.kind === 'rejected') && attest.by) return [attest.by]
  return []
}

/** "Anna" of "Anna Svensson": the first word of the person's name, or null without one. */
export function attestFirstName(name: string | null | undefined): string | null {
  const first = name?.trim().split(/\s+/)[0]
  return first ? first : null
}

/** The row with its user ids replaced by first names; someone without a name is left out (or null). */
export function nameListAttest(attest: ListAttest, firstNameOf: (userId: string) => string | null): ListAttest {
  if (attest.kind === 'waiting') {
    return { kind: 'waiting', on: attest.on.map(firstNameOf).filter((name): name is string => name !== null) }
  }
  if (attest.kind === 'attested') return { ...attest, by: attest.by ? firstNameOf(attest.by) : null }
  if (attest.kind === 'rejected') return { kind: 'rejected', by: attest.by ? firstNameOf(attest.by) : null }
  return attest
}
