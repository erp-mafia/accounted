/**
 * Who pays for a company's use above what a month includes: the condition
 * for more than the included amount, and where it is billed.
 *
 *   subscription  the company's own active Stripe subscription, outside a
 *                 sandbox: billed as lines on that subscription
 *   byra          a byrå client covered by its byrå: by the byrå team's
 *                 agreement (an active manual team grant,
 *                 lib/entitlements/team-agreement.ts), billed to the byrå by
 *                 hand, never through Stripe; or by the byrå's own
 *                 subscription for the client companies it chose to pay for
 *                 (lib/stripe/team-subscription.ts), billed as lines on that
 *                 subscription while it pays or is starting
 *                 (readByraSubscriptions), and by hand while it does not
 *   agreement     a company covered by a grant given by hand to the company
 *                 itself (manual or comp, lib/entitlements/grant-coverage.ts),
 *                 the billing page's "agreement" cover, which offers no
 *                 subscription to start: billed by hand, never through Stripe
 *
 * Like every payer, an agreement opens nothing by itself: above what is
 * included the action stops until an owner or an admin of the company opens
 * the charge at the stated price (gate.ts, requests.ts).
 *
 * A subscription started during the trial (subscriptionStarting: a card on
 * file, the first charge deferred to the trial's end) is a payer like an
 * active one: its lines go on that subscription and are charged with its
 * first payment, never before it (close-period.ts). A trial without a
 * subscription, a lapsed subscription and a sandbox have no payer: such a
 * company stops at what is included until it subscribes, and is never billed
 * for more.
 *
 * Imports nothing that reads the payments cap, so the cap
 * (lib/payments/usage.ts) can read it without a cycle.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { coveredByAgreement, type CoverageGrantRow } from '@/lib/entitlements/grant-coverage'
import { PAID_CAPABILITIES } from '@/lib/entitlements/keys'
import { getTeamAgreement } from '@/lib/entitlements/team-agreement'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'

export interface SubscriptionFacts {
  isSandbox: boolean
  status: string | null
  customerId: string | null
  subscriptionId: string | null
}

export type CompanyPayer =
  /** firstChargePending: started during the trial, so its lines wait for the first payment. */
  | { kind: 'subscription'; firstChargePending?: true }
  /** subscription: the lines go on the byrå's own subscription (readByraSubscriptions); without it they are billed to the byrå by hand. */
  | { kind: 'byra'; teamName: string; subscription?: true }
  | { kind: 'agreement' }

/** A byrå's own subscription, as the lines of a client it pays for there go on it. */
export interface ByraSubscription {
  customerId: string
  subscriptionId: string
  /** The price the subscription is on (team_subscriptions.stripe_price_id): Stripe holds its interval. */
  priceId: string | null
  /** Trialing: its first charge waits for the end of the byrå's test, and the lines with it. */
  firstChargePending: boolean
}

/** The byrå that covers a client company, and where the client's lines are billed. */
export interface ByraCover {
  teamId: string
  teamName: string
  /** Set when the lines go on the byrå's own subscription (readByraSubscriptions); without it they are billed to the byrå by hand. */
  subscription?: ByraSubscription
}

export function subscriptionPays(facts: SubscriptionFacts): boolean {
  return !facts.isSandbox && facts.status === 'active' && !!facts.customerId && !!facts.subscriptionId
}

/**
 * A subscription started during the product trial: billing/checkout defers
 * its first charge to the trial's end, so Stripe holds it 'trialing' until
 * then. It pays for use above what is included like an active one, and its
 * lines are charged with that first payment (readCompanyPayerState).
 */
export function subscriptionStarting(facts: SubscriptionFacts): boolean {
  return !facts.isSandbox && facts.status === 'trialing' && !!facts.customerId && !!facts.subscriptionId
}

export interface CompanyPayerState {
  payer: CompanyPayer | null
  /**
   * No payer yet, but the company's subscription waits for its first charge.
   * Always false since a subscription started during the trial is a payer
   * (firstChargePending); kept for the readers that still branch on it.
   */
  subscriptionStarting: boolean
}

