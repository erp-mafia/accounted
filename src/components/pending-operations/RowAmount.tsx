'use client'

import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { formatAmount, formatCurrency } from '@/lib/utils'
import type { PendingOperation } from '@/types'
import { headlineAmount } from './review-model'

/**
 * The amount a proposal names, in the list's amount column: plain figures as
 * in every list row (no "kr"), another currency with its code. An empty cell
 * of the same width where it names none, so the columns stay in line.
 */
export function RowAmount({ op }: { op: PendingOperation }) {
  const amount = headlineAmount(op)
  return (
    <span className="w-28 shrink-0 whitespace-nowrap text-right text-[13px] tabular-nums text-strong max-sm:w-auto" data-ph-mask="">
      {amount
        ? amount.currency && !isLedgerCurrency(amount.currency)
          ? formatCurrency(amount.value, amount.currency)
          : formatAmount(amount.value)
        : null}
    </span>
  )
}
