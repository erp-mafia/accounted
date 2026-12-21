/**
 * A payment provider's name as the app shows it, where the name Connect
 * gives it is also a bank's. Svea is both Svea Bank, which is connected as a
 * bank, and the checkout whose payouts this feed reads, so the feed is named
 * for its product: Svea Checkout. Every other provider keeps Connect's name.
 * Display only: a provider is matched and stored by Connect's own name.
 */
const PRODUCT_NAMES: Readonly<Record<string, string>> = {
  svea: 'Svea Checkout',
}

export function paymentFeedLabel(name: string): string {
  return PRODUCT_NAMES[name.trim().toLowerCase()] ?? name
}
