'use client'

import { useCompanyOptional } from '@/contexts/CompanyContext'
import { isConfinedRole } from '@/lib/auth/confined-role'

/**
 * Whether the signed-in member holds a role that opens only a list of pages
 * and routes of its own in the active company (lib/auth/confined-role.ts).
 * A part of the shell that every page shows reads this to leave out a request
 * the server always refuses for such a role: a poll, or a retry that can
 * never succeed. A component on one of the invoicing role's own pages asks
 * useIsInvoicer instead.
 *
 * UI only: the allowlist in withRouteContext is the enforcement. False
 * outside a CompanyProvider.
 */
export function useIsConfinedRole(): boolean {
  return isConfinedRole(useCompanyOptional()?.role)
}
