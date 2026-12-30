import { roleReachesRoute } from '@/lib/auth/invoicer-role'

/**
 * The routes behind the invoice page's actions that not every role reaches.
 * INVOICER_ROUTES holds none of them today, so the page offered the role
 * Fakturering buttons that answered 403.
 */
export const INVOICE_PAGE_DOORS = {
  // Markera som betald, and Registrera återbetalning on a credit note.
  markPaid: 'POST /api/invoices/[id]/mark-paid',
  book: 'POST /api/invoices/[id]/book',
  uncredit: 'POST /api/invoices/[id]/uncredit',
  // Makulera a quote or a proforma; a draft invoice is deleted instead.
  cancel: 'POST /api/invoices/[id]/cancel',
  resend: 'POST /api/invoices/[id]/resend',
  sendPaymentConfirmation: 'POST /api/invoices/[id]/send-payment-confirmation',
  // The XML file, the readiness check and the send.
  peppol: 'GET /api/invoices/[id]/peppol',
  correctVoucher: 'POST /api/bookkeeping/journal-entries/[id]/correct',
} as const

export type InvoicePageDoor = keyof typeof INVOICE_PAGE_DOORS

/**
 * Which of them this role reaches, by the same rule the route is refused by
 * (roleReachesRoute): an action whose door refuses the role is not offered.
 * UI only: withRouteContext is the enforcement.
 */
export function invoicePageDoors(role: string | null | undefined): Record<InvoicePageDoor, boolean> {
  const doors = Object.entries(INVOICE_PAGE_DOORS).map(([door, route]) => [door, roleReachesRoute(role, route)])
  return Object.fromEntries(doors) as Record<InvoicePageDoor, boolean>
}
