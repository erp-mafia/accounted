/**
 * GET /api/v1/companies/{companyId}/salary/absence-requests: the absence
 * employees reported through their own login that waits for a decision
 * (operation salary.absence-requests.list).
 *
 * Contract, docs and rules live in src/lib/operations/salary-employee-reports.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { salaryAbsenceRequestsList } from '@/lib/operations/salary-employee-reports'

export const GET = v1OperationHandler(salaryAbsenceRequestsList)
