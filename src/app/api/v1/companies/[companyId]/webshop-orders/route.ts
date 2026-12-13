/**
 * /api/v1/companies/{companyId}/webshop-orders
 *
 *   GET  the order and refund rows (operation webshop-orders.list)
 *   PUT  send a store's orders and refunds (operation webshop-orders.import)
 *
 * Contract, docs and rules live in src/lib/operations/webshop-orders.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { webshopOrdersImport, webshopOrdersList } from '@/lib/operations/webshop-orders'

/** A full request is 500 rows, written a few at a time, each changed row with its own update. */
export const maxDuration = 300

export const GET = v1OperationHandler(webshopOrdersList)
export const PUT = v1OperationHandler(webshopOrdersImport)
