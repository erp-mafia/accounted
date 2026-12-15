import { NextResponse } from 'next/server'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { isSkatteverketEnabled } from '@/lib/skatteverket/enabled'
import { incomeTaxApiBaseUrl } from '@/lib/skatteverket/income-tax-api'
import { checkUploadedIncomeTaxReturns } from '@/extensions/general/skatteverket/lib/income-tax-status-check'

export const maxDuration = 60

/**
 * Started companies get this long; the slowest is a token refresh, the
 * Skatteverket read (up to 35 s, Tjänstebeskrivning Inkomstdeklaration 2-4
 * v1.04 avsnitt 3.3), once more after a 429 and its wait (3 s), and the
 * writes, which still end inside the 60 s.
 */
const TIME_BUDGET_MS = 12_000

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
