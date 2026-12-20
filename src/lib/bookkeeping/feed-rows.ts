/**
 * transactions.import_source of the cursor-based feed connectors whose rows
 * land in the bank inbox and are booked through categorize and bulk book:
 * Stripe (the extension's STRIPE_IMPORT_SOURCE; a test there keeps the two
 * equal), and a payment feed (PAYMENT_FEED_IMPORT_SOURCE in
 * lib/webshop-orders/payment-feeds/mapping.ts; a test there keeps the two
 * equal). A payment feed is the same kind of feed: a provider's balance, read
 * from a first day a person chooses, onto a cash account that holds that
 * balance and no other feed, so a day the books already hold on that account
 * is a day its rows would be booked twice. Shopify, WooCommerce and Zettle
 * orders are booked from the Orders page, not through these doors. A bank
 * row from a bank connection, a bank file or a manual entry is never a feed
 * row: its account (1930) carries every kind of payment, so a hand-entered
 * voucher on it says nothing about which days are booked.
 */
export const FEED_CONNECTOR_IMPORT_SOURCES: readonly string[] = ['stripe', 'payment_feed']

export function isFeedConnectorRow(row: { import_source?: string | null }): boolean {
  return row.import_source != null && FEED_CONNECTOR_IMPORT_SOURCES.includes(row.import_source)
}

/**
 * The same test as a filter on a query of transactions (or a view of them):
 * every row but a feed row, a row without an import_source included.
 */
export function withoutFeedConnectorRows<Query>(query: Query): Query {
  return (query as unknown as { or(filters: string): Query }).or(
    `import_source.is.null,import_source.not.in.(${FEED_CONNECTOR_IMPORT_SOURCES.join(',')})`,
  )
}

/**
 * The provider's own name for a feed source, where the source names one
 * provider: the name a list gives the rows it gathers from that feed.
 */
export function feedProviderName(importSource: string): string | null {
  return importSource === 'stripe' ? 'Stripe' : null
}

/**
 * The one row a list gathers a feed row into: its cash account's, or, for a
 * row on no cash account, its feed's. The decision inbox lists a feed's rows
 * as one row per key (lib/worklist/next-step-list.ts foldRows), and Hem
 * counts them the same way there (lib/worklist/categories.ts
 * countFeedRowsFoldedAway).
 */
export function feedFoldKey(cashAccountId: string | null, importSource: string): string {
  return cashAccountId ?? importSource
}
