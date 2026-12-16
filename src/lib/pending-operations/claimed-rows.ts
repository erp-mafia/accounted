/**
 * The bank rows a staged operation would book, read off its params: the claim
 * ./transaction-claims.ts holds against a second proposal for the same row,
 * and Att bokföra's one list (lib/worklist/next-step-list.ts) reads to show a
 * bank row with an open proposal once, under Godkänn.
 *
 * Pure and import-free, so a client list can read it too.
 */

/** The operation types that book bank rows, and where their params name the rows. */
const CLAIMED_ROWS: Record<string, (params: Record<string, unknown>) => unknown> = {
  categorize_transaction: (params) => [params.transaction_id],
  bulk_book_transactions: (params) => params.tx_ids,
  // The pairs the staging pinned (lib/invoices/ready-supplier-payments.ts).
  match_ready_supplier_payments: (params) =>
    Array.isArray(params.matches) ? params.matches.map((m) => (m as { transaction_id?: unknown } | null)?.transaction_id) : [],
}

/** The operation types that claim bank rows. */
export const CLAIMING_TYPES = Object.keys(CLAIMED_ROWS)

/** The bank rows an operation of this type would book; empty for every other type. */
export function claimedTransactionIds(operationType: string, params: Record<string, unknown> | null | undefined): string[] {
  const read = CLAIMED_ROWS[operationType]
  if (!read || !params) return []
  const ids = read(params)
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id.length > 0) : []
}
