import 'server-only'
import { bankBrowserConfigured, bankBrowserRequest } from '@/lib/bank-browser/client'
import { createServiceClient } from '@/lib/supabase/server'
import { PaymentProviderError, registerPaymentInitiationProviderIfAbsent, type PaymentInitiationProvider, type PaymentPartyContext, type ProviderPaymentState } from '@/lib/payments/initiation/provider'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { northmillOrderIntent } from './order-intent'
import { NORTHMILL_MAX_SIGNED_TOGETHER } from './transfer-capabilities'

import { isSelfHosted } from '@/lib/env/public-flags'
import { northmillPaymentsEnabled } from './flags'
export { northmillPaymentsEnabled } from './flags'
interface NativeResult {
  orderId: string; state: string; flow?: 'savings_withdrawal'; transactionId: string | null; digest: string
  challenge?: { autostartToken: string | null; qrData: string | null; qrImage?: string | null } | null
}
export function nativeProviderState(result: NativeResult): ProviderPaymentState {
  const statuses: Record<string, ProviderPaymentState['status']> = { draft_created: 'submitted', awaiting_signature: 'awaiting_signature',
    processing: 'awaiting_signature', accepted: 'accepted', cancelled: 'cancelled', signature_failed: 'submitted' }
  const status = statuses[result.state]
  if (!status) throw new PaymentProviderError('Northmill outcome needs review', 'NORTHMILL_OUTCOME_UNKNOWN', true, null, true)
  return { status, providerStatus: result.state, messages: [] }
}
async function binding(companyId: string, orderId: string) {
  const { data, error } = await createServiceClient().from('payment_order_native_bindings').select('*')
    .eq('company_id', companyId).eq('payment_order_id', orderId).maybeSingle()
  if (error) throw error
  if (!data) throw new PaymentProviderError('Northmill login required', 'NORTHMILL_LOGIN_REQUIRED', true)
  return data as { user_id: string; session_id: string; input_digest: string; bound_digest: string | null }
}
/** What the person reviewed for this order, when the bank's login verified it. */
const reviewedDigest = (ctx: PaymentPartyContext, orderId: string) => ctx.northmillDigests ? ctx.northmillDigests[orderId] : ctx.northmillDigest
const reviewed = (ctx: PaymentPartyContext, orderId: string, b: { session_id: string; bound_digest: string | null }) =>
  ctx.northmillSessionId === b.session_id && b.bound_digest !== null && reviewedDigest(ctx, orderId) === b.bound_digest
async function call(ctx: PaymentPartyContext, orderId: string, operation: string, extra: Record<string, unknown> = {}, write = false): Promise<NativeResult> {
  const b = await binding(ctx.companyId, orderId)
  if (write && !reviewed(ctx, orderId, b)) {
    throw new PaymentProviderError('Review the Northmill session again', 'NORTHMILL_REVIEW_REQUIRED', false)
  }
  const response = await bankBrowserRequest(ctx.companyId, b.user_id, `/sessions/${b.session_id}/payment`, 'POST', { operation, orderId, ...extra })
  const body = await response.json() as NativeResult & { error?: string }
  if (!response.ok) {
    const definitive = ['PAYMENT_APPROVAL_MISMATCH', 'PAYMENT_APPROVAL_REQUIRED', 'INVALID_PAYMENT_INTENT'].includes(body.error ?? '')
    throw new PaymentProviderError('Northmill operation did not complete', body.error || 'NORTHMILL_UNAVAILABLE', !definitive, response.status, write && !definitive)
  }
  if (body.orderId !== orderId) throw new PaymentProviderError('Northmill order binding differs', 'NORTHMILL_ORDER_MISMATCH', false, null, write)
  return body
}
/** The orders a signing covers. A basket is the signing itself: its id is the batch's, and the bank knows only the payments. */
async function targetIds(ctx: PaymentPartyContext, target: Parameters<PaymentInitiationProvider['startSigning']>[1]): Promise<[string, ...string[]]> {
  if (target.kind === 'payment') return [target.providerPaymentId]
  const { data, error } = await createServiceClient().from('payment_orders').select('id').eq('company_id', ctx.companyId)
    .eq('provider', 'northmill').eq('batch_id', target.providerBasketId).not('provider_payment_id', 'is', null).order('id')
  if (error) throw error
  const [first, ...rest] = (data ?? []).map(row => row.id as string)
  if (!first) throw new PaymentProviderError('The signing holds no payment', 'NORTHMILL_ORDER_REQUIRED', false)
  return [first, ...rest]
}

