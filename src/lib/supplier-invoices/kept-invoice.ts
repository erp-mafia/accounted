/**
 * The answer for an invoice that a failed registration left in the register.
 *
 * An answer that says only that the registration failed leaves it unseen: a
 * second try is refused as a duplicate number, and a self-billing invoice is
 * registered twice, under two numbers. So the answer names the invoice, and its
 * sentence names only what the app then lets a person do with it:
 *
 *   - Bokför (bookSupplierInvoice) refuses an invoice without rows
 *     (SI_BOOK_NO_ROWS) and one that rests at paid (SI_BOOK_INVALID_STATUS);
 *   - a delete (deleteSupplierInvoice) refuses a self-billing invoice
 *     (SI_DELETE_SELF_BILLED) and one that rests at paid
 *     (SI_DELETE_INVALID_STATUS);
 *   - an invoice whose item in the Inkorg may be another invoice's is never to
 *     be booked, though Bokför would take it: the same document would be in
 *     the books twice.
 *
 * Where neither way is open, support puts it right. The registry's own
 * sentence for SI_CREATE_KEPT_UNBOOKED is the one for an invoice with both.
 */
export interface KeptInvoice {
  id: string
  /** Its number, said in the sentence: another invoice may hold the same document, and nobody has seen the one drawn for a self-billing invoice. */
  number?: string | null
  selfBilled?: boolean
  /** Paid by a person (utlägg): the invoice rests at paid. */
  paidPrivately?: boolean
  /** Its rows were not written. */
  withoutRows?: boolean
  /** Its item in the Inkorg names another invoice, or is not known to name this one. */
  withoutItem?: boolean
}

export interface KeptInvoiceAnswer {
  ok: false
  code: 'SI_CREATE_KEPT_UNBOOKED'
  details: { supplier_invoice_id: string }
  messageSv?: string
  messageEn?: string
}

const NEITHER_SV = 'Fakturan går varken att bokföra eller ta bort. Registrera den inte igen, utan kontakta supporten.'
const NEITHER_EN = 'The invoice can be neither booked nor deleted. Do not register it again: contact support.'

/** What to do with the invoice, where the registry's sentence would name a way that is closed. */
function sentenceFor(kept: KeptInvoice): Pick<KeptInvoiceAnswer, 'messageSv' | 'messageEn'> {
  const number = kept.number ? ` ${kept.number}` : ''
  if (kept.paidPrivately) {
    return {
      messageSv: `Fakturan${number} sparades, men utlägget registrerades inte. ${NEITHER_SV}`,
      messageEn: `The supplier invoice${number} was saved, but the expense claim was not registered. ${NEITHER_EN}`,
    }
  }
  if (kept.selfBilled) {
    return kept.withoutRows
      ? {
          messageSv: `Självfakturan${number} sparades, men inte raderna på den. ${NEITHER_SV}`,
          messageEn: `The self-billing invoice${number} was saved, but its rows were not. ${NEITHER_EN}`,
        }
      : {
          messageSv: `Självfakturan${number} sparades, men det är inte säkert att den är bokförd. Öppna den under Leverantörsfakturor. Är den inte bokförd väljer du Bokför. Går den inte att bokföra där, kontakta supporten.`,
          messageEn: `The self-billing invoice${number} was saved, but it is not certain that it is booked. Open it under Supplier invoices and book it if it is not. If it cannot be booked there, contact support.`,
        }
  }
  if (kept.withoutRows) {
    return {
      messageSv: `Fakturan${number} sparades, men inte raderna på den, så den går inte att bokföra. Ta bort den under Leverantörsfakturor och registrera den igen.`,
      messageEn: `The supplier invoice${number} was saved, but its rows were not, so it cannot be booked. Delete it under Supplier invoices and register it again.`,
    }
  }
  if (kept.withoutItem) {
    return {
      messageSv: `Fakturan${number} sparades, men underlaget i Inkorgen kan höra till en annan faktura nu. Bokför inte fakturan som sparades, utan ta bort den under Leverantörsfakturor. Ligger underlaget kvar i Inkorgen registrerar du det igen därifrån.`,
      messageEn: `The supplier invoice${number} was saved, but its document in the Inbox may belong to another invoice now. Do not book the invoice that was saved: delete it under Supplier invoices. If the document is still in the Inbox, register it again from there.`,
    }
  }
  return {}
}

export function keptInvoiceAnswer(kept: KeptInvoice): KeptInvoiceAnswer {
  return { ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: kept.id }, ...sentenceFor(kept) }
}
