import type { SupabaseClient } from '@supabase/supabase-js'
import { CAPABILITY, PAID_CAPABILITIES } from '@/lib/entitlements/keys'

/**
 * The paid capability grants a Stripe subscription keeps on a company: the
 * company's own subscription (source 'stripe', subscription-sync.ts) and its
 * byrå's subscription for client companies (source 'byra',
 * team-subscription.ts) write and end them the same way.
 */

export type PaidGrantSource = 'stripe' | 'byra'

// Statuses that should keep paid access on. past_due stays on as a grace window
// (Stripe's dunning retries the charge); access is revoked only once the
// subscription is genuinely canceled/unpaid.
const ACCESS_STATUSES = new Set(['active', 'trialing', 'past_due'])

export function statusGrantsAccess(status: string | null | undefined): boolean {
  return !!status && ACCESS_STATUSES.has(status)
}

/**
 * A grant lasts a few days past the period end so a brief renewal-webhook
 * delay never flips a paying customer to blocked.
 */
export function paidGrantExpiry(currentPeriodEnd: string | null): string | null {
  return currentPeriodEnd ? new Date(new Date(currentPeriodEnd).getTime() + 3 * 24 * 3600 * 1000).toISOString() : null
}

/**
 * A failed write throws, so the webhook answers 500 and Stripe delivers the
 * event again. Ignored, a failed grants write left a subscription row that
 * says paying beside no capability grants, and nothing retried it (crm#1736).
 */
export function throwOnWriteError(table: string, result: { error: { message: string } | null }): void {
  if (result.error) throw new Error(`${table} write failed: ${result.error.message}`)
}

/**
 * Every PAID key on each company, the paid-plan-only ones included (none
 * since 2026-10-22, when collections joined the trial), from one source.
 * Idempotent: an upsert on the grant's scope, key and source.
 */
export async function writePaidGrants(
  supabase: SupabaseClient,
  companyIds: readonly string[],
  source: PaidGrantSource,
  expiresAt: string | null,
): Promise<void> {
  if (companyIds.length === 0) return
  const rows = companyIds.flatMap((companyId) =>
    PAID_CAPABILITIES.map((key) => ({
      company_id: companyId,
      capability_key: key,
      source,
      expires_at: expiresAt,
    })),
  )
  throwOnWriteError(
    'capability_grants',
    await supabase.from('capability_grants').upsert(rows, { onConflict: 'company_id,team_id,capability_key,source' }),
  )
}

/**
 * Freeze-and-retain: drop only this source's grants on the company. Trial,
 * comp and other sources' grants are untouched; data and tokens are never
 * deleted.
 *
 * multi_user is the one exception to the delete: its 20-day grace window
 * hangs on "the newest grant EXPIRED less than 20 days ago"
 * (lib/entitlements/multi-user-state.ts), so a deleted row would freeze a
 * churned payer's non-owner members instantly, with no countdown banner
 * and no owner mail. Expiring the row NOW anchors the grace exactly at
 * the cancellation, and the grace cron's start-mail window picks it up.
 * Only a still-active row is expired: a re-delivered cancel event days
 * later must not slide the grace anchor (and the mail window) forward.
 */
export async function endPaidGrants(supabase: SupabaseClient, companyId: string, source: PaidGrantSource): Promise<void> {
  throwOnWriteError(
    'capability_grants',
    await supabase
      .from('capability_grants')
      .delete()
      .eq('company_id', companyId)
      .eq('source', source)
      .neq('capability_key', CAPABILITY.multi_user),
  )
  throwOnWriteError(
    'capability_grants',
    await supabase
      .from('capability_grants')
      .update({ expires_at: new Date().toISOString() })
      .eq('company_id', companyId)
      .eq('source', source)
      .eq('capability_key', CAPABILITY.multi_user)
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`),
  )
}
