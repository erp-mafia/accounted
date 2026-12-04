import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import type { BillingPlan } from '@/lib/stripe/client'
import { byraBillingConfigured, byraCompanyPriceId } from './config'
import { companyOwnOre, loadByraPrice } from './price'

/**
 * A company inside a byrå costs the byrå price per company
 * (STRIPE_PRICE_BYRA_COMPANY) whoever pays for it: its byrå, on the byrå's
 * subscription, or the company itself, on a subscription of its own. So a
 * byrå's client company is shown that price on its Abonnemang, and its
 * checkout charges it, instead of the list prices. A subscription it already
 * has keeps the price it was started on.
 */

export interface ByraClientPrice {
  priceId: string
  /** The price's interval as the company's own page names it. */
  plan: BillingPlan
  /** What the company pays per interval, SEK exkl. moms. */
  amountExVat: number
}

/**
 * Whether the company's team is a byrå. Only Accounted makes one: a user
 * session can neither create a team of kind 'byra' nor change a team's kind
 * (enforce_team_kind_ops_only_on_insert, enforce_team_kind_ops_only). Throws
 * on a failed read: a checkout never falls back to the list price because a
 * read failed.
 */
async function isByraClient(service: SupabaseClient, companyId: string): Promise<boolean> {
  const { data: company, error } = await service.from('companies').select('team_id').eq('id', companyId).maybeSingle()
  if (error) throw new Error(`companies read failed: ${error.message}`)
  const teamId = (company as { team_id: string | null } | null)?.team_id
  if (!teamId) return false
  const { data: team, error: teamError } = await service.from('teams').select('kind').eq('id', teamId).maybeSingle()
  if (teamError) throw new Error(`teams read failed: ${teamError.message}`)
  return (team as { kind: string } | null)?.kind === 'byra'
}

/**
 * The price a company pays on its own subscription when it is a byrå's
 * client. 'list' where byrå billing is off or the company is no byrå's
 * client: the list prices apply. 'unreadable' when Stripe could not give the
 * byrå price: nothing is sold on a guess. Throws on a failed read.
 */
export async function byraClientPrice(
  service: SupabaseClient,
  stripe: () => Stripe,
  companyId: string,
): Promise<ByraClientPrice | 'list' | 'unreadable'> {
  const priceId = byraCompanyPriceId()
  if (!priceId || !byraBillingConfigured()) return 'list'
  if (!(await isByraClient(service, companyId))) return 'list'
  const price = await loadByraPrice(stripe(), priceId)
  if (!price) return 'unreadable'
  return { priceId, plan: price.interval === 'year' ? 'yearly' : 'monthly', amountExVat: companyOwnOre(price) / 100 }
}
