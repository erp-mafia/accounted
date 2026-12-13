/**
 * POST /api/v1/companies/{companyId}/salary/absence-requests/{id}/decision:
 * approve or reject absence an employee reported (operation
 * salary.absence-requests.decide).
 *
 * Contract, docs and rules live in src/lib/operations/salary-employee-reports.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { salaryAbsenceRequestsDecide } from '@/lib/operations/salary-employee-reports'

// Approving claims the request and stops writing its days once 60 s have
// passed since the claim (lib/salary/report-claim.ts); the platform must
// not end the request before that.
export const maxDuration = 60

export const POST = v1OperationHandler(salaryAbsenceRequestsDecide)
