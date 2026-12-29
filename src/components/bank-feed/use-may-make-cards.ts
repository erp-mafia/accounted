import { useCompanyOptional } from '@/contexts/CompanyContext'

/**
 * Whether the person may make a bank account a company card: the company's
 * owner or an administrator, as the server asks (lib/cash-accounts/card-decision.ts).
 * The signatory page has no company of its own, so nobody can there.
 */
export function useMayMakeCards(): boolean {
  const role = useCompanyOptional()?.role
  return role === 'owner' || role === 'admin'
}
