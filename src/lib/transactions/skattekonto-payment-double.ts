/**
 * Booking-time guard, skattekonto half, the payment itself: a bank line about
 * to be booked as a payment to or from Skatteverket when the books already
 * hold that payment on ANOTHER of the company's bank accounts.
 *
 * Such a payment reaches us twice: as a bank row, and as the skattekonto's own
 * "Inbetalning bokförd" row. Booked from the skattekonto first, it is put on
 * the company's primary bank account (resolvePrimaryBankAccount), which need
 * not be the one the money left. The bank-line half then looks on the row's
 * own account (detectLedgerDuplicateVoucher), finds nothing, and the payment
 * is booked a second time: the skattekonto holds it twice, and a bank account
 * it never touched is off by the amount (felaktig bokföring, BFL 5 kap. 1-2 §).
 * The forward order (bank first, skattekonto row second) is refused by
 * LEDGER_DIRECT_EXISTS (extensions/general/skatteverket/lib/skattekonto-direct.ts).
 *
 * The rule: the kontering puts Skatteverket's side (the skattekonto account or
 * a tax account) against the cash leg, and a live verifikat dated within
 * PAYMENT_DOUBLE_WINDOW_DAYS
 *   - moves its bank accounts together by exactly the same amount on the same
 *     side, none of them the row's own, with Skatteverket's side against it;
 *   - has no bank row of its own: with one it is another payment;
 *   - is no storno and no opening balance, and no other verifikat of those days
 *     takes it back.
 *
 * A warning like every half of the guard, never a block: the refusal is
 * TRANSACTION_BOOK_POSSIBLE_DUPLICATE with `candidate.skattekonto.paid_from`
 * set, and force bound to the candidate books anyway. Null without counter
 * lines, for any other kontering, and on any read error.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { addDaysIso, daysBetweenIso } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import type { BookingDuplicateExclusions } from '@/lib/transactions/booking-duplicate-detection'
import {
  ANY_CASH_ACCOUNT,
  SKATTEKONTO_LEDGER_ACCOUNT_SET,
  SKATTEKONTO_TAX_ACCOUNTS,
  isCashAccount,
  isSkatteverketSideAccount,
} from '@/lib/transactions/skattekonto-tax-accounts'
import type {
  BookingCounterLine,
  KonteringBookingTarget,
  MonthEntryLine,
  SkattekontoTaxDoubleCandidate,
} from '@/lib/transactions/skattekonto-tax-double'
import { readBankLegHolders } from '@/lib/transactions/voucher-bank-leg'

const log = createLogger('transactions/skattekonto-payment-double')

/** ± days around the bank line: the bank-line half's own window, VOUCHER_DUPLICATE_DATE_WINDOW_DAYS (a test pins the two equal). */
export const PAYMENT_DOUBLE_WINDOW_DAYS = 7

const toOre = (n: number | string | null | undefined) => Math.round(Number(n || 0) * 100)

/** A payment between a bank account and Skatteverket, ledger sign: negative is money out. */
interface SkatteverketPayment {
  ore: number
  bankAccounts: ReadonlySet<string>
}

/**
 * Pure: what `lines` move between the bank and Skatteverket, or null when they
 * are no such payment. Skatteverket's side has to go against the bank's: a
 * salary payout that withholds tax credits both, and a transfer between bank
 * accounts moves nothing on them together.
 */
export function skatteverketPaymentOf(lines: ReadonlyArray<BookingCounterLine>): SkatteverketPayment | null {
  const net = new Map<string, number>()
  for (const l of lines) net.set(l.account_number, (net.get(l.account_number) ?? 0) + toOre(l.net))
  const moved = [...net.entries()].filter(([, ore]) => ore !== 0)
  const bank = moved.filter(([account]) => isCashAccount(account))
  const ore = bank.reduce((sum, [, o]) => sum + o, 0)
  const againstSkatteverket = moved.some(([account, o]) => isSkatteverketSideAccount(account) && Math.sign(o) === -Math.sign(ore))
  return againstSkatteverket ? { ore, bankAccounts: new Set(bank.map(([account]) => account)) } : null
}

/**
 * Pure: the verifikat among `lines` that book the same payment from other bank
 * accounts, nearest the booking's date first, then lowest id, so a force
 * re-detect returns the candidate the user reviewed. Which of them has a bank
 * row of its own is not known here.
 */
