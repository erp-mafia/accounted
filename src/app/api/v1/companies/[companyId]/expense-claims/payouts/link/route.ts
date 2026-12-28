/**
 * POST /api/v1/companies/{companyId}/expense-claims/payouts/link: mark claims
 * paid by a verifikat already booked (operation expense-claims.link-payout).
 *
 * Contract, docs and rules in src/lib/operations/expense-claims.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { expenseClaimsLinkPayout } from '@/lib/operations/expense-claims'

export const POST = v1OperationHandler(expenseClaimsLinkPayout)
