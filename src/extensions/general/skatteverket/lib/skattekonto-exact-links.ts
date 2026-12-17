import type { SupabaseClient } from '@supabase/supabase-js'
import { readSkattekontoInBooks } from '@/lib/company/skattekonto-in-books'
import { addDaysIso, daysBetweenIso } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { isRuleLinkBasis } from '@/lib/links/link-basis'
import { linkSkattekontoRow, releaseLinksToReversed, skattekontoEntryNet } from '@/lib/skatteverket/skattekonto-link'
import { whereSkatteverketRow } from '@/lib/skatteverket/skattekonto-open-rows'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { combinedMatchWindow, parseAgiPeriod, type EntryView, type OpenRowMatches } from './skattekonto-match'

const log = createLogger('skattekonto-exact-links')

/**
 * The skattekonto rows the sync links by itself.
 *
 * Every other match waits as a proposal for a person (skattekonto-proposals.ts).
 * A row is linked without one only when nothing is left to judge:
 *   - exactly one verifikat in the matching window settles the row, it is
 *     posted, holds no other row, and its whole movement on the skattekonto
 *     account is the row's amount, to the ore;
 *   - it is dated at most EXACT_LINK_MAX_DAYS from the row;
 *   - when the row names a declaration month ("Avdragen skatt maj 2026"), the
 *     verifikat's text names no other, and no verifikat of the amount that
 *     nothing explains is dated from the first day of that month: a company
 *     may book the tax with the month's salaries, a month before the draw;
 *   - no other open row could be settled by that verifikat, and no other row
 *     of the same amount, whatever became of it, lies within
 *     RIVAL_WINDOW_DAYS of the row or the verifikat: two equal payments a
 *     week apart are for a person to tell apart;
 *   - no open row of the same amount that nothing in the books can settle
 *     lies within UNBOOKED_RIVAL_WINDOW_DAYS: of a monthly amount with one
 *     verifikat too few, the late one may be last month's;
 *   - the verifikat is an event, not an ingående balans;
 *   - nobody ever took a link off the row (link_removed_at): it never comes
 *     back by itself.
 *
 * Linking changes no verifikat, so a locked period does not matter, and the
 * link is removed like any other (Avstämning, Koppla bort). It is recorded
 * with basis rule_amount_date, and like every link it lasts as long as its
 * verifikat (releaseReversedLinks).
 */
export const EXACT_LINK_MAX_DAYS = 3
const RIVAL_WINDOW_DAYS = 14
const UNBOOKED_RIVAL_WINDOW_DAYS = 45
const EXACT_LINK_RULE_ID = 'skattekonto_exact_match'
/** Links written at a time; each is its own guarded write on its own row and verifikat. */
const LINKS_AT_A_TIME = 5

export interface ExactLinkRow {
  id: string
  transaktionsdatum: string
  transaktionstext: string | null
  belopp_skatteverket: number
  link_removed_at: string | null
}

export interface ExactLink {
  skattekonto_transaction_id: string
  journal_entry_id: string
}

interface ExactPair {
  row: ExactLinkRow
  entryId: string
  entryDate: string
}

type AmountOnDay = Pick<ExactLinkRow, 'id' | 'transaktionsdatum' | 'belopp_skatteverket'>

const daysApart = (a: string, b: string): number => Math.abs(daysBetweenIso(a, b))

/** Both texts name a declaration month, and not the same one. */
function nameDifferentMonths(rowText: string | null, entryText: string): boolean {
  const a = rowText ? parseAgiPeriod(rowText) : null
  const b = a && parseAgiPeriod(entryText)
  return !!a && !!b && (a.year !== b.year || a.month !== b.month)
}

