import { generateSIEExport, encodeSIEToCP437 } from '@/lib/reports/sie-export'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { fileResponse } from '@/lib/api/file-response'

export const GET = withRouteContext(
  'report.sie_export',
  async (request, ctx) => {
    const { supabase, companyId, log, requestId } = ctx

    const { searchParams } = new URL(request.url)
    const periodId = searchParams.get('period_id')
    const excludeClosing = searchParams.get('exclude_closing') === 'true'
    const useCP437 = searchParams.get('encoding') === 'cp437'

    if (!periodId) {
      return errorResponseFromCode('REPORT_PERIOD_REQUIRED', log, { requestId })
    }

    const opLog = log.child({ periodId })

    const { data: company } = await supabase
      .from('company_settings')
      .select('company_name, org_number')
      .eq('company_id', companyId)
      .single()

    if (!company) {
      return errorResponseFromCode('SIE_EXPORT_COMPANY_NOT_FOUND', opLog, { requestId })
    }

    try {
      const sieContent = await generateSIEExport(supabase, companyId!, {
        fiscal_period_id: periodId,
        company_name: company.company_name || 'Unknown',
        org_number: company.org_number,
        exclude_year_end_closing: excludeClosing,
      })

      const body = useCP437 ? Buffer.from(encodeSIEToCP437(sieContent)) : sieContent
      const contentType = useCP437 ? 'application/octet-stream' : 'text/plain; charset=utf-8'

      return fileResponse(body, {
        filename: `export_${periodId}.se`,
        contentType,
        headers: { 'X-Request-Id': requestId },
      })
    } catch (err) {
      // An unfinished SIE import holds the books (withSIEPeriodRead): the
      // refusal's own 409 and sentence, not a failed export.
      if ((err as { code?: unknown } | null)?.code === 'SIE_IMPORT_UNFINISHED') {
        return errorResponse(err, opLog, { requestId })
      }
      opLog.error('sie export generation failed', err as Error)
      return errorResponseFromCode('SIE_EXPORT_FAILED', opLog, {
        requestId,
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      })
    }
  },
)
