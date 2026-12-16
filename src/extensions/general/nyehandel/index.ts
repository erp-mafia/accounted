import type { Extension } from '@/lib/extensions/types'
import { nyehandelApiRoutes } from './api-routes'

/**
 * Nyehandel extension
 *
 * Connects a company's Nyehandel store through an API integration the store's
 * owner creates (client credentials, two read scopes) and imports its orders
 * and refunds every night as rows on the Orders page (webshop_orders).
 * Feed-only, same doctrine as WooCommerce and Shopify: nothing is booked.
 *
 * Required environment variables:
 * - NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY (at-rest key for client id/secret).
 *   Without it the extension is dormant: connect answers "not configured",
 *   Kopplingar shows no row and the cron processes nothing.
 */
export const nyehandelExtension: Extension = {
  id: 'nyehandel',
  name: 'Nyehandel',
  version: '1.0.0',
  sector: 'general',

  apiRoutes: nyehandelApiRoutes,
}

export default nyehandelExtension
