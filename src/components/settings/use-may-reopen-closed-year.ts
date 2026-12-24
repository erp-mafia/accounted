import { useCompanyOptional } from '@/contexts/CompanyContext'
import { mayReopenClosedYear } from '@/lib/company/closed-year-reopen'

/** Whether the signed-in user may reopen a year closed with a bokslut in the active company. */
export function useMayReopenClosedYear(): boolean {
  const context = useCompanyOptional()
  return mayReopenClosedYear({
    role: context?.role,
    companyTeamId: context?.company?.team_id,
    byraTeam: context?.byraTeam,
  })
}
