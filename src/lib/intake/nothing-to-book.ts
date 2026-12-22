/**
 * Whether a reading carries nothing a booking or a payment could use: the
 * inflow sorter's test for a letter to handle (./sorter.ts rule 7), and the
 * Inkorg's for a document nobody is asked who paid (lib/inkorg/decision.ts
 * nothing_to_book). Its own module, with no import that runs, because the
 * Inkorg's first view reads it and must not bring the sorter's lookups along.
 *
 * Pure: no client, no I/O.
 */

/** The reading fields the test reads: a wire reading or the sorter's SortableReading. */
export interface AmountReading {
  supplier?: { bankgiro?: string | null; plusgiro?: string | null; iban?: string | null } | null
  invoice?: { dueDate?: string | null; paymentReference?: string | null } | null
  totals?: { subtotal?: unknown; vatAmount?: unknown; total?: unknown } | null
  lineItems?: ReadonlyArray<{ lineTotal?: unknown; unitPrice?: unknown }> | null
  vatBreakdown?: ReadonlyArray<{ amount?: unknown }> | null
  prominentAmounts?: ReadonlyArray<{ amount?: unknown }> | null
}

/** A number the reading holds, else null: a number, or a numeric string (an older reading's). */
function amountOf(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(n) ? n : null
}

/** Any amount on the reading, its total, a line, a VAT row or one of the amounts printed on it. */
export function readingHasAnAmount(reading: AmountReading): boolean {
  const nonZero = (value: unknown): boolean => {
    const n = amountOf(value)
    return n !== null && n !== 0
  }
  const totals = reading.totals
  if (nonZero(totals?.total) || nonZero(totals?.subtotal) || nonZero(totals?.vatAmount)) return true
  if ((reading.lineItems ?? []).some((line) => nonZero(line.lineTotal) || nonZero(line.unitPrice))) return true
  if ((reading.vatBreakdown ?? []).some((row) => nonZero(row.amount))) return true
  return (reading.prominentAmounts ?? []).some((printed) => nonZero(printed.amount))
}

const present = (value: string | null | undefined): boolean => typeof value === 'string' && value.trim() !== ''

/**
 * Nothing on the reading a booking or a payment could use: no amount anywhere, no due date, no OCR or
 * payment reference, and no giro or account to pay to. Read strictly: a letter that carries any of these
 * may be booked (a skattekonto statement or specification is, against 1630), so it stays in Inkommande.
 */
export function nothingToBook(reading: AmountReading): boolean {
  if (readingHasAnAmount(reading)) return false
  const invoice = reading.invoice
  if (present(invoice?.dueDate) || present(invoice?.paymentReference)) return false
  const supplier = reading.supplier
  return !present(supplier?.bankgiro) && !present(supplier?.plusgiro) && !present(supplier?.iban)
}
