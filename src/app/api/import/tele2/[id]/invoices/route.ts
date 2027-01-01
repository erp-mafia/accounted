import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserRequest } from '@/lib/bank-browser/client'
import { Tele2BundleSchema, tele2InvoiceReview } from '@/lib/supplier-portals/tele2'

/**
 * GET /api/import/tele2/[id]/invoices: the invoices the worker fetched, for review before anything
 * is filed (facts only, with `filed` for invoices the Inkorg already received). ?key=<key> answers
 * that invoice's PDF instead, to open it from the review.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>('tele2.invoices', async (request, ctx, { params }) => {
  const { id } = await params
  if (!z.uuid().safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
  const file = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/file`)
  if (!file.ok) return file
  const bundle = Tele2BundleSchema.safeParse(await file.json().catch(() => null))
  if (!bundle.success) return Response.json({ error: 'INVALID_BUNDLE' }, { status: 502 })

  const key = new URL(request.url).searchParams.get('key')
  if (key !== null) {
    const invoice = bundle.data.invoices.find(i => i.key === key)
    if (!invoice) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
    return new Response(new Uint8Array(Buffer.from(invoice.pdf, 'base64')), { headers: {
      'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="tele2-${invoice.number ?? invoice.sha256.slice(0, 12)}.pdf"`,
      'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff' } })
  }
  return Response.json({ data: await tele2InvoiceReview(ctx.supabase, ctx.companyId, bundle.data) }, { headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })
