import { withRouteContext } from '@/lib/api/with-route-context'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { payoutPots } from '@/lib/payments/northmill/payout-pots'

/** What is booked, and left to pay out, as expenses, dividends and unpaid salary. */
export const GET = withRouteContext('northmill.payout_pots.list', async (_request, ctx) =>
  Response.json({ data: await payoutPots(ctx.supabase, ctx.companyId, todayIsoStockholm()) }, { headers: { 'Cache-Control': 'no-store' } }),
{ requireWrite: true })
