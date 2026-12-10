import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { UpdateSalaryPayTypeSchema } from '@/lib/api/schemas'
import { updateSalaryPayType } from '@/lib/salary/pay-types'
import { sessionFailureResponse } from '@/lib/operations/session'

/**
 * PATCH /api/salary/pay-types/[id]: change a pay type's name, account,
 * default price or active switch, or its line type while no payslip line
 * uses it (409 PAY_TYPE_IN_USE). The code never changes and a pay type is
 * never deleted: is_active false switches it off. Shared with the v1
 * operation salary.pay-types.update and gnubok_update_salary_pay_type.
 */
export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.pay-types.update',
  async (request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, UpdateSalaryPayTypeSchema)
    if (!validation.success) return validation.response

    const outcome = await updateSalaryPayType({ supabase, companyId, log }, id, validation.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data.pay_type })
  },
  { requireWrite: true, uuidParams: { id: 'PAY_TYPE_NOT_FOUND' } },
)
