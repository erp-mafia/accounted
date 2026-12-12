import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { listPayCodeMaps } from '@/lib/salary/pay-import/code-maps'

/**
 * GET /api/salary/pay-code-maps: the codes each sender's pay files carry and
 * the company pay type each means (salary_pay_code_maps), for Inställningar
 * › Löner. The import makes them (lib/salary/pay-import).
 */
export const GET = withRouteContext(
  'salary.pay-code-maps.list',
  async (_request, { supabase, companyId, log, requestId }) => {
    const result = await listPayCodeMaps(supabase, companyId)
    if (!result.ok) return errorResponseFromCode('INTERNAL_ERROR', log, { requestId })
    return NextResponse.json({ data: result.data })
  },
)
