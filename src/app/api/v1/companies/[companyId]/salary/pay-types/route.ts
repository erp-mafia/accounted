/**
 * /api/v1/companies/{companyId}/salary/pay-types: the company pay types
 * (löneartsregister).
 *
 * GET  : list pay types (operation salary.pay-types.list).
 * POST : create one (operation salary.pay-types.create).
 *
 * Contracts, docs and rules live in src/lib/operations/salary-pay-types.ts
 * and src/lib/salary/pay-types.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { salaryPayTypesCreate, salaryPayTypesList } from '@/lib/operations/salary-pay-types'

export const GET = v1OperationHandler(salaryPayTypesList)
export const POST = v1OperationHandler(salaryPayTypesCreate)
