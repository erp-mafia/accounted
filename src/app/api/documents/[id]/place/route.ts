import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { placeLinksFor, readDocumentPlaces } from '@/lib/inkorg/underlag-place-read'
import type { UnderlagPlace } from '@/lib/inkorg/underlag-place'

/**
 * GET /api/documents/[id]/place
 * Where a document of the company is now (lib/inkorg/underlag-place.ts): on
 * its verifikat, in the Inkorg or in Dokument, with the page that shows it
 * there, and when it came in. Arkiv's upload asks it for a file the company
 * already had, so the answer says where the earlier copy went, as the inbox's
 * upload does. Read-only; 404 when the company has no such document.
 */
export interface DocumentPlaceView {
  document_id: string
  file_name: string
  /** When the document came in. */
  created_at: string
  place: UnderlagPlace
}

export const GET = withRouteContext(
  'document.place',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    try {
      const { data, error } = await ctx.supabase
        .from('document_attachments')
        .select('id, file_name, created_at, journal_entry_id')
        .eq('company_id', ctx.companyId)
        .eq('id', id)
        .maybeSingle()
      if (error) throw error
      const doc = data as { id: string; file_name: string; created_at: string; journal_entry_id: string | null } | null
      if (!doc) return errorResponseFromCode('DOC_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
      const places = await readDocumentPlaces(ctx.supabase, ctx.companyId, [doc], placeLinksFor(ctx.companyId))
      const place = places.get(doc.id)
      if (!place) return errorResponseFromCode('DOC_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
      const view: DocumentPlaceView = { document_id: doc.id, file_name: doc.file_name, created_at: doc.created_at, place }
      return NextResponse.json({ data: view })
    } catch (err) {
      return errorResponse(err, ctx.log, { requestId: ctx.requestId })
    }
  },
  { uuidParams: { id: 'DOC_NOT_FOUND' } },
)
