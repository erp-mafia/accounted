/**
 * GET /api/v1/companies/{companyId}/salary/worked-hours-reports: the hours
 * employees reported through their own login that wait for a decision
 * (operation salary.worked-hours-reports.list).
 *
 * Contract, docs and rules live in src/lib/operations/salary-employee-reports.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { salaryWorkedHoursReportsList } from '@/lib/operations/salary-employee-reports'

export const GET = v1OperationHandler(salaryWorkedHoursReportsList)
