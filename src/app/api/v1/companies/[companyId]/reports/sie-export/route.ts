/**
 * GET /api/v1/companies/{companyId}/reports/sie-export
 *
 * Generates a SIE4 export (text/plain, .se file) for the given fiscal
 * period, or a transaction file (.si) of chosen dates or series. Returns the
 * SIE content with Content-Disposition: attachment so agents can save it
 * directly. Mirrors the dashboard generator.
 */

import { z } from 'zod'
import { registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode, v1ErrorResponse } from '@/lib/api/v1/errors'
import {
  loadPeriodFromQuery,
  loadRangeFromQuery,
  safeGenerate,
  ReportDateRangeQueryShape,
  ReportPeriodQueryShape,
} from '@/lib/api/v1/report-period'
import { generateSIEExport, encodeSIEToCP437 } from '@/lib/reports/sie-export'
import { parseSIESeries, resolveSIESelection, sieExportFilename } from '@/lib/reports/sie-export-selection'
import { fileResponse } from '@/lib/api/file-response'

// Documents what the handler reads (period_id via loadPeriodFromQuery, the
// dates via loadRangeFromQuery).
const ExportQuery = z.object({
  ...ReportPeriodQueryShape,
  ...ReportDateRangeQueryShape,
  voucher_series: z
    .string()
    .optional()
    .describe('One verifikationsserie or several, separated by commas, e.g. B or B,C. Default: every series.'),
  exclude_closing: z
    .string()
    .optional()
    .describe(
      'true leaves the year-end closing verifikat (source_type year_end) out of the #VER records, for importing into a system that books its own closing. Default: included. Archive the default, complete export.',
    ),
  encoding: z
    .string()
    .optional()
    .describe('cp437 returns CP437 bytes for legacy desktop importers. Default: UTF-8.'),
})

registerEndpoint({
  operation: 'reports.sie-export',
  method: 'GET',
  path: '/api/v1/companies/:companyId/reports/sie-export',
  summary: 'SIE4 export (.se file) for a fiscal period.',
  description:
    'Returns the period\'s SIE4 export as text/plain UTF-8. Includes #FNAMN / #ORGNR header, #KONTO chart, #IB/#UB opening + closing balances, #RES result-account totals, and every #VER + #TRANS verifikation in the period. The byte stream matches what the dashboard\'s `/api/reports/sie-export` produces. With `from_date`, `to_date` or `voucher_series` the answer is a transaction file instead (SIE type 4I, `.si`): the header, the chart and only the #VER + #TRANS that match, without #IB/#UB/#RES, for another bookkeeping system to add to a ledger of its own.',
  useWhen:
    'Year-end accountant handoff, migration to another bookkeeping system, audit archival, BFL 7 kap räkenskapsinformation backup. With dates or series: handing one month at a time to an accountant who keeps the main books in another system.',
  doNotUseFor:
    'JSON drilldown of period entries (use /reports/journal-register). Full archive including documents (use /reports/full-archive: not yet on v1).',
  pitfalls: [
    '`period_id` is required.',
    'The response is text/plain with Content-Disposition: attachment: clients should treat as a binary download. Filename uses the pattern `export_{period_id}.se`, or `export_{from_date}_{to_date}_{series}.si` for a selection.',
    'A selection is read by verifikationsdatum (#VER date). A verifikat booked with a date inside a window already handed over is in no file, and one whose date is changed from one window to another is in both: before exporting a month, lock the books through its last day with PATCH /settings/bookkeeping-lock (locking the fiscal period would lock the whole year). A window without verifikat, or a series the year does not use, answers a file without #VER.',
    'The opening balance is not a #VER, in a selection either: the receiving ledger carries its own. One that was later replaced is there with its storno, which cancels it out.',
    'The compulsory #FORMAT PC8 tag is always present, but default byte encoding is UTF-8 (the de-facto cloud convention; importers detect encoding from the bytes). Pass `encoding=cp437` for actual CP437 bytes, required by some legacy desktop bookkeeping software.',
    'Only `posted` entries are exported; drafts and reversed entries\' originals are included but marked accordingly.',
  ],
  example: {
    response: { _note: 'Returns text/plain SIE4 content as binary download.' },
  },
  scope: 'reports:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ExportQuery },
  response: { success: z.unknown(), contentType: 'text/plain' },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'reports.sie-export',
  async (request, ctx) => {
    const period = await loadPeriodFromQuery(request, {
      supabase: ctx.supabase,
      companyId: ctx.companyId!,
      requestId: ctx.requestId,
      log: ctx.log,
    })
    if (!period.ok) return period.response

    const range = await loadRangeFromQuery(request, period.period, { requestId: ctx.requestId, log: ctx.log })
    if (!range.ok) return range.response

    const { searchParams } = new URL(request.url)
    const series = parseSIESeries(searchParams.get('voucher_series'))
    if (!series.ok) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'voucher_series', message: series.error },
      })
    }
    const selection = resolveSIESelection(period.period, range.range, series.series)
    const excludeClosing = searchParams.get('exclude_closing') === 'true'
    const useCP437 = searchParams.get('encoding') === 'cp437'

    const { data: company, error: companyErr } = await ctx.supabase
      .from('company_settings')
      .select('company_name, org_number')
      .eq('company_id', ctx.companyId!)
      .maybeSingle()
    if (companyErr) {
      return v1ErrorResponse(companyErr, ctx.log, { requestId: ctx.requestId })
    }
    if (!company) {
      return v1ErrorResponseFromCode('COMPANY_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    }

    const gen = await safeGenerate(
      () =>
        generateSIEExport(ctx.supabase, ctx.companyId!, {
          fiscal_period_id: period.period.id,
          company_name: (company as { company_name: string | null }).company_name || 'Unknown',
          org_number: (company as { org_number: string | null }).org_number,
          exclude_year_end_closing: excludeClosing,
          selection,
        }),
      { log: ctx.log, requestId: ctx.requestId, reportName: 'sie-export' },
    )
    if (!gen.ok) return gen.response

    // OWASP V3.2 / V4: sanitise period_id before splicing into the
    // Content-Disposition header. period_id is a server-supplied UUID
    // (already constrained by the fiscal_periods row lookup), so this
    // is belt-and-suspenders.
    const safeId = period.period.id.replace(/[^0-9a-fA-F-]/g, '')

    const body = useCP437 ? Buffer.from(encodeSIEToCP437(gen.result)) : gen.result
    const contentType = useCP437 ? 'application/octet-stream' : 'text/plain; charset=utf-8'

    return fileResponse(body, {
      filename: sieExportFilename({ fiscal_period_id: safeId, selection }),
      contentType,
      headers: { 'X-Request-Id': ctx.requestId },
    })
  },
)
