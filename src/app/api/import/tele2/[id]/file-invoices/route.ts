import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { InboxUnavailableError } from '@/lib/digital-mailboxes/receive'
import { Tele2BundleSchema, fileTele2Invoices } from '@/lib/supplier-portals/tele2'

const FileBody = z.object({
  /** The invoices the person chose in the review. */
  keys: z.array(z.string().regex(/^(?:\d{5,20}|sha256:[0-9a-f]{64})$/)).min(1).max(100),
}).strict()

/**
 * POST /api/import/tele2/[id]/file-invoices: file the chosen invoices the worker fetched for this
 * session in the Inkorg (supplier invoices from Tele2, nothing booked), then close the session.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>('tele2.file', async (request, ctx, { params }) => {
  const { id } = await params
  if (!z.uuid().safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  const body = FileBody.safeParse(await request.json().catch(() => null))
  if (!body.success) return Response.json({ error: 'INVALID_BODY' }, { status: 400 })

  const file = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/file`)
  if (!file.ok) return file
  const bundle = Tele2BundleSchema.safeParse(await file.json().catch(() => null))
  if (!bundle.success) return Response.json({ error: 'INVALID_BUNDLE' }, { status: 502 })

  try {
    const results = await fileTele2Invoices({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log }, bundle.data, body.data.keys)
    await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}`, 'DELETE').catch(() => null) // the worker expires the session itself; the invoices are already filed
    return Response.json({ data: results }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    if (error instanceof InboxUnavailableError) return Response.json({ error: 'INBOX_UNAVAILABLE' }, { status: 503 })
    throw error
  }
}, { requireWrite: true })
