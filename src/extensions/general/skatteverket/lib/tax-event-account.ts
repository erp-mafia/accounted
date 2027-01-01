import type { SupabaseClient } from '@supabase/supabase-js'
import { isYearTaxAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { fetchEntriesWithAccountLines, type AccountLinesEntry } from '@/lib/bookkeeping/entry-lines'
import { addMonthsIso } from '@/lib/dates/iso'
import { ISO_DATE_RE } from '@/lib/invariants'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { findCancelledEntryIds } from '@/lib/skatteverket/skattekonto-cancelled-entries'
import { YEAR_TAX_LIABILITY_ACCOUNTS } from '@/lib/transactions/skattekonto-tax-accounts'

const log = createLogger('skatteverket/tax-event-account')

/**
 * Which of the accounts that hold one skattekonto event a company books it on.
 *
 * An aktiebolag's debiterad preliminärskatt sits on 2518 Betald F-skatt or on
 * the group account 2510 Skatteskulder (sameTaxEventAccounts): the seed rule
 * proposed 2510 until migration 20261121133000 and 2518 since, and books
 * brought from another system often carry 2510. Both are BAS accounts for the
 * same tax. What matters is that one company keeps one: Skatteverket credits
 * the year's charges back in one row ("Tillgodoförd debiterad
 * preliminärskatt") when the slutskattebesked comes, and proposed on the
 * other account it leaves 2510 in debit and 2518 in credit by the same
 * amount, right only in sum.
 *
 * So the seed rule's account follows the company's own verifikat for the
 * event: posted, in the lookback, with one of the rule's own words in its
 * text, moving exactly one of the accounts and debiting it (a charge). A
 * credit never decides: booked where last year's charges sit, it says nothing
 * about where the company books its charges now. A charge follows the newest
 * charge. The credit (taxEventSide) clears the charges of the year it closes, which are
 * usually the oldest in its window (the credit comes after the slutskattebesked,
 * so its 13 months mostly start inside that year's charges): it follows the
 * oldest charge, so a company that moved to 2518 in the middle of a year still
 * gets last year's credit on the account last year's charges sit on. A credit
 * dated on a later förfallodag can fall past that year's charges; it then
 * follows the oldest charge it sees. Each row reads the ledger as it stands:
 * the rows of one page or batch do not see each other. Skattekonto
 * verifikat count (they are where the event is booked); a cancelled verifikat
 * (findCancelledEntryIds, or the original of a storno moved out of a locked
 * year, which stays posted), its storno and a move between the two accounts
 * do not.
 */
export interface TaxEvent {
  /** The accounts that hold the event (sameTaxEventAccounts), more than one. */
  accounts: readonly string[]
  /** The rule's own words, lowercase: a verifikat whose text holds one is a booking of the event. */
  words: readonly string[]
}

/** The account a charge and a credit of the event follow at one date (null: the rule's account stands). */
export interface TaxEventAccounts {
  charge: string | null
  credit: string | null
}

/**
 * Which side of the event a skattekonto row is. The credit is Skatteverket's
 * credit of a year's charges when the slutskatteberäkning comes
 * ("Tillgodoförd debiterad preliminärskatt", SKV 408 utgåva 13, p. 11). Any
 * other row, a positive one included (a debitering lowered during the year,
 * skattekonto-decided-charges.ts), moves this year's charges: it follows the
 * charge.
 */
export function taxEventSide(transaktionstext: string, belopp: number | undefined): keyof TaxEventAccounts {
  return belopp !== undefined && belopp > 0 && /tillgodoförd/i.test(transaktionstext) ? 'credit' : 'charge'
}

/**
 * How far back the latest booking is looked for. Preliminärskatt is charged
 * every month, and the credit for a year's charges comes within a year of
 * the last of them.
 */
const LOOKBACK_MONTHS = 13

/** The verifikat fields the choice reads. */
export type TaxEventEntry = Pick<AccountLinesEntry, 'entry_date' | 'description' | 'lines'>

/**
 * The one account of `event.accounts` a verifikat moves, and whether it
 * debits it (a charge), when it is a booking of the event: its text holds one
 * of the rule's words. Null otherwise, and when it moves both (an omföring
 * between them says nothing about which one the company books the event on).
 */
function bookedAccount(entry: TaxEventEntry, event: TaxEvent): { account: string; charge: boolean } | null {
  const text = (entry.description ?? '').toLowerCase()
  if (!event.words.some((word) => text.includes(word))) return null
  const net = new Map<string, number>()
  for (const line of entry.lines) {
    if (!event.accounts.includes(line.account_number)) continue
    net.set(
      line.account_number,
      (net.get(line.account_number) ?? 0) + Number(line.debit_amount || 0) - Number(line.credit_amount || 0),
    )
  }
  const moved = [...net].map(([account, amount]) => ({ account, amount: roundOre(amount) })).filter((m) => m.amount !== 0)
  return moved.length === 1 ? { account: moved[0].account, charge: moved[0].amount > 0 } : null
}

/**
 * Pure core, over `entries` newest first: for a charge, the account of the
 * newest charge; for a credit, the account of the oldest charge. Credits are
 * passed over on both sides. Null when there is none, or when that date holds
 * charges on both accounts: no single answer, so the rule's account stands.
 */
export function pickTaxEventAccount(
  entries: readonly TaxEventEntry[],
  event: TaxEvent,
  side: keyof TaxEventAccounts,
): string | null {
  let pickedDate: string | null = null
  const found = new Set<string>()
  for (const entry of side === 'credit' ? [...entries].reverse() : entries) {
    if (pickedDate !== null && entry.entry_date !== pickedDate) break
    const booked = bookedAccount(entry, event)
    if (!booked || !booked.charge) continue
    pickedDate = entry.entry_date
    found.add(booked.account)
  }
  return found.size === 1 ? [...found][0] : null
}

/**
 * The posted verifikat on `accounts` in the span with all their lines (an
 * imported storno pair is found by its whole content), newest first, without
 * the cancelled ones and their storno. Null when the read does not answer.
 */
async function readStandingEntries(
  supabase: SupabaseClient,
  companyId: string,
  accounts: readonly string[],
  span: { start: string; end: string },
): Promise<AccountLinesEntry[] | null> {
  let entries: AccountLinesEntry[] | null = null
  try {
    entries = await fetchEntriesWithAccountLines(supabase, companyId, {
      ...span,
      accounts,
      statuses: ['posted'],
      allLines: true,
    })
  } catch (err) {
    log.warn('tax event account read failed', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  if (!Array.isArray(entries)) return null

  // An in-app storno, an imported storno pair, and the original of a storno
  // moved out of a locked year (it stays posted; only its storno names it).
  const cancelled = findCancelledEntryIds(entries)
  for (const e of entries) if (e.reverses_id) cancelled.add(e.reverses_id)
  // Newest first; Array.prototype.sort is stable, so one date keeps the call's id order.
  return entries
    .filter((e) => e.status === 'posted' && e.source_type !== 'storno' && !cancelled.has(e.id))
    .sort((a, b) => (a.entry_date > b.entry_date ? -1 : a.entry_date < b.entry_date ? 1 : 0))
}

/**
 * The accounts a charge and a credit of the event follow, on or before each
 * of `cutoffDates`, in one read: one get_entries_with_account_lines call over
 * [the earliest cutoff's lookback start, the latest cutoff] for the posted
 * verifikat on the event's accounts (readStandingEntries), each cutoff then
 * picking from its own window (pickTaxEventAccount).
 *
 * Every date maps to nulls (the rule's account stands) when the read does not
 * answer, and a date not written YYYY-MM-DD maps to nulls on its own.
 */
export async function findTaxEventAccounts(
  supabase: SupabaseClient,
  companyId: string,
  event: TaxEvent,
  cutoffDates: readonly string[],
): Promise<Map<string, TaxEventAccounts>> {
  const none: TaxEventAccounts = { charge: null, credit: null }
  const out = new Map<string, TaxEventAccounts>()
  const windows = [...new Set(cutoffDates)].flatMap((cutoffDate) => {
    if (ISO_DATE_RE.test(cutoffDate)) return [{ cutoffDate, from: addMonthsIso(cutoffDate, -LOOKBACK_MONTHS) }]
    out.set(cutoffDate, none)
    return []
  })
  if (windows.length === 0) return out

  const candidates = await readStandingEntries(supabase, companyId, event.accounts, {
    start: windows.reduce((min, w) => (w.from < min ? w.from : min), windows[0].from),
    end: windows.reduce((max, w) => (w.cutoffDate > max ? w.cutoffDate : max), windows[0].cutoffDate),
  })
  if (!candidates) {
    for (const { cutoffDate } of windows) out.set(cutoffDate, none)
    return out
  }
  for (const { cutoffDate, from } of windows) {
    const inWindow = candidates.filter((e) => e.entry_date >= from && e.entry_date <= cutoffDate)
    out.set(cutoffDate, {
      charge: pickTaxEventAccount(inWindow, event, 'charge'),
      credit: pickTaxEventAccount(inWindow, event, 'credit'),
    })
  }
  return out
}

/**
 * How far back the tax a slutlig skatt closes is looked for. The besked comes
 * by the 15th of the twelfth month after the beskattningsår (SFL 56 kap.
 * 10 §), and the tax falls due on the first förfallodag 90 days after the
 * decision (62 kap. 8 §), when it is registered (61 kap. 2 §): at most about
 * fifteen and a half months after the bokslut's date.
 */
const YEAR_TAX_LOOKBACK_MONTHS = 16

/**
 * The accounts of YEAR_TAX_LIABILITY_ACCOUNTS a verifikat books a year's tax
 * on: the ones it credits, when it debits the year's own tax
 * (isYearTaxAccount). Empty for any other verifikat, and one that lowers the
 * tax.
 */
function bookedYearTaxAccounts(entry: Pick<AccountLinesEntry, 'lines'>): string[] {
  const net = (line: AccountLinesEntry['lines'][number]) => Number(line.debit_amount || 0) - Number(line.credit_amount || 0)
  const tax = entry.lines.filter((l) => isYearTaxAccount(l.account_number)).reduce((sum, l) => sum + net(l), 0)
  if (!(roundOre(tax) > 0)) return []
  return entry.lines.filter((l) => YEAR_TAX_LIABILITY_ACCOUNTS.includes(l.account_number) && net(l) < 0).map((l) => l.account_number)
}

/**
 * The one account the company's bokslut books the year's tax on, read from
 * the verifikat of the lookback before `eventDate`. Null when none books it
 * on one of the accounts, when they use both (which year the charge closes is
 * not in its text, so no single answer), and when the read does not answer.
 */
export async function findYearTaxLiabilityAccount(
  supabase: SupabaseClient,
  companyId: string,
  eventDate: string,
): Promise<string | null> {
  if (!ISO_DATE_RE.test(eventDate)) return null
  const entries = await readStandingEntries(supabase, companyId, YEAR_TAX_LIABILITY_ACCOUNTS, {
    start: addMonthsIso(eventDate, -YEAR_TAX_LOOKBACK_MONTHS),
    end: eventDate,
  })
  const accounts = new Set((entries ?? []).flatMap(bookedYearTaxAccounts))
  return accounts.size === 1 ? [...accounts][0] : null
}
