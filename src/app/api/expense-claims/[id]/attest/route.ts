import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { ATTEST_COMMENT_MAX } from '@/lib/supplier-invoices/attest-policy'
import { decideExpenseClaimAttest } from '@/lib/supplier-invoices/expense-claim-attest'

const AttestBody = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    comment: z.string().max(ATTEST_COMMENT_MAX).nullish(),
  })
  .strict()

/**
 * POST /api/expense-claims/:id/attest: attest an utlägg (`approved`) or Neka
 * it (`rejected`, with an optional comment) as the signed-in user, where the
 * company's attest policy attests utlägg. The rules live in
 * lib/supplier-invoices/expense-claim-attest.ts: the policy's attesters, never
 * who registered the claim or the employee it is owed to. `data.attest` says
 * where the attest stands after the decision.
 *
 * No requireWrite: a viewer the attest policy names attests here too, as on
 * a supplier invoice (POST /api/supplier-invoices/:id/approve); the rules
 * refuse everyone else.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'expense_claims.attest',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, AttestBody)
    if (!validation.success) return validation.response
    const outcome = await decideExpenseClaimAttest(
      { supabase, companyId, userId: user.id, log },
      { claimId: id, decision: validation.data.decision, comment: validation.data.comment ?? null, source: 'app' },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { uuidParams: { id: 'EXPENSE_CLAIM_NOT_FOUND' } },
)
