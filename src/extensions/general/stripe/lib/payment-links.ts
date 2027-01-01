import type { SupabaseClient } from '@supabase/supabase-js'
import { getStripe } from '@/lib/stripe/client'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createLogger } from '@/lib/logger'
import type { ExtensionContext } from '@/lib/extensions/types'
import { invoiceAmountDue } from '@/lib/invoices/amount-due'
import { companyOreRoundingFor } from '@/lib/invoices/amount-to-pay-fields'
import { withPaymentOre } from '@/lib/invoices/paid-by-customer'
import type { Invoice, CreditNote } from '@/types'
import {
  connectedAccountOptions,
  isLiveMode,
  isStripeConnectConfigured,
} from './connect'
import type { StripeConnection } from '../types'

const log = createLogger('stripe/payment-links')

type ActiveConnection = Pick<StripeConnection, 'id' | 'stripe_account_id' | 'livemode'>

/**
 * The Stripe account an invoice's payment link is made on: the company's
 * first connected one, when it has several (the Stripe panel shows the
 * switch on that account's card).
 */
async function getActiveConnection(
  supabase: SupabaseClient,
  companyId: string,
): Promise<ActiveConnection | null> {
  const { data } = await supabase
    .from('stripe_connections')
    .select('id, stripe_account_id, livemode')
    .eq('company_id', companyId)
    .eq('status', 'active')
    .order('connected_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (!data?.stripe_account_id) return null
  return data as ActiveConnection
}

/**
 * Registry service (`services.createInvoicePaymentLink`): create a single-use
 * Stripe Payment Link for an invoice on the company's connected account.
 *
 * Returns null when this company/invoice is not eligible (no connection, no
 * capability, sandbox, live/test-mode drift, nothing to pay): the caller then
 * simply sends the invoice without a link. Throws on actual Stripe API
 * failures so the caller can surface a warning.
 *
 * The link amount is what the invoice asks for (invoiceAmountDue, the figure
 * its PDF and every payment QR print): "Att betala" after öresavrundning and
 * any ROT/RUT deduction, the remainder once partly paid, in the invoice
 * currency. It used to be `remaining_amount`, the exact ledger figure, so an
 * invoice asking 3 116 kr charged 3 116,25 kr by card (crm#1568). The
 * company's öresavrundning is read only for an invoice without its own
 * choice (a draft at send); a failed read throws, so no link is priced on a
 * guessed setting.
 *
 * Stripe idempotency keys are derived from the invoice id plus the payable
 * amount, currency and minor units: a retried send of the same amount reuses
 * the same Price and Payment Link instead of minting duplicates, while a
 * resend after the amount changed mints fresh objects instead of tripping
 * Stripe's idempotency conflict (reused key with different parameters is
 * rejected).
 */
export async function createInvoicePaymentLink(
  supabase: SupabaseClient,
  companyId: string,
  _userId: string,
  invoice: Invoice,
): Promise<{ url: string; externalId: string } | null> {
  if (!isStripeConnectConfigured()) return null
  // The sandbox never talks to external services.
  if (await isSandboxCompany(supabase, companyId)) return null
  if (!(await hasCapability(supabase, companyId, CAPABILITY.stripe_payments))) return null

  const connection = await getActiveConnection(supabase, companyId)
  if (!connection) return null

  // A connection made in one mode must not create links in the other: a
  // platform key swap (test <-> live) would otherwise silently mint links
  // against the wrong account universe.
  if (connection.livemode !== isLiveMode()) {
    log.warn('live/test mode drift between connection and platform key; skipping link', {
      companyId,
      connectionLivemode: connection.livemode,
    })
    return null
  }

  const payable = invoiceAmountDue(
    await withPaymentOre(supabase, companyId, invoice),
    await companyOreRoundingFor(supabase, companyId, [invoice]),
  )
  if (!(payable > 0)) return null

  const stripe = getStripe()
  const opts = connectedAccountOptions(connection.stripe_account_id!)
  const productName = invoice.invoice_number
    ? `Faktura ${invoice.invoice_number}`
    : 'Faktura'
  const currency = invoice.currency.toLowerCase()
  const unitAmount = Math.round(payable * 100)

  const price = await stripe.prices.create(
    {
      currency,
      unit_amount: unitAmount,
      product_data: { name: productName },
    },
    { ...opts, idempotencyKey: `acc_inv_price_${invoice.id}_${currency}_${unitAmount}` },
  )

  const link = await stripe.paymentLinks.create(
    {
      line_items: [{ price: price.id, quantity: 1 }],
      // One invoice, one payment: a completed session deactivates the link,
      // so a customer can never pay the same invoice twice through it.
      restrictions: { completed_sessions: { limit: 1 } },
      metadata: {
        invoice_id: invoice.id,
        company_id: companyId,
        invoice_number: invoice.invoice_number ?? '',
      },
    },
    { ...opts, idempotencyKey: `acc_inv_plink_${invoice.id}_${currency}_${unitAmount}` },
  )

  log.info('created payment link for invoice', {
    companyId,
    invoiceId: invoice.id,
    paymentLinkId: link.id,
  })

  return { url: link.url, externalId: link.id }
}

/**
 * Deactivate a payment link on the company's connected Stripe account that
 * holds it. The invoice names only the link, and a company may have several
 * accounts, of which the first may have changed since the link was made: each
 * active account is asked, in the order they were connected, until one has
 * it. Throws when the connections cannot be read, and when no account
 * deactivates the link (the first failure other than "no such link", else
 * that one).
 */
export async function deactivatePaymentLink(
  supabase: SupabaseClient,
  companyId: string,
  paymentLinkId: string,
): Promise<boolean> {
  if (!isStripeConnectConfigured()) return false
  const { data, error } = await supabase
    .from('stripe_connections')
    .select('id, stripe_account_id, livemode')
    .eq('company_id', companyId)
    .eq('status', 'active')
    .order('connected_at', { ascending: true })
  if (error) throw new Error(`stripe connections unreadable: ${error.message}`)
  const accounts = ((data ?? []) as ActiveConnection[])
    .map((connection) => connection.stripe_account_id)
    .filter((account): account is string => !!account)
  if (accounts.length === 0) return false
  let missing: unknown = null
  let failed: unknown = null
  for (const account of accounts) {
    try {
      await getStripe().paymentLinks.update(paymentLinkId, { active: false }, connectedAccountOptions(account))
      return true
    } catch (err) {
      // Another account's link: Stripe does not know it on this one. Any
      // other failure (an account whose access was revoked at Stripe, a
      // timeout) says nothing about the rest: they are still asked, and that
      // failure is the one thrown when none of them deactivates the link.
      if ((err as { code?: string }).code === 'resource_missing') missing = err
      else failed ??= err
    }
  }
  throw failed ?? missing
}

/**
 * invoice.paid handler: once an invoice is settled (through Stripe or any
 * other channel), its payment link must stop accepting money. Belt to the
 * single-use restriction's suspenders. Best-effort: a failure is logged,
 * never surfaced to the flow that emitted the event, and it is an error:
 * nothing retries it, and the link keeps taking money for a settled claim.
 */
export async function handleInvoicePaid(
  payload: { invoice: Invoice; companyId: string },
  ctx?: ExtensionContext,
): Promise<void> {
  const linkId = payload.invoice?.stripe_payment_link_id
  if (!linkId) return
  const supabase = ctx?.supabase ?? createServiceClientNoCookies()
  try {
    const deactivated = await deactivatePaymentLink(supabase, payload.companyId, linkId)
    log.info(deactivated ? 'deactivated payment link after invoice paid' : 'payment link left as it is: no active Stripe connection', {
      invoiceId: payload.invoice.id,
      paymentLinkId: linkId,
    })
  } catch (err) {
    log.error('failed to deactivate payment link after invoice paid', {
      companyId: payload.companyId,
      invoiceId: payload.invoice?.id,
      paymentLinkId: linkId,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * credit_note.created handler: crediting an invoice voids the claim, so the
 * ORIGINAL invoice's payment link must be deactivated (the credit note itself
 * never carries one; derived documents don't copy the column). A partial
 * credit too: the link's price was fixed when it was made and would charge
 * what the credit took away. Sending the invoice again makes a link for what
 * is left (invoiceAmountDue reads the open amount).
 */
export async function handleCreditNoteCreated(
  payload: { creditNote: CreditNote; companyId: string },
  ctx?: ExtensionContext,
): Promise<void> {
  const originalId = payload.creditNote?.credited_invoice_id
  if (!originalId) return
  const supabase = ctx?.supabase ?? createServiceClientNoCookies()
  try {
    const { data: original, error } = await supabase
      .from('invoices')
      .select('id, stripe_payment_link_id')
      .eq('id', originalId)
      .eq('company_id', payload.companyId)
      .maybeSingle()
    // A failed read must not read as "no link": the credited claim's link would keep taking money.
    if (error) throw new Error(`credited invoice read failed: ${error.message}`)
    const linkId = original?.stripe_payment_link_id
    if (!linkId) return
    const deactivated = await deactivatePaymentLink(supabase, payload.companyId, linkId)
    log.info(deactivated ? 'deactivated payment link after credit note' : 'payment link left as it is: no active Stripe connection', {
      invoiceId: originalId,
      paymentLinkId: linkId,
    })
  } catch (err) {
    log.error('failed to deactivate payment link after credit note', {
      companyId: payload.companyId,
      invoiceId: originalId,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
}
