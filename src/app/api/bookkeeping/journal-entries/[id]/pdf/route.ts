import { withRouteContext } from '@/lib/api/with-route-context'
import { createServiceClient } from '@/lib/supabase/server'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { getJournalEntryRattelseLog } from '@/lib/core/bookkeeping/journal-entry-corrections'
import { buildVerifikatPdf, verifikatPdfFileName } from '@/lib/bookkeeping/verifikat-pdf'
import { fileResponse } from '@/lib/api/file-response'
import { isUuid } from '@/lib/invariants/uuid'
import { resolveUserLabelsFromProfiles } from '@/lib/reports/behandlingshistorik'

/**
 * GET /api/bookkeeping/journal-entries/[id]/pdf
 *
 * One verifikation as a PDF: the lines with sums, struck lines and the
 * Rättelsehistorik, and the underlag listed by name. Read-only. A draft has
 * no voucher number and no PDF (409).
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal_entry.pdf',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    if (!isUuid(id)) return errorResponseFromCode('JOURNAL_ENTRY_NOT_FOUND', log, { requestId })

    // Who struck a line comes from profiles, whose RLS is self-only: the
    // service client, scoped to the actors in this company's own log rows
    // (the rattelse-log route's reader).
    const rattelse = await getJournalEntryRattelseLog(
      { supabase, companyId, userId: user.id, log },
      id,
      () => createServiceClient(),
    )
    if (!rattelse.ok) return sessionFailureResponse(rattelse, log, requestId)
    const rattelseLog = rattelse.dryRun ? [] : rattelse.data

    // Who struck a link to a file: the same reader, for exactly the people
    // this company's own document rows name (the strike route's precedent).
    const result = await buildVerifikatPdf(supabase, companyId, id, rattelseLog, new Date(), (userIds) =>
      resolveUserLabelsFromProfiles(createServiceClient(), userIds, companyId),
    )
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })

    const [{ renderToBuffer }, { VerifikatPDF }] = await Promise.all([
      import('@react-pdf/renderer'),
      import('@/lib/bookkeeping/verifikat-pdf-template'),
    ])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buffer = await renderToBuffer(VerifikatPDF({ data: result.data }) as any)

    return fileResponse(new Uint8Array(buffer), {
      filename: verifikatPdfFileName(result.data),
      contentType: 'application/pdf',
      cacheControl: 'private, no-store',
    })
  },
)
