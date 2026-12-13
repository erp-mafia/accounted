/**
 * GET /api/v1/companies/{companyId}/salary/cycle: the month's payroll as a
 * checklist (operation salary.cycle.get).
 *
 * Contract, docs and rules live in src/lib/operations/salary-cycle.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { salaryCycleGet } from '@/lib/operations/salary-cycle'

export const GET = v1OperationHandler(salaryCycleGet)
