import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { runWebshopOrderCron } from '@/lib/webshop-orders/order-cron'
import { isNyehandelConfigured } from '@/extensions/general/nyehandel/lib/credentials'
import { syncNyehandelOrders } from '@/extensions/general/nyehandel/lib/order-sync'
import type { NyehandelConnection } from '@/extensions/general/nyehandel/types'

export const maxDuration = 300

/**
 * GET /api/extensions/nyehandel/orders/cron
 * Nightly order sync for the connections that have it on: upserts each
 * store's orders and refunds into webshop_orders (the Orders page). The run
 * itself is runWebshopOrderCron, which answers 200 with nothing processed on
 * an installation without the extension's key.
 */
export const GET = withServiceCronContext('cron.nyehandel_order_sync', async (_request, ctx) => {
  return runWebshopOrderCron<NyehandelConnection>(ctx, {
    extensionId: 'nyehandel',
    label: 'Nyehandel',
    table: 'nyehandel_connections',
    capability: CAPABILITY.nyehandel_sync,
    isConfigured: isNyehandelConfigured,
    sync: syncNyehandelOrders,
  })
}, { requireExtension: 'nyehandel' })
