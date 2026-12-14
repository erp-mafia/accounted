import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { offerableSearchHits, ownPersonalNumberHash } from './own-firm'
import type { EnrichmentCompanyRole } from './types'

/**
 * The engagements a person's BankID brought (./engagements.ts), read for that
 * person's own pages: the one read of `bankid_enrichment` a page makes.
 *
 * It runs on the service role, so `userId` is always the signed-in person's,
 * from auth.getUser(): the filter on it is what scopes the read. What comes
 * back stays on the server. A client component is passed what
 * addableEngagements gives, or single values.
 */

/** The row as stored, for the one page that asks only whether there is something to add. */
export function storedEngagements(service: SupabaseClient, userId: string) {
  return service
    .from('bankid_enrichment')
    .select('company_roles, updated_at')
    .eq('user_id', userId)
    .maybeSingle()
}

export interface OwnEngagements {
  roles: EnrichmentCompanyRole[]
  /** When the register was read, null when it never was. */
  readAt: string | null
}

/**
 * The engagements the person may be offered or may pick, by the own-firm rule
 * (./own-firm.ts). They came with a BankID, so there are none without a
 * confirmed BankID link on the account. A failed read gives none.
 */
export async function readOwnEngagements(service: SupabaseClient, userId: string): Promise<OwnEngagements> {
  const [{ data }, ownHash] = await Promise.all([
    storedEngagements(service, userId),
    ownPersonalNumberHash(service, userId),
  ])
  return { roles: ownEngagementRoles(data?.company_roles, ownHash), readAt: data?.updated_at ?? null }
}

/**
 * The stored roles (`bankid_enrichment.company_roles`, read as is) the person
 * may be offered or may pick, by the own-firm rule: none without a proven
 * BankID link (`ownHash`, ownPersonalNumberHash), and a sole trader's firm
 * only when it is their own.
 */
export function ownEngagementRoles(stored: unknown, ownHash: string | null): EnrichmentCompanyRole[] {
  const roles = ownHash && Array.isArray(stored) ? (stored as EnrichmentCompanyRole[]) : []
  return offerableSearchHits(
    roles,
    (role) => ({ orgNumber: role.companyRegistrationNumber, legalForm: role.legalEntityType }),
    ownHash,
  )
}
