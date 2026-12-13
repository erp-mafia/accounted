/**
 * Which Enable Banking connections an Open Payments connection takes over
 * once its accounts are chosen (supersede_enable_banking_connection: the old
 * row hands over its transactions and cash-account claims and is revoked).
 *
 * The switch used to know only the row its door named: replace_connection_id,
 * carried from the Byt button through the attempt and finalize to the account
 * choice. Every door that does not name it (Koppla bank, a resumed flow
 * started over, an agent's start, a payments link) and every hop that drops
 * it left the old row live beside the new one: two connections reading the
 * same account, the old one still offering the switch. So the handover is
 * also read from the accounts themselves: an Enable Banking row whose every
 * account it reads is now read by the Open Payments row (same IBAN and
 * currency) has nothing left to do. A row that still reads an account the
 * new one does not, or an account without an IBAN, stays live, so no account
 * loses its feed unless the person chose the switch. The row a switch names
 * is handed over as before, whatever it reads.
 *
 * The same holds for another Open Payments connection of the same accounts
 * (openPaymentsRowsTakenOver). supersede_bank_connections looks for the
 * bank's older rows by name, so one made under another name of the bank (a
 * bank group and its savings bank, a bank and its brand) stayed live with
 * nothing left to read, and its message asked the person to save its accounts
 * again, which moves them back.
 */
import { aggregatorOf } from '@/lib/bank-sync/aggregator'
import { physicalAccountKey } from '@/lib/cash-accounts/ledger-slots'
import type { BankFeedAccount } from './sync'

export interface HandoverCandidate {
  id: string
  aggregator?: string | null
  accounts_data?: BankFeedAccount[] | null
}

/** The accounts the Open Payments row reads after the choice. */
type Reads = ReadonlyArray<Pick<BankFeedAccount, 'iban' | 'currency'>>

/** Whether a row reads something, and every account it reads is among `reads`; one without an IBAN never is. */
function readsNothingElse(row: HandoverCandidate, reads: Reads): boolean {
  const covered = new Set(reads.map(physicalAccountKey).filter((key): key is string => key !== null))
  const own = (Array.isArray(row.accounts_data) ? row.accounts_data : []).filter((account) => account?.enabled === true)
  return own.length > 0 && own.every((account) => {
    const key = physicalAccountKey(account)
    return key !== null && covered.has(key)
  })
}

export function enableBankingRowsTakenOver(input: {
  reads: Reads
  /** The Enable Banking row a switch named, if any. */
  replaced: string | null
  /** The company's other live connections (any service). */
  live: readonly HandoverCandidate[]
}): string[] {
  return input.live
    .filter((row) => aggregatorOf(row) === 'enable_banking')
    .filter((row) => row.id === input.replaced || readsNothingElse(row, input.reads))
    .map((row) => row.id)
}

/**
 * The live states past the account step, and an expired one (which may never
 * have got past it: then it reads nothing, and ending it takes nothing). One
 * at the account step ('pending_selection') reads none yet.
 */
const ACCOUNTS_CHOSEN: ReadonlySet<string> = new Set(['active', 'error', 'expired'])

/**
 * The other Open Payments rows a saved connection leaves nothing to read,
 * whatever the bank is called and whichever was made first: the connection
 * the person saved last is the one that reads the accounts.
 */
export function openPaymentsRowsTakenOver(input: {
  reads: Reads
  /** The company's other live connections (any service). */
  live: ReadonlyArray<HandoverCandidate & { status: string }>
}): string[] {
  return input.live
    .filter((row) => aggregatorOf(row) === 'open_payments' && ACCOUNTS_CHOSEN.has(row.status))
    .filter((row) => readsNothingElse(row, input.reads))
    .map((row) => row.id)
}
