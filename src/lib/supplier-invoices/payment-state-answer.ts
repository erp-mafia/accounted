/**
 * A supplier invoice's payment state as an API or an agent is answered it:
 * the code to act on, the day it names, and the sentence the app shows for it,
 * so an assistant says what the person sees on the invoice.
 */
import type { SupplierInvoicePaymentState, SupplierInvoicePaymentStateCode } from './payment-state'
import { joinStateDetails, supplierInvoicePaymentStateText, type SupplierInvoicesTranslator } from './payment-state-text'

export interface SupplierInvoicePaymentStateAnswer {
  state: SupplierInvoicePaymentStateCode
  /** ISO yyyy-MM-dd: paid on, to be paid on, overdue since; null when the state names no day. */
  date: string | null
  /** "Förfallen sedan 3 dec · 13 dagar", in Swedish as the app shows it. */
  text: string
}

/** The answer writer, with the app's Swedish messages loaded once for a whole list (next-intl is loaded when asked, as in reference-reuse-notice.ts). */
export async function paymentStateAnswerer(
  today: string,
): Promise<(state: SupplierInvoicePaymentState | null, currency: string) => SupplierInvoicePaymentStateAnswer | null> {
  const [{ createTranslator }, mod] = await Promise.all([import('next-intl'), import('@/messages/sv.json')])
  const messages = ((mod as { default?: unknown }).default ?? mod) as Record<string, unknown>
  const t = createTranslator({ locale: 'sv', messages, namespace: 'supplier_invoices' }) as unknown as SupplierInvoicesTranslator
  return (state, currency) => {
    if (!state) return null
    const { headline, details } = supplierInvoicePaymentStateText(t, state, { locale: 'sv', currency, today })
    return { state: state.code, date: state.date, text: [headline, joinStateDetails(details)].filter(Boolean).join(' · ') }
  }
}
