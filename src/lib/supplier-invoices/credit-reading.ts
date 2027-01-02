/**
 * A supplier's credit note registered on its own, in the registration form
 * and by an agent: which ones may be (mayStandOnItsOwn), and the same
 * reading with every amount below zero (readingAsCredit), so the credit is a
 * supplier invoice below zero (Dr 2440 / Cr cost and ingående moms).
 * Client-safe.
 *
 * A credit note is printed either way, "1 250,00" under the heading
 * Kreditfaktura or "-1 250,00", and a reading can carry both at once (lines
 * below zero, the total above). The lines keep their signs against each
 * other: a credit note of a return less a handling fee is one line each way.
 */
import { sumOre } from '@/lib/money'
import type { InvoiceExtractionResult } from '@/types'
import type { CreditTargetResolution } from './credit-target'

/**
 * Whether a credit note may be registered on its own. Kreditera always takes
 * one whole registered invoice, so a credit note that is not for exactly one
 * (a part of it, several, returned crates no invoice names) is a supplier
 * invoice below zero, set off or paid out afterwards. An invoice that only
 * shares its amount is a guess, so the person may still say it is for none.
 * Never when the invoice it references is credited already: that would credit
 * it twice.
 */
export function mayStandOnItsOwn({ status, matched_on }: Pick<CreditTargetResolution, 'status' | 'matched_on'>): boolean {
  if (status === 'already_credited') return false
  return status !== 'matched' || matched_on === 'supplier_amount'
}

/**
 * True for the params of a staged registration of a credit note on its own
 * (gnubok_credit_supplier_invoice with the inbox item alone). It shares the
 * pending type of an inbox invoice, so the approval and its card read this.
 */
export function isOwnCreditProposal(params: Record<string, unknown> | null | undefined): boolean {
  return params?.own_credit === true
}

/** Below zero, or as it was when it was not read. */
function below<T extends number | null | undefined>(value: T): T {
  return (typeof value === 'number' && value > 0 ? -value : value) as T
}

function flipped<T extends number | null | undefined>(value: T): T {
  return (typeof value === 'number' && value !== 0 ? -value : value) as T
}

export function readingAsCredit(reading: InvoiceExtractionResult): InvoiceExtractionResult {
  const { totals } = reading
  const linesAbove = sumOre((reading.lineItems ?? []).map((line) => line.lineTotal || 0)) > 0
  const totalsAbove = (totals?.total ?? 0) > 0
  const vatBreakdown = reading.vatBreakdown ?? []
  // Together, as the lines: a rate that goes the other way still does.
  const vatAbove = sumOre(vatBreakdown.map((entry) => entry.base || 0)) > 0
  return {
    ...reading,
    lineItems: linesAbove
      ? reading.lineItems.map((line) => ({ ...line, unitPrice: flipped(line.unitPrice), lineTotal: flipped(line.lineTotal) }))
      : reading.lineItems,
    totals: totals && {
      ...totals,
      subtotal: below(totals.subtotal),
      vatAmount: below(totals.vatAmount),
      total: below(totals.total),
      roundingAmount: totalsAbove ? flipped(totals.roundingAmount) : totals.roundingAmount,
    },
    vatBreakdown: vatAbove
      ? vatBreakdown.map((entry) => ({ ...entry, base: flipped(entry.base), amount: flipped(entry.amount) }))
      : vatBreakdown,
  }
}
