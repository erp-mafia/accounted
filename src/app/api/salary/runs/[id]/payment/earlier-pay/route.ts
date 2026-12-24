import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { answerEarlierPay, readEarlierPay } from '@/lib/salary/payment/earlier-pay'

const AnswerSchema = z.object({
  payment_order_ids: z.array(z.uuid()).min(1).max(1000),
  /** The employee has got the salary another way. */
  paid: z.boolean(),
})

/**
 * GET /api/salary/runs/[id]/payment/earlier-pay: the salaries of the runs a
 * correction replaces whose bank payment ended without paying them, with what
 * is known and the answer given, and the payments the bank has not carried
 * out yet. Empty for an ordinary run (lib/salary/payment/earlier-pay.ts).
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.run.payment.earlier_pay',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    const known = await readEarlierPay({ supabase, companyId, log }, id)
    if (!known) return errorResponseFromCode('SALARY_RUN_NOT_FOUND', log, { requestId })
    return NextResponse.json({ data: known })
  },
  { uuidParams: { id: 'SALARY_RUN_NOT_FOUND' } },
)

/**
 * POST { payment_order_ids, paid }: a person's answer to whether those
 * salaries are paid, which decides what the correction pays. Session only: an
 * agent never answers it.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.run.payment.earlier_pay.answer',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, AnswerSchema)
    if (!validation.success) return validation.response
    const { payment_order_ids, paid } = validation.data

    const outcome = await answerEarlierPay(
      { supabase, companyId, userId: user.id, log },
      { salaryRunId: id, paymentOrderIds: payment_order_ids, answer: paid ? 'paid_elsewhere' : 'not_paid' },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'SALARY_RUN_NOT_FOUND' } },
)
