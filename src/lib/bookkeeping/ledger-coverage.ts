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
 * Two kinds of voucher say the books already hold the money:
 * - the migrated ledger (fetchMigrationCoverageEnd): every affärshändelse up
 *   to the last imported voucher is in it, on whatever account the old system
 *   used (seen: Stripe and POS sales migrated on 1510/1580/1930, never 1686);
 * - a hand-entered voucher on the connector's settlement account, such as a
 *   samlingsverifikat for a range of Stripe sales on 1686. Counted even when
 *   a feed row was later linked to it: linking does not make it a feed
 *   booking.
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
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { fetchMigrationCoverageEnd } from '@/lib/bookkeeping/migration-coverage-end'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { equalOre, sumOre } from '@/lib/money'

/** The kind of voucher that says the books already hold a day. */
export type LedgerCoverageSource = 'migrated_ledger' | 'manual_voucher'

export interface LedgerCoverage {
  /** The latest day on or after `fromDay` that the books already hold. */
  through: string
  /**
   * What is dated that day: the migrated ledger's last imported voucher, or a
   * hand-entered voucher on the settlement account. On a tie the hand-entered
   * one, which can be named.
   */
  source: LedgerCoverageSource
  /**
   * The hand-entered voucher dated `through`, when it is the source. It sets
   * the day; an earlier one may be the voucher that holds an earlier row.
   */
  voucher?: { journal_entry_id: string; voucher_label: string }
}

/**
 * How far the books already hold the money from `fromDay` on, and what says
 * so, or null when nothing from `fromDay` on is booked outside the feed. A
 * refusal built on it names the day and its source, so nobody has to probe
 * day by day for the boundary (crm#1901).
 *
 * Throws when the hand-entered vouchers cannot be read: the caller must not
 * guess the floor. The migration end reads a failure as "no migration"
 * (fetchMigrationCoverageEnd), which leaves the backfill as it was before.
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
    bank_booking_context?: Array<{
      settlement_account?: string | null
      amount?: number | null
      currency?: string | null
    }> | null
  }
  const [migratedThrough, handLines] = await Promise.all([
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
  ])

  // Each voucher's movement on each settlement account: its lines' nets
  // (debit positive) and their sizes (debit plus credit).
  const netKey = (entryId: string, account: string) => `${entryId}\u0000${account}`
  const moves = new Map<string, { nets: number[]; sizes: number[] }>()
  for (const line of handLines) {
    if (!line.journal_entry) continue
    const k = netKey(line.journal_entry.id, line.account_number)
    const debit = Number(line.debit_amount)
    const credit = Number(line.credit_amount)
    const move = moves.get(k) ?? { nets: [], sizes: [] }
    move.nets.push(debit - credit)
    move.sizes.push(debit + credit)
    moves.set(k, move)
  }
  // The voucher's lines on the account move exactly the rows it names there,
  // or, when it names rows only on other accounts, exactly their mirror (the
  // transfer off this account): a feed booking. They move nothing besides:
  // all one way (the rows netted), or, for rows on this account, as much each
  // way as the rows (row by row). Lines that go both ways further can hold a
  // period's sales and still net to the rows. A row without an amount, or in
  // another currency than kronor, never matches, so the voucher counts.
  const booksOwnRows = (entry: HandEntry, account: string): boolean => {
    const context = entry.bank_booking_context ?? []
    if (context.length === 0) return false
    const own = context.filter((row) => row.settlement_account === account)
    const rows = own.length > 0 ? own : context
    if (!rows.every((row) => isKronorCurrency(row.currency))) return false
    const move = moves.get(netKey(entry.id, account))
    const net = sumOre(move?.nets ?? [])
    const size = sumOre(move?.sizes ?? [])
    const amounts = rows.map((row) => Number(row.amount))
    const rowsNet = own.length > 0 ? sumOre(amounts) : -sumOre(amounts)
    if (!equalOre(rowsNet, net)) return false
    if (equalOre(size, Math.abs(net))) return true
    return own.length > 0 && equalOre(size, sumOre(amounts.map(Math.abs)))
  }
  // Once per voucher and account, not once per line.
  const ownRows = new Map<string, boolean>()
  const isOwnBooking = (entry: HandEntry, account: string): boolean => {
    const k = netKey(entry.id, account)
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
