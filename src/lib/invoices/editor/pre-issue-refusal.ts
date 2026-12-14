import type { InvoiceDocumentType } from '@/types'
import type { InvoiceDateLock } from './details'

/**
 * What stops a send before a number is spent: the checks a confirm runs
 * before it creates the faktura it then sends, in the invoice editor
 * (prepareConfirm) and on the invoice page's send of an unnumbered draft
 * (SendInvoiceDialog). The send would refuse each of these after the create
 * had numbered the invoice, so they are asked first, in this order:
 *
 *  1. the invoice date in a locked or closed period, where the send books on
 *     it (the database refuses the verifikat);
 *  2. the company's settings not loaded, so the rules below cannot be read;
 *  3. the issue step's own refusal (lib/invoices/issuable.ts): the seller's
 *     VAT number, the parties' names and addresses, and on a saved draft the
 *     payment details.
 */

export type PreIssueRefusal =
  | { kind: 'date_lock'; lock: InvoiceDateLock }
  | { kind: 'settings_unknown' }
  | { kind: 'refused'; code: string }

export interface PreIssueInput {
  documentType: InvoiceDocumentType
  /** The lock the invoice date meets, read only where the send books on it; null otherwise. */
  dateLock: InvoiceDateLock | null
  /** The company's settings have not loaded. */
  settingsUnknown: boolean
  /** The issue step's refusal code for this document, null when it issues. */
  refusalCode: string | null
}

export function preIssueRefusal(input: PreIssueInput): PreIssueRefusal | null {
  if (input.dateLock && input.documentType === 'invoice') return { kind: 'date_lock', lock: input.dateLock }
  if (input.settingsUnknown) return { kind: 'settings_unknown' }
  if (input.refusalCode) return { kind: 'refused', code: input.refusalCode }
  return null
}
