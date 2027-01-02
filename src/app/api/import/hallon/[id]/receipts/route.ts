import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserRequest } from '@/lib/bank-browser/client'
import { HallonBundleSchema, hallonReceiptReview } from '@/lib/expenses/hallon-receipts'

/**
 * GET /api/import/hallon/[id]/receipts: the receipts the worker fetched, for review before anything
 * is registered (facts only, with `registered` for receipts that already have an utlägg).
 * ?number=<kvittonummer> answers that receipt's PDF instead, to open it from the review.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>('hallon.receipts', async (request, ctx, { params }) => {
  const { id } = await params
  if (!z.uuid().safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
  const file = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/file`)
  if (!file.ok) return file
  const bundle = HallonBundleSchema.safeParse(await file.json().catch(() => null))
  if (!bundle.success) return Response.json({ error: 'INVALID_BUNDLE' }, { status: 502 })

  const number = new URL(request.url).searchParams.get('number')
  if (number !== null) {
    const receipt = bundle.data.receipts.find(r => r.number === number)
    const spec = new URL(request.url).searchParams.get('spec') === '1'
    const pdf = spec ? receipt?.specPdf : receipt?.pdf
    if (!receipt || !pdf) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
    return new Response(new Uint8Array(Buffer.from(pdf, 'base64')), { headers: {
      'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="hallon-${receipt.number}${spec ? '-specifikation' : ''}.pdf"`,
      'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff' } })
  }
  return Response.json({ data: await hallonReceiptReview(ctx.supabase, ctx.companyId, bundle.data) }, { headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })
