import { NextResponse } from 'next/server'
import { generateSIEExport, encodeSIEToCP437 } from '@/lib/reports/sie-export'
import { parseSIESeries, resolveSIESelection, sieExportFilename } from '@/lib/reports/sie-export-selection'
import { parseReportDateRange } from '@/lib/reports/date-range'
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

    const { data: period, error: periodError } = await supabase
      .from('fiscal_periods')
      .select('period_start, period_end')
      .eq('id', periodId)
      .eq('company_id', companyId)
      .maybeSingle()

    if (periodError) throw periodError
    if (!period) {
      return errorResponseFromCode('PERIOD_NOT_FOUND', opLog, { requestId })
    }

    const range = parseReportDateRange(searchParams, period)
    if (!range.ok) return NextResponse.json({ error: range.error }, { status: 400 })
    const series = parseSIESeries(searchParams.get('voucher_series'))
    if (!series.ok) return NextResponse.json({ error: series.error }, { status: 400 })
    const selection = resolveSIESelection(period, range.range, series.series)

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
        selection,
      })

      const body = useCP437 ? Buffer.from(encodeSIEToCP437(sieContent)) : sieContent
      const contentType = useCP437 ? 'application/octet-stream' : 'text/plain; charset=utf-8'

      return fileResponse(body, {
        filename: sieExportFilename({ fiscal_period_id: periodId, selection }),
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
