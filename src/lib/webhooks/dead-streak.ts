/**
 * When the dispatcher switches a webhook off because every delivery to it
 * keeps dying (lib/webhooks/dispatcher.ts, disableDeadStreaks), and the
 * disabled_reason it writes. One definition for the dispatcher and the API
 * docs that describe it.
 *
 * Seven days is about two full retry schedules (RETRY_BACKOFF_SECONDS spans
 * about 87 hours): an endpoint that is down over a weekend or for one bad
 * deploy keeps its subscription, while one that has refused every delivery
 * for a week (revoked credentials, a tunnel that no longer exists) stops being
 * sent events nobody receives.
 */
export const DEAD_DELIVERY_DISABLE_AFTER_DAYS = 7

/** disabled_reason of a webhook switched off for a streak of dead deliveries. */
export const DEAD_DELIVERIES_DISABLED_REASON = `deliveries_dead_${DEAD_DELIVERY_DISABLE_AFTER_DAYS}_days`
