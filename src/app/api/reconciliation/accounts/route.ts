import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readReconciliationAccounts } from '@/lib/reconciliation/service'
import { listReconciliationDue } from '@/lib/worklist/categories'
import { ISO_DATE_RE } from '@/lib/invariants'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'

const DATE = ISO_DATE_RE

/**
 * Each listing reads every account's status, statement saldo and booked balance: per
 * signed-in user and company, ample for the pages' own refreshes, not for a loop.
 */
const RATE_LIMIT = { maxRequests: 60, windowMs: 60_000 }

/**
 * GET /api/reconciliation/accounts
 *
 * The side list of the Avstämning page: every account with an outside truth
 * and its status. Same service function the v1 API and the MCP resource use.
 * ?date_from / ?date_to scope the bank bridge; ?with_status=false skips the
 * per-account status reads when only the list is needed. ?with_due=true adds
 * `due`: the accounts Hem's "Konton att stämma av" counts and the date they
 * should be signed off through, for the list that row opens. `failed_reads`
 * names what could not be read, so what the answer does not hold; `due` is
 * then left out and named there too.
 */
export const GET = withRouteContext(
  'reconciliation.accounts.list',
  async (request, { supabase, companyId, user, log }) => {
    const rl = await checkRateLimit({ prefix: 'reconciliation:accounts', identifier: `${companyId}:${user.id}`, ...RATE_LIMIT })
    if (!rl.ok) return rl.response!
    const { searchParams } = new URL(request.url)
    const dateFrom = searchParams.get('date_from') || undefined
    const dateTo = searchParams.get('date_to') || undefined
    if ((dateFrom && !DATE.test(dateFrom)) || (dateTo && !DATE.test(dateTo))) {
      return NextResponse.json({ error: 'Ogiltigt datum' }, { status: 400 })
    }
    let dueUnread = false
    const [list, due] = await Promise.all([
      readReconciliationAccounts(supabase, companyId, {
        windowFrom: dateFrom,
        windowTo: dateTo,
        withStatus: searchParams.get('with_status') !== 'false',
        includeManual: searchParams.get('include_manual') !== 'false',
      }),
      searchParams.get('with_due') === 'true'
        ? listReconciliationDue(supabase, companyId).catch((err) => {
            log.warn('due accounts read failed', { error: err instanceof Error ? err.message : String(err) })
            dueUnread = true
            return null
          })
        : null,
    ])
    if (dueUnread) return NextResponse.json({ data: { ...list, failed_reads: [...list.failed_reads, 'due'] } })
    return NextResponse.json({ data: due ? { ...list, due } : list })
  },
)
