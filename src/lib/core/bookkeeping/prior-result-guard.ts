import { roundOre, ORE_TOLERANCE } from '@/lib/bokslut/rounding'
import { isAretsResultatAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { formatCurrency } from '@/lib/utils'
import type { ResultAppropriationPreview, TrialBalanceRow } from '@/types'

/**
 * Year-end guards on the form's "årets resultat" account (aktiebolag 2099,
 * ideell förening 2069; an enskild firma closes straight into 2010 and has no
 * such account). BAS: the account only ever holds the current year's result;
 * last year's result is moved off at year start and disposed after the annual
 * meeting (swedish-year-end-closing, pitfalls-and-rates.md 5).
 */

/**
 * Balance on the result account before the closing entry, credit-positive
 * (0 when within ORE_TOLERANCE or absent).
 *
 * Before a close this must be zero. A balance means a prior year's result is
 * still sitting there, typically carried in by imported opening balances that
 * no Accounted year-end ever moved. Closing on top of it adds this year's
 * result to it, and the balance sheet's "Årets resultat" then no longer
 * matches the income statement (PostHog PH 120).
 */
export function resultAccountLeftover(
  rows: Pick<TrialBalanceRow, 'account_number' | 'closing_debit' | 'closing_credit'>[],
  resultAccount: string,
): number {
  const row = rows.find((r) => r.account_number === resultAccount)
  if (!row) return 0
  const net = roundOre(row.closing_credit - row.closing_debit)
  return Math.abs(net) < ORE_TOLERANCE ? 0 : net
}

/**
 * How much of the carried-in prior result the automatic omföring still has to
 * move, credit-positive like `ibNet`, given the net effect on the result
 * account of dispositions the owner already booked by hand in the same period
 * (`handBookedNet`, also credit-positive).
 *
 * Returns 0 when the hand bookings already moved it all, or moved more than was
 * carried in (never add an omföring on top of that), and never more than was
 * carried in: a hand booking in the same direction as the carry is not a
 * disposition of it. Without this the omföring duplicated a disposition the
 * owner had booked before running the close (PostHog PH 108).
 */
export function remainingCarry(ibNet: number, handBookedNet: number): number {
  if (Math.abs(ibNet) < ORE_TOLERANCE) return 0
  const remaining = roundOre(ibNet + handBookedNet)
  if (Math.abs(remaining) < ORE_TOLERANCE) return 0
  if (Math.sign(remaining) !== Math.sign(ibNet)) return 0
  if (Math.abs(remaining) > Math.abs(ibNet)) return ibNet
  return remaining
}

/**
 * The case remainingCarry clamps to 0: how much MORE than the carried-in
 * prior result the period's dispositions moved off the result account,
 * credit-positive and so of the opposite sign to `ibNet` (a profit moved off
 * twice leaves a debit). 0 when they moved at most what was carried in.
 */
export function overMovedCarry(ibNet: number, handBookedNet: number): number {
  if (Math.abs(ibNet) < ORE_TOLERANCE) return 0
  const left = roundOre(ibNet + handBookedNet)
  if (Math.abs(left) < ORE_TOLERANCE || Math.sign(left) === Math.sign(ibNet)) return 0
  return left
}

/**
 * What the result account holds besides this year's result, credit-positive
 * (0 within ORE_TOLERANCE): its balance before the closing entry less the
 * year's result already closed onto it by hand through 899x (Dr 8999 /
 * Cr 2099 for a profit; imported ledgers carry the previous system's own
 * resultatavslut). The resultaträkning leaves 899x out, so after a correct
 * close the account holds exactly the year's result and this is 0.
 */
export function resultAccountResidual(
  rows: Pick<TrialBalanceRow, 'account_number' | 'closing_debit' | 'closing_credit'>[],
  resultAccount: string,
): number {
  let net = 0
  for (const row of rows) {
    // The result account's balance, less what a hand closing credited to it:
    // that closing debited 899x by the same amount.
    if (row.account_number === resultAccount || isAretsResultatAccount(row.account_number)) {
      net += row.closing_credit - row.closing_debit
    }
  }
  const residual = roundOre(net)
  return Math.abs(residual) < ORE_TOLERANCE ? 0 : residual
}

/**
 * The prior result moved off the result account more than it was, as far as
 * the account still shows it, credit-positive; 0 when not. Needs both signals
 * with the same sign: `overMoved` (overMovedCarry) says dispositions moved
 * more than the carry, and `residual` (resultAccountResidual) says the account
 * still holds something that is not this year's result. The smaller is the
 * excess: the dispositions bound what can have been moved too often, and the
 * residual is what a correction entry still has to move back. movedOffCarry
 * does not count a correction as a disposition, so the residual is what clears
 * once one is booked; and a hand closing booked in the same verifikat as a
 * disposition inflates `overMoved` but not the residual.
 */
export function overDisposedAmount(overMoved: number, residual: number): number {
  if (overMoved === 0 || residual === 0 || Math.sign(overMoved) !== Math.sign(residual)) return 0
  return Math.abs(residual) < Math.abs(overMoved) ? residual : overMoved
}

/**
 * Whether the result account still holds exactly what is left to move of the
 * prior result: `remaining` (remainingCarry) against `residual`
 * (resultAccountResidual), both credit-positive. They differ when part of the
 * result left the account without touching the carry or balanserat resultat (a
 * dividend booked Dr 2099 / Cr 2898), which movedOffCarry does not count. An
 * omföring of `remaining` would then move more than is there, and this year's
 * result would close onto the difference.
 */
export function carryStandsOnAccount(remaining: number, residual: number): boolean {
  return Math.abs(roundOre(remaining - residual)) < ORE_TOLERANCE
}

/**
 * What a year's own verifikat booked on the result account, credit-positive:
 * the ingående balans is left out, and so is the year's result closed onto the
 * account by hand through 899x (resultAccountResidual). Null when no verifikat
 * touches the account.
 */
export function bookedOnResultAccount(
  rows: Pick<TrialBalanceRow, 'account_number' | 'period_debit' | 'period_credit'>[],
  resultAccount: string,
): number | null {
  const row = rows.find((r) => r.account_number === resultAccount)
  if (!row?.period_debit && !row?.period_credit) return null
  return resultAccountResidual(
    rows.map((r) => ({
      account_number: r.account_number,
      closing_debit: r.period_debit,
      closing_credit: r.period_credit,
    })),
    resultAccount,
  )
}

/**
 * Why the close refuses an omföring the next year's result account will not
 * hold (ResultAppropriationPreview.mismatch), with the amounts and the way
 * out; null when it holds it. The way out is the BAS order: the result goes
 * 2099 to 2098 at year start and is disposed of from there (a dividend 2098 to
 * 2898), so once the booking goes against the carry account the omföring moves
 * the right amount (swedish-year-end-closing, closing-process.md, AB equity
 * flow).
 */
export function resultMismatchSentences(
  omforing: Pick<ResultAppropriationPreview, 'from_account' | 'to_account' | 'amount' | 'mismatch'>,
): { sv: string; en: string } | null {
  const { from_account: from, to_account: to, amount, mismatch } = omforing
  if (!mismatch) return null
  return {
    sv:
      `Bokslutet flyttar ${formatCurrency(amount)} från konto ${from} Årets resultat till ${to} i nästa räkenskapsår, men kontot visar då ${formatCurrency(mismatch.on_account)}. ` +
      `${formatCurrency(mismatch.booked_directly)} är redan bokfört direkt mot ${from} i det året, till exempel som utdelning. ` +
      `Rätta den bokningen så att den går mot ${to} i stället för ${from}, och gör sedan bokslutet. Du hittar den i huvudboken för konto ${from}.`,
    en:
      `The year-end closing moves ${amount} SEK from account ${from} to ${to} in the next fiscal year, but the account will then show ${mismatch.on_account} SEK. ` +
      `${mismatch.booked_directly} SEK is already booked straight against ${from} in that year, for example as a dividend. ` +
      `Correct that voucher so that it goes against ${to} instead of ${from}, then run the closing. It is in the general ledger of account ${from}.`,
  }
}

/** One live journal entry in the period, with its lines on the equity accounts. */
export interface CarryEntry {
  sourceType: string | null
  /** e.g. "A12", for logs and messages. */
  voucher: string
  lines: Array<{ account_number: string; debit_amount: number | string; credit_amount: number | string }>
}

/** Entries the year-end machinery writes that never dispose of a carried result. */
const NOT_A_DISPOSITION = new Set(['opening_balance', 'year_end', 'storno'])

/** Whether an entry of this source can move a carried result: not one the year-end machinery writes, nor a storno. */
export function isDispositionSource(sourceType: string | null): boolean {
  return !NOT_A_DISPOSITION.has(sourceType ?? '')
}

/**
 * Credit-positive amount the period's live entries moved off the carried-in
 * prior result (`ibNet`): the automatic omföring (result_appropriation) and
 * dispositions booked by hand, meaning entries that also touch one of
 * `dispositionAccounts` (the carry or balanserat resultat account).
 *
 * Only result-account lines that go against the carry count. A hand-booked
 * disposition often also re-homes this year's result onto the same account in
 * the same verifikat (PostHog PH 108: Dr 2069 for last year's result and
 * Cr 2069 for this year's), and that line is not a disposition of the
 * carry. A voided entry counts as none: the original is not live and its
 * storno is excluded.
 */
export function movedOffCarry(
  entries: CarryEntry[],
  resultAccount: string,
  dispositionAccounts: string[],
  ibNet: number,
): { net: number; vouchers: string[] } {
  if (Math.abs(ibNet) < ORE_TOLERANCE) return { net: 0, vouchers: [] }
  let net = 0
  const vouchers: string[] = []
  for (const entry of entries) {
    if (!isDispositionSource(entry.sourceType)) continue
    const isOmforing = entry.sourceType === 'result_appropriation'
    if (!isOmforing && !entry.lines.some((l) => dispositionAccounts.includes(l.account_number))) continue
    let moved = 0
    for (const line of entry.lines) {
      if (line.account_number !== resultAccount) continue
      // A profit is carried as a credit and moved off with a debit; a loss the other way.
      moved += ibNet > 0 ? -Number(line.debit_amount) : Number(line.credit_amount)
    }
    if (Math.abs(moved) >= ORE_TOLERANCE) {
      net += moved
      vouchers.push(entry.voucher)
    }
  }
  return { net: roundOre(net), vouchers }
}
