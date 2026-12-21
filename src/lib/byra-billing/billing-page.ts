import type Stripe from 'stripe'
import { createLogger } from '@/lib/logger'
import type { TeamSubscriptionRow } from '@/lib/stripe/team-subscription'
import { byraCompanyPriceId } from './config'
import type { ByraAccessOverview } from './load-access'
import { loadByraPrice, type ByraPrice } from './price'
import { byraPriceView, companyOwnPriceView, type ClientsAccessView } from './view'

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

/**
 * Who pays for each client's full access, as the page's client list opens
 * the choice: the states, and the two prices the choice sells. The byrå's
 * price is the one the page already read for its subscription; a company that
 * pays itself is sold today's byrå price, which a byrå on an older price of
 * its own does not pay (client-price.ts), so that one is read on its own
 * when it differs. Under an open-ended agreement nothing is sold and Stripe
 * is not asked.
 */
export async function clientsAccessView(
  stripe: Stripe,
  access: ByraAccessOverview,
  byra: { price: ByraPrice | null; priceId: string | undefined },
  canManage: boolean,
): Promise<ClientsAccessView> {
  const agreement = access.licence.kind === 'agreement'
  const ownPriceId = byraCompanyPriceId()
  const ownPrice = agreement || !ownPriceId ? null : ownPriceId === byra.priceId ? byra.price : await loadByraPrice(stripe, ownPriceId)
  return {
    licence: access.licence,
    companies: Object.fromEntries(access.companies),
    paidCount: access.paidCount,
    subscriptionLive: access.subscription?.row.status === 'active' || access.subscription?.row.status === 'trialing',
    price: byraPriceView(agreement ? null : byra.price, access.paidCount),
    companyPrice: companyOwnPriceView(ownPrice),
    canManage,
  }
}