/** The pairs the matcher's own answer already proves one to one. */
export function exactPairs(rows: ExactLinkRow[], matches: OpenRowMatches): ExactPair[] {
  const wantedBy = new Map<string, number>()
  for (const candidates of matches.candidatesByRow.values()) {
    for (const c of candidates) wantedBy.set(c.journal_entry_id, (wantedBy.get(c.journal_entry_id) ?? 0) + 1)
  }

  const netOf = (view: EntryView) => skattekontoEntryNet(view.lines, matches.account).net
  /** The verifikat that no row explains: none linked, and no open row could settle them. */
  const unexplained = [...matches.entryViews.values()].filter((v) => v.linked.length === 0 && !wantedBy.has(v.entry.id))

  const pairs: ExactPair[] = []
  for (const row of rows) {
    const amount = roundOre(row.belopp_skatteverket)
    if (row.link_removed_at || amount === 0) continue
    const candidates = matches.candidatesByRow.get(row.id) ?? []
    if (candidates.length !== 1) continue
    const [only] = candidates
    const view = matches.entryViews.get(only.journal_entry_id)
    if (!view || only.status !== 'posted' || view.linked.length > 0) continue
    if (wantedBy.get(only.journal_entry_id) !== 1) continue
    // Never more than the matcher itself would propose.
    if (matches.suggestions.get(row.id)?.journal_entry_id !== only.journal_entry_id) continue
    if (netOf(view) !== amount) continue
    if (daysApart(row.transaktionsdatum, only.entry_date) > EXACT_LINK_MAX_DAYS) continue
    if (nameDifferentMonths(row.transaktionstext, only.description)) continue
    // Closer than 14 days it would be a candidate above; a named month reaches further back.
    const { from } = combinedMatchWindow(row.transaktionsdatum, [row])
    if (unexplained.some((v) => v.entry.entry_date >= from && v.entry.entry_date < row.transaktionsdatum && netOf(v) === amount)) continue
    pairs.push({ row, entryId: only.journal_entry_id, entryDate: only.entry_date })
  }
  return pairs
}

/** The pairs with no other row of the same amount near the row or the verifikat. */
export function withoutRivalRows(
  pairs: ExactPair[],
  companyRows: AmountOnDay[],
  matches: Pick<OpenRowMatches, 'candidatesByRow'>,
): ExactPair[] {
  return pairs.filter(
    ({ row, entryDate }) =>
      !companyRows.some((other) => {
        if (other.id === row.id || roundOre(other.belopp_skatteverket) !== roundOre(row.belopp_skatteverket)) return false
        const days = Math.min(
          daysApart(other.transaktionsdatum, row.transaktionsdatum),
          daysApart(other.transaktionsdatum, entryDate),
        )
        // The matcher answers for every open row; one it found nothing for is not booked.
        const unbooked = matches.candidatesByRow.get(other.id)?.length === 0
        return days <= (unbooked ? UNBOOKED_RIVAL_WINDOW_DAYS : RIVAL_WINDOW_DAYS)
      }),
  )
}

/** Every row on Skatteverket's side dated near the pairs, upcoming ones included. Throws on a failed read. */
async function readRowsNear(supabase: SupabaseClient, companyId: string, pairs: ExactPair[]): Promise<AmountOnDay[]> {
  const days = pairs.flatMap((p) => [p.row.transaktionsdatum, p.entryDate]).sort()
  const rows = await fetchAllRows<{ id: string; transaktionsdatum: string; belopp_skatteverket: number | string }>(
    ({ from, to }) =>
      whereSkatteverketRow(
        supabase
          .from('skattekonto_transactions')
          .select('id, transaktionsdatum, belopp_skatteverket')
          .eq('company_id', companyId),
      )
        .gte('transaktionsdatum', addDaysIso(days[0], -UNBOOKED_RIVAL_WINDOW_DAYS))
        .lte('transaktionsdatum', addDaysIso(days[days.length - 1], UNBOOKED_RIVAL_WINDOW_DAYS))
        .order('id', { ascending: true })
        .range(from, to),
    { dedupeBy: (r) => r.id },
  )
  return rows.map((r) => ({ ...r, belopp_skatteverket: Number(r.belopp_skatteverket) }))
}

/** Which of the verifikat are an ingående balans. Throws on a failed read. */
async function readOpeningBalanceIds(
  supabase: SupabaseClient,
  companyId: string,
  entryIds: string[],
): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const part of chunk(entryIds, ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id')
      .eq('company_id', companyId)
      .eq('source_type', 'opening_balance')
      .in('id', part)
    if (error) throw new Error(error.message)
    for (const e of (data ?? []) as Array<{ id: string }>) ids.add(e.id)
  }
  return ids
}

