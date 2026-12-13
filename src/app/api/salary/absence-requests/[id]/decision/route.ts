import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { createServiceClient } from '@/lib/supabase/server'
import { validateBody } from '@/lib/api/validate'
import { DecideEmployeeAbsenceRequestSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { decideAbsenceRequest } from '@/lib/salary/absence-requests'
import { reportDecisionErrorResponse } from '@/lib/salary/report-decision-response'

type Params = { params: Promise<{ id: string }> }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
// it over or reject the report. The database refuses the days' write once the
// claim is no longer the request's, however late it arrives
// (salary_absence_days_request_claim_held). Vercel ends a request at
// maxDuration; a self-hosted `node server.js` enforces no deadline, so the
// approval also stops on its own once 60 s have passed since it asked for the
// claim (APPROVAL_WRITE_WINDOW_MS).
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
    if (!result.ok) return reportDecisionErrorResponse(result, log, requestId)
    return NextResponse.json({ data: result.data })
  },
  { requireWrite: true },
)
