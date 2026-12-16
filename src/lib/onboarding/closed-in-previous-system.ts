import type { SupabaseClient } from '@supabase/supabase-js'
import { ARETS_RESULTAT_CLOSING_ACCOUNT } from '@/lib/bookkeeping/bas-data/result-accounts'
import { fetchEntriesWithAccountLines, fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { IMPORTED_ENTRIES, mailedFilesOnly } from '@/lib/bookkeeping/imported-entries'
import { isZeroOre } from '@/lib/money'

/** What a year holds besides verifikat made here: the imported ones and its opening balance. */
const NOT_MADE_HERE = '("import","opening_balance")'

/**
 * Which of `yearIds` hold a verifikat made in Accounted on a result account
 * (BAS class 3-8): years kept here at least in part, whose result the
 * previous system's bokslut cannot have closed. One read over all the years,
 * which finds no verifikat at all for years that are only imported. Throws on
 * a failed read.
 */
export async function yearsWithOwnResult(
  supabase: SupabaseClient,
  companyId: string,
  yearIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (yearIds.length === 0) return new Set()
  const lines = await fetchEntryLines<{ journal_entries: { fiscal_period_id: string } }>({
    supabase,
    entryColumns: 'fiscal_period_id',
    lineColumns: 'account_number',
    filterEntries: (query: EntryLinesQuery) =>
      query
        .eq('company_id', companyId)
        .in('fiscal_period_id', [...yearIds])
        .in('status', ['posted', 'reversed'])
        .not('source_type', 'in', NOT_MADE_HERE),
    // Account numbers are strings: classes 3-8 sort from '3' up to '9'.
    filterLines: (query: EntryLinesQuery) => query.gte('account_number', '3').lt('account_number', '9'),
  })
  return new Set(lines.map((line) => line.journal_entries.fiscal_period_id))
}

/**
 * Whether the books prove that the year was closed in the previous system:
 *
 * - every verifikat in it is imported, or its opening balance. One made in
 *   Accounted, or brought by a mailed SIE file (imported-entries.ts), means
 *   the year was kept here too, and
 * - its result is booked through 8999 Årets resultat by the imported ones.
 *
 * A year booked on no 8999, whatever the legal form, proves nothing and
 * answers false. Throws on a failed read: the caller leaves the year out.
 */
export async function closedInPreviousSystem(
  supabase: SupabaseClient,
  companyId: string,
  year: { id: string; period_start: string; period_end: string },
): Promise<boolean> {
  // Asked first: in a year kept here the first row answers, and nothing more is read.
  const madeHere = await supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', year.id)
    .not('source_type', 'in', NOT_MADE_HERE)
    .limit(1)
  if (madeHere.error) throw new Error(`Failed to read the year's verifikat: ${madeHere.error.message}`)
  if ((madeHere.data ?? []).length > 0) return false

  const [mailed, closing] = await Promise.all([
    mailedFilesOnly(supabase.from(IMPORTED_ENTRIES).select('id'))
      .eq('company_id', companyId)
      .eq('fiscal_period_id', year.id)
      .limit(1),
    fetchEntriesWithAccountLines(supabase, companyId, {
      start: year.period_start,
      end: year.period_end,
      accounts: [ARETS_RESULTAT_CLOSING_ACCOUNT],
      statuses: ['posted'],
      allLines: false,
    }),
  ])
  if (mailed.error) throw new Error(`Failed to read the year's mailed verifikat: ${mailed.error.message}`)
  if ((mailed.data ?? []).length > 0) return false
  // No opening balance books 8999; only an imported verifikat is proof.
  const booked = (closing ?? [])
    .filter((entry) => entry.source_type === 'import')
    .flatMap((entry) => entry.lines)
    .reduce((sum, line) => sum + Number(line.debit_amount) - Number(line.credit_amount), 0)
  return !isZeroOre(booked)
}
