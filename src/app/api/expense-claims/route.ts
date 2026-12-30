import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { CreateExpenseClaimSchema } from '@/lib/api/schemas'
import { listExpenseClaims } from '@/lib/expenses/expense-claims-service'
import { createExpenseClaim } from '@/lib/expenses/expense-claim-actions'
import { sessionFailureResponse } from '@/lib/operations/session'
import { withExpenseClaimAttest } from '@/lib/supplier-invoices/expense-claim-attest'

/**
 * GET /api/expense-claims: the Utlägg page's register. Each claim says how
 * it is paid (lib/salary/expense-claim-payout-state.ts) and, where the attest
 * policy attests utlägg, where its attest stands for the signed-in user
 * (`attest`, lib/supplier-invoices/expense-claim-attest.ts). An attest that
 * cannot be read leaves `attest` out rather than the list: the payouts ask
 * the policy again themselves.
 */
export const GET = withRouteContext('expense_claims.list', async (request, { supabase, companyId, user, log }) => {
  const { searchParams } = new URL(request.url)
  const status = searchParams.get('status')
  const claims = await listExpenseClaims(supabase, companyId, {
    status: status === 'registered' || status === 'paid' ? status : undefined,
  })
  const withAttest = await withExpenseClaimAttest(supabase, companyId, user.id, claims).catch((error: unknown) => {
    log.warn('expense claim attest not read; the list goes out without it', { message: error instanceof Error ? error.message : String(error) })
    return claims
  })
  return NextResponse.json({ data: withAttest })
})

/**
 * POST /api/expense-claims: register an utlägg and post its verifikat. The
 * rules live in lib/expenses/expense-claim-actions.ts, shared with the v1
 * operation expense-claims.create and gnubok_create_expense_claim.
 */
export const POST = withRouteContext(
  'expense_claims.create',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, CreateExpenseClaimSchema)
    if (!validation.success) return validation.response

    const outcome = await createExpenseClaim({ supabase, companyId, userId: user.id, log }, {
      ...validation.data,
      employee_id: validation.data.employee_id ?? undefined,
      document_id: validation.data.document_id ?? undefined,
      inbox_item_id: validation.data.inbox_item_id ?? undefined,
    })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    // The utlägg is booked all the same: what the person should know about it.
    const warnings = (outcome.warnings ?? []).map((w) => ({ code: w.code, message: w.message_sv, message_en: w.message_en }))
    return NextResponse.json({ data: outcome.data, ...(warnings.length > 0 ? { warnings } : {}) }, { status: 201 })
  },
  { requireWrite: true },
)
