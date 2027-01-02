import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { createServiceClient } from '@/lib/supabase/server'
import { z } from 'zod'
import { applyProviderState } from '@/lib/payments/orders/apply-state'
import { nativeProviderState } from './provider'

type BankPayment = { digest: string; accountId: string; orderId: string; transactionId?: string; state?: string }

/** Session resources are order-scoped, company-scoped and signer-owned. Never proxy arbitrary worker paths. */
export const northmillSessionResource = withRouteContext<{ params: Promise<Record<string, string>> }>('northmill.payment.session', async (request, ctx, params) => {
  const { id, resource } = await params.params as { id: string; resource?: string }
  if (!z.uuid().safeParse(id).success || resource && !['screen', 'action'].includes(resource)) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  if (request.method !== 'GET' && !bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  if (resource === 'screen' && request.method !== 'GET' || resource === 'action' && request.method !== 'POST' || !resource && !['GET', 'DELETE'].includes(request.method)) return Response.json({ error: 'INVALID_ACTION' }, { status: 400 })
  const writer = createServiceClient()
  const { data, error } = await writer.from('payment_order_native_bindings').select('session_id,user_id')
    .eq('company_id', ctx.companyId).eq('payment_order_id', id).maybeSingle()
  if (error) throw error
  if (!data || data.user_id !== ctx.user.id) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  let body: unknown
  if (resource === 'action') {
    try { body = await request.json() } catch { /* Malformed client JSON is refused without forwarding it to the bank. */ return Response.json({ error: 'INVALID_ACTION' }, { status: 400 }) }
    if (!z.object({ type: z.literal('same_device') }).strict().safeParse(body).success) return Response.json({ error: 'INVALID_ACTION' }, { status: 400 })
  }
  const response = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${data.session_id}${resource ? `/${resource}` : ''}`, request.method, body)
  if (request.method === 'DELETE' && response.ok) {
    const expired = await writer.from('payment_order_native_bindings').update({ expires_at: new Date().toISOString() })
      .eq('company_id', ctx.companyId).eq('payment_order_id', id).eq('session_id', data.session_id).eq('user_id', ctx.user.id)
    if (expired.error) throw expired.error
  }
  if (resource || request.method !== 'GET' || !response.ok) return response
  const report = await response.json() as { paymentReady?: boolean; payment?: BankPayment; group?: BankPayment[] }
  // Several payments signed together: the one this address names leads.
  if (report.group) report.payment = report.group.find(row => row.orderId === id)
  if (report.paymentReady && (report.payment?.orderId !== id || (report.group ?? [report.payment]).some(row => !/^[0-9a-f]{64}$/.test(row.digest)))) return Response.json({ error: 'SESSION_BINDING_MISMATCH' }, { status: 502 })
  for (const payment of report.paymentReady && report.payment ? report.group ?? [report.payment] : []) {
    const orderId = payment.orderId
    const saved = await writer.from('payment_order_native_bindings').update({ bound_digest: payment.digest, native_account_id: payment.accountId })
      .eq('company_id', ctx.companyId).eq('payment_order_id', orderId).eq('session_id', data.session_id).eq('user_id', ctx.user.id)
    if (saved.error) throw saved.error
    if (payment.transactionId && ['draft_created', 'awaiting_signature', 'processing', 'accepted', 'cancelled'].includes(payment.state ?? '')) {
      const recovery = await writer.rpc('recover_northmill_payment_handle', { p_company_id: ctx.companyId, p_user_id: ctx.user.id,
        p_order_id: orderId, p_session_id: data.session_id, p_digest: payment.digest })
      if (recovery.error) throw recovery.error
      const loaded = await writer.from('payment_orders').select('id,company_id,status,provider_payment_id').eq('company_id', ctx.companyId)
        .eq('id', orderId).eq('provider', 'northmill').eq('provider_payment_id', orderId).maybeSingle()
      if (loaded.error) throw loaded.error
      if (loaded.data) await applyProviderState(writer, loaded.data, nativeProviderState({ orderId, digest: payment.digest,
        transactionId: payment.transactionId, state: payment.state! }), ctx.user.id, ctx.log)
    }
  }
  return Response.json(report, { headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })
