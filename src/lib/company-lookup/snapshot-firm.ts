import { isRegisteredFirmLapsed } from './registered-firm'
import type { SnapshotStatus } from '@/lib/company/snapshot-statuses'

/**
 * The registered name, the business description and the representatives the
 * Bolagsuppgifter panel shows from the cached TIC snapshot
 * (companies.tic_snapshot), without the former ones of a sole trader struck
 * off at Bolagsverket (isRegisteredFirmLapsed).
 * The TIC extension no longer writes them, but the panel reads every snapshot
 * as stored, also one written before, so the rule applies here too.
 *
 * The strike-off is what the snapshot kept: a profile's `activityStatus`
 * 'ceased' or a ceased entry in its `statuses`, a lookup's `isCeased`. A sole
 * trader's ended registration stays ended (a new one gets a new registration
 * number), so a ceased entry is enough. A lookup stored before the rule kept
 * none for a firm that trades again, so it reads as in force until Hämta.
 * Unvalidated registry JSON: every level is checked.
 */
export interface SnapshotFirmShape<R> {
  companyName?: string | null
  purpose?: string | null
  orgNumber?: string | null
  legalEntityType?: string | null
  activityStatus?: unknown
  isCeased?: unknown
  statuses?: Array<SnapshotStatus | null> | null
  representatives?: R[] | null
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

export function firmInForce<R>(
  snapshot: SnapshotFirmShape<R> | null | undefined,
): { name: string | null; purpose: string | null; representatives: R[] } {
  const statuses = Array.isArray(snapshot?.statuses) ? snapshot.statuses : []
  const struckOff =
    snapshot?.activityStatus === 'ceased' || snapshot?.isCeased === true || statuses.some((s) => s?.isCeased === true)
  const firm = { registrationNumber: text(snapshot?.orgNumber), legalEntityType: text(snapshot?.legalEntityType) }
  if (isRegisteredFirmLapsed(firm, struckOff)) return { name: null, purpose: null, representatives: [] }
  return {
    name: text(snapshot?.companyName)?.trim() || null,
    purpose: text(snapshot?.purpose)?.trim() || null,
    representatives: Array.isArray(snapshot?.representatives) ? snapshot.representatives : [],
  }
}
