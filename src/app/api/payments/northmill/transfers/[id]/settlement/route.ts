import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { bankBrowserOriginAllowed } from '@/lib/bank-browser/client'
import { createServiceClient } from '@/lib/supabase/server'
import { northmillSettlementPairs } from '@/lib/payments/northmill/settlement'
const schema = z.object({ debit_id: z.uuid(), credit_id: z.uuid(), review_digest: z.string().regex(/^[0-9a-f]{64}$/) }).strict()

export const GET = withRouteContext<{ params: Promise<{ id: string }> }>('northmill.transfer.settlement.review', async (_request, ctx, { params }) => {
  const { id } = await params
  if (!z.uuid().safeParse(id).success) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  const review = await northmillSettlementPairs({ ...ctx, userId: ctx.user.id }, id)
  if (!review) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  return Response.json({ data: { pairs: review.pairs } }, { headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>('northmill.transfer.settlement.confirm', async (request, ctx, { params }) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  const { id } = await params
  if (!z.uuid().safeParse(id).success) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  const parsed = await validateBody(request, schema)
  if (!parsed.success) return parsed.response
  const review = await northmillSettlementPairs({ ...ctx, userId: ctx.user.id }, id)
  if (!review) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  const pair = review.pairs.find(p => p.debit.id === parsed.data.debit_id && p.credit.id === parsed.data.credit_id && p.digest === parsed.data.review_digest)
  if (!pair) return Response.json({ error: 'SETTLEMENT_REVIEW_CHANGED' }, { status: 409 })
  const result = await createServiceClient().rpc('settle_northmill_transfer', { p_company_id: ctx.companyId, p_user_id: ctx.user.id,
    p_order_id: id, p_debit_id: pair.debit.id, p_credit_id: pair.credit.id })
  if (result.error) throw result.error
  const outcome = result.data as { ok: boolean; code?: string }
  return Response.json({ data: outcome }, { status: outcome.ok ? 200 : 409, headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })
