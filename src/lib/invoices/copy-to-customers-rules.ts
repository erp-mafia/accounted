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
> &
  Partial<Pick<Invoice, 'vat_treatment_override' | 'delivery_country'>>

/**
 * Which drafts offer it: an editable invoice draft that is not a credit
 * note, a self-billed sale or a räntefaktura (whose 8313 rows charge one
 * customer's late payments), and has no ROT/RUT or grön teknik row (those
 * carry one buyer's personnummer and property). With the rows absent, only
 * the draft itself is judged; the copy checks its rows again.
 *
 * Nor a draft that states its own VAT treatment or delivery country
 * (hasStatedVat): those say where one delivery's goods went or what one
 * buyer does (export, an intra-EU supply, omvänd byggmoms), which no other
 * customer's card can confirm.
 */
export function canCopyInvoiceToCustomers(
  invoice: CopySourceFacts & { items?: ReadonlyArray<{ deduction_type?: string | null }> | null },
): boolean {
  return (
    invoice.document_type === 'invoice' &&
    isEditableInvoiceDraft(invoice) &&
    !isCreditNoteDocument(invoice) &&
    invoice.is_late_interest_invoice !== true &&
    !hasStatedVat(invoice) &&
    !(invoice.items ?? []).some((item) => !!item.deduction_type)
  )
}

/**
 * Whether the draft states its own VAT treatment or delivery country (#2906),
 * or is made under a VAT registration in another country, instead of
 * following its customer.
 */
export function hasStatedVat(
  invoice: Partial<Pick<Invoice, 'vat_treatment_override' | 'delivery_country' | 'vat_registration_id'>>,
): boolean {
  return !!invoice.vat_treatment_override || !!invoice.delivery_country || !!invoice.vat_registration_id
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
