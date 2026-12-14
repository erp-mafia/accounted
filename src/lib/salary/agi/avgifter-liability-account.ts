import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntriesWithAccountLines, type AccountLinesEntry } from '@/lib/bookkeeping/entry-lines'
import { addMonthsIso } from '@/lib/dates/iso'
import { ISO_DATE_RE } from '@/lib/invariants'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { SALARY_ACCOUNTS } from '@/lib/salary/account-mapping'

const log = createLogger('salary/agi/avgifter-liability-account')

/**
 * Which account a company carries its arbetsgivaravgifter liability on.
 *
 * BAS offers two for the same liability: 2731 Avräkning lagstadgade sociala
 * avgifter, what the salary module credits (SALARY_ACCOUNTS.AVGIFTER_LIABILITY),
 * and the group account 2730 Lagstadgade sociala avgifter och särskild
 * löneskatt, what many other payroll systems book and what their SIE files
 * bring in. swedish-payroll (references/bas-7xxx.md): use 2731 or 2730
 * consistently, never both in one company. So when Skatteverket draws the
 * avgifter from the skattekonto, the draw must clear the account the
 * liability was booked on; clearing the other one leaves 2730 and 2731 with
 * opposite balances that are only right in sum (issue #1870, accounted#68).
 */
export const AVGIFTER_LIABILITY_GROUP_ACCOUNT = '2730'

/** The two accounts the liability can sit on: the salary module's first. */
export const AVGIFTER_LIABILITY_ACCOUNTS: readonly string[] = Object.freeze([
  SALARY_ACCOUNTS.AVGIFTER_LIABILITY,
  AVGIFTER_LIABILITY_GROUP_ACCOUNT,
])

/**
 * How far back the latest liability booking is looked for. A month's avgifter
 * are drawn the month after (SFL 62 kap. 3 §), and a company that pays one
 * salary a year still has it inside thirteen months.
 */
const LOOKBACK_MONTHS = 13

/** The newest verifikat read: a month carries about one credit and one draw. */
const LOOKBACK_ENTRIES = 50

/** Verifikat that never book the liability: the skattekonto's own, and storno entries. */
const LEFT_OUT_SOURCE_TYPES: readonly string[] = ['system', 'storno']

interface LiabilityLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
}

export interface AvgifterLiabilityEntry {
  entry_date: string
  journal_entry_lines: LiabilityLine[] | null
}

/**
 * The liability account one verifikat leaves the liability on: the one
 * account it nets a credit to. A salary or avgifter booking credits one; a
 * move between the two (an omföring) credits the account it moves the
 * liability to. Null when it is no liability booking: it only debits (a draw
 * or a payment), or it credits both (an ingående balans that carries both),
 * which says nothing about which one the company uses.
 */
function creditedLiabilityAccount(lines: LiabilityLine[]): string | null {
  const netCredit = new Map<string, number>()
  for (const line of lines) {
    if (!AVGIFTER_LIABILITY_ACCOUNTS.includes(line.account_number)) continue
    netCredit.set(
      line.account_number,
      (netCredit.get(line.account_number) ?? 0) + Number(line.credit_amount || 0) - Number(line.debit_amount || 0),
    )
  }
  const credited = [...netCredit].filter(([, net]) => roundOre(net) > 0).map(([account]) => account)
  return credited.length === 1 ? credited[0] : null
}

/**
 * Pure core: the account of the newest liability booking among `entries`
 * (newest first). Null when none credits the liability, or when the newest
 * date holds bookings on both accounts: no single answer, so the caller
 * keeps its own account.
 */
export function pickAvgifterLiabilityAccount(entries: AvgifterLiabilityEntry[]): string | null {
  let newestDate: string | null = null
  const found = new Set<string>()
  for (const entry of entries) {
    if (newestDate !== null && entry.entry_date !== newestDate) break
    const account = creditedLiabilityAccount(entry.journal_entry_lines ?? [])
    if (!account) continue
    newestDate = entry.entry_date
    found.add(account)
  }
  return found.size === 1 ? [...found][0] : null
}

/**
 * The account the company's own avgifter liability was last booked on, on or
 * before `cutoffDate`: 2731 after a salary run here, 2730 when the company's
 * payroll (or the SIE history it brought) books the group account. The
 * ingående balans counts (it carries last year's liability into the first
 * draw of the year). Skattekonto verifikat (source_type system) and storno
 * entries are left out: neither books the liability, and the skattekonto's
 * own earlier draws must not vote for the account they were booked on.
 *
 * Null when nothing within the lookback credits either account, or on a
 * failed read: the caller keeps its default.
 */
