import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import type { CompanySettings, Invoice } from '@/types'

/**
 * The VAT number an invoice states as its seller's: the number of the
 * registration in another country it is made under, else the company's own.
 */
export function sellerVatNumber(
  company: Pick<CompanySettings, 'vat_number'>,
  invoice: Partial<Pick<Invoice, 'seller_vat_number'>>,
): string | null {
  return invoice.seller_vat_number?.trim() || company.vat_number?.trim() || null
}

/**
 * A momsregistrerad seller must state its momsregistreringsnummer on every
 * faktura (ML (2023:200) 17 kap. 24 §). Issuing without it produces a formally
 * defective invoice and a defective input-VAT underlag for the buyer, so
 * issuance is gated the same way the payment account is.
 *
 * Proformas, quotes (offert) and delivery notes are not tax documents. Credit notes are
 * exempted deliberately: an ändringsfaktura has its own mandatory-content
 * list (ML 17 kap. 22-23 §§: unambiguous reference to the original, the
 * change, own number and date, negative amounts, VAT per original rate)
 * which does not include the seller's VAT number, and blocking a correction
 * of an already-issued invoice would trap a company that only needs to fix
 * its settings.
 */
export function invoiceRequiresSellerVatNumber(
  invoice: Pick<Invoice, 'credited_invoice_id' | 'document_type'> & Partial<Pick<Invoice, 'total'>>,
): boolean {
  return !isCreditNoteDocument(invoice)
    && invoice.document_type !== 'delivery_note'
    && invoice.document_type !== 'proforma'
    // A quote is not a faktura under ML 17 kap.: no mandatory-content list applies.
    && invoice.document_type !== 'quote'
}

export function hasRequiredSellerVatNumber(
  company: Pick<CompanySettings, 'vat_registered' | 'vat_number'>,
  invoice: Pick<Invoice, 'credited_invoice_id' | 'document_type'> & Partial<Pick<Invoice, 'total' | 'seller_vat_number'>>,
): boolean {
  if (!invoiceRequiresSellerVatNumber(invoice)) return true
  if (!company.vat_registered) return true
  return sellerVatNumber(company, invoice) !== null
}
