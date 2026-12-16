import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { listReconciliationAccounts } from '@/lib/reconciliation/service'
import { ISO_DATE_RE } from '@/lib/invariants'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'

const DATE = ISO_DATE_RE

/**
 * Each listing reads every account's status, statement saldo and (archived) row count: per
 * signed-in user and company, ample for the pages' own refreshes, not for a loop.
 */
const RATE_LIMIT = { maxRequests: 60, windowMs: 60_000 }

/**
 * GET /api/reconciliation/accounts
 *
 * The side list of the Avstämning page: every account with an outside truth
 * and its status. Same service function the v1 API and the MCP resource use.
 * ?date_from / ?date_to scope the bank bridge; ?with_status=false skips the
 * per-account status reads when only the list is needed; ?include_unbooked=true
 * adds each account's balance including its not yet booked rows (Konton).
 */
export const GET = withRouteContext(
  'reconciliation.accounts.list',
  async (request, { supabase, companyId, user }) => {
    const rl = await checkRateLimit({ prefix: 'reconciliation:accounts', identifier: `${companyId}:${user.id}`, ...RATE_LIMIT })
    if (!rl.ok) return rl.response!
    const { searchParams } = new URL(request.url)
    const dateFrom = searchParams.get('date_from') || undefined
    const dateTo = searchParams.get('date_to') || undefined
    if ((dateFrom && !DATE.test(dateFrom)) || (dateTo && !DATE.test(dateTo))) {
      return NextResponse.json({ error: 'Ogiltigt datum' }, { status: 400 })
    }
    const accounts = await listReconciliationAccounts(supabase, companyId, {
      windowFrom: dateFrom,
      windowTo: dateTo,
      withStatus: searchParams.get('with_status') !== 'false',
      includeManual: searchParams.get('include_manual') !== 'false',
      includeArchived: searchParams.get('include_archived') === 'true',
      includeUnbooked: searchParams.get('include_unbooked') === 'true',
    })
    return NextResponse.json({ data: { accounts } })
  },
)
