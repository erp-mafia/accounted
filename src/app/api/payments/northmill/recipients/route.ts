import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { bankBrowserOriginAllowed } from '@/lib/bank-browser/client'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { resolveDomesticBankAccount } from '@/lib/payments/bank-account'
import { listTransferRecipients, transferRecipientInput } from '@/lib/payments/northmill/recipients'
import { northmillTransferRefusals } from '@/lib/payments/northmill/transfer-errors'

export const GET = withRouteContext('northmill.recipients.list', async (_request, ctx) =>
  Response.json({ data: await listTransferRecipients(ctx.supabase, ctx.companyId) }, { headers: { 'Cache-Control': 'no-store' } }),
{ requireWrite: true })

/** Save a recipient. The same account again only renames it. */
export const POST = withRouteContext('northmill.recipients.save', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  const body = await validateBody(request, transferRecipientInput)
  if (!body.success) return body.response
  const routing = resolveDomesticBankAccount(body.data.clearing, body.data.account)
  if (!routing.ok) {
    const [messageSv, messageEn] = northmillTransferRefusals.recipient_invalid
    return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId, messageSv, messageEn, status: 400 })
  }
  const account = { clearing_number: routing.clearing, account_number: routing.account }
  const renamed = await ctx.supabase.from('transfer_recipients').update({ name: body.data.name })
    .eq('company_id', ctx.companyId).match(account).select('id')
  if (renamed.error) throw renamed.error
  if (renamed.data?.length) return Response.json({ data: { id: renamed.data[0]!.id } })
  const added = await ctx.supabase.from('transfer_recipients')
    .insert({ company_id: ctx.companyId, name: body.data.name, ...account, created_by: ctx.user.id }).select('id').single()
  if (added.error) throw added.error
  return Response.json({ data: { id: added.data.id } }, { status: 201 })
}, { requireWrite: true })
