/**
 * The database refused the route of a bank row, not the row itself: the
 * connection, the account or its cash account changed, or the session can no
 * longer see the connection (its active company was switched in another tab).
 * resolve_bank_ingest_route raises it, and insert_bank_transaction raises it
 * only through that function and its route-token check, so every row of a
 * batch that carries the same route is refused the same way. A changed route
 * must be reloaded without marking the bank consent broken.
 */
export function isBankRoutingConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'PT409'
}