export function makeNorthmillProvider(): PaymentInitiationProvider {
  return {
    id: 'northmill', isAvailableFor: northmillPaymentsEnabled,
    async createPayment(ctx, instruction) {
      if (!instruction.orderId) throw new PaymentProviderError('Order id missing', 'NORTHMILL_ORDER_REQUIRED', false)
      const writer = createServiceClient(), b = await binding(ctx.companyId, instruction.orderId)
      const loaded = await writer.from('payment_orders').select('*').eq('company_id', ctx.companyId).eq('id', instruction.orderId).single()
      if (loaded.error || !loaded.data) throw new PaymentProviderError('Order unavailable', 'NORTHMILL_ORDER_REQUIRED', true)
      const order = loaded.data as PaymentOrderRow
      if (northmillOrderIntent(order, ctx.companyOrgNumber, instruction.attempt).digest !== b.input_digest || Number(order.amount) !== instruction.amount ||
          order.currency !== instruction.currency || order.requested_execution_date !== instruction.requestedExecutionDate) {
        throw new PaymentProviderError('Order changed after bank login', 'NORTHMILL_REVIEW_REQUIRED', false)
      }
      const result = await call(ctx, order.id, 'create', { digest: b.bound_digest }, true)
      return { ...nativeProviderState(result), providerPaymentId: order.id, product: result.flow === 'savings_withdrawal' ? 'northmill-savings-withdrawal' : 'northmill-native' }
    },
    async getPaymentState(ctx, id) { return nativeProviderState(await call(ctx, id, 'state')) },
    async createSigningBasket(_ctx, _ids, signingId) {
      // Northmill has no basket of its own: one BankID simply names every payment.
      if (!signingId) throw new PaymentProviderError('Signing id missing', 'NORTHMILL_ORDER_REQUIRED', false)
      return { providerBasketId: signingId }
    },
    async startSigning(ctx, target, method) {
      const ids = await targetIds(ctx, target), [id] = ids
      for (const other of ids.slice(1)) if (!reviewed(ctx, other, await binding(ctx.companyId, other))) {
        throw new PaymentProviderError('Review the Northmill session again', 'NORTHMILL_REVIEW_REQUIRED', false)
      }
      const result = await call(ctx, id, 'sign', { method, ...(ids.length > 1 ? { orderIds: ids } : {}) }, true)
      return { providerAuthorisationId: id, method: method === 'same_device' ? 'same_device' : 'qr', state: result.state === 'accepted' ? 'finalised' : 'pending', failureCode: null, step: 'sign',
        challenge: { approach: 'decoupled', autostartToken: result.challenge?.autostartToken ?? null,
          qrData: result.challenge?.qrData ?? null, qrImage: result.challenge?.qrImage ?? null, redirectUrl: null } }
    },
    async pollSigning(ctx, target) {
      const [id] = await targetIds(ctx, target), result = await call(ctx, id, 'poll')
      // Signed, but not every payment went through: each payment's own state tells which.
      if (target.kind === 'basket' && result.state === 'needs_review') return { state: 'finalised', failureCode: null, step: 'sign', challenge: null }
      if (!['signature_failed', 'accepted', 'processing', 'awaiting_signature'].includes(result.state)) throw new PaymentProviderError('Northmill status needs review', 'NORTHMILL_OUTCOME_UNKNOWN', true, null, true)
      return { state: result.state === 'signature_failed' ? 'failed' : ['accepted', 'processing'].includes(result.state) ? 'finalised' : 'pending',
        failureCode: result.state === 'signature_failed' ? 'NORTHMILL_SIGNATURE_FAILED' : null, step: 'sign',
        challenge: result.state === 'awaiting_signature' ? { approach: 'decoupled', autostartToken: result.challenge?.autostartToken ?? null,
          qrData: result.challenge?.qrData ?? null, qrImage: result.challenge?.qrImage ?? null, redirectUrl: null } : null }
    },
    async cancelPayment(ctx, id) {
      const result = await call(ctx, id, 'cancel')
      if (result.flow === 'savings_withdrawal' && result.state === 'accepted') return { outcome: 'too_late', providerStatus: result.state, unsigned: false }
      return { outcome: result.state === 'cancelled' ? 'cancelled' : 'not_cancelled', providerStatus: result.state }
    },
    async getBankCapabilities() { return { decoupled: true, redirect: false, basket: { supported: true, maxPayments: NORTHMILL_MAX_SIGNED_TOGETHER }, crossBorder: false } },
    async getCompanyVerification(ctx) {
      if (!ctx.northmillSessionId || !ctx.northmillOrderId) return { status: 'unknown', validUntil: null }
      const b = await binding(ctx.companyId, ctx.northmillOrderId)
      if (!reviewed(ctx, ctx.northmillOrderId, b)) return { status: 'unknown', validUntil: null }
      const response = await bankBrowserRequest(ctx.companyId, b.user_id, `/sessions/${b.session_id}`)
      const body = await response.json() as { paymentReady?: boolean; payment?: NativeResult; group?: NativeResult[] }
      const verified = body.group ?? (body.payment ? [body.payment] : [])
      const wanted = Object.keys(ctx.northmillDigests ?? { [ctx.northmillOrderId]: '' })
      return { status: response.ok && body.paymentReady && wanted.every(id => verified.some(row => row.orderId === id && row.digest === reviewedDigest(ctx, id))) ? 'valid' : 'unknown', validUntil: null }
    },
    async startCompanyVerification() { throw new PaymentProviderError('Use the bank login', 'NORTHMILL_LOGIN_REQUIRED', false) },
    async createFxQuote() { throw new PaymentProviderError('SEK only', 'NORTHMILL_SEK_ONLY', false) },
  }
}
export function registerNorthmillPaymentProvider() {
  if (bankBrowserConfigured() && isSelfHosted()) {
    registerPaymentInitiationProviderIfAbsent('northmill', makeNorthmillProvider)
  }
}
