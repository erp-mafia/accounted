import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { createServiceClient } from '@/lib/supabase/server'
import { northmillPaymentsEnabled } from './flags'
import { applyNorthmillPaymentList, northmillPaymentList } from './sync'
import { importNorthmillStatements } from './sync-statements'
import { applyNorthmillDetails } from './sync-details'

const sameDevice = z.object({ type: z.literal('same_device') }).strict()

/**
 * One payment sync. The worker answers only to the company and user that opened the session.
 * GET follows the login, POST writes what the bank listed, DELETE ends the login.
 */
export const northmillSyncResource = withRouteContext<{ params: Promise<Record<string, string>> }>('northmill.payment.sync.session', async (request, ctx, params) => {
  const { id, resource } = await params.params as { id: string; resource?: string }
  if (!z.uuid().safeParse(id).success || resource && !['screen', 'action'].includes(resource)) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  if (!northmillPaymentsEnabled(ctx.companyId)) return Response.json({ error: 'NORTHMILL_UNAVAILABLE' }, { status: 403 })
  if (request.method !== 'GET' && !bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  if (resource === 'screen' && request.method !== 'GET' || resource === 'action' && request.method !== 'POST') return Response.json({ error: 'INVALID_ACTION' }, { status: 400 })
  const path = `/sessions/${id}`
  if (resource === 'action') {
    const body = sameDevice.safeParse(await request.json().catch(() => null))
    if (!body.success) return Response.json({ error: 'INVALID_ACTION' }, { status: 400 })
    return bankBrowserRequest(ctx.companyId, ctx.user.id, `${path}/action`, 'POST', body.data)
  }
  if (resource) return bankBrowserRequest(ctx.companyId, ctx.user.id, `${path}/${resource}`)
  if (request.method === 'DELETE') return bankBrowserRequest(ctx.companyId, ctx.user.id, path, 'DELETE')
  const response = await bankBrowserRequest(ctx.companyId, ctx.user.id, path)
  if (!response.ok) return response
  const report = await response.json() as { id: string; state: string; error?: string; payments?: unknown }
  if (request.method === 'GET') return Response.json({ id: report.id, state: report.state, error: report.error, ready: Boolean(report.payments) }, { headers: { 'Cache-Control': 'no-store' } })
  const list = northmillPaymentList.safeParse(report.payments)
  if (!list.success) return Response.json({ error: report.payments ? 'PAYMENT_LIST_UNREADABLE' : 'PAYMENT_NOT_READY' }, { status: 409 })
  const apply = () => applyNorthmillPaymentList(createServiceClient(), { companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log }, list.data)
  // Payments first: a bank row finds the payment it is of.
  let summary = await apply()
  const files = await bankBrowserRequest(ctx.companyId, ctx.user.id, `${path}/statements`)
  const statement = files.ok ? await importNorthmillStatements(ctx, await files.json()) : null
  // Payments that looked gone may just have been found among the rows.
  if (statement && summary.missing > 0) summary = { ...summary, missing: (await apply()).missing }
  // With the rows in: where each outgoing one went, and the bank's receipt for those still without underlag.
  const details = statement ? await bankBrowserRequest(ctx.companyId, ctx.user.id, `${path}/details`) : null
  if (details && !details.ok) ctx.log.warn('northmill details not ready', { status: details.status })
  const documents = details?.ok
    ? await applyNorthmillDetails({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log }, await details.json(), async (asked) => {
      const answer = await bankBrowserRequest(ctx.companyId, ctx.user.id, `${path}/receipts`, 'POST', { transactions: asked })
      if (answer.ok) return ((await answer.json()) as { receipts: { cashAccountId: string; transactionId: string; pdf: string }[] }).receipts
      ctx.log.warn('northmill receipts refused', { status: answer.status })
      return []
    })
    : null
  // Everything the login was for is read and written: end it now. Nothing on screen uses it any
  // more, and while it stayed open (up to ten minutes) every other bank fetch by the same person
  // was refused (one login per person), which looked like "Avanza kunde inte nås".
  await bankBrowserRequest(ctx.companyId, ctx.user.id, path, 'DELETE').catch(() => { /* Best-effort close; the worker's TTL ends an abandoned login. */ })
  ctx.log.info('northmill synced', { ...summary, ...(statement ? { imported: statement.imported, unreadAccounts: statement.failed.length } : {}), ...(documents ?? {}) })
  return Response.json({ data: { ...summary, ...(statement ? { statement } : {}), ...(documents ? { documents } : {}) } })
}, { requireWrite: true })
