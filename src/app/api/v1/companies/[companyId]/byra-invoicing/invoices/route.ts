/**
 * POST /api/v1/companies/{companyId}/byra-invoicing/invoices (byra-invoicing.create-invoices:
 *      invoice drafts of the hours, one per client)
 *
 * Contract, docs and rules in src/lib/operations/byra-invoicing.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { byraInvoicingCreateInvoices } from '@/lib/operations/byra-invoicing'

export const POST = v1OperationHandler(byraInvoicingCreateInvoices)
