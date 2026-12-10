import { formatCurrency } from '@/lib/utils'

/** One bank payment as a review lists it. */
export interface PayeeListRow {
  key: string
  /** Who is paid, as the app names them: the employee, the supplier. */
  name: string
  /**
   * The account the payment goes to, as the review shows it: an account
   * number masked, a bankgiro or plusgiro whole; in full where the person
   * confirms the account (PersonApprovalPayeeList).
   */
  account: string
  amount: number
  /** The amount's currency; kronor when absent. */
  currency?: string
  /** A short mark after the account ("Nytt konto"), explained on hover. */
  tag?: { label: string; help: string } | null
  /** A line under the payee: the day, the account paid from, the invoice. */
  detail?: string | null
}

/**
 * Bank payments as a person reviews them before they are made, one row per
 * payment: the payee, the account, the amount, and the total. A salary run's
 * net pay (SalaryPayeeList) and an agent's staged supplier payments
 * (SupplierPayeeList) read the same way. `total` is null when the payments
 * are in more than one currency: each row states its own.
 */
export function PayeeList({
  rows,
  total,
  totalLabel,
}: {
  rows: PayeeListRow[]
  total: { amount: number; currency?: string } | null
  totalLabel: string
}) {
  return (
    // Names, accounts and amounts: never readable in a session replay. The
    // figures stay out of page translation, which would leave an old figure
    // on screen when the list changes in place.
    <div className="text-[13px]" data-ph-mask="">
      <ul className="divide-y divide-border">
        {rows.map((row) => (
          <li key={row.key} className="flex items-baseline justify-between gap-4 py-2">
            {/* Wraps on a phone rather than cut, each part whole: the tag is
                what the person checks before signing. */}
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="min-w-0 break-words">{row.name}</span>
              <span translate="no" className="whitespace-nowrap tabular-nums text-muted-foreground">
                {row.account}
              </span>
              {row.tag && (
                <span className="whitespace-nowrap text-xs text-muted-foreground" title={row.tag.help}>
                  {row.tag.label}
                </span>
              )}
              {row.detail && <span className="basis-full text-xs text-muted-foreground">{row.detail}</span>}
            </span>
            <span translate="no" className="whitespace-nowrap tabular-nums">
              {formatCurrency(row.amount, row.currency)}
            </span>
          </li>
        ))}
      </ul>
      {total && (
        <div className="flex items-baseline justify-between gap-4 border-t-hairline pt-2 font-medium">
          <span>{totalLabel}</span>
          <span translate="no" className="tabular-nums">
            {formatCurrency(total.amount, total.currency)}
          </span>
        </div>
      )}
    </div>
  )
}
