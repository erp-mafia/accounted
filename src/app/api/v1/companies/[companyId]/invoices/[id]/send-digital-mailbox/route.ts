/**
 * POST /api/v1/companies/{companyId}/invoices/{id}/send-digital-mailbox:
 * send a customer invoice to the customer's Kivra or Billo mailbox
 * (operation invoices.send-digital-mailbox). The provider is contacted on
 * commit, and by the dry run for its mailbox match only.
 *
 * Contract, docs and rules live in src/lib/operations/invoice-digital-mailbox.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { invoicesSendDigitalMailbox } from '@/lib/operations/invoice-digital-mailbox'

// The app's own send route (POST /api/invoices/[id]/digital-mailbox/send) gets 60 s.
export const maxDuration = 60

export const POST = v1OperationHandler(invoicesSendDigitalMailbox)
