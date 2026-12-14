/**
 * How far the books already hold a feed connector's money (crm#1386).
 *
 * A backfill moves a connector's cursor back to a chosen day and brings every
 * row from there into the inbox (Stripe) or onto the Orders page (Shopify,
 * WooCommerce, Zettle) as unbooked. Before the connection existed the company
 * kept those books another way, and a row from a period that is already
 * booked is not new money: booking it again counts the same sale twice. The
 * external_id dedup cannot see that, because a voucher made outside the feed
 * has no external_id.
 *
 * Three kinds of voucher say the books already hold the money:
 * - the migrated ledger (fetchMigrationCoverageEnd): every affärshändelse up
 *   to the last imported voucher is in it, on whatever account the old system
 *   used (seen: Stripe and POS sales migrated on 1510/1580/1930, never 1686);
 * - a hand-entered voucher on the connector's settlement account, such as a
 *   samlingsverifikat for a range of Stripe sales on 1686. Counted even when
 *   a feed row was later linked to it: linking does not make it a feed
 *   booking.
 * - a mailed SIE file's verifikat on the connector's settlement account
 *   (lib/import/sie-mail-proposal.ts): a register or a card provider mails
 *   its days, and a person approved them. Counted per account, as a
 *   hand-entered voucher is: it is no migration (imported-entries.ts), so it
 *   never stands for every account.
 * A voucher the booking of a feed row created (bank_transaction), an invoice
 * payment or a single booked order is one movement, not the period, and is
 * left out: it would floor a backfill on one sale. So is a manual voucher's
 * line booked from the settlement account's own rows, such as the
 * samlingsverifikat bulk_book_transactions posts with source_type 'manual'
 * from Stripe rows: the voucher names those rows in bank_booking_context, each
 * with the account it settles on and its amount. Counting it made each booked
 * Stripe day refuse every earlier day and the day's second verifikat. Its
 * lines on an account are left out only when they move exactly the named
 * rows' total there, the check bulk_book_transactions makes itself
 * (BANK_BOOKING_SETTLEMENT_CHANGED). A voucher that names rows only on other
 * accounts, such as a Stripe payout booked from its row on 1930, has its lines
 * on the account left out when they move exactly the mirror of those rows:
 * the transfer of that money off the account, one movement like the same
 * payout booked through categorize. Either way the lines must move that money
 * and nothing more: all one way, or for its own rows also row by row. A
 * manual voucher that names one row but books a period on the account (the
 * API takes a context on any manual voucher), or a payout on 1930 that also
 * books the period's sales on 1686, still counts, also when its lines there
 * go both ways and net to exactly the rows. So does a voucher whose rows the
 * lines are matched against (those on the account, else all its rows for the
 * mirror) include one in another currency: its amount is in that currency and
 * the lines are kronor, so the two are never compared. bulk_book_transactions
 * refuses such rows (BULK_BOOK_FOREIGN_CURRENCY); only a voucher whose author
 * wrote the lines carries one. The context stays as posted
 * (guard_bank_booking_context), so a later link does not change what counts.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { feedBookingOnAccount, type BookedFromRow } from '@/lib/bookkeeping/feed-booking-on-account'
import { fetchMigrationCoverageEnd } from '@/lib/bookkeeping/migration-coverage-end'
import { IMPORTED_ENTRIES, mailedFilesOnly } from '@/lib/bookkeeping/imported-entries'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'

/** The kind of voucher that says the books already hold a day. */
export type LedgerCoverageSource = 'migrated_ledger' | 'manual_voucher' | 'mailed_file'

export interface LedgerCoverage {
  /** The latest day on or after `fromDay` that the books already hold. */
  through: string
  /**
   * What is dated that day: the migrated ledger's last imported voucher, or a
   * hand-entered or mailed file's voucher on the settlement account. On a tie
   * the voucher on the account, which can be named.
   */
  source: LedgerCoverageSource
  /**
   * The voucher on the account dated `through`, when it is the source. It
   * sets the day; an earlier one may be the voucher that holds an earlier row.
   */
  voucher?: { journal_entry_id: string; voucher_label: string }
}

/**
 * How far the books already hold the money from `fromDay` on, and what says
 * so, or null when nothing from `fromDay` on is booked outside the feed. A
 * refusal built on it names the day and its source, so nobody has to probe
 * day by day for the boundary (crm#1901).
 *
 * Throws when the hand-entered or mailed vouchers cannot be read: the caller
 * must not guess the floor. The migration end reads a failure before any
 * voucher is read as "no migration" (fetchMigrationCoverageEnd), which leaves
 * the backfill as it was before.
 */
