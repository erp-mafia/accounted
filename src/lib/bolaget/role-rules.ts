/**
 * The rules of a role row that both the server and the page read: whether it
 * is open to correction, and whether two periods share a day. No server
 * imports: the page's views read this module.
 */
import type { CompanyRole } from './types'

export type Period = { valid_from: string | null; valid_to: string | null }

/** Whether two dated periods share a day (an unknown start or end is open). */
export function periodsOverlap(a: Period, b: Period): boolean {
  return (a.valid_from ?? '0000-01-01') <= (b.valid_to ?? '9999-12-31') && (b.valid_from ?? '0000-01-01') <= (a.valid_to ?? '9999-12-31')
}

/**
 * Whether a role is the register's own entry, open to correction and
 * removal: typed in by a person or seeded from the registry. A role a signed
 * protocol made or ended stays as the protocol has it, and a verklig huvudman
 * is the LRVH record of its assessment. The database draws the same line
 * (company_roles_guard, 20261202150000_company_roles_correction.sql).
 */
export function isCorrectableRole(row: Pick<CompanyRole, 'role' | 'source' | 'decision_id' | 'details'>): boolean {
  return (
    row.decision_id === null &&
    row.role !== 'verklig_huvudman' &&
    (row.source === 'person' || row.source === 'registry_tic') &&
    !('ended_by_decision_id' in (row.details ?? {}))
  )
}
