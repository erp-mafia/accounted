import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { createLogger } from '@/lib/logger'

const log = createLogger('stripe/payer-email')

/**
 * The email on the Stripe customer a Checkout opens for.
 *
 * Checkout shows the email the customer holds and does not let the payer edit
 * it (Stripe: "prefilled and not editable"), and customer_update has no email
 * field. The customer portal can change it, but opens only for a company that
 * pays. So a customer left by an unfinished checkout, or by a subscription
 * that ended, would keep showing the address the account had then, with no
 * way for the payer to correct it. Both checkouts (a company's own and a
 * byrå's) therefore put the payer's address on the customer before they open.
 */

/**
 * The payer's address as the account holds it now. The signed-in user's email
 * comes from the access token and can lag an address change by the token's
 * lifetime; profiles.email follows the change at once (sync_profile_email).
 * A failed read falls back to the token's: it never blocks a payment.
 */
export async function readPayerEmail(
  db: Pick<SupabaseClient, 'from'>,
  payer: { id: string; email?: string | null },
): Promise<string | null> {
  const { data, error } = await db.from('profiles').select('email').eq('id', payer.id).maybeSingle()
  if (error) log.warn('payer profile read failed, using the address in the session', { userId: payer.id, error: error.message })
  return (data as { email: string | null } | null)?.email?.trim() || payer.email?.trim() || null
}

/**
 * Writes the payer's address onto a customer Checkout is about to reuse. Best
 * effort: on a Stripe error Checkout opens with the address it already held.
 */
export async function putPayerEmail(stripe: Stripe, customerId: string, email: string | null): Promise<void> {
  if (!email) return
  try {
    await stripe.customers.update(customerId, { email })
  } catch (err) {
    log.warn('the payer email was not written onto the Stripe customer', {
      customerId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
