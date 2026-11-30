/**
 * POST /api/v1/companies/{companyId}/byra-tasks (byra-tasks.create: a
 *      recurring task of the accounting firm for this client company)
 *
 * Contract, docs and rules in src/lib/operations/byra-tasks.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { byraTasksCreate } from '@/lib/operations/byra-tasks'

export const POST = v1OperationHandler(byraTasksCreate)
