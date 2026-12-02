/**
 * POST /api/v1/companies/{companyId}/company-roles/{id}/correct: correct a
 * role entered wrong (operation company-roles.correct).
 *
 * Contract, docs and rules live in src/lib/operations/bolaget.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { companyRolesCorrect } from '@/lib/operations/bolaget'

export const POST = v1OperationHandler(companyRolesCorrect)
