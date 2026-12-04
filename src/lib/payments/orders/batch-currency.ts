/**
 * Whether every line of a batch of payments is in the currency its preview
 * names: the one rule for a batch's total, which is an amount only in one
 * currency (a payment abroad beside kronor ones has none; euro added to kronor
 * is no amount). The dry run of a supplier payment batch (prepare.ts) states
 * total_amount only when this holds. The review's head, the proposal's row on
 * /pending and the batch's own list (SupplierPayeeList) ask it again of the
 * staged preview, which before that dry run carried the sum across currencies.
 * A line that names no currency says nothing against it.
 */
export function batchInOneCurrency(previewData: unknown): boolean {
  const data = record(previewData)
  if (!Array.isArray(data.lines)) return true
  return data.lines.every((line) => {
    const currency = record(line).currency
    return currency === undefined || currency === null || currency === data.currency
  })
}

function record(value: unknown): Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
