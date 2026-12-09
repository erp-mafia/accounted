import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { createServiceClient } from '@/lib/supabase/server'
import { validateBody } from '@/lib/api/validate'
import { DecideEmployeeWorkedHoursReportSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { decideWorkedHoursReport } from '@/lib/salary/worked-hours-reports'
import { reportDecisionErrorResponse } from '@/lib/salary/report-decision-response'

type Params = { params: Promise<{ id: string }> }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * POST /api/salary/worked-hours-reports/[id]/decision { decision, note? }:
 * approve or reject the hours an employee reported for one day, after
 * withRouteContext's write gate (owner, admin or member).
 *
 * The decision runs through decide_employee_worked_hours_report on the
 * service client (server only; it locks the report and checks the person
 * again). Approving claims the report, registers the day on the member's own
 * session (the calendar's write path: RLS and register locks apply) and only
 * then approves; a refusal releases the claim and keeps no day, except after
 * taking over a lapsed claim, which is never released. Rejecting writes no
 * day. See lib/salary/worked-hours-reports.ts.
 */
// The approval claim lapses after 2 minutes, after which a colleague may take
// it over or reject the report. The database refuses the day's write once the
// claim is no longer the report's, however late it arrives
// (salary_worked_days_report_claim_held). Vercel ends a request at
// maxDuration; a self-hosted `node server.js` enforces no deadline, so the
// approval also stops on its own once 60 s have passed since it asked for the
// claim (APPROVAL_WRITE_WINDOW_MS).
export const maxDuration = 60

export const POST = withRouteContext<Params>(
  'salary.worked_hours_reports.decide',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return errorResponseFromCode('EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND', log, { requestId })

    const validation = await validateBody(request, DecideEmployeeWorkedHoursReportSchema, {
      log,
      operation: 'salary.worked_hours_reports.decide',
    })
    if (!validation.success) return validation.response

    const result = await decideWorkedHoursReport(supabase, createServiceClient(), {
      companyId,
      reportId: id,
      decision: validation.data.decision,
      userId: user.id,
      note: validation.data.note,
    })
    if (!result.ok) return reportDecisionErrorResponse(result, log, requestId)
    return NextResponse.json({ data: result.data })
  },
  { requireWrite: true },
)
