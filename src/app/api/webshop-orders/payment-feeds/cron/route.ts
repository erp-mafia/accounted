import { NextResponse } from 'next/server'
import { withCronContext } from '@/lib/api/with-cron-context'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { isPaymentFeedsConnectConfigured } from '@/lib/webshop-orders/payment-feeds/connect-client'
import { paymentFeedsConnectDeps, retryOwedPaymentFeedDisconnects } from '@/lib/webshop-orders/payment-feeds/service'
import { syncPaymentFeedConnection, type PaymentFeedSyncResult } from '@/lib/webshop-orders/payment-feeds/sync'

export const maxDuration = 300

/**
 * No read is started later than this into the run. One read can wait 65 s
 * at Connect (lib/webshop-orders/payment-feeds/connect-client.ts), so the
 * last one started still ends well inside maxDuration.
 */
const TIME_BUDGET_MS = 200_000
/** The share of the run the owed ends at Connect may take before the reads start. */
const OWED_END_BUDGET_MS = 30_000
const BATCH = 200

/**
 * GET /api/webshop-orders/payment-feeds/cron, every ten minutes.
 *
 * Reads every active payment feed connection whose next run is due (six
 * hours after a run that read through today, the next tick while days are
 * left to read, a backoff after failures;
 * lib/webshop-orders/payment-feeds/sync.ts). Each connection is leased for
 * the run, so this and a person's "Hämta nu" never read the same connection
 * at once. Before the reads it ends, at Connect, the connections a person
 * disconnected while Connect could not be reached. Nothing is booked.
 *
 * Without a connector key the capability does not exist on this
 * installation, and the run ends at once.
 */
export const GET = withCronContext('cron.payment_feeds', async (_request, ctx) => {
  if (!isPaymentFeedsConnectConfigured(paymentFeedsConnectDeps())) {
    return NextResponse.json({ success: true, skipped: true, reason: 'no connector key' })
  }
  const supabase = createServiceClientNoCookies()
  const deadlineMs = ctx.startedAt + TIME_BUDGET_MS

  let owedEnds = { ended: 0, failed: 0 }
  try {
    owedEnds = await retryOwedPaymentFeedDisconnects(ctx.log, { deadlineMs: ctx.startedAt + OWED_END_BUDGET_MS })
  } catch (err) {
    ctx.log.error('payment feed owed ends failed', err as Error)
  }

  const { data, error } = await supabase
    .from('payment_feed_connections')
    .select('id')
    .eq('status', 'active')
    .lte('next_run_at', new Date().toISOString())
    .order('next_run_at', { ascending: true })
    .limit(BATCH)
  if (error) throw new Error(`payment feed cron candidates failed: ${error.message}`)
  const ids = ((data ?? []) as Array<{ id: string }>).map((r) => r.id)

  const results: PaymentFeedSyncResult[] = []
  let deferred = 0
  const summary = await ctx.forEach('payment_feed_connection', ids, async (connectionId, itemCtx) => {
    if (Date.now() >= deadlineMs) {
      deferred += 1
      return
    }
    results.push(await syncPaymentFeedConnection(supabase, connectionId, { log: itemCtx.log, deadlineMs, connect: paymentFeedsConnectDeps() }))
  })

  const imported = results.reduce((sum, r) => sum + r.transactions.imported, 0)
  const payouts = results.reduce((sum, r) => sum + r.payouts.stored, 0)
  const failed = results.filter((r) => r.status === 'failed').length
  // Connections the budget stopped between two reads; they run again next tick.
  const stoppedEarly = results.filter((r) => r.stoppedEarly).length
  // What the runs left for a person; each run's own closing line names the reasons and codes.
  const payoutsSkipped = results.reduce((sum, r) => sum + Object.values(r.payouts.skipped).reduce((n, count) => n + (count ?? 0), 0), 0)
  const reportsRefused = results.reduce((sum, r) => sum + r.payouts.reports.refused.length, 0)
  const needingALook = results.filter((r) => r.attention !== undefined).length
  const totals = { connections: ids.length, imported, payouts, failed, deferred, stoppedEarly, payoutsSkipped, reportsRefused, needingALook, owedEnds }
  if (payoutsSkipped > 0 || reportsRefused > 0 || needingALook > 0) ctx.log.warn('payment feeds summary, with something left for a person', totals)
  else ctx.log.info('payment feeds summary', totals)
  return NextResponse.json({
    success: true,
    connections: ids.length,
    imported,
    payouts,
    failed,
    deferred,
    stoppedEarly,
    payoutsSkipped,
    reportsRefused,
    needingALook,
    owedEnds,
    errors: summary.failed,
  })
})
