/**
 * GET /api/v1/companies/{companyId}/salary-runs/{id}/review: a salary run as
 * it is checked before approval (operation salary-runs.review.get).
 *
 * Contract, docs and rules live in src/lib/operations/salary-run-review.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { salaryRunsReviewGet } from '@/lib/operations/salary-run-review'

export const GET = v1OperationHandler(salaryRunsReviewGet)
