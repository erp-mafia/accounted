import { BOOKING_TEMPLATES } from './booking-templates'

/**
 * The accounts personbil leasing and hire are booked on, read from the
 * booking templates: the vehicle templates whose moms is conditionally
 * deductible (Billeasing on 5615, Hyrbil on 5820: "max 50 % momsavdrag för
 * personbil"). Half the moms is the rule on these rows, so the editor shows
 * their deduction control at rest.
 */
export const PERSONBIL_LEASE_HIRE_ACCOUNTS: ReadonlySet<string> = new Set(
  BOOKING_TEMPLATES
    .filter((template) => template.group === 'vehicle' && template.deductibility === 'conditional')
    .flatMap((template) => [template.debit_account, template.debit_account_ab ?? template.debit_account]),
)

export function isPersonbilLeaseOrHireAccount(account: string | null | undefined): boolean {
  return account != null && PERSONBIL_LEASE_HIRE_ACCOUNTS.has(account)
}
