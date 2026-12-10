import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { CreateSalaryPayTypeSchema } from '@/lib/api/schemas'
import { createSalaryPayType, listSalaryPayTypes } from '@/lib/salary/pay-types'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * The active company's own pay types (löneartsregister, lib/salary/pay-types.ts).
 *
 * GET  ?include_inactive=true lists switched-off pay types too (default:
 *      active only, the ones a payslip line may name).
 * POST creates one. The rules (code unique whatever its case, account active
 *      in the chart and outside 2710-2739) are shared with the v1 operation
 *      salary.pay-types.create and gnubok_create_salary_pay_type.
 */
export const GET = withRouteContext(
  'salary.pay-types.list',
  async (request, { supabase, companyId, log, requestId }) => {
    const includeInactive = new URL(request.url).searchParams.get('include_inactive') === 'true'
    const outcome = await listSalaryPayTypes({ supabase, companyId, log }, { includeInactive })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data.pay_types })
  },
)

export const POST = withRouteContext(
  'salary.pay-types.create',
  async (request, { supabase, companyId, log, requestId }) => {
    const validation = await validateBody(request, CreateSalaryPayTypeSchema)
    if (!validation.success) return validation.response

    const outcome = await createSalaryPayType({ supabase, companyId, log }, validation.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data.pay_type }, { status: 201 })
  },
  { requireWrite: true },
)
