import type { SupabaseClient } from '@supabase/supabase-js'
import type { Transaction } from '@/types'
import { findPairableCashAccountByIban, type TransferAccount } from '@/lib/cash-accounts/service'
import { normalizeIban } from '@/lib/cash-accounts/ledger-slots'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { createLogger } from '@/lib/logger'
import { addDaysIso as addDays, daysBetweenIso } from '@/lib/dates/iso'
import { equalOre } from '@/lib/money'

const log = createLogger('own-account-detector')

export interface OwnAccountTransfer {
  /** The cash account the OTHER leg of this transfer belongs to. */
  counterCashAccountId: string
  /** BAS ledger account of the counter account (debit/credit target). */
  counterLedgerAccount: string
  /** Currency of the counter account (informational: pairing key was IBAN). */
  counterCurrency: string
  /**
   * Paired transaction id when the other leg has already been ingested.
   * Null when only this leg is present so far: the categorizer still books
   * the correct transfer entry on this side; the other leg will match when
   * it arrives.
   */
  pairTransactionId: string | null
}

/**
 * Detect that this transaction is a transfer between two of the company's own
 * cash accounts. Resolution is IBAN-based: we look up `transaction.counterparty_iban`
 * in `cash_accounts` for the same company. When it matches another account,
 * return the ledger account of the other side so the categorizer can book
 * the transfer leg.
 *
 * Returns null when:
 *   - the transaction has no counterparty IBAN (manual entries, SIE imports,
 *     older PSD2 rows before counterparty_iban capture)
 *   - the counterparty IBAN doesn't match any cash account for this company
 *   - the counterparty IBAN is the transaction's OWN IBAN (interest, fees:
 *     every same-currency row on that IBAN is the same physical account,
 *     whichever of them is live), the only matches are disabled or orphaned
 *     rows, or several candidates survive and nothing tells them apart
 *     (issue #1643: a broken reconnect leaves rows sharing the live account's
 *     IBAN, and pairing with one proposed a junk ledger as the counter)
 *
 * No amount-only heuristic fallback: silent false positives at FX boundaries
 * would mis-book legitimate external transfers as own-account moves. Two open
 * rows that carry the same kronor amount are paired by ownTransferPartner
 * below, for a proposal a person reviews and never for this one's booking.
 */
export async function detectOwnAccountTransfer(
  supabase: SupabaseClient,
  companyId: string,
  transaction: Transaction,
): Promise<OwnAccountTransfer | null> {
  const cpIban = transaction.counterparty_iban?.trim()
  if (!cpIban) return null

  const counterAccount = await findPairableCashAccountByIban(supabase, companyId, cpIban, {
    excludeCashAccountId: transaction.cash_account_id ?? null,
  })
  if (!counterAccount) return null

  // Defense-in-depth: refuse to route to a non-cash BAS account. cash_accounts
  // is constrained to BAS class 19 today but a future migration could relax it.
  if (!/^19[0-9]{2}$/.test(counterAccount.ledger_account)) {
    log.warn('counter account has non-cash ledger code: refusing to pair', {
      companyId,
      counterLedger: counterAccount.ledger_account,
    })
    return null
  }

  // Find the paired transaction on the other side, if it's already been
  // ingested. Match on (company_id, bank_connection_id of counter account,
  // opposite sign, ±2 days, unmatched).
  //
  // Within the date window the same account may carry several unrelated rows
  // of the opposite sign (a supplier payment, a payroll batch, ...). Without
  // an amount constraint the first one wins, and pairTransactionId can point
  // at a completely unrelated row. For same-currency transfers we tighten the
  // filter to the exact opposite amount. For cross-currency we can't: FX
  // converts the figure: so we fall back to the loose window and then pick
  // the candidate whose magnitude is closest to the original.
  const dateFrom = addDays(transaction.date, -2)
  const dateTo = addDays(transaction.date, 2)
  const oppositeSign = transaction.amount > 0 ? 'lt' : 'gt'
  const sameCurrency =
    transaction.currency?.toUpperCase() === counterAccount.currency?.toUpperCase()

  let q = supabase
    .from('open_bank_rows')
    .select('id, amount, date')
    .eq('company_id', companyId)
    .gte('date', dateFrom)
    .lte('date', dateTo)
    .neq('id', transaction.id)

  if (counterAccount.bank_connection_id) {
    q = q.eq('bank_connection_id', counterAccount.bank_connection_id)
  }

  if (sameCurrency) {
    // Exact opposite amount. Postgres numeric comparison handles trailing
    // zeroes consistently; bank PSD2 amounts are stored at <= 2 decimals so
    // an equality match is the right primitive here.
    q = q.eq('amount', -transaction.amount)
  } else {
    q = oppositeSign === 'lt' ? q.lt('amount', 0) : q.gt('amount', 0)
  }

  const { data: pairCandidates, error } = await q.limit(5)
  if (error) {
    log.warn('pair candidate lookup failed', {
      companyId,
      transactionId: transaction.id,
      error: error.message,
    })
  }

  // Same-currency lookup is already amount-equal so any returned row is a
  // legitimate pair. Cross-currency: pick the row whose magnitude is closest
  // to the original, which beats taking whatever DB ordering returns first
  // when multiple unrelated rows fall inside the window.
  type PairCandidate = { id: string; amount: number | string; date: string }
  const candidates = ((pairCandidates ?? []) as PairCandidate[]).filter(p => p.id !== transaction.id)
  let pair: PairCandidate | null = null
  if (candidates.length > 0) {
    if (sameCurrency) {
      pair = candidates[0]
    } else {
      const target = Math.abs(transaction.amount)
      pair = candidates.reduce<PairCandidate | null>((best, c) => {
        if (best === null) return c
        const cAbs = Math.abs(Number(c.amount) || 0)
        const bestAbs = Math.abs(Number(best.amount) || 0)
        return Math.abs(cAbs - target) < Math.abs(bestAbs - target) ? c : best
      }, null)
    }
  }

  return {
    counterCashAccountId: counterAccount.id,
    counterLedgerAccount: counterAccount.ledger_account,
    counterCurrency: counterAccount.currency,
    pairTransactionId: pair?.id ?? null,
  }
}

