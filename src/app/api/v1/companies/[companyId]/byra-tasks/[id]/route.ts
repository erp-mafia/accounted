/**
 * PATCH  /api/v1/companies/{companyId}/byra-tasks/{id} (byra-tasks.update:
 *        title, note, owner or a new schedule from today)
 * DELETE /api/v1/companies/{companyId}/byra-tasks/{id} (byra-tasks.remove:
 *        it no longer falls due from today)
 *
 * Contract, docs and rules in src/lib/operations/byra-tasks.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { byraTasksRemove, byraTasksUpdate } from '@/lib/operations/byra-tasks'

export const PATCH = v1OperationHandler(byraTasksUpdate)
export const DELETE = v1OperationHandler(byraTasksRemove)
