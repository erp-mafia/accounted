import { NextResponse } from 'next/server'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { isSkatteverketEnabled } from '@/lib/skatteverket/enabled'
import { incomeTaxApiBaseUrl } from '@/lib/skatteverket/income-tax-api'
import { checkUploadedIncomeTaxReturns } from '@/extensions/general/skatteverket/lib/income-tax-status-check'

// Room for a company started at the end of TIME_BUDGET_MS (below).
export const maxDuration = 180

/**
 * Companies are started for this long. The slowest is a token refresh (10 s
 * before it is given up), the Skatteverket read (35 s: its 30 s maximum
 * response time and the way back, Tjänstebeskrivning Inkomstdeklaration 2-4
 * v1.04 avsnitt 3.3), the writes and a mail per filed year: about a minute,
 * so one started at 60 s still ends inside the 180 s. Companies not reached
 * are met by a later run, which starts somewhere else in the list.
 */
const TIME_BUDGET_MS = 60_000

/**
 * GET /api/extensions/skatteverket/income-tax/status/cron: every two hours.
 *
 * Asks Skatteverket about each räkenskapsår with an INK2 or INK3 underlag in
 * the company's eget utrymme that it does not yet list as filed, keeps the
 * answer, ticks off the year's deadline and mails the confirmation once it
 * is "Deklaration inlämnad" (lib/income-tax-status-check.ts). Quiet where
 * there is nothing to ask: without the extension (the wrapper's skip), with
 * the integration off, or while the Inkomstdeklaration 2-4 API's base URL is
 * unset.
 */
export const GET = withServiceCronContext(
  'cron.skatteverket_income_tax_status',
  async (_request, ctx) => {
    if (!isSkatteverketEnabled() || incomeTaxApiBaseUrl() === null) {
      return NextResponse.json({ skipped: true, reason: 'income_tax_api_off', processed: 0 })
    }
    const results = await checkUploadedIncomeTaxReturns(ctx.supabase, { budgetMs: TIME_BUDGET_MS })
    const count = (outcome: (typeof results)[number]['outcome']) => results.filter((r) => r.outcome === outcome).length
    return NextResponse.json({
      processed: results.length,
      filed: count('filed'),
      waiting: count('waiting'),
      noConnection: count('no_connection'),
      errors: count('error'),
    })
  },
  { requireExtension: 'skatteverket' },
)
