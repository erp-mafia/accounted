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
 * again, which moves them back. A connection left so before the newer one's
 * save took it over is found from its own side when its read stops on an
 * account bound elsewhere (takenOverBy, ./feed.ts).
 */
import { aggregatorOf } from '@/lib/bank-sync/aggregator'
import { isSyncedAccount } from '@/lib/bank-sync/mirror-card-account'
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


/** A cash account, as the binding of a bank account to the connection that feeds it (cash_accounts). */
export interface BoundAccount {
  bank_connection_id: string | null
  iban: string | null
  currency: string | null
  enabled: boolean | null
}

/**
 * The other live Open Payments connection that has taken over every account
 * this one reads: each of them is bound to it (its cash account routes the
 * account there), and it reads each of them (openPaymentsRowsTakenOver). The
 * connection a reconnect under another name of the bank left behind once the
 * newer one's accounts were saved: nothing is left for it to read, and saving
 * its own choice again would move the accounts back. Null when no single
 * connection holds them all. Only an active one does: one in error may be
 * about to expire, and an expired one reads nothing, and then saving this
 * one's choice is what brings the feed back. Every account this one reads
 * counts, as the feed reads it (isSyncedAccount: an unmarked one too).
 */
export function takenOverBy(input: {
  row: HandoverCandidate & { status: string }
  live: ReadonlyArray<HandoverCandidate & { status: string }>
  bound: readonly BoundAccount[]
}): string | null {
  const own = (Array.isArray(input.row.accounts_data) ? input.row.accounts_data : []).filter((account) => account && isSyncedAccount(account))
  for (const holder of input.live) {
    if (holder.id === input.row.id || aggregatorOf(holder) !== 'open_payments' || holder.status !== 'active') continue
    const reads = (Array.isArray(holder.accounts_data) ? holder.accounts_data : []).filter((account) => account?.enabled === true)
    if (openPaymentsRowsTakenOver({ reads, live: [input.row] }).length === 0) continue
    const boundThere = new Set(input.bound
      .filter((cash) => cash.bank_connection_id === holder.id && cash.enabled === true)
      .map(physicalAccountKey)
      .filter((key): key is string => key !== null))
    if (own.every((account) => {
      const key = physicalAccountKey(account)
      return key !== null && boundThere.has(key)
    })) return holder.id
  }
  return null
}
