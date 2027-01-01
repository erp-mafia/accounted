import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserConfigured, bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { companyOrganizationNumber } from '@/lib/bank-browser/routes'
import { chooseFetchAccount, listFetchAccounts } from '@/lib/bank-browser/fetch-accounts'
import { readFetchStartBody } from '@/lib/bank-browser/start-body'

export const GET = withRouteContext('northmill-inspection.available', async (_request, ctx) => {
  if (!bankBrowserConfigured()) return Response.json({ enabled: false, accounts: [] })
  const listed = await listFetchAccounts(ctx, 'northmill')
  if ('error' in listed) return Response.json({ error: listed.error }, { status: 500 })
  return Response.json({ enabled: true, accounts: listed.accounts.filter(account => !account.savings && account.number)
    .map(({ id, name }) => ({ id, name })) }, { headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })

export const POST = withRouteContext('northmill-inspection.start', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  const body = await readFetchStartBody(request)
  if (!body || body.discover) return Response.json({ error: 'INVALID_BODY' }, { status: 400 })
  const organizationNumber = await companyOrganizationNumber(ctx)
  if (organizationNumber instanceof Response) return organizationNumber
  const choice = await chooseFetchAccount(ctx, 'northmill', body.cashAccountId)
  if ('error' in choice || !choice.account?.number || choice.account.savings) {
    return Response.json({ error: 'error' in choice ? choice.error : 'NORTHMILL_ACCOUNT_REQUIRED' }, { status: 400 })
  }
  return bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', {
    organizationNumber, bank: 'northmill-payment-inspection', accountNumber: choice.account.number,
  })
}, { requireWrite: true })
