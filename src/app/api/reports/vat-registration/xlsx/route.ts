import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { VatRegistrationReportQuerySchema } from '@/lib/api/schemas'
import { fileResponse } from '@/lib/api/file-response'
import { sessionFailureResponse } from '@/lib/operations/session'
import { loadVatRegistrationReport } from '@/lib/vat/registration-report/load'
import { vatRegistrationWorkbook } from '@/lib/vat/registration-report/workbook'
import { xlsxFilename } from '@/lib/reports/xlsx-export'

/**
 * GET /api/reports/vat-registration/xlsx?vat_registration_id=...&period_type=quarterly&year=2026&period=3
 *
 * The figures of a VAT registration in another country as a workbook, with
 * every verifikat behind them.
 */
export const GET = withRouteContext('reports.vat_registration.xlsx', async (request, { supabase, companyId, user, log, requestId }) => {
  const query = validateQuery(request, VatRegistrationReportQuerySchema)
  if (!query.success) return query.response

  const outcome = await loadVatRegistrationReport({ supabase, companyId, userId: user.id, log }, query.data)
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  const { registration, period } = outcome.data.report

  // read-error-ignored: the company name only goes into the file name
  const { data: company } = await supabase
    .from('company_settings')
    .select('company_name')
    .eq('company_id', companyId)
    .single()

  const buffer = await vatRegistrationWorkbook(outcome.data)
  const filename = xlsxFilename(`moms-${registration.country.toLowerCase()}`, company?.company_name ?? '', period.end)
  return fileResponse(new Uint8Array(buffer), {
    filename,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
}, { requireCompleteLedger: true })
