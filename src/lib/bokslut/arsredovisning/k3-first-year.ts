import type { SupabaseClient } from '@supabase/supabase-js'
import { previousYearFrameworkOf, type PreviousYearFramework } from '@/lib/company/accounting-framework'
import { resolvePreviousFiscalPeriod, type PreviousPeriodAnchor } from '@/lib/core/bookkeeping/period-service'
import { loadK3TransitionForYear, type K3TransitionForYear } from '@/lib/bokslut/k3-transition/transition-service'
import { financeLeasesMissingAtTransition } from '@/lib/bokslut/leasing/register'
import type { AnnualReportComplianceIssue, AnnualReportProfile } from './compliance-types'
import type { K3FirstYearStatus } from './disclosures/types'
import { k3TransitionIssue, k3TransitionLeaseIssue, type PreviousYearGap } from './eligibility'
import { getAnnualReportProfile } from './profile-service'
import type { K3PreviousYear } from './types'

/**
 * What Accounted holds about the year before a K3 year: whether it holds
 * that year at all, the framework its årsredovisning was prepared under
 * when the per-year record can be relied on (an election, or a year that
 * followed its own previous year), and why that year gives no figures of its
 * own when it does not (build-data.ts). Steg 1 asks the previous framework
 * only when the record does not decide, offers "no earlier report" only when
 * no earlier year is held, and offers the way out of a size that the
 * previous year's figures cannot give.
 */
export function k3PreviousYear(
  previousYear: PreviousYearFramework,
  hasPreviousPeriod: boolean,
  figuresGap: PreviousYearGap | null = null,
): K3PreviousYear {
  return {
    held: Boolean(previousYear.fiscal_period_id) || hasPreviousPeriod,
    recorded_framework:
      previousYear.fiscal_period_id && previousYear.reliable && previousYear.framework ? previousYear.framework : null,
    figures_gap: figuresGap,
  }
}

/**
 * Whether this is the company's first K3 year (K3 35.3). The per-year
 * framework record wins when it can be relied on; otherwise the profile
 * answer decides, and a contradiction (no previous report although
 * Accounted holds a previous year) or no answer is unknown.
 */
export function k3FirstYearStatus(input: {
  previousYear: PreviousYearFramework
  hasPreviousPeriod: boolean
  profileAnswer: AnnualReportProfile['previous_year_framework']
}): K3FirstYearStatus {
  const { profileAnswer } = input
  const { held, recorded_framework: recorded } = k3PreviousYear(input.previousYear, input.hasPreviousPeriod)
  if (recorded) return recorded === 'k3' ? 'not_first' : 'after_k2'
  if (profileAnswer === 'k3') return 'not_first'
  if (profileAnswer === 'k2') return 'after_k2'
  if (profileAnswer === 'none') return held ? 'unknown' : 'new_company'
  return 'unknown'
}

export interface K3FirstYearTransition {
  firstYear: K3FirstYearStatus
  /** The transition as the year reads it; null when none is started or the year is not a first K3 year after K2. */
  transition: K3TransitionForYear | null
  /** Why the årsredovisning cannot read it (eligibility.ts, k3TransitionIssue); null when it can or need not. */
  issue: AnnualReportComplianceIssue | null
  /** The finansiella leasingavtal its ingångsbalansräkning misses (eligibility.ts, k3TransitionLeaseIssue); null when none. */
  leaseIssue: AnnualReportComplianceIssue | null
}

/**
 * For a year reported under K3: whether it is the company's first K3 year
 * after K2 and, when it is, whether its transition to K3 (K3 kapitel 35) is
 * booked for it and leaves no finansiellt leasingavtal out of its opening
 * balance. Read from what the årsredovisning reads (build-data.ts and
 * model.ts): the year that ends the day before this one starts, that year's
 * framework record and the owner's answer in steg 1. The bokslut reads it
 * before the close (readiness-aggregator.ts, checklist.ts), so it says what
 * the årsredovisning would refuse while the year is still open.
 */
export async function loadK3FirstYearTransition(
  supabase: SupabaseClient,
  companyId: string,
  period: PreviousPeriodAnchor & { id: string },
): Promise<K3FirstYearTransition> {
  const [previous, profile] = await Promise.all([
    resolvePreviousFiscalPeriod<{ id: string; period_end: string }>(supabase, companyId, period, 'id, period_end'),
    getAnnualReportProfile(supabase, companyId, period.id),
  ])
  const firstYear = k3FirstYearStatus({
    previousYear: await previousYearFrameworkOf(supabase, companyId, previous?.id ?? null),
    hasPreviousPeriod: previous !== null,
    profileAnswer: profile.previous_year_framework,
  })
  if (firstYear !== 'after_k2') return { firstYear, transition: null, issue: null, leaseIssue: null }
  const [transition, leases] = await Promise.all([
    loadK3TransitionForYear(supabase, companyId, period),
    financeLeasesMissingAtTransition(supabase, companyId, period.period_start),
  ])
  return {
    firstYear,
    transition,
    issue: k3TransitionIssue(transition),
    leaseIssue: k3TransitionLeaseIssue(leases, transition),
  }
}
