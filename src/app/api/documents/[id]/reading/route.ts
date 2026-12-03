import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readingFigures, type UnderlagFigures } from '@/lib/documents/extract/booking-figures'
import { loadDocumentReading } from '@/lib/documents/reading/load'
import { dbError } from '@/lib/errors/db-error'
import { codedRefusal } from '@/lib/errors/refusal'

/**
 * GET /api/documents/[id]/reading
 * What the checks before booking compare a verifikat with
 * (lib/documents/extract/booking-checks.ts): the amount due, the VAT, the
 * date, the currency and the days a payment of the document may fall on,
 * from the document's one reading (lib/documents/reading), which every
 * company has. Only those figures: the reading itself is served elsewhere.
 * Read-only, and only for a document of the active company.
 *
 * The Peppol archive is not read here (its mapping belongs to the invoicing
 * block): a received e-invoice answers with its model reading, as the
 * reading does for a caller without that mapping.
 */
export type DocumentReadingFiguresView = UnderlagFigures

export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'document.reading',
  async (_request, { supabase, companyId }, { params }) => {
    const { id } = await params
    const { data: document, error } = await supabase
      .from('document_attachments')
      .select('id')
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) throw dbError(error, 'document read')
    if (!document) throw codedRefusal('DOC_NOT_FOUND', 'Document not found.')

    const reading = await loadDocumentReading(supabase, companyId, { documentId: id })
    return NextResponse.json({ data: readingFigures(reading) satisfies DocumentReadingFiguresView })
  },
  { uuidParams: { id: 'DOC_NOT_FOUND' } },
)
