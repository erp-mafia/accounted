import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { ArsredovisningFileUrlQuerySchema, getArsredovisningPdfFile } from '@/lib/bokslut/arsredovisning/file-service'
import { sessionFailureResponse } from '@/lib/operations/session'
import { fileResponse } from '@/lib/api/file-response'

/** The PDF takes no dividend of its own: only ?version. */
const PdfQuerySchema = ArsredovisningFileUrlQuerySchema.pick({ version: true })

export const GET = withRouteContext(
  'period.arsredovisning_pdf',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx
    // Narrative edits come from arsredovisning_narratives, loaded inside the
    // report builder. The URL stays clean: no narrative text in query params,
    // access logs, or browser history. The same service serves the v1 download.
    // A version that is no uuid answers 400, as v1 does.
    const query = validateQuery(request, PdfQuerySchema, { log, operation: 'period.arsredovisning_pdf' })
    if (!query.success) return query.response
    const outcome = await getArsredovisningPdfFile(
      { supabase, companyId, userId: ctx.user.id, log },
      { fiscal_period_id: id, version_id: query.data.version },
      // requireCompleteLedger below already holds the SIE read lease for a live read.
      { leaseLiveRead: false },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return sessionFailureResponse({ ok: false, code: 'INTERNAL_ERROR' }, log, requestId)
    const file = outcome.data
    return fileResponse(new Uint8Array(file.bytes), {
      filename: file.filename,
      contentType: file.contentType,
      disposition: 'inline',
      // ÅR contains company financials + officer names: don't let any
      // intermediary cache the document.
      cacheControl: 'private, no-store, no-cache, must-revalidate',
      headers: {
        'Pragma': 'no-cache',
        ...(file.versionId ? { 'X-Annual-Report-Version': file.versionId } : {}),
      },
    })
  },
  // Frozen versions remain readable during recovery; live balances do not.
  {
    requireCompleteLedger: request => !new URL(request.url).searchParams.get('version'),
    uuidParams: { id: 'PERIOD_NOT_FOUND' },
  },
)
