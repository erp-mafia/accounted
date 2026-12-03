/**
 * Server-to-client seed for the reference-data cache.
 *
 * The dashboard layout already fetches company settings for its own nav;
 * adding the (small) fiscal-period and cash-account lists to that batch and
 * handing all three to SWR as `fallback` means the first form a user opens
 * renders its period, bank-account and settings-driven fields on the first
 * paint with zero client round trips. SWR consults `fallback` only while
 * the cache has no entry for the key, so after the first background
 * revalidation or any mutate() the live cache wins; a hard reload re-seeds.
 *
 * Keys are serialized with SWR's own `unstable_serialize` and built from
 * `refKeys`, so the seed can never drift from the hooks (pinned by a test).
 */

import { unstable_serialize } from 'swr'
import type { CompanySettings, FiscalPeriod, UserUiState } from '@/types'
import type { CashAccountWithBank } from '@/lib/cash-accounts/labels'
import { refKeys, USER_UI_STATE_KEY } from './keys'

export interface ReferenceSeed {
  /** `undefined` = the read failed (do not seed); `[]` = the company has none. */
  fiscalPeriods?: FiscalPeriod[]
  /** `undefined` = the read failed (do not seed); `[]` = the company has none. */
  cashAccounts?: CashAccountWithBank[]
  /** `undefined` = not fetched (do not seed); `null` = no settings row yet. */
  settings?: CompanySettings | null
  /**
   * The person's own ui_state, which the layout reads for the sidebar anyway.
   * Seeded so a split button opens on its last-used mode at first paint:
   * fetched after it, the face changed label, and width, under the pointer.
   * `undefined` = the read failed (do not seed).
   */
  uiState?: UserUiState
}

export function buildReferenceFallback(
  companyId: string | null,
  seed: ReferenceSeed,
): Record<string, unknown> {
  if (!companyId) return {}
  // A seeded key is an answer: the hooks report it as loaded
  // (lib/reference-data/first-load.ts). So only what was read is seeded.
  const fallback: Record<string, unknown> = {}
  if (seed.fiscalPeriods !== undefined) {
    fallback[unstable_serialize(refKeys.fiscalPeriods(companyId))] = seed.fiscalPeriods
  }
  if (seed.cashAccounts !== undefined) {
    fallback[unstable_serialize(refKeys.cashAccounts(companyId))] = seed.cashAccounts
  }
  if (seed.settings !== undefined) {
    fallback[unstable_serialize(refKeys.companySettings(companyId))] = seed.settings
  }
  if (seed.uiState !== undefined) {
    fallback[unstable_serialize(USER_UI_STATE_KEY)] = seed.uiState
  }
  return fallback
}
