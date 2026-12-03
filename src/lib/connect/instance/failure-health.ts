/**
 * The health a Connect-backed connection gets after a run that failed, for
 * the provider families that sync on a schedule (the POS family,
 * lib/pos-sales/sync.ts, and the spend family, lib/spend/sync.ts). Each
 * family keeps its own timings and codes in a policy; the decision is one.
 *
 *   - a code no retry can help (the family's action-required codes, or any
 *     refusal that is not retryable and not a rate limit) needs a person now,
 *     and the next run waits the action-required interval;
 *   - a rate limit waits what the service named in Retry-After, at least the
 *     backoff base;
 *   - anything else backs off exponentially, and after the family's number
 *     of failures in a row it needs a person too.
 */

export interface ConnectionFailurePolicy {
  /** The first backoff; doubled per failure in a row up to backoffMaxMs. */
  readonly backoffBaseMs: number
  readonly backoffMaxMs: number
  /** How long a connection that needs a person waits before the next run. */
  readonly actionRequiredRetryMs: number
  /** Failures in a row after which a transient problem needs a person. */
  readonly failuresUntilAction: number
  /** Codes after which calling again cannot help until a person acts. */
  readonly actionRequiredCodes: ReadonlySet<string>
  /** The provider's and Connect's rate-limit codes. */
  readonly rateLimitedCodes: ReadonlySet<string>
}

/** What a failed call carries that the decision reads. */
export interface ConnectionFailure {
  readonly code: string
  readonly retryable: boolean
  /** The service's Retry-After in whole seconds; null when it sent none. */
  readonly retryAfterSec: number | null
}

/** The connection columns a failed run writes. */
export type ConnectionFailureHealth = {
  health: 'degraded' | 'action_required'
  health_code: string
  last_error_code: string
  last_error_at: string
  failures_in_row: number
  next_run_at: string
}

export function connectionFailureHealth(
  failuresInRow: number,
  err: ConnectionFailure,
  now: Date,
  policy: ConnectionFailurePolicy,
): ConnectionFailureHealth {
  const failures = failuresInRow + 1
  let health: ConnectionFailureHealth['health'] = 'degraded'
  let retryInMs = Math.min(policy.backoffBaseMs * 2 ** (failures - 1), policy.backoffMaxMs)
  const rateLimited = policy.rateLimitedCodes.has(err.code)
  if (policy.actionRequiredCodes.has(err.code) || (!err.retryable && !rateLimited)) {
    health = 'action_required'
    retryInMs = policy.actionRequiredRetryMs
  } else if (rateLimited) {
    retryInMs = Math.max((err.retryAfterSec ?? 0) * 1000, policy.backoffBaseMs)
  } else if (failures >= policy.failuresUntilAction) {
    health = 'action_required'
  }
  return {
    health,
    health_code: err.code,
    last_error_code: err.code,
    last_error_at: now.toISOString(),
    failures_in_row: failures,
    next_run_at: new Date(now.getTime() + retryInMs).toISOString(),
  }
}