export async function ledgerCoverage(
  supabase: SupabaseClient,
  companyId: string,
  settlementAccounts: readonly string[],
  fromDay: string,
): Promise<LedgerCoverage | null> {
  type HandEntry = {
    id: string
    entry_date: string
    voucher_series?: string | null
    voucher_number?: number | null
    bank_booking_context?: BookedFromRow[] | null
  }
  type MailedEntry = { id: string; entry_date: string; voucher_series?: string | null; voucher_number?: number | null }
  const [migratedThrough, handLines, mailedLines] = await Promise.all([
    fetchMigrationCoverageEnd(supabase, companyId),
    settlementAccounts.length === 0
      ? Promise.resolve([])
      : fetchEntryLines<{
          account_number: string
          debit_amount: number
          credit_amount: number
          journal_entry: HandEntry
        }>({
          supabase,
          entryColumns: 'entry_date, voucher_series, voucher_number, bank_booking_context',
          lineColumns: 'account_number, debit_amount, credit_amount',
          filterEntries: (q: EntryLinesQuery) =>
            q
              .eq('company_id', companyId)
              .eq('status', 'posted')
              .eq('source_type', 'manual')
              .gte('entry_date', fromDay),
          filterLines: (q: EntryLinesQuery) => q.in('account_number', [...settlementAccounts]),
          attachEntriesAs: 'journal_entry',
        }),
    settlementAccounts.length === 0
      ? Promise.resolve([])
      : fetchEntryLines<{ account_number: string; journal_entry: MailedEntry }>({
          supabase,
          entryTable: IMPORTED_ENTRIES,
          entryColumns: 'entry_date, voucher_series, voucher_number',
          lineColumns: 'account_number',
          filterEntries: (q: EntryLinesQuery) =>
            mailedFilesOnly(q)
              .eq('company_id', companyId)
              .eq('status', 'posted')
              .gte('entry_date', fromDay),
          filterLines: (q: EntryLinesQuery) => q.in('account_number', [...settlementAccounts]),
          attachEntriesAs: 'journal_entry',
        }),
  ])

  // Each voucher's lines on each settlement account.
  const lineKey = (entryId: string, account: string) => `${entryId}\u0000${account}`
  const moves = new Map<string, Array<{ debit_amount: number; credit_amount: number }>>()
  for (const line of handLines) {
    if (!line.journal_entry) continue
    const k = lineKey(line.journal_entry.id, line.account_number)
    const move = moves.get(k) ?? []
    move.push(line)
    moves.set(k, move)
  }
  // A feed booking (feedBookingOnAccount): its lines on the account move only
  // the rows it was booked from, or their mirror, so the voucher counts only
  // when they do not.
  const booksOwnRows = (entry: HandEntry, account: string): boolean =>
    feedBookingOnAccount(entry.bank_booking_context, moves.get(lineKey(entry.id, account)) ?? [], account) !== null
  // Once per voucher and account, not once per line.
  const ownRows = new Map<string, boolean>()
  const isOwnBooking = (entry: HandEntry, account: string): boolean => {
    const k = lineKey(entry.id, account)
    const known = ownRows.get(k)
    if (known !== undefined) return known
    const own = booksOwnRows(entry, account)
    ownRows.set(k, own)
    return own
  }

  let latest: LedgerCoverage | null =
    migratedThrough && migratedThrough >= fromDay ? { through: migratedThrough, source: 'migrated_ledger' } : null
  for (const line of handLines) {
    const entry = line.journal_entry
    const day = entry?.entry_date
    if (!day) continue
    if (isOwnBooking(entry, line.account_number)) continue
    if (latest === null || day > latest.through || (day === latest.through && latest.source === 'migrated_ledger')) {
      latest = {
        through: day,
        source: 'manual_voucher',
        voucher: { journal_entry_id: entry.id, voucher_label: formatVoucher(entry) },
      }
    }
  }
  for (const line of mailedLines) {
    const entry = line.journal_entry
    const day = entry?.entry_date
    if (!day) continue
    if (latest === null || day > latest.through || (day === latest.through && latest.source === 'migrated_ledger')) {
      latest = {
        through: day,
        source: 'mailed_file',
        voucher: { journal_entry_id: entry.id, voucher_label: formatVoucher(entry) },
      }
    }
  }
  return latest
}

/** The day alone (ledgerCoverage): what the backfill floor needs. */
export async function ledgerCoveredThrough(
  supabase: SupabaseClient,
  companyId: string,
  settlementAccounts: readonly string[],
  fromDay: string,
): Promise<string | null> {
  return (await ledgerCoverage(supabase, companyId, settlementAccounts, fromDay))?.through ?? null
}
