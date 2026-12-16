import type { EntityType } from '@/types'
import type { ResultAppropriationTarget } from '@/lib/core/bookkeeping/result-appropriation-service'
import { resultClosingAccounts, retainedResultAccount } from '@/lib/company/entity-type'
import { isZeroOre, roundOre } from '@/lib/money'
import type { OpeningBalanceDifference } from './types'

/**
 * Which opening-balance differences are last year's result moved in the
 * file's #IB, the omföring an import books itself (sie-result-transfer.ts).
 * Client-safe, so the several-file import (sie-batch.ts) lets through
 * exactly the differences the job resolves, by the same rule.
 */

/** The form's accounts the omföring moves between. */
export interface ResultAccounts {
  /** Årets resultat (aktiebolag 2099). */
  result: string
  /** Where the close carries it (aktiebolag 2098). */
  carry: string
  /** Balanserat resultat (aktiebolag 2091). */
  retained: string
}

/** The omföring the file's #IB has made: where to, and what moves off the result account. */
export interface FileResultTransfer {
  to: ResultAppropriationTarget
  account: string
  /** Credit-positive, as the year-end plan states it: a profit moved off is > 0. */
  net: number
}

/**
 * The legal form's accounts the omföring moves between, or null for a form
 * that carries no result forward on an account of its own (enskild firma).
 */
export function resultTransferAccounts(entityType: EntityType): ResultAccounts | null {
  const { closing, priorYearCarry } = resultClosingAccounts(entityType)
  if (!priorYearCarry) return null
  return { result: closing, carry: priorYearCarry, retained: retainedResultAccount(entityType) }
}

/**
 * The omföring the file's #IB has made and the books have not, read off the
 * opening-balance differences (compareOpeningBalances): exactly two accounts
 * differ, the result account and the carry or balanserat resultat account,
 * by the same amount the opposite way. Null for any other set.
 */
export function fileResultTransfer(
  differences: readonly OpeningBalanceDifference[],
  accounts: ResultAccounts,
): FileResultTransfer | null {
  if (differences.length !== 2) return null
  const result = differences.find((row) => row.account === accounts.result)
  const other = differences.find((row) => row.account !== accounts.result)
  if (!result || !other) return null
  const to = other.account === accounts.carry ? 'carry' : other.account === accounts.retained ? 'retained' : null
  if (!to || !isZeroOre(roundOre(result.difference + other.difference))) return null
  // books minus file, debit-positive: a profit the books still carry is a
  // credit the file no longer has there, a negative difference.
  return { to, account: other.account, net: roundOre(-result.difference) }
}
