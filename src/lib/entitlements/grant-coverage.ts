/**
 * What one capability grant says about how the company is covered: the rule
 * the billing page's coverage (getCompanyEntitlements) and the usage payer
 * (lib/usage/paying.ts) both read, so the page that says "covered" and the
 * stop that says "start a subscription" can never disagree again.
 *
 *   trial         the seeded trial: covers nothing
 *   seat          a multi_user grant: a seat, never the paid product
 *   subscription  a Stripe grant: the company's own subscription
 *   team          a team-scoped grant: a byrå's agreement (lib/entitlements/team-agreement.ts),
 *                 or a byrå grant: the byrå pays for this company on its own
 *                 subscription (lib/stripe/team-subscription.ts)
 *   agreement     any other company-scoped grant given by hand (manual, comp,
 *                 connector): an agreement without a Stripe customer behind it
 *
 * Pure: the callers read the rows.
 */

import { CAPABILITY } from './keys'

export type GrantCoverage = 'trial' | 'seat' | 'subscription' | 'team' | 'agreement'

export interface CoverageGrantRow {
  capability_key: string
  source: string | null
  team_id?: string | null
  expires_at: string | null
}

export function grantCoverage(row: Pick<CoverageGrantRow, 'capability_key' | 'source' | 'team_id'>): GrantCoverage {
  if (row.source === 'trial') return 'trial'
  if (row.capability_key === CAPABILITY.multi_user) return 'seat'
  if (row.source === 'stripe') return 'subscription'
  if (row.team_id || row.source === 'byra') return 'team'
  return 'agreement'
}

/** Whether the grant still holds at `now` (ms): open-ended, or ending later. */
export function isLiveGrant(row: Pick<CoverageGrantRow, 'expires_at'>, now: number): boolean {
  return row.expires_at === null || new Date(row.expires_at).getTime() > now
}

/** Whether any of the rows covers the company by an agreement given by hand, at `now`. */
export function coveredByAgreement(rows: readonly CoverageGrantRow[], now: number): boolean {
  return rows.some((row) => isLiveGrant(row, now) && grantCoverage(row) === 'agreement')
}
