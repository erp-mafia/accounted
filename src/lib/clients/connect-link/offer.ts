import type { CompanyBankState } from '@/lib/bank-sync/company-bank-state'

/**
 * Whether a page inside a company offers the person reading it to send the
 * client a connect link where it asks for the bank: the company is a client of
 * the person's byrå, and the person is its owner or admin, the roles a link
 * asks for the bank from (ADMIN_ONLY_STEPS, ./steps.ts). Never in the sandbox,
 * whose companies have no client to write to. Nor while a connection is under
 * way (its accounts are being chosen, or it waits to be signed): the link would
 * start a second one beside it. Refused, left or ended, the bank is connected
 * from the start again, which the client can do. This only decides what a page
 * shows; the send route checks the sender itself.
 */
export function offersClientLink(reader: {
  company: { team_id: string | null } | null
  role: string | null
  byraTeam?: { id: string } | null
  isSandbox: boolean
  /** How far the bank has come; absent where it is not known, which hides nothing. */
  bankState?: CompanyBankState | null
}): boolean {
  const { company, role, byraTeam, isSandbox, bankState } = reader
  if (bankState?.kind === 'choose_accounts' || bankState?.kind === 'signing') return false
  if (isSandbox || !company?.team_id || !byraTeam) return false
  return company.team_id === byraTeam.id && (role === 'owner' || role === 'admin')
}
