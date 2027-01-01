/**
 * Booking-time duplicate guard for bank transactions.
 *
 * Why this exists
 * ---------------
 * A bank account's transactions can land in the `transactions` table twice: a
 * CSV import on top of a PSD2 sync, or a re-sync whose external_id drifted (see
 * the import dedup in lib/transactions/ingest.ts). Import-time dedup is
 * best-effort and can miss. The cosmetic cost of a missed duplicate is a second
 * row in the "Att bokföra" list. The REAL cost is booking BOTH copies: that
 * creates two verifikationer for one affärshändelse, double-counts the
 * cost/income, and is felaktig bokföring under BFL (the second verifikat has no
 * underlying event). Rättelse would then require storno, not deletion.
 *
 * This guard runs at booking time. Before a transaction becomes a verifikat it
 * looks for ANOTHER transaction in the same company that is already booked and
 * shares this one's (date, amount, cash account). If found, the caller surfaces
 * it as a WARNING: never a hard block, because genuinely repeated
 * same-(date,amount) payments do occur (e.g. several identical Swish transfers
 * in one day). The user confirms with force=true after reviewing the candidate.
 *
 * Identity beats content: two rows of ONE feed that its ids prove to be two
 * entries are never twins, however alike they look (idsProveDistinctBookings
 * in lib/transactions/external-id.ts): two Stripe balance-transaction ids,
 * two bank-feed rows booked on different days or carrying two bank ids
 * (crm#1312: a second Swish batch of the same ticket price), two rows of one
 * uploaded bank file. Nor are two rows whose balances after them, as the bank
 * reports them, differ, from any channel, when each is the balance after that
 * row alone and not a day's closing balance (balancesProveDistinctMovements).
 * The guard is for one movement stored twice, which is a cross-channel pair
 * (a bank file on top of the feed, a hand-entered row, a reconnected bank) or
 * a same-feed copy the ids cannot tell apart (a repeated bank id, an old id
 * format, a second upload); those, and a voucher with no transaction behind
 * it, are judged on content exactly as before.
 *
 * Mirrors the invoice-side `detectDuplicatePaymentVoucher`
 * (lib/invoices/duplicate-payment-detection.ts), but keyed on an already-booked
 * sibling TRANSACTION rather than a manually-posted journal entry.
 *
 * A read that fails is never the answer "no duplicate". Each half throws when
 * it found nothing and could not read everything it needed, and a candidate it
 * did find is still returned. What a missing answer means is the door's to
 * say: a person's booking goes on and its decision record says the check
 * could not be made, a booking nobody asked for (a rule, an automatic
 * payment match) is left for a person.
 *
 * Units: every amount comparison in this file happens in SEK. See
 * {@link resolveTransactionAmountSek} for why, and for what happens when a bank
 * line cannot be expressed in SEK at all.
 */
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { SupabaseClient } from '@supabase/supabase-js'
import { equalOre, roundOre, sumOre } from '@/lib/money'
import { isKronorCurrency, resolveSekAmountOrNull, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import {
  compareById,
  fetchEntriesWithAccountLines,
  fetchEntryLines,
  type AccountLinesEntry,
  type EntryLinesQuery,
} from '@/lib/bookkeeping/entry-lines'
import { getPrimaryJournalEntryId } from '@/lib/transactions/is-booked'
import { idsProveDistinctBookings, type TransactionIdentity } from '@/lib/transactions/external-id'
import { BANK_LEG_ROOM_TOLERANCE, holdersOnAccount, readBankLegHolders } from '@/lib/transactions/voucher-bank-leg'
import { isAccountNumber } from '@/lib/invariants/account-number'
import { sameCashAccount } from '@/lib/cash-accounts/ledger-slots'
import { readPhysicalKeysStrict } from '@/lib/cash-accounts/twins'
import { dbError } from '@/lib/errors/db-error'
import { chunk } from '@/lib/utils'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { createLogger } from '@/lib/logger'
import { readSecondLegs } from '@/lib/reconciliation/second-leg'
import { feedBookingOnAccount, type BookedFromRow } from '@/lib/bookkeeping/feed-booking-on-account'
import type { TransactionMethod } from '@/types'
import { startedAhead } from '@/lib/concurrency'
import { firstCandidate } from '@/lib/transactions/first-candidate'

const log = createLogger('transactions/booking-duplicate-detection')

/** Integer öre: representation-agnostic amount key (mirrors the ingest dedup). */
function toOre(amount: number | string): number {
  return Math.round(Number(amount) * 100)
}

/** The `transactions` columns needed to state a bank line's amount in SEK. */
export interface TransactionAmountFields {
  /** `transactions.amount`, denominated in `currency`: NOT necessarily SEK. */
  amount: number | string
  /**
   * `transactions.currency`. REQUIRED, not optional, on purpose: an optional
   * field reads as `undefined` for any caller that projects a narrow column
   * list instead of `select('*')`, `undefined` would have to be defaulted to
   * SEK, and that default silently switches off the FX half of this guard for
   * exactly the rows it exists to catch. Required turns that mistake into a
   * compile error at every call site. Null is fine and means SEK: it is
   * PostgREST's shape for the column's 'SEK' default.
   */
  currency: string | null
  /** `transactions.amount_sek`: `amount` converted at ingest. Null = no rate stored. */
  amount_sek?: number | string | null
  /** `transactions.exchange_rate`: SEK per 1 unit of `currency`. */
  exchange_rate?: number | string | null
}

/**
 * A bank line's magnitude in SEK, or null when it cannot be established.
 *
 * WHY THIS EXISTS. `transactions.amount` is denominated in
 * `transactions.currency`, while `journal_entry_lines.debit_amount` /
 * `credit_amount` are ALWAYS SEK: lib/bookkeeping/currency-utils.ts converts the
 * foreign figure to SEK for those columns and then stamps `currency` +
 * `amount_in_currency` onto the SAME line as metadata describing the source
 * DOCUMENT. So `journal_entry_lines.currency` is a label, never evidence that
 * the debit/credit figure is in that currency, and any guard shaped like "the
 * currencies match, so the amounts are comparable" passes on precisely the FX
 * rows it exists to catch. Comparing a raw EUR `transactions.amount` against a
 * leg got it wrong twice over: it never matched the real EUR twin (so a foreign
 * affärshändelse could be booked a second time with nothing objecting, BFL 5 kap
 * 1-2 §: one affärshändelse, one verifikation), and it did match unrelated SEK
 * vouchers of the same magnitude.
 *
 * BASIS: SEK, for both halves of this file, because it is the only unit both
 * sides can always reach. Note the deliberate asymmetry with
 * `ledgerLineAmountIn()` in lib/reconciliation/bank-reconciliation.ts, which
 * resolves ledger lines in the ACCOUNT's currency: there the whole statement
 * being reconciled is foreign, whereas here the twin being hunted is usually an
 * ordinary SEK verifikat (an invoice marked paid, a salary payout, a
 * hand-posted entry) that carries no `amount_in_currency` at all. Comparing in
 * EUR would resolve every one of those to null and reopen the double-booking
 * hole this guard exists to close.
 *
 * Returning null rather than falling back to the raw foreign number (which is
 * what `resolveSekAmount()` in currency-utils does, tolerably, for a line
 * amount that only has to balance against itself) is the whole point: guessing
 * the unit IS the bug. Mirrors `resolveSekAmountOrNull()` in
 * lib/bookkeeping/mapping-engine.ts, which draws the same line for the same
 * reason. Callers must treat null as "could not verify", never as "no match".
 */
export function resolveTransactionAmountSek(tx: TransactionAmountFields): number | null {
  const amount = Number(tx.amount)
  if (!Number.isFinite(amount)) return null

  // SEK rows short-circuit before any FX field is read, so a SEK-only company
  // behaves exactly as it did before this guard learned about currencies.
  const currency = (tx.currency || 'SEK').toUpperCase()
  if (currency === 'SEK') return roundOre(Math.abs(amount))

  if (tx.amount_sek != null) {
    const sek = Number(tx.amount_sek)
    if (Number.isFinite(sek)) return roundOre(Math.abs(sek))
  }
  if (tx.exchange_rate != null) {
    const rate = Number(tx.exchange_rate)
    if (Number.isFinite(rate) && rate > 0) return sekOfForeign(Math.abs(amount), rate)
  }

  // Non-SEK row carrying neither a converted amount nor a rate: the shape a row
  // gets when the Riksbanken lookup failed at ingest (lib/currency/riksbanken.ts
  // deliberately inserts without amount_sek rather than inventing a rate).
  return null
}

/** An already-booked transaction OR voucher that looks like the same real movement. */
export interface BookedDuplicateCandidate {
  /**
   * The already-booked twin TRANSACTION, or `null` when the duplicate is a
   * ledger-only voucher (a payment/payout booked straight to the cash account
   * with no transaction row behind it: see detectLedgerDuplicateVoucher). Set
   * by the sibling detector, and ALSO by the ledger detector when the matched
   * voucher's linking transaction is itself the target's twin (the
   * date-drifted duplicate-import shape): consumers must branch on this field,
   * not on which detector produced the candidate.
   */
  transaction_id: string | null
  /** Its verifikat. */
  journal_entry_id: string
  /** Human label, e.g. "A142" (voucher_series + voucher_number). */
  voucher_label: string
  entry_date: string
  description: string | null
  /**
   * ALWAYS a SEK figure or null, NEVER a foreign number: every consumer labels
   * this field "kr" (DuplicateBookingDialog renders it through the SEK-default
   * `formatCurrency()`, and the agent-path messages append "kr" verbatim).
   *
   * Ledger-voucher candidate: the matched 19xx leg's debit/credit column,
   * which is SEK by construction, so always present.
   *
   * Sibling-transaction candidate: the sibling row's OWN SEK value via the
   * strict `resolveSekAmountOrNull()` ladder (amount as-is when SEK, else
   * amount_sek, else amount * exchange_rate), signed like the row. NULL when
   * the sibling is foreign and carries neither: a foreign amount with no
   * stored rate has no SEK value, and refusing beats fabricating one on the
   * exact screen whose only question is "is this the same event?". Renderers
   * must fall back to `amount_in_currency` + `currency` and say the kr value
   * is unavailable, never print a foreign number as kronor.
   */
  amount: number | null
  /**
   * The 19xx settlement account of the voucher leg that matched, set for
   * every ledger-detected candidate (twin-linked or not) so the match action
   * can link on the exact account the voucher was booked to (a legacy
   * transaction without cash_account_id would otherwise resolve by currency
   * and can pick the wrong 19xx). Null for sibling-transaction candidates,
   * whose legs are not fetched.
   */
  account_number: string | null
  /**
   * The sibling row's own denomination when it is not SEK: uppercased ISO code
   * plus `transactions.amount` as stored (öre-rounded, signed). Both null for
   * SEK siblings and for ledger-voucher candidates (whose matched leg is SEK
   * and carries no foreign context of its own). Naming mirrors the
   * journal-entry-line currency metadata (`currency` / `amount_in_currency`,
   * lib/bookkeeping/currency-utils.ts).
   */
  currency: string | null
  amount_in_currency: number | null
  /**
   * Whether the candidate's kr figure is fully established: the two amounts
   * were brought to a common unit AND `amount` above holds a real SEK figure.
   * True for every SEK candidate and for a foreign sibling whose own stored
   * conversion states it in kronor.
   *
   * False in two shapes, both surfaced rather than silently passed: staying
   * silent would let a second verifikat be minted for one affärshändelse (BFL
   * 5 kap 1-2 §: one affärshändelse, one verifikation), while hard-blocking
   * would refuse a booking the software cannot judge, and an unbooked
   * affärshändelse breaks löpande bokföring just as surely. So the guard warns
   * and leaves the call to the user.
   *
   * - Ledger-voucher candidate: the TARGET bank line could not be stated in
   *   SEK, so no amount comparison was possible at all; the candidate matches
   *   on date + bank account + direction alone (`amount` still holds the
   *   leg's SEK figure).
   * - Sibling-transaction candidate: the öre comparison DID hold, exactly, in
   *   the shared foreign currency, but the sibling row cannot state that
   *   figure in kronor, so `amount` is null and only `amount_in_currency` +
   *   `currency` may be shown.
   */
  amount_verified: boolean
  /**
   * Why the kr figure could not be fully established. Null whenever
   * `amount_verified`. `transaction_missing_sek_value`: a non-SEK
   * `transactions` row (the target bank line for a ledger-voucher candidate,
   * the already-booked sibling for a sibling-transaction candidate) carrying
   * neither `amount_sek` nor `exchange_rate` (see
   * {@link resolveTransactionAmountSek}).
   */
  unverified_reason: 'transaction_missing_sek_value' | null
  /**
   * Set only by detectCoveringVoucher: the candidate is not the same movement
   * but a samlingsverifikat entered outside the feed that books the row's
   * account, in the row's direction, for a period holding the row's day, and
   * still has at least the row's amount that no transaction is linked to
   * (issue #101). `amount` is then what the verifikat books on the account
   * in that direction, never a figure for the row. Absent on every
   * same-movement candidate.
   */
  covering?: CoveringVoucherFacts
  /**
   * Set only for a payout of utlägg (lib/expenses/payout-duplicate.ts): the
   * verifikat is not near the transfer but has repaid exactly what the claims
   * are owed since they were bought. `amount` is then what it took off the
   * debt. Absent on every candidate the detectors here find.
   */
  repaid_debt?: true
}

/** What a covering samlingsverifikat holds on the row's account (kr, positive). */
export interface CoveringVoucherFacts {
  /** What the verifikat books on the account in the row's direction. */
  booked: number
  /** What transactions already linked to it hold of that. */
  held: number
  /** booked - held: the part no transaction is linked to, at least the row's amount. */
  unlinked: number
}

/**
 * Minimal shape of the transaction about to be booked.
 *
 * The TransactionIdentity fields (external_id, import_source,
 * bank_connection_id) let the guard tell two provider bookings apart by id
 * (idsProveDistinctBookings). Optional on purpose: a door that omits them gets
 * the content-only comparison, which can over-warn but never lets a real
 * double through.
 */
export interface BookingTarget extends TransactionAmountFields, TransactionIdentity {
  id: string
  date: string
  cash_account_id?: string | null
  /**
   * The row's settlement ledger account when the caller already resolved it:
   * the invoice-match door resolves it fail-closed
   * (lib/invoices/duplicate-payment-detection.ts). Skips the cash-account
   * lookup; undefined looks it up from cash_account_id, null scans 19xx.
   */
  settlement_account?: string | null
  /**
   * `transactions.balance_after`: the account balance the bank reports after
   * this row (balancesProveDistinctMovements). Optional like the identity
   * fields: a door that omits it gets the comparison without it.
   */
  balance_after?: number | string | null
}

/** A row as the balance rule reads it (balancesProveDistinctMovements). */
export interface BalanceRow {
  id: string
  date: string
  cash_account_id?: string | null
  balance_after?: number | string | null
}

/** The row's balance after it as a number, or null when it has none. */
function balanceOf(row: Pick<BalanceRow, 'balance_after'>): number | null {
  if (row.balance_after == null) return null
  const balance = Number(row.balance_after)
  return Number.isFinite(balance) ? balance : null
}

/**
 * Whether the row's balance is the balance after this row alone, judged by
 * the rows of its account and day: no other row there carries the same
 * balance. A bank that reports the day's closing balance on every row of
 * the day (seen on a bank feed, while the same bank's statement file carries
 * a balance per row) gives one balance to many rows, so its balance cannot
 * tell a copy from another booking. A row whose day-mates were dropped as
 * copies of a bank file's rows is still caught: the file's last row of the
 * day carries the closing balance, so the check reads every channel. Its
 * account is the scans' own (sameCashAccount): a reconnect's twin row of
 * the same IBAN and currency is the same bank account, so a bank file on
 * one twin and the feed on the other read as one account here too
 * (`physicalKeyById`, readPhysicalKeys). A row without a cash account cannot
 * be judged and does not count.
 */
function isOwnRunningBalance(
  row: BalanceRow,
  sameDayRows: readonly BalanceRow[],
  physicalKeyById: ReadonlyMap<string, string>,
): boolean {
  const balance = balanceOf(row)
  const account = row.cash_account_id
  if (balance === null || !account) return false
  const day = row.date.slice(0, 10)
  return !sameDayRows.some((other) => {
    if (other.id === row.id || !other.cash_account_id) return false
    if (!sameCashAccount(account, other.cash_account_id, physicalKeyById)) return false
    if ((other.date ?? '').slice(0, 10) !== day) return false
    const otherBalance = balanceOf(other)
    return otherBalance !== null && equalOre(otherBalance, balance)
  })
}

/**
 * True when the bank's running balance tells two rows apart: both carry the
 * balance the bank reports after them (`transactions.balance_after`), the
 * two differ by at least one öre, and each is a balance after that row alone
 * (isOwnRunningBalance over `sameDayRows`, the rows of both rows' account
 * and day carrying either balance; `physicalKeyById` makes a reconnect's
 * twin row the same account). One booking at the bank has one balance
 * after it, so two such rows of one account are two bookings, never one
 * movement stored twice.
 *
 * False whenever either side has no balance (a hand-entered row, a feed or a
 * file without balances, a door that omits the field), when the balances are
 * equal, and when either balance is shared by another row of its day (a
 * day's closing balance): the rows are then compared on content as before.
 * Text is never read here: one booking is named differently by a bank file
 * and the feed, and before and after the bank's enrichment, so a different
 * description, counterparty or reference proves nothing.
 */
export function balancesProveDistinctMovements(
  a: BalanceRow,
  b: BalanceRow,
  sameDayRows: readonly BalanceRow[],
  physicalKeyById: ReadonlyMap<string, string> = new Map(),
): boolean {
  const balanceA = balanceOf(a)
  const balanceB = balanceOf(b)
  if (balanceA === null || balanceB === null || equalOre(balanceA, balanceB)) return false
  return isOwnRunningBalance(a, sameDayRows, physicalKeyById) && isOwnRunningBalance(b, sameDayRows, physicalKeyById)
}

/** Rows per read of the balance check: two short values each travel in the GET query string. */
const BALANCE_READ_SLICE = 50
/** Past this many rows a read cannot show every row of the days asked for, and proves nothing. */
const BALANCE_READ_LIMIT = 1000

/**
 * The ids among `rows` the bank's balances tell apart from `target`
 * (balancesProveDistinctMovements). Reads, per slice of rows, the company's
 * rows of the days involved that carry one of the balances involved: the
 * only rows that can show a balance is a day's closing balance. Empty when
 * no pair's balances differ (nothing is read), and for a slice whose read
 * fails or is cut off: an unread day proves nothing, so the rows are judged
 * on content as before.
 */
export async function balancesTellApart(
  supabase: SupabaseClient,
  companyId: string,
  target: BalanceRow,
  rows: readonly BalanceRow[],
): Promise<ReadonlySet<string>> {
  const apart = new Set<string>()
  const targetBalance = balanceOf(target)
  if (targetBalance === null || !target.cash_account_id) return apart
  const differing = rows.filter((row) => {
    const balance = balanceOf(row)
    return balance !== null && !equalOre(balance, targetBalance)
  })
  for (const slice of chunk(differing, BALANCE_READ_SLICE)) {
    const subjects = [target, ...slice]
    const days = [...new Set(subjects.map((row) => row.date.slice(0, 10)))]
    const balances = [...new Set(subjects.map((row) => roundOre(balanceOf(row)!)))]
    try {
      const { data, error } = await supabase
        .from('transactions')
        .select('id, date, cash_account_id, balance_after')
        .eq('company_id', companyId)
        .in('date', days)
        .in('balance_after', balances)
        .order('id', { ascending: true })
        .limit(BALANCE_READ_LIMIT)
      if (error || !Array.isArray(data) || data.length >= BALANCE_READ_LIMIT) {
        if (error) log.warn('same-day balances unreadable: the rows are judged on content', error)
        continue
      }
      const sameDayRows = data as BalanceRow[]
      // A reconnect's twin rows are one bank account, as the scans' account
      // test reads them (sameCashAccount): read only when the rows name a
      // second cash account.
      const physicalKeyById = await readPhysicalKeysStrict(supabase, companyId, [
        target.cash_account_id,
        ...slice.map((row) => row.cash_account_id),
        ...sameDayRows.map((row) => row.cash_account_id),
      ])
      for (const row of slice) {
        if (balancesProveDistinctMovements(target, row, sameDayRows, physicalKeyById)) apart.add(row.id)
      }
    } catch (err) {
      log.warn('same-day balances unreadable: the rows are judged on content', err)
    }
  }
  return apart
}

/**
 * Same-batch siblings to exclude from booking-time duplicate detection.
 *
 * When a bulk run books several DISTINCT bank movements that happen to share a
 * (date, amount, cash account): several identical Swish transfers the user
 * explicitly selected: the second booking must NOT dedupe against the first
 * booking's freshly-created verifikat: they are separate affärshändelser. The
 * bulk driver accumulates the ids it has booked so far in THIS batch and passes
 * them here so intra-batch siblings never flag one another.
 *
 * CRITICAL: only ids created within the current batch belong here. A duplicate
 * that existed BEFORE the batch has neither its transaction id nor its voucher
 * id in these lists, so it is STILL detected and skipped. Both fields are
 * optional; the default (no exclusion) keeps single-booking callers unaffected.
 */
export interface BookingDuplicateExclusions {
  /** Sibling transaction ids booked earlier in the same bulk run. */
  excludeTransactionIds?: string[]
  /** Journal-entry ids minted earlier in the same bulk run. */
  excludeJournalEntryIds?: string[]
  /**
   * An excluded verifikat that is the second leg on the row's own account
   * (readSecondLegs) is still its duplicate: the run booked a transfer from
   * the row on the other account, and this row is the same money. Set by the
   * batch that books any row on any account (v1 batch-categorize); without it
   * every excluded verifikat is passed over.
   */
  flagSecondLegs?: boolean
}

/**
 * ± days around the target's date an already-booked SIBLING TRANSACTION may
 * sit and still be "the same" movement. A duplicate import of one real
 * movement often carries a drifted date (CSV bokföringsdag vs PSD2 valutadag,
 * a weekend in between), so an exact-date match missed exactly the twin this
 * guard exists to catch. Deliberately tighter than the voucher window below:
 * a sibling match additionally requires the exact öre amount in the same
 * currency, but adjacent-day repeated payments (Swish, weekly SaaS charges)
 * are common enough that a wide window would over-warn.
 */
const SIBLING_DUPLICATE_DATE_WINDOW_DAYS = 3

/**
 * Bank rows of one amount read inside that window: far past what a company
 * has, there so that one booking's work is bounded. A twin among the rows
 * read is still named; without one, reaching this is a check that could not
 * be made (the throw of a failed read), never "no duplicate".
 */
const SIBLING_READ_CEILING = 5000

/**
 * Find an already-booked sibling transaction sharing (date-window, amount,
 * account). Returns the single best candidate, or null.
 *
 * Booked-ness uses the full is_transaction_booked semantics
 * (lib/transactions/is-booked.ts): a bare `transactions.journal_entry_id`
 * check misses bulk-booked rows (anchored via transaction_voucher_links) and
 * multi-allocated rows (anchored via invoice_payments /
 * supplier_invoice_payments), which read as "unbooked" and made the guard
 * blind to their twins. The anchor rows are batch-fetched for the windowed
 * candidates and the candidate's verifikat resolves via
 * getPrimaryJournalEntryId.
 *
 * Account guard is the import dedup's (sameCashAccount): when BOTH sides know
 * their cash_account_id they must be one bank account, the same row or twin
 * rows of one IBAN and currency; a null on either side is treated as compatible
 * (single-account companies and un-backfilled rows behave as before).
 *
 * Identity guard mirrors the ingest identity guard: a sibling the same feed's
 * ids prove to be another entry is another movement and is skipped
 * (idsProveDistinctBookings: another Stripe balance transaction, a bank-feed
 * row of another booking day or another bank id, another row of the same
 * uploaded file). A second upload of a bank file, a bank-feed copy the ids
 * cannot separate, and every cross-channel pair still dedup on content.
 *
 * Currency guard: both sides are `transactions.amount`, each denominated in its
 * own row's `transactions.currency` (which, unlike journal_entry_lines.currency,
 * really does label the adjacent amount). The öre comparison is only
 * like-with-like once those labels agree, so a mismatch is skipped outright: a
 * 100 EUR line and a 100 SEK line on the same day are not the same
 * affärshändelse. No SEK conversion is needed or wanted for the COMPARISON;
 * comparing in the shared currency is exact, whereas routing both through
 * amount_sek would make a 100 EUR row collide with an unrelated 1150 SEK row.
 * The REPORTED `amount` is a different matter: consumers label it "kr", so it
 * is the sibling's SEK figure (or null when that cannot be established), never
 * the raw foreign number: see the resolution at the bottom.
 *
 * Throws when a read failed and no sibling was found on what could be read
 * (see the module comment). The pick is deterministic:
 * smallest date distance first (an exact-date sibling always outranks a
 * drifted one), then earliest date, then lowest id, so a re-detection under
 * force=true returns the same candidate the user reviewed.
 */
export async function detectBookedDuplicateTransaction(
  supabase: SupabaseClient,
  companyId: string,
  target: BookingTarget,
  opts?: BookingDuplicateExclusions,
): Promise<BookedDuplicateCandidate | null> {
  const targetOre = toOre(target.amount)
  if (targetOre === 0 || Number.isNaN(targetOre)) return null
  // Siblings booked earlier in this same bulk run are distinct events the user
  // selected, not duplicates: never flag one against another. Same for
  // vouchers minted earlier in the run: a bulk-booked sibling resolves its
  // verifikat via transaction_voucher_links below, so the entry-id exclusion
  // applies here too.
  const excludeTransactionIds = new Set(opts?.excludeTransactionIds ?? [])
  const excludeJournalEntryIds = new Set(opts?.excludeJournalEntryIds ?? [])
  const targetCurrency = (target.currency || 'SEK').toUpperCase()

  const targetDateMs = new Date(target.date).getTime()
  if (Number.isNaN(targetDateMs)) return null
  const siblingWindowMs = SIBLING_DUPLICATE_DATE_WINDOW_DAYS * 24 * 3600 * 1000
  const siblingLowDate = new Date(targetDateMs - siblingWindowMs).toISOString().split('T')[0]
  const siblingHighDate = new Date(targetDateMs + siblingWindowMs).toISOString().split('T')[0]

  // Same company, date inside the sibling window, one öre around the target's
  // amount, not the target row itself: page by page, up to a ceiling that says
  // it was reached (SIBLING_READ_CEILING). The read used to stop at 500 rows of
  // the week, whatever their amount, and a twin past them read as "no
  // duplicate". The öre around the amount leaves the
  // comparison itself to JS (toOre), which rounds a stored amount with more
  // than two decimals and collapses a numeric string from PostgREST
  // ("-1616.00") to the same öre as the number (-1616); currency and account
  // are matched there too. Booked-ness is resolved AFTER the fetch (see
  // below): filtering on journal_entry_id here would drop bulk-booked and
  // multi-allocated siblings whose column is NULL.
  type Row = {
    id: string
    date: string
    amount: number | string
    currency: string | null
    amount_sek: number | string | null
    exchange_rate: number | string | null
    description: string | null
    cash_account_id: string | null
    journal_entry_id: string | null
    is_booked?: boolean | null
    external_id: string | null
    import_source: string | null
    bank_connection_id: string | null
    provider_transaction_id: string | null
    bank_file_import_id: string | null
    balance_after?: number | string | null
  }
  // What could not be read, and can have hidden a sibling.
  const unread: unknown[] = []
  const noSibling = (): null => {
    if (unread.length > 0) throw unread[0]
    return null
  }
  const rows = await fetchAllRows<Row>(({ from, to }) =>
    supabase
      .from('transactions')
      .select('id, date, amount, currency, amount_sek, exchange_rate, description, cash_account_id, journal_entry_id, is_booked, external_id, import_source, bank_connection_id, provider_transaction_id, bank_file_import_id, balance_after')
      .eq('company_id', companyId)
      .gte('date', siblingLowDate)
      .lte('date', siblingHighDate)
      .gte('amount', (targetOre - 1) / 100)
      .lte('amount', (targetOre + 1) / 100)
      .neq('id', target.id)
      .order('id', { ascending: true })
      .range(from, to),
    { maxRows: SIBLING_READ_CEILING },
  )
  if (rows.length >= SIBLING_READ_CEILING) unread.push(new Error('booked sibling rows: more of one amount than one check reads'))

  const targetAccount = target.cash_account_id ?? null
  const sameMovement = rows.filter((r) => {
    if (excludeTransactionIds.has(r.id)) return false
    // Not booked by a live verifikat: open work, not a booked twin.
    if (r.is_booked === false) return false
    // Identity guard: two rows the same feed's ids prove to be two entries are
    // two movements (two Stripe fees of the same öre, two customers paying the
    // same price, two Swish payments of one ticket price), never a copy of
    // one another.
    if (idsProveDistinctBookings(target, r)) return false
    // Currency guard first: `amount` is only comparable to `amount` when both
    // rows are denominated in the same currency. Null normalises to SEK (the
    // column default), so SEK-only companies see no behaviour change.
    if ((r.currency || 'SEK').toUpperCase() !== targetCurrency) return false
    if (toOre(r.amount) !== targetOre) return false
    // Window re-check in JS (the query already ranged on date): keeps the
    // window authoritative in one place and drops rows with unparseable dates.
    const rowMs = new Date(r.date).getTime()
    return Number.isFinite(rowMs) && Math.abs(rowMs - targetDateMs) <= siblingWindowMs
  })
  if (sameMovement.length === 0) return noSibling()
  // Account guard, on one bank account: a reconnect's twin row is not another
  // account. Last, because it is the one test that may need a read.
  // Unread, two rows of one bank account read as two accounts: that hides a
  // sibling and never makes one.
  const physicalKeyById = await readPhysicalKeysStrict(supabase, companyId, [targetAccount, ...sameMovement.map((r) => r.cash_account_id)]).catch((err) => {
    unread.push(err)
    return new Map<string, string>()
  })
  const onAccount = sameMovement.filter((r) => sameCashAccount(targetAccount, r.cash_account_id, physicalKeyById))
  // Balance guard, from any channel: a row the bank's own balances after the
  // two rows tell apart is another booking (balancesTellApart reads the rows
  // of their days only when two balances differ).
  const apart = await balancesTellApart(supabase, companyId, target, onAccount)
  const matches = onAccount.filter((r) => !apart.has(r.id))
  if (matches.length === 0) return noSibling()

  // Resolve booked-ness with the full is_transaction_booked semantics: the
  // anchor may live on the row itself (journal_entry_id), in
  // transaction_voucher_links (bulk-book), or in invoice_payments /
  // supplier_invoice_payments (multi-allocation). Batch-fetched only for the
  // rows whose own column is NULL. All lookups filter by company_id (defense
  // in depth alongside RLS).
  //
  // In slices of ID_READ_CHUNK, each paged: a common price has many rows in
  // the window, the ids travel in the GET query string (the gateway refuses a
  // long one), and one split or batch-matched row carries hundreds of anchors.
  // Each read fails on its own: one that cannot be read adds no rows, and the
  // scan decides on the anchors that were read. A missing anchor can only hide a
  // sibling, never make one, so a sibling booked through its own pointer, or
  // anchored in another table, is still flagged; without one the failure is
  // thrown.
  const unanchoredIds = matches.filter((r) => r.journal_entry_id == null).map((r) => r.id)
  type AnchorRow = { transaction_id: string | null; journal_entry_id: string | null }
  const paymentRows: AnchorRow[] = []
  const voucherLinkRows: { transaction_id: string; journal_entry_id: string }[] = []
  for (const ids of chunk(unanchoredIds, ID_READ_CHUNK)) {
    const [vl, ip, sp] = await Promise.allSettled([
      fetchAllRows<{ transaction_id: string; journal_entry_id: string }>(({ from, to }) =>
        supabase
          .from('transaction_voucher_links')
          .select('transaction_id, journal_entry_id')
          .eq('company_id', companyId)
          .in('transaction_id', ids)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      fetchAllRows<AnchorRow>(({ from, to }) =>
        supabase
          .from('invoice_payments')
          .select('transaction_id, journal_entry_id')
          .eq('company_id', companyId)
          .in('transaction_id', ids)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      fetchAllRows<AnchorRow>(({ from, to }) =>
        supabase
          .from('supplier_invoice_payments')
          .select('transaction_id, journal_entry_id')
          .eq('company_id', companyId)
          .in('transaction_id', ids)
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ])
    for (const read of [vl, ip, sp]) {
      if (read.status === 'rejected') {
        log.warn('sibling anchors partly unreadable: deciding on the anchors read', read.reason)
        unread.push(read.reason)
      }
    }
    if (vl.status === 'fulfilled') voucherLinkRows.push(...vl.value)
    if (ip.status === 'fulfilled') paymentRows.push(...ip.value)
    if (sp.status === 'fulfilled') paymentRows.push(...sp.value)
  }

  const booked = matches
    .map((r) => ({
      row: r,
      journalEntryId: getPrimaryJournalEntryId(r, paymentRows, voucherLinkRows),
    }))
    .filter(
      (x): x is { row: Row; journalEntryId: string } =>
        x.journalEntryId != null && !excludeJournalEntryIds.has(x.journalEntryId),
    )
  if (booked.length === 0) return noSibling()

  // Deterministic pick, and exact-date candidates MUST outrank drifted ones:
  // force=true re-detection is bound to the candidate the user reviewed
  // (TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH otherwise), so the ranking has
  // explicit total-order tiebreakers.
  booked.sort((a, b) => {
    const ad = Math.abs(new Date(a.row.date).getTime() - targetDateMs)
    const bd = Math.abs(new Date(b.row.date).getTime() - targetDateMs)
    if (ad !== bd) return ad - bd
    if (a.row.date !== b.row.date) return a.row.date < b.row.date ? -1 : 1
    return a.row.id.localeCompare(b.row.id)
  })
  const best = booked[0].row
  const bestJournalEntryId = booked[0].journalEntryId

  // Resolve the voucher label for the warning (best-effort: a missing label
  // still yields a usable candidate the UI can render by date/amount).
  let voucherLabel = ''
  let entryDate = best.date
  // read-error-ignored: only the warning's voucher label and date; unread, the candidate shows by the row's date
  const { data: je } = await supabase
    .from('journal_entries')
    .select('voucher_series, voucher_number, entry_date')
    .eq('id', bestJournalEntryId)
    .maybeSingle()
  if (je) {
    const j = je as { voucher_series: string | null; voucher_number: number | null; entry_date: string | null }
    voucherLabel = formatVoucher(j)
    entryDate = j.entry_date ?? best.date
  }

  // The reported amount must be SEK: every consumer labels it "kr" (the ledger
  // branch below returns the 19xx leg's SEK figure for exactly this reason;
  // the two branches must agree). The öre comparison above was exact in the
  // shared currency, so the MATCH stands either way; what can be missing is
  // only the sibling row's statement of that figure in kronor.
  // resolveSekAmountOrNull() is the strict ladder (SEK as-is, else amount_sek,
  // else amount * exchange_rate) and refuses with null rather than inventing a
  // rate. The TARGET's rate is deliberately not borrowed for the sibling: the
  // sibling's verifikat was booked at the sibling's own rate, and a kr figure
  // the user cannot find on that verifikat would mislead on the exact screen
  // whose only question is "is this the same event?".
  const rowCurrency = (best.currency || 'SEK').toUpperCase()
  // PostgREST numerics may arrive as strings; a non-numeric value collapses to
  // null here so the strict ladder refuses instead of propagating NaN (same
  // Number.isFinite discipline as resolveTransactionAmountSek above).
  const bestAmountSek = best.amount_sek != null && Number.isFinite(Number(best.amount_sek))
    ? Number(best.amount_sek)
    : null
  const bestRate = best.exchange_rate != null && Number.isFinite(Number(best.exchange_rate))
    ? Number(best.exchange_rate)
    : null
  const bestSek = resolveSekAmountOrNull(Number(best.amount), bestAmountSek, rowCurrency, bestRate)

  return {
    transaction_id: best.id,
    journal_entry_id: bestJournalEntryId,
    voucher_label: voucherLabel,
    entry_date: entryDate,
    description: best.description,
    // Always SEK or null, never the raw foreign number: a foreign amount in
    // this field gets printed with "kr" after it (the original bug).
    amount: bestSek != null ? roundOre(bestSek) : null,
    account_number: null,
    currency: rowCurrency === 'SEK' ? null : rowCurrency,
    amount_in_currency: rowCurrency === 'SEK' ? null : roundOre(Number(best.amount)),
    // Both sides passed the currency guard above, so the öre comparison that
    // selected this row was made in one unit. amount_verified additionally
    // requires the kr figure itself: a rateless foreign sibling matched
    // exactly but cannot be stated in kronor, and saying so beats fabricating.
    amount_verified: bestSek != null,
    unverified_reason: bestSek != null ? null : 'transaction_missing_sek_value',
  }
}

/** ± days around the bank-tx date a voucher may be dated and still be "the same" movement. */
export const VOUCHER_DUPLICATE_DATE_WINDOW_DAYS = 7

/**
 * ± days a voucher may be dated from a bank line whose amount CANNOT be
 * verified (rateless foreign target) and still be NAMED as a candidate. When
 * the amount test is skipped, date + account + direction are the only
 * remaining evidence, and the full ±7 day window is far too wide for that:
 * the closest-date pick would attribute an arbitrary unrelated voucher to the
 * bank line in the user-facing "Möjlig dubblettbokföring: verifikat ..."
 * message. One day keeps the honest "beloppen kunde inte jämföras" warning
 * for a genuinely adjacent booking without pointing at the wrong verifikat.
 */
const UNVERIFIED_VOUCHER_DATE_WINDOW_DAYS = 1

/** BAS "kassa och bank" range. 1910-1919 = kassa, 1920-1949 = bank/giro. */
const BANK_ACCOUNT_LOW = 1910
const BANK_ACCOUNT_HIGH = 1949

/**
 * True for an account inside the range the ledger guards scan when a bank
 * row names no account. Compared as text, like the PostgREST range filter
 * below: account numbers are identifiers, never quantities.
 */
export function isBankRangeAccount(account: string): boolean {
  return isAccountNumber(account) && account >= String(BANK_ACCOUNT_LOW) && account <= String(BANK_ACCOUNT_HIGH)
}

/**
 * Find an unlinked posted voucher whose bank/cash (19xx) leg already books this
 * exact bank movement: the ledger-only twin of the bank line.
 *
 * This is the second half of the booking-time duplicate guard. The first half
 * (detectBookedDuplicateTransaction) only finds an already-booked SIBLING
 * TRANSACTION. But the most damaging orphan has NO sibling transaction at all:
 * the affärshändelse was booked through a flow that posts straight to the ledger
 * and never creates or links a bank-transaction row: invoice "markera som
 * betald" (Dr 19xx / Cr 1510), the salary run's net-wage payout (Cr 19xx), a
 * hand-posted verifikat. Booking the bank line on top of that double-counts the
 * movement on the cash account: two verifikationer for one affärshändelse,
 * felaktig bokföring per BFL. Because the import dedup and the sibling guard
 * both only see the `transactions` table, neither catches this: only matching
 * the bank line against the ledger does.
 *
 * Direction-aware so it works both ways:
 *   - inbound  (target.amount > 0, money in)  → a 19xx DEBIT of the same amount
 *   - outbound (target.amount < 0, money out) → a 19xx CREDIT of the same amount
 * Direction reads off the sign of `target.amount`, which is unit-independent.
 *
 * Amounts are compared in SEK (see {@link resolveTransactionAmountSek}): the
 * 19xx leg's debit/credit column already IS the SEK figure, so it is used
 * as-is, and `line.currency` is deliberately never consulted (it labels the
 * source document, not the leg). A bank line whose SEK value cannot be
 * established does not silently pass: see `amount_verified` on the result,
 * and note the tighter ±1 day naming window that applies to exactly that
 * case ({@link UNVERIFIED_VOUCHER_DATE_WINDOW_DAYS}).
 *
 * Account-aware: when the bank line knows its cash account, the matching leg
 * must be on that account's ledger account; otherwise any 19xx leg matches
 * (single-account companies, legacy rows with no cash_account_id).
 *
 * Excludes vouchers already linked to a transaction (its journal_entry_id, or
 * a bulk link in transaction_voucher_links) or an invoice_payment (those are
 * reconciled, not orphans) and storno/correction entries (valid
 * second vouchers, not duplicates): EXCEPT a voucher whose linking transaction
 * itself matches the target (same öre in the same currency, compatible
 * account, date in the window, and not proven another booking by its provider
 * id), which is returned as the twin with `transaction_id` set. Throws when a
 * read failed and no candidate was found (see the module comment). The pick is deterministic
 * (closest date, then lowest journal_entry id, then account) so a force
 * re-detect is stable.
 *
 * A link on another of the voucher's bank accounts is not one on this
 * account: a second leg (readSecondLegs, the bank matcher's own answer), such
 * as a transfer booked from its other row, stays a twin of this account's row.
 */
export async function detectLedgerDuplicateVoucher(
  supabase: SupabaseClient,
  companyId: string,
  target: BookingTarget,
  opts?: BookingDuplicateExclusions,
): Promise<BookedDuplicateCandidate | null> {
  const { candidates, unread } = await rankLedgerDuplicateVouchers(supabase, companyId, target, opts)
  if (candidates.length === 0 && unread.length > 0) throw unread[0]
  return candidates[0] ?? null
}

/** Every voucher detectLedgerDuplicateVoucher chooses among. */
export interface RankedLedgerDuplicates {
  /** Best first; the first is the one the detector names. */
  candidates: readonly BookedDuplicateCandidate[]
  /**
   * Reads that failed and can have hidden a voucher. A caller that ends up
   * with no candidate throws the first of them: "none" was not established.
   */
  unread: readonly unknown[]
}

const NO_LEDGER_DUPLICATES: RankedLedgerDuplicates = { candidates: [], unread: [] }

/**
 * The scan behind {@link detectLedgerDuplicateVoucher}, with every voucher it
 * found and not only the best: a door that passes over some of them (the
 * supplier match's reading, lib/invoices/duplicate-payment-detection.ts) goes
 * on to the next without a new scan. Throws when a read it cannot do without
 * failed.
 */
export async function rankLedgerDuplicateVouchers(
  supabase: SupabaseClient,
  companyId: string,
  target: BookingTarget,
  opts?: BookingDuplicateExclusions,
): Promise<RankedLedgerDuplicates> {
  const targetOre = toOre(target.amount)
  if (targetOre === 0 || Number.isNaN(targetOre)) return NO_LEDGER_DUPLICATES
  // Vouchers minted earlier in this same bulk run are this batch's own fresh
  // bookings: a subsequent sibling must not dedupe against them.
  const excludeJournalEntryIds = new Set(opts?.excludeJournalEntryIds ?? [])
  // Null when this is a non-SEK bank line with no rate: the amounts then cannot
  // be compared at all, which is handled below rather than swept under a pass.
  const targetSek = resolveTransactionAmountSek(target)
  const inbound = targetOre > 0
  // For the linked-transaction twin test in the exclusion block below: the
  // linking transaction's `amount` is denominated in ITS OWN currency, so the
  // öre comparison is only like-with-like when the labels agree (same guard
  // as the sibling detector).
  const targetCurrency = (target.currency || 'SEK').toUpperCase()
  const targetAccount = target.cash_account_id ?? null

  const dateMs = new Date(target.date).getTime()
  if (Number.isNaN(dateMs)) return NO_LEDGER_DUPLICATES
  const windowMs = VOUCHER_DUPLICATE_DATE_WINDOW_DAYS * 24 * 3600 * 1000
  const lowDate = new Date(dateMs - windowMs).toISOString().split('T')[0]
  const highDate = new Date(dateMs + windowMs).toISOString().split('T')[0]

  // Resolve the bank line's settlement ledger account, when known, so a movement
  // on one bank account never deduplicates a voucher on a different account of
  // the same company (the 19xx leg below is matched against it).
  let settlementAccount: string | null =
    target.settlement_account !== undefined ? target.settlement_account?.trim() || null : null
  if (target.settlement_account === undefined && target.cash_account_id) {
    const { data: ca, error: caError } = await supabase
      .from('cash_accounts')
      .select('ledger_account')
      .eq('company_id', companyId)
      .eq('id', target.cash_account_id)
      .maybeSingle()
    // Unread, every bank account's vouchers would count as this row's.
    if (caError) throw dbError(caError, 'settlement account of the bank row')
    settlementAccount = ((ca as { ledger_account?: string } | null)?.ledger_account) ?? null
  }

  const amountColumn = inbound ? 'debit_amount' : 'credit_amount'

  type LineRow = {
    account_number: string
    debit_amount: number | string
    credit_amount: number | string
    journal_entry: {
      id: string
      entry_date: string
      description: string | null
      voucher_series: string | null
      voucher_number: number | null
      status: string
      source_type: string | null
      source_id?: string | null
    }
  }

  // Two-step fetch instead of a `journal_entries!inner` embed: PostgREST
  // compiles that embed into a correlated LATERAL join that walks the ENTIRE
  // journal_entry_lines table across all tenants (see
  // lib/bookkeeping/entry-lines.ts). The scope is the same as before: this
  // company's posted entries inside the date window, with the 19xx leg picked
  // on the line side. The old `.limit(50)` is gone with the embed: the window
  // is ±7 days of one company's vouchers, and an arbitrary 50-row cap could
  // hide the real twin behind unrelated bank legs.
  const lines = await fetchEntryLines<LineRow>({
    supabase,
    entryColumns: 'id, entry_date, description, voucher_series, voucher_number, status, source_type, source_id, company_id',
    lineColumns: 'account_number, debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) =>
      q
        .eq('company_id', companyId)
        .eq('status', 'posted')
        .gte('entry_date', lowDate)
        .lte('entry_date', highDate),
    filterLines: (q: EntryLinesQuery) => {
      const scoped = q.gt(amountColumn, 0)
      return settlementAccount
        ? scoped.eq('account_number', settlementAccount)
        : scoped
            .gte('account_number', String(BANK_ACCOUNT_LOW))
            .lte('account_number', String(BANK_ACCOUNT_HIGH))
    },
    // The old embed was aliased: journal_entry:journal_entries!inner(...).
    attachEntriesAs: 'journal_entry',
  })
  if (lines.length === 0) return NO_LEDGER_DUPLICATES

  const sameMovement = lines
    // Reversals/corrections are valid second vouchers, not duplicate bookings.
    .filter((l) => l.journal_entry.source_type !== 'storno' && l.journal_entry.source_type !== 'correction')

  // The amount test compares the bank line's SEK value against the leg's
  // debit/credit column, which is already SEK. When the bank line has no SEK
  // value there is nothing to test with, so the test is SKIPPED rather than
  // failed: failing it would drop every survivor and return null, and a null
  // here reads as "go ahead", which is how one affärshändelse ends up with two
  // verifikationer. The survivors are reported as unverified instead: BUT only
  // those within ±1 day of the bank line. Without an amount comparison, date
  // proximity is the only evidence left, and naming the closest voucher in a
  // ±7 day window would attribute an unrelated verifikat to this bank line in
  // the user-facing warning (the lowest-id pick is deterministic, not right).
  //
  // The EXISTENCE half of the question still holds without any currency: the
  // direction, settlement-account, date-window and posted filters above are all
  // unit-free, so an empty `sameMovement` really does mean there is no ledger
  // twin, and returning null there is a verified pass, not a silent one.
  const unverifiedWindowMs = UNVERIFIED_VOUCHER_DATE_WINDOW_DAYS * 24 * 3600 * 1000
  const sameAmount =
    targetSek === null
      ? sameMovement.filter((l) => {
          const legMs = new Date(l.journal_entry.entry_date).getTime()
          return Number.isFinite(legMs) && Math.abs(legMs - dateMs) <= unverifiedWindowMs
        })
      : sameMovement.filter((l) => {
          const legSek = roundOre(Number(inbound ? l.debit_amount : l.credit_amount))
          return Math.abs(legSek - targetSek) < 0.01
        })
  // Same-batch vouchers are this run's own fresh bookings, never duplicates,
  // but for a second leg where the run asks for it (flagSecondLegs). Read only
  // when the run itself booked this amount on this account.
  const ownBookings = [...new Set(sameAmount.map((l) => l.journal_entry.id).filter((id) => excludeJournalEntryIds.has(id)))]
  const unread: unknown[] = []
  const ownSecondLegs: ReadonlySet<string> =
    opts?.flagSecondLegs && settlementAccount && ownBookings.length > 0
      ? await readSecondLegs(supabase, companyId, settlementAccount, ownBookings).catch((err) => {
          log.warn('second legs unreadable: the run\'s own bookings are passed over', err)
          unread.push(err)
          return new Set<string>()
        })
      : new Set<string>()
  const candidates = sameAmount.filter(
    (l) => !excludeJournalEntryIds.has(l.journal_entry.id) || ownSecondLegs.has(l.journal_entry.id),
  )

  if (candidates.length === 0) return { candidates: [], unread }

  // Drop vouchers already reconciled to a transaction or an invoice payment:
  // those aren't orphans. Both lookups are filtered by company_id (defense in
  // depth alongside RLS).
  //
  // EXCEPTION: a voucher whose linking transaction ITSELF looks like the
  // target's twin (same öre in the same currency, compatible cash account,
  // date inside the window) is NOT "reconciled to something else": that shape
  // is a date-drifted duplicate import row whose copy is already booked.
  // Excluding it made the guard blind to exactly that double-booking (the
  // sibling scan missed on date, this scan dropped the voucher as linked).
  // Such a voucher is returned as the twin WITH transaction_id set so the UI
  // can offer match/ignore instead of a blind second booking.
  //
  // In slices of ID_READ_CHUNK, each paged: a price many customers pay puts
  // hundreds of same-amount verifikat in the window, the ids travel in the GET
  // query string (the gateway refuses a long one), and a batch verifikat
  // carries hundreds of payment rows. A slice that cannot be read throws, like
  // the line read above: an unread link reads as an orphan, and every
  // candidate would be called this row's duplicate.
  const entryIds = [...new Set(candidates.map((l) => l.journal_entry.id))]
  const txLinks: LinkedTxRow[] = []
  const payLinks: { journal_entry_id: string | null; transaction_id: string | null }[] = []
  const voucherLinks: { transaction_id: string | null; journal_entry_id: string | null }[] = []
  for (const ids of chunk(entryIds, ID_READ_CHUNK)) {
    const [tx, pay, links] = await Promise.all([
      fetchAllRows<LinkedTxRow>(({ from, to }) =>
        supabase
          .from('transactions')
          .select('id, date, amount, currency, cash_account_id, journal_entry_id, external_id, import_source, bank_connection_id, provider_transaction_id, bank_file_import_id, balance_after')
          .eq('company_id', companyId)
          .in('journal_entry_id', ids)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      fetchAllRows<{ journal_entry_id: string | null; transaction_id: string | null }>(({ from, to }) =>
        supabase
          .from('invoice_payments')
          .select('journal_entry_id, transaction_id')
          .eq('company_id', companyId)
          .in('journal_entry_id', ids)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      // Rows bulk-booked onto a voucher, or linked to an existing one, are
      // anchored here and not in transactions.journal_entry_id. Unseen, such a
      // voucher read as an orphan, and every same-amount row of the week was
      // called its duplicate (crm#1312).
      fetchAllRows<{ transaction_id: string | null; journal_entry_id: string | null }>(({ from, to }) =>
        supabase
          .from('transaction_voucher_links')
          .select('transaction_id, journal_entry_id')
          .eq('company_id', companyId)
          .in('journal_entry_id', ids)
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ])
    txLinks.push(...tx)
    payLinks.push(...pay)
    voucherLinks.push(...links)
  }

  type LinkedTxRow = {
    id: string
    date: string
    amount: number | string
    currency: string | null
    cash_account_id: string | null
    journal_entry_id: string | null
    external_id?: string | null
    import_source?: string | null
    bank_connection_id?: string | null
    provider_transaction_id?: string | null
    bank_file_import_id?: string | null
    balance_after?: number | string | null
  }
  // Which linked vouchers are a second leg on the row's own account, asked
  // while the linked rows are read (see the survivors loop). Without a
  // settlement account, and when the read fails, every link counts: that
  // hides a candidate and never makes one.
  const heldIds = [...new Set([...txLinks, ...voucherLinks].map((r) => r.journal_entry_id).filter((id): id is string => !!id))]
  const secondLegsRead: Promise<ReadonlySet<string>> = settlementAccount
    ? readSecondLegs(supabase, companyId, settlementAccount, heldIds).catch((err) => {
        log.warn('second legs unreadable: links on other accounts count as this one', err)
        unread.push(err)
        return new Set<string>()
      })
    : Promise.resolve(new Set<string>())
  // The bulk-linked rows themselves, for the twin test below (a samlingsverifikat
  // links up to 200 rows, so the id list is fetched in chunks).
  const bulkLinks = ((voucherLinks ?? []) as { transaction_id: string | null; journal_entry_id: string | null }[])
    .filter((l): l is { transaction_id: string; journal_entry_id: string } => !!l.transaction_id && !!l.journal_entry_id)
  const bulkLinkedIds = [...new Set(bulkLinks.map((l) => l.transaction_id))]
  const bulkLinkedRows = new Map<string, LinkedTxRow>()
  for (const ids of chunk(bulkLinkedIds, 100)) {
    const { data: rows, error: rowsError } = await supabase
      .from('transactions')
      .select('id, date, amount, currency, cash_account_id, journal_entry_id, external_id, import_source, bank_connection_id, provider_transaction_id, bank_file_import_id, balance_after')
      .eq('company_id', companyId)
      .in('id', ids)
    if (rowsError) throw dbError(rowsError, 'bulk-linked rows')
    for (const r of (rows ?? []) as LinkedTxRow[]) bulkLinkedRows.set(r.id, r)
  }
  // The bank row a bank_transaction verifikat was booked FROM (its source_id)
  // is that verifikat's identity even while the row's pointer does not name
  // it: a booking whose link has not landed yet (a parallel booking of the
  // same batch, between its commit and its link) or a link that was lost. Such
  // a verifikat books that row, so it is a twin of this one only when that
  // row is (the test below); unread, it read as a ledger-only orphan and every
  // same-amount row of the week was called its duplicate (2026-10-29: one
  // unlinked Stripe-fee verifikat refused dozens of other fees, each with its
  // own Stripe id). A verifikat booked from THIS row stays a candidate: the
  // row is booked already.
  const sourceRowIds = [
    ...new Set(
      candidates
        .filter((l) => l.journal_entry.source_type === 'bank_transaction' && l.journal_entry.source_id && l.journal_entry.source_id !== target.id)
        .map((l) => l.journal_entry.source_id as string),
    ),
  ]
  const sourceRows = new Map<string, LinkedTxRow>()
  for (const ids of chunk(sourceRowIds, 100)) {
    const { data: rows, error: rowsError } = await supabase
      .from('transactions')
      .select('id, date, amount, currency, cash_account_id, journal_entry_id, external_id, import_source, bank_connection_id, provider_transaction_id, bank_file_import_id, balance_after')
      .eq('company_id', companyId)
      .in('id', ids)
    // Unread, a verifikat booked from another row reads as a ledger-only
    // orphan, and every same-amount row is called its duplicate (above).
    if (rowsError) throw dbError(rowsError, 'booked-from rows')
    for (const r of (rows ?? []) as LinkedTxRow[]) sourceRows.set(r.id, r)
  }

  // Unread, a twin on the account's other row reads as another account's.
  const physicalKeyById = await readPhysicalKeysStrict(supabase, companyId, [
    targetAccount,
    ...((txLinks ?? []) as LinkedTxRow[]).map((r) => r.cash_account_id),
    ...[...bulkLinkedRows.values(), ...sourceRows.values()].map((r) => r.cash_account_id),
  ]).catch((err) => {
    unread.push(err)
    return new Map<string, string>()
  })
  // The balance half of the twin test runs once the linked rows are known
  // (linkedTxMatchesTarget below).
  const linkedTxLooksLikeTarget = (r: LinkedTxRow): boolean => {
    if (r.id === target.id) return false
    // Same identity guard as the sibling scan: a voucher linked to ANOTHER
    // booking of the same provider feed is reconciled to that booking, not
    // this row's twin, and falls to the "reconciled to something else"
    // exclusion below.
    if (idsProveDistinctBookings(target, r)) return false
    if ((r.currency || 'SEK').toUpperCase() !== targetCurrency) return false
    if (toOre(r.amount) !== targetOre) return false
    if (!sameCashAccount(targetAccount, r.cash_account_id, physicalKeyById)) return false
    const linkedMs = new Date(r.date).getTime()
    return Number.isFinite(linkedMs) && Math.abs(linkedMs - dateMs) <= windowMs
  }

  const linkedTxByEntry = new Map<string, LinkedTxRow[]>()
  const addLinked = (entryId: string, r: LinkedTxRow) => {
    const arr = linkedTxByEntry.get(entryId) ?? []
    if (!arr.some((x) => x.id === r.id)) arr.push(r)
    linkedTxByEntry.set(entryId, arr)
  }
  for (const r of (txLinks ?? []) as LinkedTxRow[]) {
    if (r.journal_entry_id) addLinked(r.journal_entry_id, r)
  }
  // A bulk link counts as a link even when its row could not be read: the
  // voucher is then reconciled to something, never an orphan.
  for (const l of bulkLinks) {
    addLinked(l.journal_entry_id, bulkLinkedRows.get(l.transaction_id) ?? {
      id: l.transaction_id, date: '', amount: 0, currency: null, cash_account_id: null, journal_entry_id: l.journal_entry_id,
    })
  }
  // A source row that could not be read adds nothing: the verifikat is then
  // judged as before.
  for (const l of candidates) {
    const source = l.journal_entry.source_type === 'bank_transaction' && l.journal_entry.source_id
      ? sourceRows.get(l.journal_entry.source_id)
      : undefined
    if (source) addLinked(l.journal_entry.id, source)
  }
  // Only a payment row that carries a bank transaction means "reconciled to
  // a bank line". A row with transaction_id NULL is a manual / Stripe
  // settlement (#2019): the bank line for that money is still to come, and
  // this voucher must stay a twin candidate so the user is offered a link
  // instead of a blind second booking.
  const paymentLinked = new Set<string>()
  for (const r of (payLinks ?? []) as { journal_entry_id: string | null; transaction_id: string | null }[]) {
    if (r.journal_entry_id && r.transaction_id) paymentLinked.add(r.journal_entry_id)
  }
  const secondLegs = await secondLegsRead
  // Same balance guard as the sibling scan: a voucher linked to a row the
  // bank's balances tell apart from this one is reconciled to that booking.
  const lookAlikes = new Map<string, LinkedTxRow>()
  for (const r of [...linkedTxByEntry.values()].flat()) if (linkedTxLooksLikeTarget(r)) lookAlikes.set(r.id, r)
  const apart = await balancesTellApart(supabase, companyId, target, [...lookAlikes.values()])
  const linkedTxMatchesTarget = (r: LinkedTxRow): boolean => linkedTxLooksLikeTarget(r) && !apart.has(r.id)

  const survivors: { line: (typeof candidates)[number]; twinTransactionId: string | null }[] = []
  for (const l of candidates) {
    const entryId = l.journal_entry.id
    const links = linkedTxByEntry.get(entryId) ?? []
    // Deterministic twin pick within one voucher: lowest matching tx id.
    const matchingTwinIds = links
      .filter(linkedTxMatchesTarget)
      .map((r) => r.id)
      .sort((a, b) => a.localeCompare(b))
    if (matchingTwinIds.length > 0) {
      survivors.push({ line: l, twinTransactionId: matchingTwinIds[0] })
      continue
    }
    // Linked to a non-matching transaction or to an invoice payment: genuinely
    // reconciled to something else, not an orphan. Excluded as before, unless
    // it is a second leg here.
    if ((links.length > 0 && !secondLegs.has(entryId)) || paymentLinked.has(entryId)) continue
    survivors.push({ line: l, twinTransactionId: null })
  }
  survivors.sort((a, b) => {
    const ad = Math.abs(new Date(a.line.journal_entry.entry_date).getTime() - dateMs)
    const bd = Math.abs(new Date(b.line.journal_entry.entry_date).getTime() - dateMs)
    if (ad !== bd) return ad - bd
    if (a.line.journal_entry.id !== b.line.journal_entry.id) {
      return a.line.journal_entry.id.localeCompare(b.line.journal_entry.id)
    }
    // Same entry can expose two 19xx legs (own-account transfer): total order
    // keeps the force re-detect stable.
    return a.line.account_number.localeCompare(b.line.account_number)
  })
  const ranked = survivors.map(({ line, twinTransactionId }): BookedDuplicateCandidate => ({
    // Set when the voucher's linking transaction is itself the target's twin
    // (the de-excluded shape above); null for a true ledger-only orphan.
    transaction_id: twinTransactionId,
    journal_entry_id: line.journal_entry.id,
    voucher_label: formatVoucher(line.journal_entry),
    entry_date: line.journal_entry.entry_date,
    description: line.journal_entry.description,
    // Always the leg's SEK figure, matched or not, so the UI never prints a
    // foreign number with "kr" after it.
    amount: roundOre(Number(inbound ? line.debit_amount : line.credit_amount)),
    account_number: line.account_number,
    // The matched leg is SEK by construction, so there is no foreign context
    // to carry (line.currency labels the source document, not the leg).
    currency: null,
    amount_in_currency: null,
    amount_verified: targetSek !== null,
    unverified_reason: targetSek === null ? 'transaction_missing_sek_value' : null,
  }))
  return { candidates: ranked, unread }
}

/**
 * The row's settlement ledger account, looked up once from its cash account
 * when the caller did not resolve it. Null when the row has no cash account
 * or the lookup finds none: the ledger scan then covers the bank range, and
 * the covering check has no account to judge and stays silent. Throws when
 * the lookup fails, as the ledger halves do on their own read errors, instead
 * of scanning every bank account as this row's.
 */
async function withSettlementAccount(
  supabase: SupabaseClient,
  companyId: string,
  target: BookingTarget,
): Promise<BookingTarget> {
  if (target.settlement_account !== undefined) return target
  if (!target.cash_account_id) return { ...target, settlement_account: null }
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('ledger_account')
    .eq('company_id', companyId)
    .eq('id', target.cash_account_id)
    .maybeSingle()
  if (error) throw dbError(error, 'settlement account of the bank row')
  return { ...target, settlement_account: (data as { ledger_account?: string | null } | null)?.ledger_account ?? null }
}

/**
 * The last day a samlingsverifikat may be dated and still hold a row of
 * `rowDate` on `settlementAccount`, or null for a malformed date.
 *
 * A bank account (1910-1949) carries each movement on its own verifikat, and
 * a gemensam verifikation covers affärshändelser of one kind on one day
 * (BFL 5 kap. 6 §), so only a verifikat of the row's own day can hold it: a
 * later hand-entered verifikat on 1930 is, in production, nearly always
 * another payment. A payment provider's account (1686 Stripe, a card
 * clearing account) is booked per week or per month instead, by hand or in
 * the old system, and dated at the period's end or early in the next month
 * (seen: "Stripe försäljning augusti" dated 4 September), so a verifikat up
 * to the end of the month after the row's month can hold it. Löpande
 * bokföring of a non-cash event is due in the month after it (BFL 5 kap.
 * 2 §), which bounds the window.
 */
export function coveringVoucherWindowEnd(rowDate: string, settlementAccount: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rowDate)
  if (!match) return null
  if (isBankRangeAccount(settlementAccount)) return rowDate
  // Day 0 of the month after next is the last day of the next month.
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) + 1, 0)).toISOString().slice(0, 10)
}

/**
 * Which verifikat count as a samlingsverifikat entered outside the feed. On a
 * bank account only a hand-entered one: an imported (SIE) verifikat on 1930
 * is the old system's booking of one movement, and counting it flagged 20
 * legitimate bookings in 60 days of prod. On a payment provider's account an
 * imported verifikat is the old system's period summary (seen: monthly
 * Stripe sales on 1686) and counts too.
 */
export function coveringVoucherSourceTypes(settlementAccount: string): readonly string[] {
  return isBankRangeAccount(settlementAccount) ? ['manual'] : ['manual', 'import']
}

/** One line on the row's account of a verifikat that may cover the row. */
export interface CoveringVoucherLine {
  debit_amount: number | string
  credit_amount: number | string
  journal_entry: {
    id: string
    entry_date: string
    description: string | null
    voucher_series: string | null
    voucher_number: number | null
  }
}

/**
 * The lines on `account` (both directions) of the company's posted verifikat
 * of `sourceTypes` dated in [start, end], each with its verifikat attached,
 * in line id order.
 *
 * A one-day window (a bank account's) is one get_entries_with_account_lines
 * call. The call answers every source type, so the kinds are kept here: on
 * one day that is the day's verifikat on the account. A longer window (a
 * payment provider's account, up to the end of the next month) is paged,
 * since the call would also return every feed-booked verifikat on the
 * account in those weeks only for them to be dropped here, while the paged
 * read asks the database for the covering kinds alone. The paged read is
 * also what runs when the call does not answer (a database without the
 * function, or any failure, its answer included): the window's verifikat,
 * then their lines on the account, 100 verifikat at a time.
 */
export async function fetchCoveringVoucherLines(
  supabase: SupabaseClient,
  companyId: string,
  account: string,
  window: { start: string; end: string },
  sourceTypes: readonly string[],
): Promise<CoveringVoucherLine[]> {
  if (window.start === window.end) {
    const viaCall = await coveringVoucherLinesInOneCall(supabase, companyId, account, window, sourceTypes)
    if (viaCall) return viaCall
  }
  return fetchEntryLines<CoveringVoucherLine>({
    supabase,
    entryColumns: 'id, entry_date, description, voucher_series, voucher_number',
    lineColumns: 'debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) =>
      q
        .eq('company_id', companyId)
        .eq('status', 'posted')
        .in('source_type', [...sourceTypes])
        .gte('entry_date', window.start)
        .lte('entry_date', window.end),
    // Both directions: whether a verifikat is only a transfer here
    // (feedBookingOnAccount) reads all its lines on the account.
    filterLines: (q: EntryLinesQuery) => q.eq('account_number', account),
    attachEntriesAs: 'journal_entry',
  })
}

/** fetchCoveringVoucherLines in one call, in the paged read's shape; null when the call did not answer. */
async function coveringVoucherLinesInOneCall(
  supabase: SupabaseClient,
  companyId: string,
  account: string,
  window: { start: string; end: string },
  sourceTypes: readonly string[],
): Promise<CoveringVoucherLine[] | null> {
  try {
    const entries: AccountLinesEntry[] | null = await fetchEntriesWithAccountLines(supabase, companyId, {
      ...window,
      accounts: [account],
      statuses: ['posted'],
      allLines: false,
    })
    if (!entries) return null
    const lines: Array<CoveringVoucherLine & { id: string; journal_entry_id: string }> = []
    for (const entry of entries) {
      const kind = entry.source_type
      if (kind == null || !sourceTypes.includes(kind)) continue
      const journalEntry: CoveringVoucherLine['journal_entry'] = {
        id: entry.id,
        entry_date: entry.entry_date,
        description: entry.description,
        voucher_series: entry.voucher_series,
        voucher_number: entry.voucher_number,
      }
      for (const line of entry.lines) {
        lines.push({
          id: line.id,
          journal_entry_id: entry.id,
          // A NULL amount reads as 0, as Number(null) does in every use.
          debit_amount: line.debit_amount ?? 0,
          credit_amount: line.credit_amount ?? 0,
          journal_entry: journalEntry,
        })
      }
    }
    // The paged read's order: every line by id.
    return lines.sort(compareById)
  } catch (err) {
    log.warn('covering verifikat not answered in one call, paging them', err)
    return null
  }
}

/**
 * Pure: the verifikat among `lines` (all on the row's account, inside the
 * window) whose part in the row's direction that no transaction holds is at
 * least the row's amount. A verifikat in `otherEnds` is a transfer booked
 * from rows on other accounts: it holds only a row whose amount is one of
 * its ends here, never a period. The earliest such verifikat wins (the period
 * the row most likely belongs to), then the lowest id, so a force re-detect
 * returns the candidate the user reviewed.
 */
export function pickCoveringVoucher(
  row: { amountSek: number },
  lines: readonly CoveringVoucherLine[],
  heldByEntry: ReadonlyMap<string, number>,
  otherEnds: ReadonlyMap<string, readonly number[]> = new Map(),
): { entry: CoveringVoucherLine['journal_entry']; facts: CoveringVoucherFacts } | null {
  const inbound = row.amountSek > 0
  const magnitude = roundOre(Math.abs(row.amountSek))
  if (magnitude === 0) return null
  const bookedByEntry = new Map<string, { entry: CoveringVoucherLine['journal_entry']; booked: number }>()
  for (const line of lines) {
    const amount = Number(inbound ? line.debit_amount : line.credit_amount)
    if (!Number.isFinite(amount) || amount <= 0) continue
    const slot = bookedByEntry.get(line.journal_entry.id)
    if (slot) slot.booked += amount
    else bookedByEntry.set(line.journal_entry.id, { entry: line.journal_entry, booked: amount })
  }
  const fitting: { entry: CoveringVoucherLine['journal_entry']; facts: CoveringVoucherFacts }[] = []
  for (const { entry, booked } of bookedByEntry.values()) {
    const ends = otherEnds.get(entry.id)
    if (ends && !ends.some((end) => equalOre(end, row.amountSek))) continue
    const held = roundOre(heldByEntry.get(entry.id) ?? 0)
    const unlinked = roundOre(booked - held)
    if (magnitude <= unlinked + BANK_LEG_ROOM_TOLERANCE) {
      fitting.push({ entry, facts: { booked: roundOre(booked), held, unlinked } })
    }
  }
  fitting.sort((a, b) =>
    a.entry.entry_date !== b.entry.entry_date
      ? a.entry.entry_date.localeCompare(b.entry.entry_date)
      : a.entry.id.localeCompare(b.entry.id),
  )
  return fitting[0] ?? null
}

/**
 * The ends on `account` of each verifikat among `entryIds` that is a transfer
 * booked from rows on other accounts (feedBookingOnAccount 'mirror'): each
 * row's mirror, and when it names several, their total's too (one payout
 * that reached the bank as several rows). Read in slices of ID_READ_CHUNK;
 * throws when a slice cannot be read.
 */
async function transferOtherEnds(
  supabase: SupabaseClient,
  companyId: string,
  entryIds: readonly string[],
  linesByEntry: ReadonlyMap<string, readonly CoveringVoucherLine[]>,
  account: string,
): Promise<Map<string, number[]>> {
  const ends = new Map<string, number[]>()
  for (const ids of chunk(entryIds, ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, bank_booking_context')
      .eq('company_id', companyId)
      .in('id', ids)
    if (error) throw new Error(`booked-from rows unreadable: ${error.message}`)
    for (const entry of (data ?? []) as Array<{ id: string; bank_booking_context: BookedFromRow[] | null }>) {
      const context = entry.bank_booking_context
      if (feedBookingOnAccount(context, linesByEntry.get(entry.id) ?? [], account) !== 'mirror') continue
      const mirrors = (context ?? []).map((row) => -Number(row.amount))
      ends.set(entry.id, mirrors.length > 1 ? [...mirrors, sumOre(mirrors)] : mirrors)
    }
  }
  return ends
}

/**
 * What a provider feed marks its rows with besides its payouts
 * (TransactionMethod, set by the Stripe sync's methodForBalanceTxn and the
 * 20260808090100 backfill): a fee, a sale or refund on the card rail, an
 * adjustment such as a dispute. Off a bank account none of them is ever
 * part of a payout. On a bank account 'card' can be an acquirer's payout,
 * so the rule is never read there.
 */
const NEVER_PART_OF_A_PAYOUT: ReadonlySet<TransactionMethod> = new Set<TransactionMethod>(['fee', 'card', 'adjustment'])

/**
 * Whether the row on a provider's account is marked as a movement that is
 * never part of a payout (NEVER_PART_OF_A_PAYOUT). Such a row is held by a
 * transfer booked from rows on other accounts only when it is the
 * transfer's whole other end. Any other row may be one of several payouts
 * that one bank row carried, so it is held by room as any verifikat holds
 * it. Unmarked, missing or unreadable is false: the guard holds the row as
 * it did before rather than miss a double booking.
 */
async function neverPartOfAPayout(supabase: SupabaseClient, companyId: string, transactionId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('transactions')
    .select('transaction_method')
    .eq('company_id', companyId)
    .eq('id', transactionId)
    .limit(1)
  if (error) return false
  const method = (data as Array<{ transaction_method: TransactionMethod | null }> | null)?.[0]?.transaction_method
  return method != null && NEVER_PART_OF_A_PAYOUT.has(method)
}

/**
 * Third half of the booking-time guard (issue #101, crm#1386): a bank or feed
 * row whose day a samlingsverifikat entered outside the feed already holds.
 *
 * A company that kept its Stripe sales (or a day's Swish) as one hand-entered
 * verifikat, and later connected the feed or fetched older rows with "Hämta
 * ändå", has those sales twice: once in the samlingsverifikat and once as
 * unbooked rows. Booking a row then books the sale a second time (felaktig
 * bokföring, BFL 5 kap. 1-2 §). The other two halves cannot see it: no
 * sibling row is booked, and the samlingsverifikat books the period's sum,
 * not the row's amount.
 *
 * The rule, the same for every door: a posted verifikat of the kinds in
 * coveringVoucherSourceTypes, on the row's settlement account, dated inside
 * [row day, coveringVoucherWindowEnd], that books the account in the row's
 * direction and still has at least the row's amount that no transaction is
 * linked to (the voucher-bank-leg holders: pointers and bank_line slices).
 * A verifikat whose part is fully held by linked rows does not hold this row
 * (seen: an agent bulk-booked each day's Stripe rows into one verifikat and
 * booked the other rows of the same days separately; none of those was a
 * double booking). Nor does a transfer booked from its row on another
 * account, such as a Stripe payout booked from its 1930 row while its 1686
 * row is not linked yet (feedBookingOnAccount 'mirror'): its part here is
 * that one movement, so a row the provider's feed marks as a fee, a sale or
 * an adjustment (neverPartOfAPayout) is held only when it is the transfer's
 * other end (transferOtherEnds), never as part of a period. Any other row,
 * and every row on a bank account, may be a part of the transfer, such as
 * one of several payouts the one bank row carried, and is held by room as
 * before. The
 * candidate is a warning like the other halves: the user links the row to
 * it, ignores the row, or books anyway with force bound to it.
 *
 * Silent (null) for a row without a settlement account, a non-SEK row (the
 * held amounts are compared in kronor) and a zero row. Throws on a read error
 * (see the module comment).
 */
export async function detectCoveringVoucher(
  supabase: SupabaseClient,
  companyId: string,
  target: BookingTarget,
  opts?: BookingDuplicateExclusions,
): Promise<BookedDuplicateCandidate | null> {
  if (!isKronorCurrency(target.currency)) return null
  const amountSek = roundOre(Number(target.amount))
  if (!Number.isFinite(amountSek) || amountSek === 0) return null
  const resolved = await withSettlementAccount(supabase, companyId, target)
  const account = resolved.settlement_account?.trim() || null
  if (!account || !isAccountNumber(account)) return null
  const windowEnd = coveringVoucherWindowEnd(target.date, account)
  if (!windowEnd) return null
  const excluded = new Set(opts?.excludeJournalEntryIds ?? [])

  const lines = (
    await fetchCoveringVoucherLines(
      supabase,
      companyId,
      account,
      { start: target.date, end: windowEnd },
      coveringVoucherSourceTypes(account),
    )
  ).filter((l) => l.journal_entry && !excluded.has(l.journal_entry.id))
  const inRowDirection = (l: CoveringVoucherLine) => Number(amountSek > 0 ? l.debit_amount : l.credit_amount) > 0
  if (!lines.some(inRowDirection)) return null

  const entryIds = [...new Set(lines.filter(inRowDirection).map((l) => l.journal_entry.id))]
  const read = await readBankLegHolders(supabase, companyId, entryIds, [target.id])
  if (!read.ok) throw new Error('covering check: the bank rows of the verifikat could not be read')
  const heldByEntry = new Map<string, number>()
  for (const id of entryIds) {
    const onAccount = holdersOnAccount(read.holders.get(id) ?? [], {
      cashAccountId: target.cash_account_id ?? null,
      currency: 'SEK',
    })
    let held = 0
    for (const h of onAccount) {
      if (amountSek > 0 ? h.amount > 0 : h.amount < 0) held += Math.abs(h.amount)
    }
    heldByEntry.set(id, held)
  }

  // What a verifikat was booked from is read only for those with room for
  // the row: a bulk book's own verifikat is fully held and never read.
  const linesByEntry = new Map<string, CoveringVoucherLine[]>()
  for (const l of lines) {
    const list = linesByEntry.get(l.journal_entry.id) ?? []
    list.push(l)
    linesByEntry.set(l.journal_entry.id, list)
  }
  const roomy = entryIds.filter((id) => pickCoveringVoucher({ amountSek }, linesByEntry.get(id) ?? [], heldByEntry) !== null)
  if (roomy.length === 0) return null
  // Only a row on a provider's account that is never part of a payout is
  // held by a transfer as its other end alone; any other row by room.
  let ends: Map<string, number[]> | undefined
  if (!isBankRangeAccount(account) && (await neverPartOfAPayout(supabase, companyId, target.id))) {
    try {
      ends = await transferOtherEnds(supabase, companyId, roomy, linesByEntry, account)
    } catch (err) {
      // Unreadable: every verifikat holds the row by room, as before.
      log.warn('booked-from rows unreadable: covering check holds by room', err)
    }
  }

  const pick = pickCoveringVoucher({ amountSek }, lines, heldByEntry, ends)
  if (!pick) return null
  const { entry, facts } = pick
  return {
    transaction_id: null,
    journal_entry_id: entry.id,
    voucher_label: formatVoucher(entry),
    entry_date: entry.entry_date,
    description: entry.description,
    amount: facts.booked,
    account_number: account,
    currency: null,
    amount_in_currency: null,
    amount_verified: true,
    unverified_reason: null,
    covering: facts,
  }
}

/**
 * Unified booking-time duplicate guard. Returns the single best already-booked
 * candidate for this bank line: a sibling transaction first (the cheaper,
 * higher-confidence signal), then a ledger-only voucher that books the same
 * movement, then a samlingsverifikat that holds the row's day
 * (detectCoveringVoucher). Null when none fires. This is the function every
 * booking chokepoint should call (web /book + /categorize routes, bulk book
 * and the agent commit executors) so all paths reject the same
 * double-bookings.
 *
 * The three probes only read, so they run side by side instead of one after
 * another (every booking waited for each in turn); the first that fires, in
 * the order above, answers. When none fires and one could not be read, its
 * failure is thrown (firstCandidate).
 */
export async function detectBookingDuplicate(
  supabase: SupabaseClient,
  companyId: string,
  target: BookingTarget,
  opts?: BookingDuplicateExclusions,
): Promise<BookedDuplicateCandidate | null> {
  const sibling = startedAhead(detectBookedDuplicateTransaction(supabase, companyId, target, opts))
  // Both ledger halves judge the row on its settlement account: read it once.
  const resolved = startedAhead(withSettlementAccount(supabase, companyId, target))
  const twin = startedAhead(resolved.then((row) => detectLedgerDuplicateVoucher(supabase, companyId, row, opts)))
  const covering = startedAhead(resolved.then((row) => detectCoveringVoucher(supabase, companyId, row, opts)))
  return firstCandidate([() => sibling, () => twin, () => covering])
}
