/**
 * The orders a dialog just approved, with the status the approval left. The
 * Northmill signing flow starts only on approved orders, so a dialog that
 * approves and signs in one go hands the flow these rather than the drafts.
 */
export function approvedOrders<T extends { id: string; status: string }>(orders: readonly T[], approvedIds: readonly string[]): T[] {
  const approved = new Set(approvedIds)
  return orders.map((order) => (approved.has(order.id) ? ({ ...order, status: 'approved' } as T) : order))
}
