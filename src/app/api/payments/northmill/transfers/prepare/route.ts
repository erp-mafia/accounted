import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { bankBrowserOriginAllowed } from '@/lib/bank-browser/client'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { northmillTransferRefusals } from '@/lib/payments/northmill/transfer-errors'
import { prepareNorthmillTransfer, prepareNorthmillTransferInput } from '@/lib/payments/northmill/prepare-transfer'

export const POST = withRouteContext('northmill.transfers.prepare', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  const body = await validateBody(request, prepareNorthmillTransferInput)
  if (!body.success) return body.response
  const result = await prepareNorthmillTransfer({ ...ctx, userId: ctx.user.id }, body.data)
  if (!result.ok) {
    const messages = {
      ...northmillTransferRefusals,
      sandbox: ['Betalningar är inte tillgängliga i ett demoföretag.', 'Payments are unavailable in a demo company.'],
      idempotency_mismatch: ['Förfrågan har redan använts för andra uppgifter. Granska överföringen igen.', 'This request was already used for different details. Review the transfer again.'],
      already_in_payment: ['En likadan överföring finns redan under Betalningar. Kontrollera den innan du försöker igen.', 'An identical transfer already exists under Payments. Check it before trying again.'],
    }
    const [messageSv, messageEn] = messages[result.reason]
    return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId, messageSv, messageEn,
      status: result.reason === 'account_not_found' ? 404 : ['mapping_changed', 'idempotency_mismatch', 'already_in_payment'].includes(result.reason) ? 409 : 400,
      details: { reason: result.reason, ...(result.orderId ? { payment_order_id: result.orderId } : {}) } })
  }
  return Response.json({ data: result.order }, { status: result.order.replayed ? 200 : 201, headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })
