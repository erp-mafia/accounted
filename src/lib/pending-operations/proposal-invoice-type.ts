/**
 * The supplier invoice a proposal is about, as GET
 * /api/pending-operations/[id]/invoice answers it (proposal-invoice.ts).
 * Client-safe: the reviews and the route both read it.
 */
import type { AttestFactsView } from '@/lib/supplier-invoices/decision-facts'
import { isOwnCreditProposal } from '@/lib/supplier-invoices/credit-reading'
import type { SupplierInvoiceAttestDue } from '@/lib/worklist/types'
import { verifikatBuiltAtApproval } from './built-at-approval'

/** The invoice approving the proposal registers. */
export interface RegistersInvoice {
  kind: 'registers'
  supplier_name: string | null
  supplier_invoice_number: string
  facts: AttestFactsView
  due: string
  /** The day approving books it on; null when approving books nothing. */
  books_on: string | null
  /** The approver may attest the invoice in the same press as it is booked. */
  attest: boolean
}

/** The invoice approving the proposal attests. */
export interface AttestsInvoice {
  kind: 'attests'
  invoice: SupplierInvoiceAttestDue
}

export type ProposalInvoice = RegistersInvoice | AttestsInvoice

type Proposal = { operation_type: string; params?: Record<string, unknown> | null }

/** The invoice a proposal asks for the attest of; null for any other proposal. */
export function attestAskedFor(op: Proposal): string | null {
  const id = op.operation_type === 'approve_supplier_invoice' ? op.params?.supplier_invoice_id : null
  return typeof id === 'string' && id ? id : null
}

/**
 * Whether approving it registers a supplier invoice to pay from the inbox. The
 * registration of an invoice that is booked already decides nothing about its
 * account, and a credit note registered on its own is nothing to attest or
 * pay: their cards say what they credit or register.
 */
export const registersPayable = (op: Proposal): boolean => verifikatBuiltAtApproval(op) && !isOwnCreditProposal(op.params)

/** Whether approving it registers a supplier invoice to pay, or attests one. */
export const isAboutSupplierInvoice = (op: Proposal): boolean => registersPayable(op) || attestAskedFor(op) !== null