export async function findAvgifterLiabilityAccount(
  supabase: SupabaseClient,
  companyId: string,
  cutoffDate: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('entry_date, journal_entry_lines!inner(account_number, debit_amount, credit_amount)')
    .eq('company_id', companyId)
    .eq('status', 'posted')
    .not('source_type', 'in', `(${LEFT_OUT_SOURCE_TYPES.join(',')})`)
    .lte('entry_date', cutoffDate)
    .gte('entry_date', addMonthsIso(cutoffDate, -LOOKBACK_MONTHS))
    .in('journal_entry_lines.account_number', [...AVGIFTER_LIABILITY_ACCOUNTS])
    .order('entry_date', { ascending: false })
    .limit(LOOKBACK_ENTRIES)
  if (error) {
    log.warn('avgifter liability account read failed', { companyId, cutoffDate, error: error.message })
    return null
  }
  return pickAvgifterLiabilityAccount((data ?? []) as AvgifterLiabilityEntry[])
}

/**
 * findAvgifterLiabilityAccount for several cutoff dates in one read: one
 * get_entries_with_account_lines call (fetchEntriesWithAccountLines) over
 * [the earliest cutoff's lookback start, the latest cutoff] for the posted
 * verifikat on 2731 and 2730, which reads only the days they moved. Each
 * cutoff then gets what its own read selects: the verifikat in its own
 * window, skattekonto and storno verifikat left out (a missing source_type
 * too, as `not in` leaves it out), newest first, the first LOOKBACK_ENTRIES
 * of them, picked by pickAvgifterLiabilityAccount. Verifikat of one date keep
 * the call's id order; the per-date read leaves their order to the database,
 * which matters only to which of them the 50th place cuts.
 *
 * When the call does not answer (no such function, or a failure) every date
 * is read on its own, as before; so are dates when one is not written
 * YYYY-MM-DD, which the database reads as a date but a string comparison
 * does not.
 */
export async function findAvgifterLiabilityAccounts(
  supabase: SupabaseClient,
  companyId: string,
  cutoffDates: readonly string[],
): Promise<Map<string, string | null>> {
  const dates = [...new Set(cutoffDates)]
  const out = new Map<string, string | null>()
  if (dates.length === 0) return out

  const windows = dates.every((d) => ISO_DATE_RE.test(d))
    ? dates.map((cutoffDate) => ({ cutoffDate, from: addMonthsIso(cutoffDate, -LOOKBACK_MONTHS) }))
    : null
  const entries = windows
    ? await readLiabilityEntries(supabase, companyId, {
        start: windows.reduce((min, w) => (w.from < min ? w.from : min), windows[0].from),
        end: windows.reduce((max, w) => (w.cutoffDate > max ? w.cutoffDate : max), windows[0].cutoffDate),
      })
    : null
  if (!windows || !entries) {
    const accounts = await Promise.all(dates.map((d) => findAvgifterLiabilityAccount(supabase, companyId, d)))
    dates.forEach((d, i) => out.set(d, accounts[i]))
    return out
  }

  // Newest first; Array.prototype.sort is stable, so one date keeps the id order.
  const candidates = entries
    .filter((e) => e.status === 'posted' && e.source_type !== null && !LEFT_OUT_SOURCE_TYPES.includes(e.source_type))
    .map((e): AvgifterLiabilityEntry => ({
      entry_date: e.entry_date,
      journal_entry_lines: e.lines.map((l) => ({
        account_number: l.account_number,
        debit_amount: l.debit_amount,
        credit_amount: l.credit_amount,
      })),
    }))
    .sort((a, b) => (a.entry_date > b.entry_date ? -1 : a.entry_date < b.entry_date ? 1 : 0))
  for (const { cutoffDate, from } of windows) {
    const inWindow = candidates
      .filter((e) => e.entry_date >= from && e.entry_date <= cutoffDate)
      .slice(0, LOOKBACK_ENTRIES)
    out.set(cutoffDate, pickAvgifterLiabilityAccount(inWindow))
  }
  return out
}

/** The posted verifikat on 2731 or 2730 in [start, end] with their lines on them; null when the call does not answer. */
async function readLiabilityEntries(
  supabase: SupabaseClient,
  companyId: string,
  span: { start: string; end: string },
): Promise<AccountLinesEntry[] | null> {
  try {
    return await fetchEntriesWithAccountLines(supabase, companyId, {
      ...span,
      accounts: AVGIFTER_LIABILITY_ACCOUNTS,
      statuses: ['posted'],
      allLines: false,
    })
  } catch (err) {
    log.warn('avgifter liability accounts not answered in one call, reading each date', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}
