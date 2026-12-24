import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { RdMonthAnswersSchema, setRdMonthAnswers } from '@/lib/salary/rd-month'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * PUT /api/salary/runs/[id]/rd-deduction { month?, answers }: whether each
 * employee met the conditions for the FoU-avdrag in the payout month
 * (lib/salary/rd-month.ts). Before approval only; a changed answer clears
 * that payslip's calculation.
 */
export const PUT = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.runs.rd_deduction',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return errorResponseFromCode('SALARY_RUN_NOT_FOUND', log, { requestId })
    const body = await validateBody(request, RdMonthAnswersSchema, { log, operation: 'salary.runs.rd_deduction' })
    if (!body.success) return body.response

    const result = await setRdMonthAnswers(supabase, {
      companyId,
      userId: user.id,
      salaryRunId: id,
      answers: body.data.answers,
      month: body.data.month,
    })
    if (!result.ok) {
      if (result.code === 'INTERNAL_ERROR') {
        log.error('FoU-avdrag answers not saved', new Error(String((result.details as { message?: unknown } | undefined)?.message ?? 'unknown')))
        return errorResponseFromCode('INTERNAL_ERROR', log, { requestId })
      }
      return errorResponseFromCode(result.code, log, { requestId, ...(result.details ? { details: result.details } : {}) })
    }
    return NextResponse.json({ data: result.data })
  },
  { requireWrite: true },
)
