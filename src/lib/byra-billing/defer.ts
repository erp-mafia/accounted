/**
 * When a first charge that waits for the end of a byrå's test falls. Stripe
 * refuses a trial_end less than 48 hours ahead, so an end sooner than that
 * waits until Stripe's earliest allowed moment instead of being dropped: a
 * company or byrå that starts paying in the test's last two days is never
 * charged for days the test still covers, and everything that states the
 * date (the mail, the Abonnemang page, Checkout) reads it from here.
 */

/** Stripe's 48 hour floor for a trial_end, plus an hour of margin for the clock and the request. */
export const STRIPE_MIN_DEFER_MS = 49 * 3600 * 1000

/** The first charge for a test ending at `endsAt`, as ISO; null when there is no end ahead to wait for. */
export function deferredFirstCharge(endsAt: string | null, now = Date.now()): string | null {
  if (!endsAt) return null
  const endMs = new Date(endsAt).getTime()
  if (!Number.isFinite(endMs) || endMs <= now) return null
  return new Date(Math.max(endMs, now + STRIPE_MIN_DEFER_MS)).toISOString()
}
