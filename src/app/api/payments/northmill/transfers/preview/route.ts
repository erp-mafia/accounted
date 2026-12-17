import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { bankBrowserOriginAllowed } from '@/lib/bank-browser/client'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { checkTransferRecipient } from '@/lib/payments/northmill/recipients'
import { northmillTransferRefusals } from '@/lib/payments/northmill/transfer-errors'
import { northmillTransferInput, planNorthmillTransfer } from '@/lib/payments/northmill/transfer-plan'


/** Review only: no bank request, journal mutation or payment instruction is created here. */
export const POST = withRouteContext('northmill.transfers.preview', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  const body = await validateBody(request, northmillTransferInput)
  if (!body.success) return body.response
  const result = await planNorthmillTransfer(ctx.supabase, ctx.companyId, body.data)
  if (!result.ok) {
    const [messageSv, messageEn] = northmillTransferRefusals[result.reason]
    return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId, messageSv, messageEn,
      status: result.reason === 'account_not_found' ? 404 : 400, details: { reason: result.reason } })
  }
  const recipient_check = result.plan.recipient ? await checkTransferRecipient(ctx.supabase, ctx.companyId, result.plan.recipient) : null
  return Response.json({ data: result.plan, ...(recipient_check ? { recipient_check } : {}) }, { headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })
