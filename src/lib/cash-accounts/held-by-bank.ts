/**
 * Whether a bank connection still holds a cash account: its ledger account and
 * its on/off are then the connection's. A revoked one holds nothing, although
 * its id can still be on the row: disconnecting a bank did not clear it before
 * July 2026 (#955), and deleting the user who connected the bank does not.
 * Client-safe: takes the row with its connection's status embedded
 * (fetchCashAccounts). A server path that has only the id asks
 * readHeldByBank (./service.ts).
 */
export function isHeldByBank(account: {
  bank_connection_id: string | null
  bank_connection?: { status?: string | null } | null
}): boolean {
  return account.bank_connection_id !== null && account.bank_connection?.status !== 'revoked'
}
