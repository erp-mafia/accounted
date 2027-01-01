import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { companyOrgNumber } from '@/lib/company/org-number'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { northmillPaymentsEnabled } from '@/lib/payments/northmill/flags'
import { bankMadePayment, northmillSyncRequest } from '@/lib/payments/northmill/sync'
import { logPaymentOrderEvents } from '@/lib/payments/orders/types'
import { createServiceClient } from '@/lib/supabase/server'

const syncInput = z.object({ cancel_order_id: z.uuid().optional(), cash_account_id: z.uuid().optional() }).strict()

/**
 * POST /api/payments/northmill/sync: open (or continue in) the user's bank login to read the payment list and the accounts' rows.
 * cash_account_id: the account the sync was asked from, refused when its rows are not among those read.
 * cancel_order_id: a payment made at the bank, deleted there in the same login.
 */
export const POST = withRouteContext('northmill.payment.sync', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  if (!northmillPaymentsEnabled(ctx.companyId) || await isSandboxCompany(ctx.supabase, ctx.companyId)) return Response.json({ error: 'NORTHMILL_UNAVAILABLE' }, { status: 403 })
  const org = await companyOrgNumber(ctx.supabase, ctx.companyId)
  if (!org) return Response.json({ error: 'ORG_NUMBER_REQUIRED' }, { status: 400 })
  const text = await request.text()
  let json: unknown
  try { json = text ? JSON.parse(text) : {} } catch { /* Malformed client JSON is refused below. */ }
  const input = syncInput.safeParse(json)
  if (!input.success) return Response.json({ error: 'INVALID_PAYMENT_SYNC' }, { status: 400 })
  const orderId = input.data.cancel_order_id
  const cancel = orderId ? await bankMadePayment(ctx.supabase, ctx.companyId, orderId) : null
  if (orderId && !cancel) return Response.json({ error: 'PAYMENT_CANCEL_NOT_AVAILABLE' }, { status: 409 })
  const body = await northmillSyncRequest(ctx.supabase, ctx.companyId, org, cancel)
  if (!body) return Response.json({ error: 'ACCOUNT_MISMATCH' }, { status: 409 })
  const account = input.data.cash_account_id
  if (account && !body.sync.statements?.some(row => row.cashAccountId === account)) return Response.json({ error: 'ACCOUNT_MISMATCH' }, { status: 409 })
  if (cancel) {
    await logPaymentOrderEvents(createServiceClient(), [{ company_id: ctx.companyId, payment_order_id: cancel.id, event_type: 'cancel_requested', from_status: cancel.status,
      actor_user_id: ctx.user.id, detail: { source: 'northmill_sync', provider_payment_id: cancel.provider_payment_id } }], ctx.log)
  }
  return bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', { organizationNumber: org, bank: 'northmill-payment', ...body })
}, { requireWrite: true })
