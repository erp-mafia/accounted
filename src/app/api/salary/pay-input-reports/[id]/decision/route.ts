import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { createServiceClient } from '@/lib/supabase/server'
import { validateBody } from '@/lib/api/validate'
import { DecideEmployeePayInputReportSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isUuid } from '@/lib/salary/employment-route'
import { decidePayInputReport } from '@/lib/salary/pay-input-reports'
import { reportDecisionErrorResponse } from '@/lib/salary/report-decision-response'

type Params = { params: Promise<{ id: string }> }

/**
 * POST /api/salary/pay-input-reports/[id]/decision { decision, note? }:
 * approve or reject a tillägg an employee reported, after withRouteContext's
 * write gate (owner, admin or member).
 *
 * The decision runs through decide_employee_pay_input_report on the service
 * client (server only; it locks the report and checks the person again).
 * Approving claims the report, writes the pay input on the member's own
 * session (the register's write path: RLS and register locks apply) and only
 * then approves; a refusal releases the claim and keeps no row, except after
 * taking over a lapsed claim, which is never released. Rejecting writes
 * nothing to the register. See lib/salary/pay-input-reports.ts.
 */
// The approval claim lapses after 2 minutes, after which a colleague may take
// it over or reject the report. The database refuses the pay input's write
// once the claim is no longer the report's, however late it arrives
// (salary_pay_inputs_report_claim_held). Vercel ends a request at
// maxDuration; a self-hosted `node server.js` enforces no deadline, so the
// approval also stops on its own once 60 s have passed since it asked for the
// claim (APPROVAL_WRITE_WINDOW_MS).
export const maxDuration = 60

export const POST = withRouteContext<Params>(
  'salary.pay_input_reports.decide',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    if (!isUuid(id)) return errorResponseFromCode('EMPLOYEE_PAY_INPUT_REPORT_NOT_FOUND', log, { requestId })

    const validation = await validateBody(request, DecideEmployeePayInputReportSchema, {
      log,
      operation: 'salary.pay_input_reports.decide',
    })
    if (!validation.success) return validation.response

    const result = await decidePayInputReport(supabase, createServiceClient(), {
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
