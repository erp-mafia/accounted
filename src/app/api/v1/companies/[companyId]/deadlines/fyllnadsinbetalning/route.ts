/**
 * GET /api/v1/companies/{companyId}/deadlines/fyllnadsinbetalning (deadlines.fyllnadsinbetalning-estimate)
 *
 * Contract, docs and rules in src/lib/operations/deadlines.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { deadlinesFyllnadsinbetalningEstimate } from '@/lib/operations/deadlines'

export const GET = v1OperationHandler(deadlinesFyllnadsinbetalningEstimate)
