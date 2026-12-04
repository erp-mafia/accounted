import type { SupabaseClient } from '@supabase/supabase-js'
import { coveredByAgreement, grantCoverage, isLiveGrant, type CoverageGrantRow } from '@/lib/entitlements/grant-coverage'
import { PAID_CAPABILITIES } from '@/lib/entitlements/keys'
import { statusGrantsAccess } from '@/lib/stripe/paid-grants'
import { readTeamSubscription, type TeamSubscriptionRow } from '@/lib/stripe/team-subscription'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import {
  clientAccessState,
  teamLicenceFrom,
  type ByraPayerChoice,
  type ClientAccessState,
  type TeamLicence,
  type TeamSubscriptionFacts,
} from './access-state'
import { clientContactCounts } from './client-contacts'
import { byraCompanyPriceId } from './config'

/**
 * Where a byrå and each of its client companies stand on full access: the
 * byrå's licence, its own subscription and one state per client
 * (access-state.ts). One grouped read per table, never one per company.
 * SERVICE client: the caller has checked that the user belongs to the byrå
 * team; team grants, other companies' subscriptions and the client's own
 * people are not readable through RLS for every byrå member.
 */

export interface ClientAccess {
  state: ClientAccessState
  /** The client's own owners and admins (client-contacts.ts): who an ask to pay is mailed to. */
  clientContacts: number
  /** When the byrå made its choice for the company; null when it made none. */
  chosenAt: string | null
  /**
   * The byrå's choice, whatever the state shows: a company the byrå pays for
   * that also pays itself reads 'company' in the state, yet the byrå's
   * subscription still charges for it, and the Betalning page lists it.
   */
  payer: ByraPayerChoice | null
}

export interface ByraAccessOverview {
  licence: TeamLicence
  subscription: (TeamSubscriptionFacts & { row: TeamSubscriptionRow }) | null
  /** The byrå's mirror row, also before it has a subscription (a customer made for a checkout). */
  subscriptionRow: TeamSubscriptionRow | null
  companies: Map<string, ClientAccess>
  /** Companies the byrå's subscription charges for now: its choice 'byra', while the subscription grants access. */
  paidCount: number
}

/** The byrå's licence: its team-scoped manual grants. Throws on a failed read. */
export async function readTeamLicence(service: SupabaseClient, teamId: string, now = Date.now()): Promise<TeamLicence> {
  const { data, error } = await service
    .from('capability_grants')
    .select('capability_key, expires_at')
    .eq('team_id', teamId)
    .eq('source', 'manual')
  if (error) throw new Error(`capability_grants read failed: ${error.message}`)
  return teamLicenceFrom((data ?? []) as Array<{ capability_key: string; expires_at: string | null }>, now)
}

/**
 * The byrå has a subscription that has not ended: live, or behind on a
 * payment (past_due, unpaid), so there is still a card to change and
 * companies it is charged for to stop.
 */
export function teamSubscriptionOpen(row: TeamSubscriptionRow | null): boolean {
  return Boolean(row?.stripe_subscription_id && row.status && !['canceled', 'incomplete_expired'].includes(row.status))
}

/**
 * The price the byrå pays per company: its own subscription's while that has
 * not ended (a byrå keeps the price it subscribed on), else the byrå price a
 * new checkout sells. Undefined where byrå billing is off.
 */
export function byraPriceIdFor(row: TeamSubscriptionRow | null): string | undefined {
  return (teamSubscriptionOpen(row) && row?.stripe_price_id) || byraCompanyPriceId()
}

/** The facts the states read off the byrå's subscription mirror. */
export function teamSubscriptionFacts(row: TeamSubscriptionRow | null): (TeamSubscriptionFacts & { row: TeamSubscriptionRow }) | null {
  if (!row?.stripe_subscription_id) return null
  return {
    row,
    grantsAccess: statusGrantsAccess(row.status),
    firstChargeAt: row.status === 'trialing' ? row.current_period_end : null,
  }
}

export async function loadByraAccess(
  service: SupabaseClient,
  teamId: string,
  companyIds: readonly string[],
  now = Date.now(),
): Promise<ByraAccessOverview> {
  type PayerRead = { company_id: string; payer: ByraPayerChoice; chosen_at: string; requested_at: string | null }
  const [licence, subscriptionRow, payerRows, contacts] = await Promise.all([
    readTeamLicence(service, teamId, now),
    readTeamSubscription(service, teamId),
    fetchAllRows<PayerRead>(({ from, to }) =>
      service
        .from('byra_company_payers')
        .select('company_id, payer, chosen_at, requested_at')
        .eq('team_id', teamId)
        .order('company_id')
        .range(from, to),
    ).catch((err: unknown) => {
      throw new Error(`byra_company_payers read failed: ${err instanceof Error ? err.message : String(err)}`)
    }),
    clientContactCounts(service, teamId, companyIds),
  ])
  const payers = new Map(payerRows.map((row) => [row.company_id, row]))

  const ownPaying = new Set<string>()
  const grantRows: Array<CoverageGrantRow & { company_id: string }> = []
  for (const ids of chunk([...companyIds], ID_READ_CHUNK)) {
    const [subscriptions, grants] = await Promise.all([
      service.from('company_subscriptions').select('company_id, status').in('company_id', ids),
      // The companies' own grants given by hand (an agreement of their own)
      // and their byrå grants (the access the byrå's subscription gives).
      // The trial and the company's own subscription are neither, so they
      // are not read. Paged: a grant is one row per key.
      fetchAllRows<CoverageGrantRow & { company_id: string; id: string }>(({ from, to }) =>
        service
          .from('capability_grants')
          .select('id, company_id, capability_key, source, team_id, expires_at')
          .in('company_id', ids)
          .in('source', ['manual', 'comp', 'byra'])
          .in('capability_key', [...PAID_CAPABILITIES])
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ])
    if (subscriptions.error) throw new Error(`company_subscriptions read failed: ${subscriptions.error.message}`)
    for (const row of (subscriptions.data ?? []) as Array<{ company_id: string; status: string | null }>) {
      if (statusGrantsAccess(row.status)) ownPaying.add(row.company_id)
    }
    grantRows.push(...grants)
  }
  const grantsByCompany = new Map<string, CoverageGrantRow[]>()
  for (const row of grantRows) grantsByCompany.set(row.company_id, [...(grantsByCompany.get(row.company_id) ?? []), row])

  const subscription = teamSubscriptionFacts(subscriptionRow)
  const companies = new Map<string, ClientAccess>()
  let paidCount = 0
  for (const companyId of companyIds) {
    const payer = payers.get(companyId)
    const companyGrants = grantsByCompany.get(companyId) ?? []
    const state = clientAccessState(licence, subscription, {
      payer: payer?.payer ?? null,
      requestedAt: payer?.requested_at ?? null,
      ownSubscriptionPays: ownPaying.has(companyId),
      ownAgreement: coveredByAgreement(companyGrants, now),
      // Read off the company's own rows, a team's cover is its byrå grant.
      byraGrantLive: companyGrants.some((row) => isLiveGrant(row, now) && grantCoverage(row) === 'team'),
    })
    if (payer?.payer === 'byra' && subscription?.grantsAccess) paidCount++
    companies.set(companyId, {
      state,
      clientContacts: contacts.get(companyId) ?? 0,
      chosenAt: payer?.chosen_at ?? null,
      payer: payer?.payer ?? null,
    })
  }
  return { licence, subscription, subscriptionRow, companies, paidCount }
}
