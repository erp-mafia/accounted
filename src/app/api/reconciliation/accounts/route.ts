import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { readReconciliationAccounts } from '@/lib/reconciliation/service'
import { listReconciliationDue } from '@/lib/worklist/categories'
import { ISO_DATE_RE } from '@/lib/invariants'

const DATE = ISO_DATE_RE

/**
 * Each listing reads every account's status, statement saldo and booked balance: per
 * signed-in user and company, ample for the pages' own refreshes, not for a loop.
 */
const RATE_LIMIT = { maxRequests: 60, windowMs: 60_000 }

/**
 * The balance including unbooked rows pages every open bank and skattekonto row (capped in
 * lib/reconciliation/unbooked-balance.ts). Konton asks for it on load and on a change; a person
 * needs a handful a minute. Past the limit the list comes without it: two balances, never an error.
 * A limiter that cannot answer (store error) fails closed for it: the list still comes, without
 * the balance, so a broken store never lets the scans through unlimited.
 */
const RATE_LIMIT_UNBOOKED = { maxRequests: 30, windowMs: 60 * 1000 }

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
 * then left out and named there too. ?include_unbooked=true
 * adds each account's balance including its not yet booked rows (Konton).
 */
export const GET = withRouteContext(
  'reconciliation.accounts.list',
  async (request, { supabase, companyId, user, log }) => {
    // An explicit denial answers 429; a limiter that cannot answer (store error) fails open, as
    // checkRateLimit does without Redis, rather than failing the whole list.
    try {
      const rl = await checkRateLimit({ prefix: 'reconciliation:accounts', identifier: `${companyId}:${user.id}`, ...RATE_LIMIT })
      if (!rl.ok) return rl.response!
    } catch (err) {
      log.warn('reconciliation accounts rate limit check failed; allowing the request', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
    const { searchParams } = new URL(request.url)
    const dateFrom = searchParams.get('date_from') || undefined
    const dateTo = searchParams.get('date_to') || undefined
    if ((dateFrom && !DATE.test(dateFrom)) || (dateTo && !DATE.test(dateTo))) {
      return NextResponse.json({ error: 'Ogiltigt datum' }, { status: 400 })
    }
    let includeUnbooked = searchParams.get('include_unbooked') === 'true'
    if (includeUnbooked) {
      try {
        includeUnbooked = (
          await checkRateLimit({ prefix: 'reconciliation:unbooked', identifier: `${companyId}:${user.id}`, ...RATE_LIMIT_UNBOOKED })
        ).ok
      } catch (err) {
        includeUnbooked = false
        log.warn('unbooked-balance rate limit check failed; listing without the balance including unbooked rows', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    let dueUnread = false
    const [list, due] = await Promise.all([
      readReconciliationAccounts(supabase, companyId, {
        windowFrom: dateFrom,
        windowTo: dateTo,
        withStatus: searchParams.get('with_status') !== 'false',
        includeManual: searchParams.get('include_manual') !== 'false',
        includeUnbooked,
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
