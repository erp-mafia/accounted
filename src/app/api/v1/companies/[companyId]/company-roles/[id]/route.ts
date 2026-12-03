/**
 * DELETE /api/v1/companies/{companyId}/company-roles/{id}: remove a role
 * entered by mistake (operation company-roles.remove).
 *
 * Contract, docs and rules live in src/lib/operations/bolaget.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { companyRolesRemove } from '@/lib/operations/bolaget'

export const DELETE = v1OperationHandler(companyRolesRemove)
