import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserOriginAllowed } from '@/lib/bank-browser/client'

/** Remove a saved recipient. Payments already made keep their own copy of the account. */
export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>('northmill.recipients.remove', async (request, ctx, { params }) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  const { id } = await params
  if (!z.uuid().safeParse(id).success) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  const { data, error } = await ctx.supabase.from('transfer_recipients').delete()
    .eq('id', id).eq('company_id', ctx.companyId).select('id')
  if (error) throw error
  if (!data?.length) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  return Response.json({ data: { id } })
}, { requireWrite: true })
