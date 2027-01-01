/**
 * Which accounts a supplier invoice's cost lands on, and how that compares
 * with the supplier's earlier invoices: what an attester reads before the
 * yes, the same wherever the yes is given (the app, the mail's link).
 *
 * The accounts are the invoice's rows, unless the verifikat that booked it no
 * longer holds one of them (it was corrected in the books): then they are the
 * verifikat's own cost lines, since the ledger is what the attest is about.
 *
 * Pure: the reads are decision-facts.ts.
 */
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { ORE_ROUNDING_ACCOUNT, roundOre } from '@/lib/money'
import { importBasisAccounts, isBasisOffsetAccount, reverseChargeBasisAccounts } from '@/lib/vat/moms-box-mapping'

/** One account the cost lands on, with how much of the invoice, in the currency it is read in. */
export interface CostAccount {
  account: string
  amount: number
}

/** The invoice's cost accounts and what they were read off: its rows (in its currency), or the verifikat (SEK). */
export interface CostAccounts {
  from: 'rows' | 'verifikat'
  /** The largest first; empty when nothing says. */
  accounts: CostAccount[]
}

/** An invoice row as the account is read off it. */
export interface CostRow {
  account_number: string | null
  line_total: number | string | null
  /** With a periodisering the registration books this account instead (17xx, 29xx). */
  accrual_balance_account?: string | null
}

/** A posted line of the verifikat that booked the invoice (SEK). */
export interface CostLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
}

/**
 * How the account compares with the supplier's earlier booked invoices:
 *   - same: the latest `count` of them landed on it too;
 *   - differs: the latest one landed on `usual` instead;
 *   - first: the supplier has no earlier booked invoice.
 */
export type AccountReason = { kind: 'same'; count: number } | { kind: 'differs'; usual: string } | { kind: 'first' }

/** The earlier invoices compared with, at most: "som de 6 senaste" never counts further back. */
export const EARLIER_INVOICES_READ = 6

/** The account groups of a registration that are not its cost: the skuld (24xx) and the moms (26xx). Öresavrundningen is left out beside them. */
const NOT_COST_GROUPS = [resolveAccountRole(PINNED_JURISDICTION, 'accounts_payable'), resolveAccountRole(PINNED_JURISDICTION, 'input_vat')].map((account) => account.slice(0, 2))
/** The accounts that carry the declaration's basis beside the cost, on a verifikat with the pair's offset. */
const BASIS_ACCOUNTS: ReadonlySet<string> = new Set([...reverseChargeBasisAccounts(), ...importBasisAccounts()])

function sumByAccount(entries: ReadonlyArray<readonly [string, number]>): CostAccount[] {
  const sums = new Map<string, number>()
  for (const [account, amount] of entries) sums.set(account, (sums.get(account) ?? 0) + amount)
  return [...sums]
    .map(([account, amount]) => ({ account, amount: roundOre(amount) }))
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || a.account.localeCompare(b.account))
}

/** The accounts the invoice's cost lands on. */
export function costAccountsOf(rows: readonly CostRow[], posted: readonly CostLine[] | null = null): CostAccounts {
  const named = rows.filter((row): row is CostRow & { account_number: string } => Boolean(row.account_number) && row.account_number !== ORE_ROUNDING_ACCOUNT)
  const onVerifikat = posted ? new Set(posted.map((line) => line.account_number)) : null
  const stands = !onVerifikat || named.every((row) => onVerifikat.has(row.accrual_balance_account ?? row.account_number))
  if (!posted || (named.length > 0 && stands)) {
    return { from: 'rows', accounts: sumByAccount(named.map((row) => [row.account_number, Number(row.line_total) || 0])) }
  }
  const hasBasisPair = posted.some((line) => isBasisOffsetAccount(line.account_number))
  const isCost = (account: string) =>
    account !== ORE_ROUNDING_ACCOUNT &&
    !NOT_COST_GROUPS.some((group) => account.startsWith(group)) &&
    !isBasisOffsetAccount(account) &&
    !(hasBasisPair && BASIS_ACCOUNTS.has(account))
  const accounts = sumByAccount(
    posted
      .filter((line) => isCost(line.account_number))
      .map((line) => [line.account_number, (Number(line.debit_amount) || 0) - (Number(line.credit_amount) || 0)] as const),
  ).filter((entry) => entry.amount > 0)
  return { from: 'verifikat', accounts }
}

/**
 * The reason, from the main account (the largest) of the invoice and of each
 * earlier one, newest first. Null when the invoice names no account.
 */
export function accountReasonOf(account: string | null, earlier: readonly string[]): AccountReason | null {
  if (!account) return null
  const latest = earlier.slice(0, EARLIER_INVOICES_READ)
  if (latest.length === 0) return { kind: 'first' }
  if (latest[0] !== account) return { kind: 'differs', usual: latest[0] }
  const broken = latest.findIndex((other) => other !== account)
  return { kind: 'same', count: broken === -1 ? latest.length : broken }
}