/** One company's payer, or null. Throws on a failed read. */
export async function readCompanyPayer(db: SupabaseClient, companyId: string): Promise<CompanyPayer | null> {
  return (await readCompanyPayerState(db, companyId)).payer
}

/** One company's payer and, when it has none, whether its subscription waits for its first charge. Throws on a failed read. */
export async function readCompanyPayerState(db: SupabaseClient, companyId: string): Promise<CompanyPayerState> {
  const [subscription, settings] = await Promise.all([
    db.from('company_subscriptions').select('status, stripe_customer_id, stripe_subscription_id').eq('company_id', companyId).maybeSingle(),
    db.from('company_settings').select('is_sandbox').eq('company_id', companyId).maybeSingle(),
  ])
  if (subscription.error) throw new Error(`company_subscriptions read failed: ${subscription.error.message}`)
  if (settings.error) throw new Error(`company_settings read failed: ${settings.error.message}`)
  const isSandbox = (settings.data as { is_sandbox: boolean | null } | null)?.is_sandbox === true
  const sub = subscription.data as { status: string | null; stripe_customer_id: string | null; stripe_subscription_id: string | null } | null
  const facts: SubscriptionFacts = {
    isSandbox,
    status: sub?.status ?? null,
    customerId: sub?.stripe_customer_id ?? null,
    subscriptionId: sub?.stripe_subscription_id ?? null,
  }
  if (subscriptionPays(facts)) return { payer: { kind: 'subscription' }, subscriptionStarting: false }
  if (subscriptionStarting(facts)) return { payer: { kind: 'subscription', firstChargePending: true }, subscriptionStarting: false }
  if (isSandbox) return { payer: null, subscriptionStarting: false }
  const agreement = await getTeamAgreement(db, companyId)
  if (agreement) {
    const onSubscription = await readOnByraSubscription(db, companyId)
    return {
      payer: { kind: 'byra', teamName: agreement.teamName, ...(onSubscription ? { subscription: true as const } : {}) },
      subscriptionStarting: false,
    }
  }
  if (await readAgreementCover(db, companyId)) return { payer: { kind: 'agreement' }, subscriptionStarting: false }
  return { payer: null, subscriptionStarting: false }
}

/** The grant columns grantCoverage reads, with the company. */
const COVERAGE_COLUMNS = 'company_id, capability_key, source, team_id, expires_at'

/** Whether a grant given by hand covers the company itself (grant-coverage.ts). Throws on a failed read. */
async function readAgreementCover(db: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await db
    .from('capability_grants')
    .select(COVERAGE_COLUMNS)
    .eq('company_id', companyId)
    .in('capability_key', [...PAID_CAPABILITIES])
  if (error) throw new Error(`capability_grants read failed: ${error.message}`)
  return coveredByAgreement((data ?? []) as CoverageGrantRow[], Date.now())
}

/**
 * The companies among `companyIds` covered by a grant given by hand to the
 * company itself: the monthly statements' batch read of readAgreementCover.
 * Throws on a failed read (the close then stops rather than bill nobody).
 */
