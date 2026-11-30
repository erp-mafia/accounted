/**
 * POST /api/v1/companies/{companyId}/dividends/{id}/cancel: cancel a
 * dividend; a booked or paid one is undone by storno (operation
 * dividends.cancel).
 *
 * Contract, docs and rules live in src/lib/operations/bolaget-capital.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { dividendsCancel } from '@/lib/operations/bolaget-capital'

export const POST = v1OperationHandler(dividendsCancel)
