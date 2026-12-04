/**
 * Where one client company stands in its byrå's choice of who pays for full
 * access: the Åtkomst column of the client list, the summary above it and
 * the billing page all read this one answer.
 *
 *   agreement  covered by something the byrå does not choose: the byrå's own
 *              open-ended agreement, or an agreement the company has itself
 *   test       the byrå's test is running and nothing is chosen yet: full
 *              access until the test ends, then the free plan
 *   byra       the byrå pays (its subscription counts the company); `from`
 *              is when the first charge falls, while the test still runs
 *   company    the company pays its own subscription
 *   requested  the byrå asked the company to start its own subscription and
 *              it has not yet
 *   free       no full access: the free plan
 *
 * Pure: lib/byra-billing/load-access.ts reads the rows.
 */

import { CAPABILITY } from '@/lib/entitlements/keys'

/** The byrå's licence (team-scoped manual grants), as the client list reads it. */
export type TeamLicence =
  | { kind: 'none' }
  /** Every grant has an end date: a test, ending at the latest of them. */
  | { kind: 'test'; endsAt: string }
  /** A grant without an end date: an agreement the byrå pays outside the app. */
  | { kind: 'agreement' }

export type ByraPayerChoice = 'byra' | 'company'

export interface CompanyAccessFacts {
  /** The byrå's choice for the company, or null when it made none. */
  payer: ByraPayerChoice | null
  /** When the byrå last mailed the company to pay itself. */
  requestedAt: string | null
  /** The company's own Stripe subscription grants access (active, trialing, past_due). */
  ownSubscriptionPays: boolean
  /** A live grant given by hand to the company itself (manual or comp): grant-coverage 'agreement'. */
  ownAgreement: boolean
  /**
   * The company holds a live byrå grant (source 'byra'): the access the
   * byrå's subscription gives it, as every gate reads it. The state says the
   * byrå pays only while this holds, so the list never shows access a failed
   * grant write left out.
   */
  byraGrantLive: boolean
}

export interface TeamSubscriptionFacts {
  /** The byrå's subscription grants access (active, trialing, past_due). */
  grantsAccess: boolean
  /** While Stripe holds it trialing: the date of the first charge. */
  firstChargeAt: string | null
}

export type ClientAccessState =
  | { kind: 'agreement' }
  | { kind: 'test'; endsAt: string }
  | { kind: 'byra'; from: string | null }
  | { kind: 'company' }
  | { kind: 'requested'; requestedAt: string | null }
  | { kind: 'free' }

export function clientAccessState(
  licence: TeamLicence,
  subscription: TeamSubscriptionFacts | null,
  company: CompanyAccessFacts,
): ClientAccessState {
  // The company's own subscription wins: it pays whatever the byrå chose.
  if (company.ownSubscriptionPays) return { kind: 'company' }
  if (company.payer === 'byra' && company.byraGrantLive) return { kind: 'byra', from: subscription?.firstChargeAt ?? null }
  // An agreement, the byrå's open-ended one or the company's own, covers it
  // whatever the test or an earlier ask says: nothing to choose.
  if (licence.kind === 'agreement' || company.ownAgreement) return { kind: 'agreement' }
  if (company.payer === 'company') return { kind: 'requested', requestedAt: company.requestedAt }
  if (licence.kind === 'test') return { kind: 'test', endsAt: licence.endsAt }
  return { kind: 'free' }
}

/** Whether the state is full access today (the summary's "har full åtkomst"). */
export function hasFullAccess(state: ClientAccessState, licence: TeamLicence): boolean {
  if (state.kind === 'free') return false
  // An ask to the company is full access only while the byrå's licence holds.
  if (state.kind === 'requested') return licence.kind !== 'none'
  return true
}

/** Whether the byrå can open the choice for the company (Aktivera): nothing chosen, or asked and not yet paid. */
export function canChoosePayer(state: ClientAccessState): boolean {
  return state.kind === 'test' || state.kind === 'free' || state.kind === 'requested'
}

/**
 * The byrå's licence from its team-scoped manual grants, seat grants
 * (multi_user) left out as getTeamAgreement leaves them out. Live grants only:
 * any open-ended one makes it an agreement, otherwise the test ends with the
 * earliest end date, when the first of its access goes.
 */
export function teamLicenceFrom(
  grants: ReadonlyArray<{ capability_key: string; expires_at: string | null }>,
  now: number,
): TeamLicence {
  let endsAt: string | null = null
  for (const grant of grants) {
    if (grant.capability_key === CAPABILITY.multi_user) continue
    if (grant.expires_at === null) return { kind: 'agreement' }
    if (new Date(grant.expires_at).getTime() <= now) continue
    if (endsAt === null || new Date(grant.expires_at).getTime() < new Date(endsAt).getTime()) endsAt = grant.expires_at
  }
  return endsAt ? { kind: 'test', endsAt } : { kind: 'none' }
}
