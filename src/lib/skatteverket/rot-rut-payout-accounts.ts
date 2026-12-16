/**
 * What the confirms say about a rot/rut set-off on the skattekonto that is
 * booked as its begäran's payout (booking_suggestion.rot_rut_payout). Read by
 * the single-row dialog and the bulk confirm, so both name the same accounts.
 *
 * Client-safe.
 */
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { roundOre } from '@/lib/money'
import type { SkattekontoBookingSuggestion } from '@/types/skatteverket'

/** The receivable a rot/rut payout clears (1513 in the SE pack). */
const ROT_RUT_RECEIVABLE = resolveAccountRole(PINNED_JURISDICTION, 'rot_rut_receivable')

/**
 * The accounts a rot/rut set-off booked as its begäran's payout credits
 * (buildRotRutPayoutLines): 1513 for any part already on it, then the
 * share's revenue and moms.
 */
export function payoutCreditAccounts(leg: NonNullable<SkattekontoBookingSuggestion['rot_rut_payout']>['leg']): string[] {
  const recognised = leg.recognition?.amount ?? 0
  const accounts = roundOre(leg.amount - recognised) > 0 ? [ROT_RUT_RECEIVABLE] : []
  for (const line of leg.recognition?.lines ?? []) {
    if (!accounts.includes(line.account_number)) accounts.push(line.account_number)
  }
  return accounts
}
