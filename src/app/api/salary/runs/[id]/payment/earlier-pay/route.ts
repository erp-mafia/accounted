import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { atMostTwoDecimals } from '@/lib/money'
import { sessionFailureResponse } from '@/lib/operations/session'
import { answerEarlierPay, readEarlierPay } from '@/lib/salary/payment/earlier-pay'

const seenAt = z.string().datetime({ offset: true }).nullable()

const AnswersSchema = z.object({
  /** When the correction's payment file was made, as the page showed. */
  file_made_at: seenAt,
  answers: z
    .array(
      z.object({
        /** Every payment to the employee that had ended when the question was read, or the employee when none had, and when it was last answered. */
        payments: z
          .array(z.union([z.object({ payment_order_id: z.uuid(), answered_at: seenAt }), z.object({ employee_id: z.uuid(), answered_at: seenAt })]))
          .min(1)
          .max(100),
        /** All they have got of the salary, but for the correction's own bank payment. */
        amount: z.number().min(0).refine(atMostTwoDecimals),
      }),
    )
    .min(1)
    .max(10_000),
})

/**
 * GET /api/salary/runs/[id]/payment/earlier-pay: the employees whom the bank
 * payments on the runs the correction replaces have not paid all of it, with
 * what is known, the answer given and what it leaves, and the payments the bank
 * has not carried out yet. Empty for an ordinary run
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
 * POST { file_made_at, answers }: how much each of those employees has got, in
 * a person's word, which decides what the correction pays, with what the page
 * showed them. Session only: an agent never answers it.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.run.payment.earlier_pay.answer',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, AnswersSchema)
    if (!validation.success) return validation.response
    const { file_made_at: fileMadeAt, answers } = validation.data

    const outcome = await answerEarlierPay({ supabase, companyId, userId: user.id, log }, { salaryRunId: id, fileMadeAt, answers })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'SALARY_RUN_NOT_FOUND' } },
)
