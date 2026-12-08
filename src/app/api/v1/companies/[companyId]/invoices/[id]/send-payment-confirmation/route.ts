/**
 * POST /api/v1/companies/{companyId}/invoices/{id}/send-payment-confirmation:
 * email a paid invoice to the customer as its betalningsbekräftelse
 * (operation invoices.send-payment-confirmation).
 *
 * Contract, docs and rules live in src/lib/operations/invoice-payment-confirmation.ts;
 * the dashboard route POST /api/invoices/[id]/send-payment-confirmation calls
 * the same service.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { invoicesSendPaymentConfirmation } from '@/lib/operations/invoice-payment-confirmation'

export const POST = v1OperationHandler(invoicesSendPaymentConfirmation)
