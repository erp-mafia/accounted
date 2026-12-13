import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { loadRunReview } from '@/lib/salary/run-review'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * GET /api/salary/runs/[id]/kontroll: the run's Kontroll for the run page
 * (lib/salary/run-review.ts): per employee what changed since the last
 * booked run and why, what to look at before approving, and the payslips
 * marked checked. Read on the member's session; the API and agents read the
 * same through the operation salary-runs.review.get.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.runs.review',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return errorResponseFromCode('SALARY_RUN_NOT_FOUND', log, { requestId })
    try {
      const review = await loadRunReview(supabase, companyId, id)
      if (!review) return errorResponseFromCode('SALARY_RUN_NOT_FOUND', log, { requestId })
      return NextResponse.json({ data: review })
    } catch (err) {
      log.error('salary run review read failed', err as Error)
      return errorResponseFromCode('INTERNAL_ERROR', log, { requestId })
    }
  },
)