export function pickPaymentsElsewhere(
  bookingDate: string,
  payment: SkatteverketPayment,
  lines: ReadonlyArray<MonthEntryLine>,
  excludeEntryIds: ReadonlySet<string> = new Set(),
): Array<{ entry: MonthEntryLine['journal_entry']; paidFrom: string }> {
  const byEntry = new Map<string, { entry: MonthEntryLine['journal_entry']; lines: BookingCounterLine[] }>()
  for (const line of lines) {
    const e = line.journal_entry
    if (!e || excludeEntryIds.has(e.id) || e.reverses_id || e.source_type === 'storno' || e.source_type === 'opening_balance') continue
    const seen = byEntry.get(e.id) ?? { entry: e, lines: [] }
    seen.lines.push({ account_number: line.account_number, net: (toOre(line.debit_amount) - toOre(line.credit_amount)) / 100 })
    byEntry.set(e.id, seen)
  }
  const payments = [...byEntry.values()].flatMap((s) => {
    const paid = skatteverketPaymentOf(s.lines)
    return paid ? [{ entry: s.entry, paid }] : []
  })
  const sameAccounts = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x))
  const daysAway = (e: MonthEntryLine['journal_entry']) => Math.abs(daysBetweenIso(e.entry_date, bookingDate))
  return payments
    .filter(({ paid }) => paid.ore === payment.ore && ![...paid.bankAccounts].some((a) => payment.bankAccounts.has(a)))
    .filter(({ paid }) => !payments.some((o) => o.paid.ore === -paid.ore && sameAccounts(o.paid.bankAccounts, paid.bankAccounts)))
    .sort((a, b) => daysAway(a.entry) - daysAway(b.entry) || a.entry.id.localeCompare(b.entry.id))
    .map(({ entry, paid }) => ({ entry, paidFrom: [...paid.bankAccounts].sort().join(', ') }))
}

/** See the module comment. Null when it does not fire or a read fails. */
export async function detectSkattekontoPaymentDouble(
  supabase: SupabaseClient,
  companyId: string,
  target: KonteringBookingTarget,
  opts?: BookingDuplicateExclusions,
): Promise<SkattekontoTaxDoubleCandidate | null> {
  try {
    const payment = skatteverketPaymentOf(target.counter_lines ?? [])
    const date = target.date.slice(0, 10)
    if (!payment || Number.isNaN(Date.parse(date))) return null
    const skatteverket = [...SKATTEKONTO_LEDGER_ACCOUNT_SET, ...SKATTEKONTO_TAX_ACCOUNTS]
    const lines = await fetchEntryLines<MonthEntryLine>({
      supabase,
      entryColumns: 'id, entry_date, description, voucher_series, voucher_number, source_type, reverses_id',
      lineColumns: 'account_number, debit_amount, credit_amount',
      filterEntries: (q: EntryLinesQuery) =>
        q
          .eq('company_id', companyId)
          .gte('entry_date', addDaysIso(date, -PAYMENT_DOUBLE_WINDOW_DAYS))
          .lte('entry_date', addDaysIso(date, PAYMENT_DOUBLE_WINDOW_DAYS))
          .in('status', ['draft', 'posted']),
      filterLines: (q: EntryLinesQuery) => q.or(`account_number.in.(${skatteverket.join(',')}),${ANY_CASH_ACCOUNT}`),
      attachEntriesAs: 'journal_entry',
    })
    const found = pickPaymentsElsewhere(date, payment, lines, new Set(opts?.excludeJournalEntryIds ?? []))
    if (found.length === 0) return null
    const held = await readBankLegHolders(supabase, companyId, found.map((f) => f.entry.id), [target.id])
    if (!held.ok) {
      log.warn('bank rows of the verifikat unreadable: no double-payment warning shown', { companyId })
      return null
    }
    const best = found.find((f) => !held.holders.get(f.entry.id)?.length)
    if (!best) return null
    return {
      transaction_id: null,
      journal_entry_id: best.entry.id,
      // A draft has no number yet: empty, so every reader says "a verifikat".
      voucher_label: best.entry.voucher_number ? formatVoucher(best.entry) : '',
      entry_date: best.entry.entry_date,
      description: best.entry.description,
      amount: Math.abs(payment.ore) / 100,
      // Nothing to link the row to: the verifikat found is on another account.
      account_number: null,
      currency: null,
      amount_in_currency: null,
      amount_verified: true,
      unverified_reason: null,
      skattekonto: { paid_from: best.paidFrom },
    }
  } catch (err) {
    log.warn('skattekonto payment double probe failed: no double-payment warning shown', err)
    return null
  }
}
