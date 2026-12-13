/**
 * POST /api/v1/companies/{companyId}/salary/worked-hours-reports/{id}/decision:
 * approve or reject hours an employee reported (operation
 * salary.worked-hours-reports.decide).
 *
 * Contract, docs and rules live in src/lib/operations/salary-employee-reports.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { salaryWorkedHoursReportsDecide } from '@/lib/operations/salary-employee-reports'

// Approving claims the report and stops writing its day once 60 s have
// passed since the claim (lib/salary/report-claim.ts); the platform must
// not end the request before that.
export const maxDuration = 60

export const POST = v1OperationHandler(salaryWorkedHoursReportsDecide)