export async function readAgreementCovered(service: SupabaseClient, companyIds: string[]): Promise<Set<string>> {
  const rows: Array<CoverageGrantRow & { company_id: string }> = []
  for (let i = 0; i < companyIds.length; i += 100) {
    const ids = companyIds.slice(i, i + 100)
    // Paged: every company holds a dozen or so paid grants (the trial's seed
    // alone is one per paid capability), so a hundred companies pass the 1000
    // rows PostgREST answers one read with, silently. The grants past the cap
    // were never seen, and a company whose agreement grant was among them
    // read as not covered. Ordered on the primary key for stable pages.
    try {
      rows.push(
        ...(await fetchAllRows<CoverageGrantRow & { company_id: string }>(({ from, to }) =>
          service
            .from('capability_grants')
            .select(COVERAGE_COLUMNS)
            .in('company_id', ids)
            .in('capability_key', [...PAID_CAPABILITIES])
            .order('id', { ascending: true })
            .range(from, to),
        )),
      )
    } catch (error) {
      throw new Error(`capability_grants read failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const byCompany = new Map<string, CoverageGrantRow[]>()
  for (const row of rows) byCompany.set(row.company_id, [...(byCompany.get(row.company_id) ?? []), row])
  const now = Date.now()
  return new Set([...byCompany].filter(([, grants]) => coveredByAgreement(grants, now)).map(([companyId]) => companyId))
}

/** Whether the company has a payer. Throws on a failed read. */
export async function readCompanyPays(db: SupabaseClient, companyId: string): Promise<boolean> {
  return (await readCompanyPayer(db, companyId)) !== null
}

/** What readByraSubscriptions reads of a byrå's subscription mirror (team_subscriptions). */
interface TeamSubscriptionRead {
  team_id: string
  status: string | null
  stripe_customer_id: string | null
  stripe_subscription_id: string | null
  stripe_price_id: string | null
}

/**
 * Of the byrå clients in `teamOf` (a company and the byrå team it belongs
 * to), those whose lines go on the byrå's own subscription: the byrå chose to
 * pay for the company (byra_company_payers, the companies the subscription's
 * quantity counts) and the subscription pays or is starting, by the rule for
 * a company's own (subscriptionPays, subscriptionStarting). A subscription
 * that is behind on a payment, unpaid or ended takes no lines. Says nothing
 * about whether the byrå covers the company: the caller has read that
 * (getTeamAgreement, readByraAgreements). Throws on a failed read.
 */
export async function readByraSubscriptions(db: SupabaseClient, teamOf: ReadonlyMap<string, string>): Promise<Map<string, ByraSubscription>> {
  const chosen: string[] = []
  for (const ids of chunk([...teamOf.keys()], ID_READ_CHUNK)) {
    const { data, error } = await db.from('byra_company_payers').select('company_id, team_id').in('company_id', ids).eq('payer', 'byra')
    if (error) throw new Error(`byra_company_payers read failed: ${error.message}`)
    for (const row of (data ?? []) as Array<{ company_id: string; team_id: string }>) {
      // A choice made by a byrå the company has since left is not this byrå's.
      if (teamOf.get(row.company_id) === row.team_id) chosen.push(row.company_id)
    }
  }
  const byTeam = new Map<string, ByraSubscription>()
  for (const ids of chunk([...new Set(chosen.map((id) => teamOf.get(id)!))], ID_READ_CHUNK)) {
    const { data, error } = await db
      .from('team_subscriptions')
      .select('team_id, status, stripe_customer_id, stripe_subscription_id, stripe_price_id')
      .in('team_id', ids)
    if (error) throw new Error(`team_subscriptions read failed: ${error.message}`)
    for (const row of (data ?? []) as TeamSubscriptionRead[]) {
      const { stripe_customer_id: customerId, stripe_subscription_id: subscriptionId } = row
      // A team is never a sandbox: the company's own flag is the caller's to read.
      const facts: SubscriptionFacts = { isSandbox: false, status: row.status, customerId, subscriptionId }
      if (!customerId || !subscriptionId || !(subscriptionPays(facts) || subscriptionStarting(facts))) continue
      byTeam.set(row.team_id, { customerId, subscriptionId, priceId: row.stripe_price_id, firstChargePending: subscriptionStarting(facts) })
    }
  }
  const out = new Map<string, ByraSubscription>()
  for (const companyId of chosen) {
    const subscription = byTeam.get(teamOf.get(companyId)!)
    if (subscription) out.set(companyId, subscription)
  }
  return out
}

/** Whether one byrå client's lines go on its byrå's own subscription (readByraSubscriptions). Throws on a failed read. */
async function readOnByraSubscription(db: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await db.from('companies').select('team_id').eq('id', companyId).maybeSingle()
  if (error) throw new Error(`companies read failed: ${error.message}`)
  const teamId = (data as { team_id: string | null } | null)?.team_id
  if (!teamId) return false
  return (await readByraSubscriptions(db, new Map([[companyId, teamId]]))).has(companyId)
}

/**
 * The companies among `companyIds` covered by a byrå team's agreement, with
 * the byrå's name: the monthly statements' batch read of getTeamAgreement.
 * A company its byrå pays for on the byrå's own subscription (a live
 * source='byra' grant on the company) is covered by its byrå the same way,
 * and where that subscription takes the company's lines the cover carries it
 * (readByraSubscriptions). Throws on a failed read (the close then stops
 * rather than bill a byrå client to nobody).
 */
export async function readByraAgreements(service: SupabaseClient, companyIds: string[]): Promise<Map<string, ByraCover>> {
  const companies: Array<{ id: string; team_id: string | null }> = []
  for (let i = 0; i < companyIds.length; i += 100) {
    const { data, error } = await service.from('companies').select('id, team_id').in('id', companyIds.slice(i, i + 100))
    if (error) throw new Error(`companies read failed: ${error.message}`)
    companies.push(...((data ?? []) as typeof companies))
  }
  const teamIds = [...new Set(companies.map((c) => c.team_id).filter((id): id is string => !!id))]
  const out = new Map<string, ByraCover>()
  if (teamIds.length === 0) return out

  const byraTeams = new Map<string, string>()
  const covered = new Set<string>()
  const now = Date.now()
  for (let i = 0; i < teamIds.length; i += 100) {
    const ids = teamIds.slice(i, i + 100)
    const [teams, grants] = await Promise.all([
      service.from('teams').select('id, name, kind').in('id', ids),
      // The same rule as getTeamAgreement: a manual team grant, not a seat grant alone, not expired.
      service.from('capability_grants').select('team_id, expires_at').in('team_id', ids).eq('source', 'manual').neq('capability_key', 'multi_user'),
    ])
    if (teams.error) throw new Error(`teams read failed: ${teams.error.message}`)
    if (grants.error) throw new Error(`capability_grants read failed: ${grants.error.message}`)
    for (const team of (teams.data ?? []) as Array<{ id: string; name: string; kind: string }>) {
      if (team.kind === 'byra') byraTeams.set(team.id, team.name)
    }
    for (const grant of (grants.data ?? []) as Array<{ team_id: string; expires_at: string | null }>) {
      if (grant.expires_at === null || new Date(grant.expires_at).getTime() > now) covered.add(grant.team_id)
    }
  }
  // Companies the byrå pays for, one by one.
  const paidByByra = new Set<string>()
  const clientIds = companies.filter((c) => c.team_id && byraTeams.has(c.team_id)).map((c) => c.id)
  for (let i = 0; i < clientIds.length; i += 50) {
    const { data, error } = await service
      .from('capability_grants')
      .select('company_id, expires_at')
      .in('company_id', clientIds.slice(i, i + 50))
      .eq('source', 'byra')
      .neq('capability_key', 'multi_user')
    if (error) throw new Error(`capability_grants read failed: ${error.message}`)
    for (const grant of (data ?? []) as Array<{ company_id: string; expires_at: string | null }>) {
      if (grant.expires_at === null || new Date(grant.expires_at).getTime() > now) paidByByra.add(grant.company_id)
    }
  }

  for (const company of companies) {
    const teamId = company.team_id
    if (!teamId || (!covered.has(teamId) && !paidByByra.has(company.id))) continue
    const teamName = byraTeams.get(teamId)
    if (teamName !== undefined) out.set(company.id, { teamId, teamName })
  }
  const subscriptions = await readByraSubscriptions(service, new Map([...out].map(([companyId, cover]) => [companyId, cover.teamId])))
  for (const [companyId, subscription] of subscriptions) out.get(companyId)!.subscription = subscription
  return out
}
