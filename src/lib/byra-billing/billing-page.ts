import type Stripe from 'stripe'
import { createLogger } from '@/lib/logger'
import type { TeamSubscriptionRow } from '@/lib/stripe/team-subscription'

const log = createLogger('byra-billing/billing-page')

/**
 * What the byrå's Betalning page shows from Stripe itself: the card the
 * subscription is charged on and the byrå's receipts. Read live on each
 * visit; a Stripe failure leaves both out and says so, never a guess.
 */

export interface ByraCard {
  brand: string
  last4: string
  expMonth: number
  expYear: number
}

export interface ByraReceipt {
  id: string
  /** When the invoice was made, ISO. */
  createdAt: string
  number: string | null
  /** What was charged, moms included, in öre. */
  totalOre: number
  status: 'paid' | 'open' | 'void' | 'uncollectible'
  pdfUrl: string | null
}

export interface ByraStripeView {
  card: ByraCard | null
  receipts: ByraReceipt[]
  /** Stripe could not be asked: the page says the card and receipts could not be read. */
  failed: boolean
}

function cardOf(method: Stripe.PaymentMethod | string | null | undefined): ByraCard | null {
  if (!method || typeof method === 'string' || !method.card) return null
  return { brand: method.card.brand, last4: method.card.last4, expMonth: method.card.exp_month, expYear: method.card.exp_year }
}

export async function loadByraStripeView(stripe: Stripe, row: TeamSubscriptionRow | null): Promise<ByraStripeView> {
  if (!row?.stripe_customer_id) return { card: null, receipts: [], failed: false }
  try {
    const [customer, subscription, invoices] = await Promise.all([
      stripe.customers.retrieve(row.stripe_customer_id, { expand: ['invoice_settings.default_payment_method'] }),
      row.stripe_subscription_id
        ? stripe.subscriptions.retrieve(row.stripe_subscription_id, { expand: ['default_payment_method'] })
        : Promise.resolve(null),
      stripe.invoices.list({ customer: row.stripe_customer_id, limit: 12 }),
    ])
    // The card the subscription is charged on: its own when it has one,
    // otherwise the customer's default (team-subscription.ts moveCardToCustomer).
    const ownCard = subscription ? cardOf(subscription.default_payment_method as Stripe.PaymentMethod | string | null) : null
    const customerCard =
      'deleted' in customer && customer.deleted
        ? null
        : cardOf((customer as Stripe.Customer).invoice_settings?.default_payment_method as Stripe.PaymentMethod | string | null)
    const receipts: ByraReceipt[] = []
    for (const invoice of invoices.data) {
      if (invoice.status !== 'paid' && invoice.status !== 'open' && invoice.status !== 'void' && invoice.status !== 'uncollectible') continue
      if (!invoice.id) continue
      receipts.push({
        id: invoice.id,
        createdAt: new Date(invoice.created * 1000).toISOString(),
        number: invoice.number ?? null,
        totalOre: invoice.total,
        status: invoice.status,
        pdfUrl: invoice.invoice_pdf ?? null,
      })
    }
    return { card: ownCard ?? customerCard, receipts, failed: false }
  } catch (err) {
    log.warn('byrå billing read from Stripe failed', {
      customer: row.stripe_customer_id,
      error: err instanceof Error ? err.message : String(err),
    })
    return { card: null, receipts: [], failed: true }
  }
}
