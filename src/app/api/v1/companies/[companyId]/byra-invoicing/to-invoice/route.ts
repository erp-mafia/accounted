/**
 * GET  /api/v1/companies/{companyId}/byra-invoicing/to-invoice (byra-invoicing.to-invoice:
 *      what each of the accounting firm's clients is to be invoiced for its hours)
 *
 * Contract, docs and rules in src/lib/operations/byra-invoicing.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { byraInvoicingToInvoice } from '@/lib/operations/byra-invoicing'

export const GET = v1OperationHandler(byraInvoicingToInvoice)
