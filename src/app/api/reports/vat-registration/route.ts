import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { VatRegistrationReportQuerySchema } from '@/lib/api/schemas'
import { sessionFailureResponse } from '@/lib/operations/session'
import { vatRegistrationReport } from '@/lib/vat/registration-report/load'

/**
 * GET /api/reports/vat-registration?vat_registration_id=...&period_type=quarterly&year=2026&period=3
 *
 * What a VAT registration in another country has to declare for a period, the
 * same answer as GET /api/v1/companies/{companyId}/reports/vat-registration.
 */
export const GET = withRouteContext('reports.vat_registration', async (request, { supabase, companyId, user, log, requestId }) => {
  const query = validateQuery(request, VatRegistrationReportQuerySchema)
  if (!query.success) return query.response

  const outcome = await vatRegistrationReport({ supabase, companyId, userId: user.id, log }, query.data)
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  return NextResponse.json({ data: outcome.data })
})
