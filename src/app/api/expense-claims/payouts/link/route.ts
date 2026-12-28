import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { ExpensePayoutLinkCandidatesQuerySchema, LinkExpensePayoutSchema } from '@/lib/api/schemas'
import { linkExpensePayout, listExpensePayoutLinkCandidates } from '@/lib/expenses/expense-payout-link'
import { sessionFailureResponse } from '@/lib/operations/session'

/** GET /api/expense-claims/payouts/link?claim_ids=a,b: the verifikat these claims could be linked to. */
export const GET = withRouteContext('expense_claims.payouts.link_candidates', async (request, { supabase, companyId }) => {
  const validation = validateQuery(request, ExpensePayoutLinkCandidatesQuerySchema)
  if (!validation.success) return validation.response

  return NextResponse.json({
    data: await listExpensePayoutLinkCandidates(supabase, companyId, validation.data.claim_ids),
  })
})

/**
 * POST /api/expense-claims/payouts/link: mark claims paid by a verifikat that
 * is already booked. Books nothing. The rules live in
 * lib/expenses/expense-payout-link.ts, shared with the v1 operation
 * expense-claims.link-payout and gnubok_link_expense_payout.
 */
export const POST = withRouteContext(
  'expense_claims.payouts.link',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, LinkExpensePayoutSchema)
    if (!validation.success) return validation.response

    const outcome = await linkExpensePayout({ supabase, companyId, userId: user.id, log }, validation.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data }, { status: 201 })
  },
  { requireWrite: true },
)
