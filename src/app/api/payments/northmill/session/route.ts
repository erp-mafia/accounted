import { z } from 'zod'
import { createAttempts } from '@/lib/payments/orders/create-attempts'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { companyOrgNumber } from '@/lib/company/org-number'
import { createServiceClient } from '@/lib/supabase/server'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { northmillPaymentsEnabled } from '@/lib/payments/northmill/provider'
import { northmillOrderIntent } from '@/lib/payments/northmill/order-intent'
import { nativeInvoiceSourceCurrent } from '@/lib/payments/northmill/debtor'
import { NORTHMILL_MAX_SIGNED_TOGETHER } from '@/lib/payments/northmill/transfer-capabilities'
import { revalidateNorthmillOrder } from '@/lib/payments/northmill/revalidate-order'

const loginInput = z.union([
  z.object({ order_id: z.uuid() }).strict(),
  z.object({ order_ids: z.array(z.uuid()).min(1).max(NORTHMILL_MAX_SIGNED_TOGETHER).refine(ids => new Set(ids).size === ids.length) }).strict(),
])

export const GET = withRouteContext('northmill.payment.available', async (_request, ctx) =>
  Response.json({ enabled: northmillPaymentsEnabled(ctx.companyId) }, { headers: { 'Cache-Control': 'no-store' } }), { requireWrite: true })

export const POST = withRouteContext('northmill.payment.login', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  if (!northmillPaymentsEnabled(ctx.companyId) || await isSandboxCompany(ctx.supabase, ctx.companyId)) return Response.json({ error: 'NORTHMILL_UNAVAILABLE' }, { status: 403 })
  const parsed = await validateBody(request, loginInput)
  if (!parsed.success) return parsed.response
  const ids = 'order_ids' in parsed.data ? parsed.data.order_ids : [parsed.data.order_id]
  const org = await companyOrgNumber(ctx.supabase, ctx.companyId)
  const writer = createServiceClient()
  const signing: Array<{ order: PaymentOrderRow; intent: ReturnType<typeof northmillOrderIntent> }> = []
  for (const id of ids) {
    const { data, error } = await ctx.supabase.from('payment_orders').select('*').eq('company_id', ctx.companyId).eq('id', id).maybeSingle()
    if (error) throw error
    if (!data) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
    const order = data as PaymentOrderRow
    if (order.provider !== 'northmill' || !['approved', 'submitted', 'awaiting_signature', 'accepted'].includes(order.status)) return Response.json({ error: 'ORDER_NOT_SIGNABLE' }, { status: 409 })
    if (order.status === 'approved' && (order.purpose === 'supplier_invoice' || order.purpose === 'skattekonto' || order.purpose === 'manual') && !(await nativeInvoiceSourceCurrent(ctx.supabase, ctx.companyId, order))) return Response.json({ error: 'NORTHMILL_REVIEW_REQUIRED' }, { status: 409 })
    if (order.status === 'approved' && order.purpose === 'account_transfer') {
      const review = await revalidateNorthmillOrder(ctx.supabase, ctx.companyId, order)
      if (!review.ok) return Response.json({ error: 'NORTHMILL_REVIEW_REQUIRED' }, { status: 409 })
    }
    // One BankID pays from one account, and a savings withdrawal has none to share.
    if (ids.length > 1 && (order.cash_account_id !== (signing[0]?.order ?? order).cash_account_id || order.transfer_snapshot?.from.native_ocr)) return Response.json({ error: 'PAYMENTS_NOT_TOGETHER' }, { status: 409 })
    if (!org) return Response.json({ error: 'ORG_NUMBER_REQUIRED' }, { status: 400 })
    const attempt = (await createAttempts(writer, ctx.companyId, [order])).get(order.id) ?? 1
    signing.push({ order, intent: northmillOrderIntent(order, org, attempt) })
  }
  const [lead, ...rest] = signing
  if (rest.some(row => row.intent.payload.accountNumber !== lead.intent.payload.accountNumber)) return Response.json({ error: 'PAYMENTS_NOT_TOGETHER' }, { status: 409 })
  for (const { order, intent } of signing) {
    const previous = await writer.from('payment_order_native_bindings').select('session_id,user_id,expires_at,input_digest').eq('company_id', ctx.companyId).eq('payment_order_id', order.id).maybeSingle()
    if (previous.error) throw previous.error
    if (!previous.data || Date.parse(previous.data.expires_at) <= Date.now()) continue
    if (previous.data.user_id !== ctx.user.id) return Response.json({ error: 'SESSION_OTHER_USER' }, { status: 409 })
    const alive = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${previous.data.session_id}`)
    const priorReport = alive.ok ? await alive.json() as { payment?: { state?: string } } : null
    if (previous.data.input_digest !== intent.digest && order.status === 'approved' && priorReport?.payment?.state === 'cancelled') {
      await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${previous.data.session_id}`, 'DELETE')
    }
  }
  const response = await bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', {
    organizationNumber: org, bank: 'northmill-payment', ...lead.intent.payload,
    ...(rest.length ? { more: rest.map(row => ({ intent: row.intent.payload.intent, destination: row.intent.payload.destination })) } : {}),
  })
  if (!response.ok) return response
  const body = await response.json() as { id: string; expiresAt: string }
  // A person has one bank login at a time, so any other login these payments were bound to is gone.
  const ended = await writer.from('payment_order_native_bindings').update({ expires_at: new Date().toISOString() }).eq('company_id', ctx.companyId)
    .eq('user_id', ctx.user.id).in('payment_order_id', signing.map(row => row.order.id)).neq('session_id', body.id).gt('expires_at', new Date().toISOString())
  if (ended.error) throw ended.error
  for (const { order, intent } of signing) {
    const bound = await writer.rpc('bind_northmill_payment_session', {
      p_company_id: ctx.companyId, p_user_id: ctx.user.id, p_order_id: order.id,
      p_session_id: body.id, p_expires_at: body.expiresAt, p_input_digest: intent.digest,
    })
    if (bound.error) throw bound.error
    if (bound.data !== true) return Response.json({ error: 'SESSION_ACTIVE' }, { status: 409 })
  }
  return Response.json(body, { status: 201, headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })

/** Close whatever bank login the signed-in user has open, so another can start. Payments already at the bank stay there. */
export const DELETE = withRouteContext('northmill.payment.close', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  const response = await bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'DELETE')
  if (!response.ok) return response
  const ended = await createServiceClient().from('payment_order_native_bindings').update({ expires_at: new Date().toISOString() })
    .eq('company_id', ctx.companyId).eq('user_id', ctx.user.id).gt('expires_at', new Date().toISOString())
  if (ended.error) throw ended.error
  return response
}, { requireWrite: true })
