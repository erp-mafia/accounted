/**
 * GET  /api/v1/companies/{companyId}/byra-invoicing/earnings (byra-invoicing.earnings:
 *      what each client and kind of work gives per hour worked)
 *
 * Contract, docs and rules in src/lib/operations/byra-invoicing.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { byraInvoicingEarnings } from '@/lib/operations/byra-invoicing'

export const GET = v1OperationHandler(byraInvoicingEarnings)
