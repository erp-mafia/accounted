/**
 * /api/v1/companies/{companyId}/salary/pay-types/{id}: one company pay type.
 *
 * PATCH : rename, change account or default price, switch off, or change the
 *         line type while no line uses it (operation salary.pay-types.update).
 *
 * A pay type is never deleted. Contracts, docs and rules live in
 * src/lib/operations/salary-pay-types.ts and src/lib/salary/pay-types.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { salaryPayTypesUpdate } from '@/lib/operations/salary-pay-types'

export const PATCH = v1OperationHandler(salaryPayTypesUpdate)
