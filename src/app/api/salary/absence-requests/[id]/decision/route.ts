import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { createServiceClient } from '@/lib/supabase/server'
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
 * approve or reject absence an employee reported, after withRouteContext's
 * write gate (owner, admin or member).
 *
 * The decision runs through decide_employee_absence_request on the service
 * client (server only; it locks the request and checks the person again).
 * Approving claims the request, registers the days on the member's own
 * session (the calendar's write path: RLS, register locks and late days
 * apply) and only then approves; a refusal releases the claim and keeps no
 * days, except after taking over a lapsed claim, which is never released.
 * Rejecting writes no days. See lib/salary/absence-requests.ts.
 */
// The approval claim lapses after 2 minutes, after which a colleague may take
// it over or reject the report: a request must end well before that, so a
// slow approval can never write its days after the lapse.
export const maxDuration = 60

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

    const result = await decideAbsenceRequest(supabase, createServiceClient(), {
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
