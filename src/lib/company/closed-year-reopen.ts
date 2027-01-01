import type { CompanyRole, FiscalPeriod } from '@/types'

/**
 * Who may reopen a fiscal year closed with a bokslut in Accounted: the company
 * owner, or a company admin who is an owner or admin of the byrå that manages
 * the company. The database decides (fiscal_year_reopener, migration
 * 20261223190000); this is the same rule for the controls, so nobody is
 * offered a reopen that is then refused.
 */
export function mayReopenClosedYear(actor: {
  role: CompanyRole | null | undefined
  /** companies.team_id: the team that manages the company. */
  companyTeamId: string | null | undefined
  /** The user's own byrå (teams.kind = 'byra') and their role on its team, when any. */
  byraTeam: { id: string; teamRole: 'owner' | 'admin' | 'member' } | null | undefined
}): boolean {
  if (actor.role === 'owner') return true
  if (actor.role !== 'admin' || !actor.byraTeam) return false
  return actor.companyTeamId === actor.byraTeam.id && actor.byraTeam.teamRole !== 'member'
}

/**
 * Whether the year carries a bokslut made here. True as well for a year that
 * is open again but still has its closing entry: a reopen that stopped
 * midway, offered again so it can finish.
 */
export function hasBokslutToReopen(
  period: Pick<FiscalPeriod, 'closing_entry_id' | 'closed_externally'>,
): boolean {
  return Boolean(period.closing_entry_id) && period.closed_externally !== true
}
