/**
 * /api/invoice-designs/[id]/logo: a design's own logo.
 *
 * POST   : upload one, in place of the design's current.
 * DELETE : back to the company's logo.
 *
 * The files sit in a folder per design under the company's in the public
 * logos bucket, so replacing the company's own logo (/api/settings/logo,
 * which clears the files directly in the company's folder) leaves them.
 */
import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { fetchInvoiceDesign, updateInvoiceDesign } from '@/lib/invoices/invoice-designs'
import { readLogoUpload } from '@/lib/invoices/logo-upload'
import { sessionFailureResponse } from '@/lib/operations/session'
import { createServiceClient } from '@/lib/supabase/server'

type Params = { params: Promise<{ id: string }> }

const logoFolder = (companyId: string, designId: string) => `${companyId}/designs/${designId}`

export const POST = withRouteContext(
  'invoice_designs.logo.upload',
  async (request, { supabase, companyId, user, log, requestId }, { params }: Params) => {
    const { id } = await params
    // The company's own design, before anything is stored under its id.
    if (!(await fetchInvoiceDesign(supabase, companyId, id))) {
      return errorResponseFromCode('INVOICE_DESIGN_NOT_FOUND', log, { requestId })
    }
    const read = await readLogoUpload(request, log, requestId)
    if (!read.ok) return read.response

    const folder = logoFolder(companyId, id)
    const path = `${folder}/logo-${Date.now()}.${read.extension}`
    const bucket = createServiceClient().storage.from('logos')
    // The files the design has now, gone only once the row points at the new one.
    const { data: existing } = await bucket.list(folder)
    const { error: uploadError } = await bucket.upload(path, read.bytes, { contentType: read.contentType, upsert: true })
    if (uploadError) {
      return NextResponse.json({ error: `Uppladdningen misslyckades: ${getUserErrorMessage(uploadError)}` }, { status: 500 })
    }

    const { publicUrl } = bucket.getPublicUrl(path).data
    const outcome = await updateInvoiceDesign({ supabase, companyId, userId: user.id, log }, id, { logo_url: publicUrl })
    if (!outcome.ok) {
      await bucket.remove([path])
      return sessionFailureResponse(outcome, log, requestId)
    }
    if (existing && existing.length > 0) await bucket.remove(existing.map((file) => `${folder}/${file.name}`))
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data })
  },
  { requireAdmin: true, uuidParams: { id: 'INVOICE_DESIGN_NOT_FOUND' } },
)

export const DELETE = withRouteContext(
  'invoice_designs.logo.delete',
  async (_request, { supabase, companyId, user, log, requestId }, { params }: Params) => {
    const { id } = await params
    // The row first: a refused write leaves the file its logo_url points at.
    const outcome = await updateInvoiceDesign({ supabase, companyId, userId: user.id, log }, id, { logo_url: null })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)

    const folder = logoFolder(companyId, id)
    const bucket = createServiceClient().storage.from('logos')
    const { data: existing } = await bucket.list(folder)
    if (existing && existing.length > 0) await bucket.remove(existing.map((file) => `${folder}/${file.name}`))
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data })
  },
  { requireAdmin: true, uuidParams: { id: 'INVOICE_DESIGN_NOT_FOUND' } },
)
