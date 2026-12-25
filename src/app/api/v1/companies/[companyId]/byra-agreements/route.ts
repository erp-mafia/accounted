/**
 * GET  /api/v1/companies/{companyId}/byra-agreements (byra-agreements.list)
 * PUT  /api/v1/companies/{companyId}/byra-agreements (byra-agreements.set: what one client pays)
 *
 * Contract, docs and rules in src/lib/operations/byra-invoicing.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { byraAgreementsList, byraAgreementsSet } from '@/lib/operations/byra-invoicing'

export const GET = v1OperationHandler(byraAgreementsList)
export const PUT = v1OperationHandler(byraAgreementsSet)