/**
 * Link the rows the rule above settles and return what was linked. Best
 * effort, never throws: a row that could not be checked or linked stays with
 * its proposal and is tried again at the next sync.
 */
export async function linkExactSkattekontoMatches(
  supabase: SupabaseClient,
  companyId: string,
  rows: ExactLinkRow[],
  matches: OpenRowMatches,
): Promise<ExactLink[]> {
  try {
    const pairs = exactPairs(rows, matches)
    if (pairs.length === 0) return []
    // Nothing is linked from a skattekonto kept outside the books.
    if (!(await readSkattekontoInBooks(supabase, companyId))) return []
    const alone = withoutRivalRows(pairs, await readRowsNear(supabase, companyId, pairs), matches)
    if (alone.length === 0) return []
    const openingBalances = await readOpeningBalanceIds(
      supabase,
      companyId,
      alone.map((p) => p.entryId),
    )

    const linked: ExactLink[] = []
    for (const part of chunk(
      alone.filter((p) => !openingBalances.has(p.entryId)),
      LINKS_AT_A_TIME,
    )) {
      await Promise.all(
        part.map(async ({ row, entryId }) => {
          try {
            await linkSkattekontoRow(supabase, companyId, row.id, entryId, {
              account: matches.account,
              linkBasis: { basis: 'rule_amount_date', evidence: { rule_id: EXACT_LINK_RULE_ID } },
            })
            linked.push({ skattekonto_transaction_id: row.id, journal_entry_id: entryId })
          } catch (err) {
            // Linked, ignored or booked by someone since the read: theirs stands.
            log.info('exact match not linked', {
              companyId,
              rowId: row.id,
              reason: err instanceof Error ? err.message : String(err),
            })
          }
        }),
      )
    }
    return linked
  } catch (err) {
    log.warn('exact matches not linked', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}

/**
 * How long a person's link outlives its reversed verifikat. An accidental
 * storno can be undone (Radera verifikat on the storno, while it is the last
 * in its series), and the verifikat stands again. What the sync linked it
 * links again by itself; several rows on one verifikat, or a row on a
 * summarised one, only a person can.
 */
const REVERSAL_UNDO_DAYS = 3

/**
 * Let go of every link whose verifikat was reversed since, whoever made it, so
 * the rows are matched again: against the verifikat that replaced it, or not
 * at all. A storno in the app has let go of the sync's own links already
 * (tax-row-follows-correction.ts); an undone SIE import reverses its verifikat
 * in the database and tells nobody. Best effort, never throws: a link that
 * stays is flagged by the reconciliation and tried again at the next sync.
 */
export async function releaseReversedLinks(supabase: SupabaseClient, companyId: string): Promise<void> {
  try {
    type Reversed = { updated_at: string }
    const onReversed = await fetchAllRows<{
      id: string
      journal_entry_id: string
      link_basis: string | null
      entry: Reversed | Reversed[]
    }>(
      ({ from, to }) =>
        supabase
          .from('skattekonto_transactions')
          .select('id, journal_entry_id, link_basis, entry:journal_entries!journal_entry_id!inner(status, updated_at)')
          .eq('company_id', companyId)
          .eq('entry.status', 'reversed')
          .order('id', { ascending: true })
          .range(from, to),
      { dedupeBy: (r) => r.id },
    )
    const undoable = Date.now() - REVERSAL_UNDO_DAYS * 24 * 3600 * 1000
    const isPast = (r: (typeof onReversed)[number]) =>
      Date.parse((Array.isArray(r.entry) ? r.entry[0] : r.entry).updated_at) < undoable
    const release = async (rows: typeof onReversed, options?: { madeByRule: boolean }) => {
      for (const part of chunk(rows, ID_READ_CHUNK)) {
        await releaseLinksToReversed(supabase, companyId, part.map((r) => r.journal_entry_id), options)
      }
    }
    await release(onReversed.filter(isPast))
    await release(onReversed.filter((r) => !isPast(r) && isRuleLinkBasis(r.link_basis)), { madeByRule: true })
  } catch (err) {
    log.warn('links to reversed verifikat not released', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
