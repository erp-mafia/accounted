import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isEditableInvoiceDraft } from '@/lib/invoices/is-editable-draft'
import type { InvoiceVatWarning } from '@/lib/invoices/vat-rules'
import type { Invoice } from '@/types'

/**
 * Skapa för fler kunder (lib/invoices/copy-to-customers.ts), the parts the
 * invoice page and its dialog read too. No server imports: client
 * components import this.
 */

/** Customers per call; the dialog sends a longer list in slices of this size. */
export const COPY_TO_CUSTOMERS_MAX = 50

type CopySourceFacts = Pick<
  Invoice,
  'status' | 'document_type' | 'credited_invoice_id' | 'is_self_billed' | 'journal_entry_id' | 'quote_status' | 'is_late_interest_invoice' | 'total'
>

/**
 * Which drafts offer it: an editable invoice draft that is not a credit
 * note, a self-billed sale or a räntefaktura (whose 8313 rows charge one
 * customer's late payments), and has no ROT/RUT or grön teknik row (those
 * carry one buyer's personnummer and property). With the rows absent, only
 * the draft itself is judged; the copy checks its rows again.
 */
export function canCopyInvoiceToCustomers(
  invoice: CopySourceFacts & { items?: ReadonlyArray<{ deduction_type?: string | null }> | null },
): boolean {
  return (
    invoice.document_type === 'invoice' &&
    isEditableInvoiceDraft(invoice) &&
    !isCreditNoteDocument(invoice) &&
    invoice.is_late_interest_invoice !== true &&
    !(invoice.items ?? []).some((item) => !!item.deduction_type)
  )
}

export interface CopiedInvoiceDraft {
  invoice_id: string
  customer_id: string
  customer_name: string | null
  total: number
  /**
   * Why the VAT treatment is what it is when that is not what the customer
   * type suggests (an EU business whose VAT number is not validated gets
   * Swedish VAT): the same warnings POST /api/invoices answers with, so the
   * dialog can name the drafts to read before they are sent. Absent when
   * there are none.
   */
  warnings?: InvoiceVatWarning[]
}

export interface FailedInvoiceCopy {
  customer_id: string
  customer_name: string | null
  code: string
  /** The code's sentence, Swedish and English, so the dialog can name the reason. */
  message: string
  message_en: string
  details?: Record<string, unknown>
}
