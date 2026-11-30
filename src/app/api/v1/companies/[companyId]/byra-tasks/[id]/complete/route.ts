/**
 * POST /api/v1/companies/{companyId}/byra-tasks/{id}/complete
 *      (byra-tasks.complete: ticks the task of one due date done, or takes the
 *      tick back with is_completed false)
 *
 * Contract, docs and rules in src/lib/operations/byra-tasks.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { byraTasksComplete } from '@/lib/operations/byra-tasks'

export const POST = v1OperationHandler(byraTasksComplete)
