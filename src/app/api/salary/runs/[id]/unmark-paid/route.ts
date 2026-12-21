import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { unmarkSalaryRunPaid } from '@/lib/salary/run-status-recall'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * paid -> approved (Ångra betald), while nothing of the run is booked or with
 * the bank. The rule lives in lib/salary/run-status-recall.ts.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.run.unmark_paid',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const outcome = await unmarkSalaryRunPaid({ supabase, companyId, userId: user.id, log }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data.run })
  },
  { requireWrite: true, uuidParams: { id: 'SALARY_RUN_NOT_FOUND' } },
)
