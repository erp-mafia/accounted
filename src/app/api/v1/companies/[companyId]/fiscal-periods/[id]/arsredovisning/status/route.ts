/**
 * GET /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/status
 *
 * Where the årsredovisning stands and the next step (operation
 * arsredovisning.status). Contract, docs and rules live in
 * src/lib/operations/arsredovisning-status.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { arsredovisningStatus } from '@/lib/operations/arsredovisning-status'

export const GET = v1OperationHandler(arsredovisningStatus)
