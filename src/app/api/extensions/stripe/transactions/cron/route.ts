import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { getStripe } from '@/lib/stripe/client'
import { TIME_BUDGET_MS, runWebshopOrderCron } from '@/lib/webshop-orders/order-cron'
import { archiveStripePayoutReports } from '@/extensions/general/stripe/lib/payout-reports'
import { syncStripeBalanceTransactions } from '@/extensions/general/stripe/lib/transaction-sync'
import type { StripeConnection } from '@/extensions/general/stripe/types'

export const maxDuration = 300

const isConfigured = () => Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_CONNECT_CLIENT_ID)

/**
 * GET /api/extensions/stripe/transactions/cron
 * Nightly balance-transaction sync for connections that opted in
 * (transaction_sync_enabled): imports the connected Stripe balance into the
 * transactions inbox as a bank-style feed on the 1686 cash account. The run
 * is runWebshopOrderCron, ordered by last_balance_txn_synced_at, so a front
 * of non-entitled or quiet connections no longer starves the rest.
 *
 * Read-only against Stripe, and it never posts to the journal: rows land
 * unbooked; booking stays a human decision. Idempotent via the
 * (company_id, external_id) unique index, so overlapping windows and re-runs
 * are no-ops. A connection Stripe reports as revoked is marked revoked here.
 *
 * What the sync leaves of the run's time goes to the payout reports: the
 * underlag of each payout row that has none yet (stripe/lib/payout-reports).
 */
export const GET = withServiceCronContext('cron.stripe_transaction_sync', async (_request, ctx) => {
  const runDeadlineMs = Date.now() + TIME_BUDGET_MS
  const response = await runWebshopOrderCron<StripeConnection>(ctx, {
    extensionId: 'stripe',
    label: 'Stripe Connect',
    table: 'stripe_connections',
    cursorColumn: 'last_balance_txn_synced_at',
    capability: CAPABILITY.stripe_payments,
    isConfigured,
    // The runner counts inserted rows; a feed row is imported, never updated.
    // Its deadline is shared by every connection in the run: each takes its share.
    sync: async (supabase, connection, log, deadlineMs) => {
      const summary = await syncStripeBalanceTransactions(supabase, connection, log, deadlineMs, { fairShare: true })
      return { inserted: summary.imported, updated: 0, errors: summary.errors, deadlineReached: summary.deadlineReached, revoked: summary.revoked }
    },
  })
  if (isConfigured()) await archiveStripePayoutReports(ctx.supabase, getStripe(), runDeadlineMs, ctx.log)
  return response
}, { requireExtension: 'stripe' })
