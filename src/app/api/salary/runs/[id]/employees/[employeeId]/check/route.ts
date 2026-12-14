import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { setPayslipCheck } from '@/lib/salary/run-review'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const PayslipCheckSchema = z.object({ checked: z.boolean() })

type Params = { params: Promise<{ id: string; employeeId: string }> }

/**
 * POST /api/salary/runs/[id]/employees/[employeeId]/check { checked }: a
 * person's mark that they checked one payslip before approval, at its
 * current net pay, or its removal (lib/salary/run-review.ts). Optional and
 * never blocking; only while the run is a draft or in review.
 */
export const POST = withRouteContext<Params>(
  'salary.runs.payslip_check',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id, employeeId } = await params
    if (!UUID_RE.test(id)) return errorResponseFromCode('SALARY_RUN_NOT_FOUND', log, { requestId })
    if (!UUID_RE.test(employeeId)) return errorResponseFromCode('SALARY_RUN_EMPLOYEE_NOT_FOUND', log, { requestId })
    const body = await validateBody(request, PayslipCheckSchema, { log, operation: 'salary.runs.payslip_check' })
    if (!body.success) return body.response

    const result = await setPayslipCheck(supabase, {
      companyId,
      userId: user.id,
      runId: id,
      employeeId,
      checked: body.data.checked,
    })
    if (!result.ok) {
      if (result.code === 'INTERNAL_ERROR') {
        log.error('payslip check failed', new Error(String(result.details?.message ?? 'unknown')))
        return errorResponseFromCode('INTERNAL_ERROR', log, { requestId })
      }
      return errorResponseFromCode(result.code, log, { requestId, ...(result.details ? { details: result.details } : {}) })
    }
    return NextResponse.json({ data: result.data })
  },
  { requireWrite: true },
)
