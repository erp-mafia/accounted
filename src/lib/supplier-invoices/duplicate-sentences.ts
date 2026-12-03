/**
 * What the duplicate warnings say about an invoice already registered: where
 * its payment stands, and the invoice that already carries the payment
 * reference. One definition for the editor (components/supplier-invoices/
 * DuplicateWarnings.tsx, through useTranslations) and for the supplier
 * invoice an agent stages or an API client registers (./reference-reuse-notice.ts,
 * through createTranslator in Swedish and English): the messages under
 * supplier_invoice_editor.
 *
 * Pure, with no server imports: the editor imports it.
 */
import { supplierInvoiceDisplayFigures } from '@/lib/bookkeeping/supplier-invoice-display-figures'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { RegisteredSupplierInvoice, SupplierInvoiceReferenceReuse } from './duplicate-lookup'

/** A translator scoped to the supplier_invoice_editor messages. */
export type SupplierInvoiceEditorTranslator = (key: string, values?: Record<string, string | number>) => string

/**
 * Where the named invoice's payment stands, so registering it again is not
 * paying it twice: "Den är betald 2026-10-28.", "Den ligger redan i en
 * betalning." (registeredInvoicePayment in ./duplicate-lookup.ts).
 */
export function paymentSentence(t: SupplierInvoiceEditorTranslator, invoice: RegisteredSupplierInvoice): string {
  const { payment } = invoice
  switch (payment.state) {
    case 'paid':
      return t('duplicate_payment_paid', { date: payment.paid_at ? formatDate(payment.paid_at) : 'none' })
    case 'in_payment':
      return t('duplicate_payment_in_payment')
    case 'partially_paid':
      return t('duplicate_payment_partly_paid', {
        paid: formatCurrency(payment.paid_amount, invoice.currency),
        // The amount the invoice list shows for it (öresavrundning applied).
        total: formatCurrency(supplierInvoiceDisplayFigures(invoice).toPay, invoice.currency),
      })
    case 'unpaid':
      return t('duplicate_payment_unpaid')
  }
}

/** The ICU arguments that name an invoice: its number, else its ankomstnummer, and its verifikat. */
function invoiceName(invoice: RegisteredSupplierInvoice) {
  return {
    kind: invoice.supplier_invoice_number ? 'numbered' : 'arrival',
    // A string: a number argument would be grouped (1 234).
    number: invoice.supplier_invoice_number ?? String(invoice.arrival_number),
    voucher: invoice.voucher?.label ?? 'none',
  }
}

/**
 * The invoice that already carries the payment reference, named so it can be
 * told from the one being registered (number, date, amount and verifikat),
 * and where its payment stands. A twin, the same document again (the same
 * date and amount), is named as one.
 */
export function reusedReferenceText(t: SupplierInvoiceEditorTranslator, reuse: SupplierInvoiceReferenceReuse): string {
  const invoice = reuse.twin ?? reuse.invoice
  const sentence = reuse.twin
    ? t('reference_twin_line', invoiceName(invoice))
    : t('reference_reuse_line', {
        ...invoiceName(invoice),
        date: formatDate(invoice.invoice_date),
        // The amount the invoice list shows for it (öresavrundning applied).
        amount: formatCurrency(supplierInvoiceDisplayFigures(invoice).toPay, invoice.currency),
      })
  return `${sentence} ${paymentSentence(t, invoice)}`
}
