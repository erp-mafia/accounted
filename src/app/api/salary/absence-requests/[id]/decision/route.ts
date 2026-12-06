import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { DecideEmployeeAbsenceRequestSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { decideAbsenceRequest } from '@/lib/salary/absence-requests'
import { registerRefusalMessageSv } from '@/lib/salary/register-locks'

type Params = { params: Promise<{ id: string }> }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The register refusals whose details name runs and dates, not database text. */
const REGISTER_REFUSALS = new Set(['SALARY_REGISTER_DATES_LOCKED_BY_RUN', 'SALARY_REGISTER_LATE_DAY_REFUSED'])

/**
 * POST /api/salary/absence-requests/[id]/decision { decision, note? }:
 * approve or reject absence an employee reported. Approving registers the
 * days in the payroll calendar (the calendar's own write path, so the
 * register locks and late days apply) and only then records the decision;
 * rejecting records it and writes no days. Runs on the member's session:
 * RLS, the writer-role trigger and the request guard all apply.
 */
export const POST = withRouteContext<Params>(
  'salary.absence_requests.decide',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return errorResponseFromCode('EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND', log, { requestId })

    const validation = await validateBody(request, DecideEmployeeAbsenceRequestSchema, {
      log,
      operation: 'salary.absence_requests.decide',
    })
    if (!validation.success) return validation.response

    const result = await decideAbsenceRequest(supabase, {
      companyId,
      requestId: id,
      decision: validation.data.decision,
      userId: user.id,
      note: validation.data.note,
    })
    if (!result.ok) {
      if (REGISTER_REFUSALS.has(result.code) && result.details) {
        const messageSv = registerRefusalMessageSv(result.code, result.details, 'dashboard')
        const messageEn = getErrorEntry(result.code)?.message_en
        return errorResponseFromCode(result.code, log, {
          requestId,
          details: result.details,
          ...(messageSv && messageEn ? { messageSv, messageEn } : {}),
        })
      }
      return errorResponseFromCode(result.code, log, { requestId })
    }
    return NextResponse.json({ data: result.data })
  },
  { requireWrite: true },
)
