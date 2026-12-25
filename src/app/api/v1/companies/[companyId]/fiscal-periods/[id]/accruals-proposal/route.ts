/**
 * GET /api/v1/companies/{companyId}/fiscal-periods/{id}/accruals-proposal:
 * the year-end accruals Accounted proposes for the period
 * (operation accruals-proposal.get).
 *
 * Contract, docs and rules live in src/lib/operations/accruals-proposal.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { accrualsProposalGet } from '@/lib/operations/accruals-proposal'

export const GET = v1OperationHandler(accrualsProposalGet)
