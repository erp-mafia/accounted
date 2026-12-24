import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { atMostTwoDecimals } from '@/lib/money'
import { sessionFailureResponse } from '@/lib/operations/session'
import { answerEarlierPay, readEarlierPay } from '@/lib/salary/payment/earlier-pay'

const AnswersSchema = z.object({
  answers: z
    .array(
      z.object({
        /** Every payment to the employee that had ended when the question was read. */
        payment_order_ids: z.array(z.uuid()).min(1).max(100),
        /** All they have got of the salary, but for the correction's own bank payment. */
        amount: z.number().min(0).refine(atMostTwoDecimals),
        /** The answer the page showed, null when there was none. */
        was: z.number().nullable(),
      }),
    )
    .min(1)
    .max(10_000),
})

/**
 * GET /api/salary/runs/[id]/payment/earlier-pay: the employees whose bank
 * payment on a run the correction replaces ended without paying them, with what
 * is known, the answer given and what it leaves, and the payments the bank has
 * not carried out yet. Empty for an ordinary run
 * (lib/salary/payment/earlier-pay.ts).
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
 * POST { answers }: how much each of those employees has got, in a person's
 * word, which decides what the correction pays. Session only: an agent never
 * answers it.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.run.payment.earlier_pay.answer',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, AnswersSchema)
    if (!validation.success) return validation.response
    const answers = validation.data.answers.map(({ payment_order_ids, amount, was }) => ({ paymentOrderIds: payment_order_ids, amount, was }))

    const outcome = await answerEarlierPay({ supabase, companyId, userId: user.id, log }, { salaryRunId: id, answers })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'SALARY_RUN_NOT_FOUND' } },
)