/**
 * How many days apart the two rows of one transfer may be dated: the two
 * banks book a transfer made in the evening or over a day's end on each its
 * own side of it.
 */
export const OWN_TRANSFER_DAYS_APART = 1

/** An open bank row as the pair rule reads it. */
export interface OwnTransferLeg {
  id: string
  date: string
  amount: number
  currency?: string | null
  cash_account_id?: string | null
  counterparty_iban?: string | null
}

/** One bank account: the same row or ledger, or two rows of one IBAN and currency (a reconnect's twin). */
function sameOwnAccount(
  a: string | null | undefined,
  b: string | null | undefined,
  accounts: ReadonlyMap<string, TransferAccount>,
): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const one = accounts.get(a)
  const other = accounts.get(b)
  if (!one || !other) return false
  return one.ledger === other.ledger || (one.physicalKey !== null && one.physicalKey === other.physicalKey)
}

/**
 * Whether the bank names someone else than `account` as the row's other
 * side. Few rows carry the IBAN; one that does is never another transfer.
 */
function namesAnotherAccount(leg: OwnTransferLeg, account: TransferAccount): boolean {
  const named = normalizeIban(leg.counterparty_iban)
  return named !== null && named !== account.iban
}

/**
 * The other row of the transfer between two of the company's own accounts
 * that `row` is one side of, or null. The one rule for "these two bank rows
 * are one transfer": the exact opposite kronor amount, dated at most
 * OWN_TRANSFER_DAYS_APART days apart, on another of the company's accounts a
 * transfer may be proposed between (CounterLegTopology.transferAccounts), and
 * unique both ways: no other open row could be either one's other side.
 *
 * Two rows on each their side of New Year are no pair: one verifikat carries
 * one date, so one of the accounts would differ from its bank on 31 December.
 *
 * `openRows` is every open row of the company that could rival the pair:
 * both signs of the amount, two such reaches around the row's date, on
 * every account. A row on a card, on a clearing account, or on no known
 * account is never half of a pair but rivals one: the money may have gone
 * there instead.
 *
 * Two equal amounts can still meet by chance, so what rests on this is a
 * proposal a person reviews, never a booking.
 */
export function ownTransferPartner<R extends OwnTransferLeg>(
  row: OwnTransferLeg,
  openRows: readonly R[],
  accounts: ReadonlyMap<string, TransferAccount>,
): R | null {
  const otherSides = (leg: OwnTransferLeg): R[] =>
    openRows.filter(
      (other) =>
        other.id !== leg.id &&
        isKronorCurrency(other.currency) &&
        equalOre(Number(other.amount), -Number(leg.amount)) &&
        Math.abs(daysBetweenIso(leg.date, other.date)) <= OWN_TRANSFER_DAYS_APART &&
        !sameOwnAccount(leg.cash_account_id, other.cash_account_id, accounts),
    )

  if (!isKronorCurrency(row.currency) || equalOre(Number(row.amount), 0)) return null
  const own = accounts.get(row.cash_account_id ?? '')
  const [partner, ...rivals] = own ? otherSides(row) : []
  if (!own || !partner || rivals.length > 0) return null
  const counter = accounts.get(partner.cash_account_id ?? '')
  if (!counter || namesAnotherAccount(row, counter) || namesAnotherAccount(partner, own)) return null
  if (row.date.slice(0, 4) !== partner.date.slice(0, 4)) return null
  const back = otherSides(partner)
  return back.length === 1 && back[0].id === row.id ? partner : null
}
