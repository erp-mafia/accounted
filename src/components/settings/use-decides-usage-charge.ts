'use client'

import { useCompanyOptional } from '@/contexts/CompanyContext'

/**
 * Whether this person turns charges on and off in the company, as the
 * server decides it (lib/usage/openers.ts): an owner or an admin, and where
 * a byrå pays, one of the byrå's own. For the screens' wording; the server
 * holds the rule. Bank payments take any member who may record. Outside the
 * app's shell (the payment signing link, no login) nobody decides.
 */
export function useDecidesUsageCharge(byraName: string | null | undefined): { decides: boolean; decidesBankPayments: boolean } {
  const context = useCompanyOptional()
  if (!context) return { decides: false, decidesBankPayments: false }
  const { role, company, byraTeam } = context
  const payingSide = !byraName || (!!byraTeam && byraTeam.id === company?.team_id)
  return { decides: payingSide && (role === 'owner' || role === 'admin'), decidesBankPayments: payingSide }
}
