import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserConfigured, bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { companyOrganizationNumber } from '@/lib/bank-browser/routes'
import { tele2KnownNumbers } from '@/lib/supplier-portals/tele2'

/**
 * Tele2 invoices through the private browser worker: BankID login on Mitt Tele2, then the worker
 * fetches the invoice PDFs; invoices already filed in the Inkorg are skipped.
 */
export const GET = withRouteContext('tele2.available', async () =>
  Response.json({ enabled: bankBrowserConfigured() }, { headers: { 'Cache-Control': 'no-store' } }), { requireWrite: true })

export const POST = withRouteContext('tele2.start', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) {
    return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  }
  const organizationNumber = await companyOrganizationNumber(ctx)
  if (organizationNumber instanceof Response) return organizationNumber
  const knownNumbers = await tele2KnownNumbers(ctx.supabase, ctx.companyId)
  return bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', {
    organizationNumber, bank: 'tele2', ...(knownNumbers.length ? { knownNumbers } : {}),
  })
}, { requireWrite: true })
