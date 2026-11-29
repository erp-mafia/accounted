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
 * left out: it would floor a backfill on one sale. So is a samlingsverifikat
 * bulk book created over bank or feed rows: it is source_type 'manual', but
 * it books exactly the rows its bank_booking_context names, which the feed's
 * external_id dedup already sees. Counted, it refused the next row of its own
 * day and every earlier day, so a second samlingsverifikat for one day, or
 * days booked out of date order, never passed. bank_booking_context is fixed
 * when the voucher is made (guard_bank_booking_context), so a feed row linked
 * to a hand-entered voucher later leaves it '[]' and counted.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { fetchMigrationCoverageEnd } from '@/lib/bookkeeping/migration-coverage-end'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'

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
 * guess the floor. The migration end reads a failure before any voucher is
 * read as "no migration" (fetchMigrationCoverageEnd), which leaves the
 * backfill as it was before.
 */
export async function ledgerCoverage(
  supabase: SupabaseClient,
  companyId: string,
  settlementAccounts: readonly string[],
  fromDay: string,
): Promise<LedgerCoverage | null> {
  type HandEntry = { id: string; entry_date: string; voucher_series?: string | null; voucher_number?: number | null }
  const [migratedThrough, handLines] = await Promise.all([
    fetchMigrationCoverageEnd(supabase, companyId),
    settlementAccounts.length === 0
      ? Promise.resolve([])
      : fetchEntryLines<{ journal_entry: HandEntry }>({
          supabase,
          entryColumns: 'entry_date, voucher_series, voucher_number',
          lineColumns: 'account_number',
          filterEntries: (q: EntryLinesQuery) =>
            q
              .eq('company_id', companyId)
              .eq('status', 'posted')
              .eq('source_type', 'manual')
              // Written by hand, not made to book bank or feed rows.
              .eq('bank_booking_context', '[]')
              .gte('entry_date', fromDay),
          filterLines: (q: EntryLinesQuery) => q.in('account_number', [...settlementAccounts]),
          attachEntriesAs: 'journal_entry',
        }),
  ])

  let latest: LedgerCoverage | null =
    migratedThrough && migratedThrough >= fromDay ? { through: migratedThrough, source: 'migrated_ledger' } : null
  for (const line of handLines) {
    const entry = line.journal_entry
    const day = entry?.entry_date
    if (!day) continue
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
