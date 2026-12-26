/**
 * The sentences for BANK_ROW_NAMES_OTHER_PAYMENT, naming the payment the bank
 * names on the row (details, NamedPayment in lib/payments/orders/
 * row-names-payment.ts), or null when details name none. Apart from the
 * registry for the same reason as match-si-tx-already-booked.ts.
 */
import { formatCurrency } from '@/lib/utils'

const PAYS_NO_INVOICE: Record<string, { sv: string; en: string }> = {
  salary: { sv: 'en löneutbetalning', en: 'a salary payment' },
  skattekonto: { sv: 'en betalning till skattekontot', en: 'a payment to the skattekonto' },
  expense_payout: { sv: 'en utbetalning av utlägg', en: 'a payout of an utlägg' },
}

export function bankRowNamesOtherPaymentMessages(details: unknown): { message_sv: string; message_en: string } | null {
  const d = details as Record<string, unknown> | null | undefined
  if (typeof d?.payment_order_id !== 'string') return null
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null)
  const payee = text(d.payee_name)
  const facts = [
    typeof d.amount === 'number' ? formatCurrency(d.amount, text(d.currency), { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : null,
    text(d.requested_execution_date),
  ].filter((fact) => fact !== null).join(', ')
  const when = facts ? ` (${facts})` : ''
  if (text(d.supplier_invoice_id)) {
    const number = text(d.supplier_invoice_number)
    const sv = `${number ? `faktura ${number}` : 'en annan faktura'}${payee ? ` från ${payee}` : ''}${when}`
    const en = `${number ? `supplier invoice ${number}` : 'another supplier invoice'}${payee ? ` from ${payee}` : ''}${when}`
    return {
      message_sv: `Enligt banken betalar raden ${sv}. Matcha den mot den fakturan i stället, annars står den kvar som obetald och kan betalas en gång till.`,
      message_en: `According to the bank this row pays ${en}. Match it to that invoice instead: otherwise that invoice stays unpaid and can be paid again.`,
    }
  }
  const other = PAYS_NO_INVOICE[text(d.purpose) ?? ''] ?? {
    sv: `en annan betalning${payee ? ` till ${payee}` : ''}`,
    en: `another payment${payee ? ` to ${payee}` : ''}`,
  }
  return {
    message_sv: `Enligt banken är raden ${other.sv}${when}, inte betalningen av den här fakturan. Bokför den som det den är, annars står fakturan som betald utan att vara det.`,
    message_en: `According to the bank this row is ${other.en}${when}, not a payment of this invoice. Book it as what it is: otherwise the invoice shows as paid when it is not.`,
  }
}
