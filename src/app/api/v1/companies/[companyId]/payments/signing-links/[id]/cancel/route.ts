/**
 * POST /api/v1/companies/{companyId}/payments/signing-links/{id}/cancel: an
 * open signing link stops working, so a new one can be made for the same
 * payments (operation payment-signing-links.cancel). The payments are not
 * touched. ?dry_run=true answers what the link covers and cancels nothing.
 *
 * Contract, docs and rules live in src/lib/operations/payment-signing-links.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { paymentSigningLinksCancel } from '@/lib/operations/payment-signing-links'

export const POST = v1OperationHandler(paymentSigningLinksCancel)
