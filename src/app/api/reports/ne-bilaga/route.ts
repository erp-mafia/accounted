import { NextResponse } from 'next/server'
import { generateNEDeclaration } from '@/lib/reports/ne-bilaga/ne-engine'
import { withConfirmedNeSida2 } from '@/lib/bokslut/enskild-firma/ne-sida2-confirmed'
import {
  generateNESRUSubmission,
  getZipFilename,
  NESruBlockedError,
} from '@/lib/reports/ne-bilaga/sru-generator'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { FilingIdentityError } from '@/lib/invariants/org-number'
import { buildSruZip } from '@/lib/reports/filing-report-service'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { fileResponse } from '@/lib/api/file-response'

/**
 * GET /api/reports/ne-bilaga
 *
 * Query parameters:
 *   period_id: fiscal period id (required)
 *   format:    'json' (default) or 'sru' for SRU file download
 */
export const GET = withRouteContext(
  'report.ne_bilaga',
  async (request, ctx) => {
    const { supabase, companyId, log, requestId } = ctx

    const { searchParams } = new URL(request.url)
    const periodId = searchParams.get('period_id')
    const format = searchParams.get('format') || 'json'

    if (!periodId) {
      return errorResponseFromCode('REPORT_PERIOD_REQUIRED', log, { requestId })
    }

    const opLog = log.child({ periodId, format })

    try {
      // With the sida 2 figures the owner confirmed and that still hold.
      const declaration = await withConfirmedNeSida2(supabase, companyId!, periodId, await generateNEDeclaration(supabase, companyId!, periodId))

      if (format === 'sru') {
        // The two SRU files, ISO 8859-1 and zipped: the same builder as the v1
        // /reports/ne-bilaga/sru download.
        const zipBytes = await buildSruZip(generateNESRUSubmission(declaration))
        const filename = getZipFilename(declaration)

        return fileResponse(new Uint8Array(zipBytes), {
          filename,
          contentType: 'application/zip',
          headers: { 'X-Request-Id': requestId },
        })
      }

      return NextResponse.json({ data: declaration })
    } catch (err) {
      if (err instanceof NESruBlockedError) {
        return errorResponseFromCode('TAX_DECL_NE_SRU_BLOCKED', opLog, {
          requestId,
          details: { reason: getUserErrorMessage(err) },
        })
      }
      // The period is not the active company's (a page still holding the
      // previous company's year after a company switch): a stale request.
      if ((err as { code?: unknown } | null)?.code === 'PERIOD_NOT_FOUND') {
        return errorResponseFromCode('PERIOD_NOT_FOUND', opLog, { requestId })
      }
      if (err instanceof FilingIdentityError) return errorResponseFromCode(err.code, opLog, { requestId })
      opLog.error('ne-bilaga declaration generation failed', err as Error)
      return errorResponseFromCode('TAX_DECL_GENERATION_FAILED', opLog, {
        requestId,
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      })
    }
  }, { requireCompleteLedger: (request) => new URL(request.url).searchParams.get('format') === 'sru' })
