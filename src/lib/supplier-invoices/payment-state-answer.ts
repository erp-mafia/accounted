/**
 * A supplier invoice's payment state as an API or an agent is answered it:
 * the code to act on, the day it names, and the words the app's chip shows
 * for it (payment-state-display.ts), so an assistant says what the person
 * sees on the invoice.
 */
import type { SupplierInvoicePaymentState, SupplierInvoicePaymentStateCode, SupplierInvoicePaymentStateFacts } from './payment-state'
import { supplierInvoicePaymentDisplay } from './payment-state-display'
import type { SupplierInvoicesTranslator } from './payment-state-text'

export interface SupplierInvoicePaymentStateAnswer {
  /** Null when what decides it could not be read: `text` then names the stored status. */
  state: SupplierInvoicePaymentStateCode | null
  /** ISO yyyy-MM-dd: paid on, to be paid on, overdue since; null when the state names no day. */
  date: string | null
  /** "Förfallen 10 dec · I banken": the chip and its markers, in Swedish as the app shows them. */
  text: string
}

/** The answer writer, with the app's Swedish messages loaded once for a whole list (next-intl is loaded when asked, as in reference-reuse-notice.ts). */
export async function paymentStateAnswerer(
  today: string,
): Promise<(invoice: SupplierInvoicePaymentStateFacts, state: SupplierInvoicePaymentState | null) => SupplierInvoicePaymentStateAnswer> {
  const [{ createTranslator }, mod] = await Promise.all([import('next-intl'), import('@/messages/sv.json')])
  const messages = ((mod as { default?: unknown }).default ?? mod) as Record<string, unknown>
  const t = createTranslator({ locale: 'sv', messages, namespace: 'supplier_invoices' }) as unknown as SupplierInvoicesTranslator
  return (invoice, state) => {
    const display = supplierInvoicePaymentDisplay(t, invoice, state, { locale: 'sv', today })
    return {
      state: state?.code ?? null,
      date: state?.date ?? null,
      text: [display.label, ...display.markers.map((marker) => marker.label)].join(' · '),
    }
  }
}
