import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { loadPayrollCycle } from '@/lib/salary/payroll-cycle'

/**
 * GET /api/salary/cycle: the month's payroll as a checklist for the Löner
 * page (lib/salary/payroll-cycle.ts), read on the member's session. The API
 * and agents read the same cycle through the operation salary.cycle.get.
 */
export const GET = withRouteContext('salary.cycle.get', async (_request, { supabase, companyId, log, requestId }) => {
  try {
    return NextResponse.json({ data: await loadPayrollCycle(supabase, companyId) })
  } catch (err) {
    log.error('payroll cycle read failed', err as Error)
    return errorResponseFromCode('INTERNAL_ERROR', log, { requestId })
  }
})
