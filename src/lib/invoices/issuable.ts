import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { foreignInvoiceVatRate, isRegistrationInvoiceTreatment } from '@/lib/bookkeeping/invoice-line-vat-treatment'
import { hasRequiredInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { hasRequiredSellerVatNumber } from '@/lib/invoices/seller-vat-number'
import {
  invoicePartiesVerdict,
  type InvoicePartiesCustomer,
  type InvoicePartiesLine,
  type InvoicePartiesVerdict,
} from '@/lib/invoices/invoice-parties'
import type { CompanySettings, Invoice, InvoiceItem } from '@/types'

/**
 * Whether a draft can be issued (issuable), client-safe so a confirm can ask
 * before a number is taken. The issue doors read it through
 * lib/invoices/issue-and-book-invoice.ts, which re-exports it.
 */

/** Why a door refuses, as a code of the error registry. */
export interface IssueRefusal {
  code: string
  details?: Record<string, unknown>
}

/**
 * The issue step's refusal for the seller's VAT number and the two parties'
 * names and addresses, in its order: the VAT number first. issuable asks it
 * of a saved draft; the invoice editor asks it of its form before a send
 * numbers the document.
 */
export function sellerAndPartiesRefusal(
  sellerVatNumberPresent: boolean,
  parties: InvoicePartiesVerdict,
): IssueRefusal | null {
  if (!sellerVatNumberPresent) return { code: 'INVOICE_SEND_VAT_NUMBER_MISSING' }
  if (parties === 'seller_missing') return { code: 'INVOICE_SEND_SELLER_ADDRESS_MISSING' }
  if (parties === 'buyer_missing') return { code: 'INVOICE_SEND_BUYER_ADDRESS_MISSING' }
  return null
}

/**
 * Whether this draft can be issued, the one answer of mark-sent, the email
 * send, bulk Bokför and the digital mailboxes. Each door asks before a number
 * is taken, and after the payee snapshot: the payment account reads the
 * frozen payee. A linked credit note has its own issue step, so a door routes
 * it there first (a door without one refuses it); what reaches this question
 * with a total below zero has no original to name (ML 17 kap 22 §).
 *
 * The seller's and the buyer's name and address (ML 17 kap 24 § p.5-6) are
 * read off the joined customer and the lines' deductions
 * (invoicePartiesVerdict): every door selects the customer with its address
 * columns and the items with deduction_type.
 */
export function issuable(
  invoice: Pick<Invoice, 'credited_invoice_id' | 'currency' | 'document_type' | 'total' | 'vat_treatment'>
    & Partial<Pick<Invoice, 'payment_details' | 'total_sek' | 'exchange_rate'>>
    & { items?: ReadonlyArray<InvoicePartiesLine & Pick<InvoiceItem, 'vat_account'>> | null }
    & { customer?: InvoicePartiesCustomer | null },
  settings: CompanySettings,
): IssueRefusal | null {
  if (isCreditNoteDocument(invoice)) return { code: 'INVOICE_CREDIT_NOTE_NOT_ISSUABLE' }
  // A line at a foreign VAT rate (an imported OSS row) cannot be booked
  // (generatePerRateLines refuses it): refused before a number is taken.
  const foreignRate = foreignInvoiceVatRate(invoice.items, invoice.vat_treatment)
  if (foreignRate !== null) return { code: 'INVOICE_BOOKING_FOREIGN_VAT_RATE', details: { vat_rate: foreignRate } }
  // A save that stopped between the header and the lines can leave the lines
  // of a VAT registration in another country on a Swedish invoice. Booking
  // refuses them too; the other way round is registrationIssueRefusal's.
  if (!isRegistrationInvoiceTreatment(invoice.vat_treatment) && invoice.items?.some((item) => item.vat_account)) {
    return { code: 'INVOICE_VAT_REGISTRATION_CHANGED' }
  }
  if (!hasRequiredInvoicePaymentAccount(settings, invoice)) {
    return { code: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING', details: { currency: invoice.currency } }
  }
  if (!hasRequiredSellerVatNumber(settings, invoice)) return sellerAndPartiesRefusal(false, 'ok')
  return sellerAndPartiesRefusal(true, invoicePartiesVerdict(invoice, invoice.customer, settings))
}
