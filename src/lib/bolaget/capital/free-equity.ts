/**
 * The beloppsspärr for a dividend (ABL 17:3 first paragraph, 17:4): the
 * fritt eget kapital on the latest adopted balance sheet before the
 * decision, less the value transfers decided since that balance date (other
 * dividends, fondemissions taken from fritt eget kapital and booked
 * repayments of villkorade aktieägartillskott), compared with the dividend
 * or repayment through the same function the årsredovisning's
 * AR-DIVIDEND-EXCEEDS-EQUITY check uses
 * (lib/bokslut/arsredovisning/dividend-equity.ts).
 *
 * The balance sheet a decision rests on (balanceSheetBasis):
 *   1. the last fiscal year whose årsstämma (arsredovisning_narratives.
 *      agm_date) is on or before the decision day;
 *   2. with none recorded, the last fiscal year ending before the decision
 *      whose recorded årsstämma does not come after it, with adopted_on null
 *      (the caller warns that the balance sheet must be the adopted one);
 *   3. that year in the books with no bookkeeping of its own (kept in another
 *      system): the ingående balans of the year after it;
 *   4. no such year: the ingående balans of the first fiscal year in the
 *      books, which carries the balance sheet of the year before them.
 * None of that answers 'unavailable', and the booking is refused.
 *
 * The fritt eget kapital is read from the statutory balance sheet mapping
 * the årsredovisning itself uses (mapTrialBalancesToK2: överkursfond,
 * balanserat resultat and årets resultat), with a year not closed yet read
 * the way the årsredovisning reads it (currentYearOpen: årets resultat from
 * the result accounts), so a dividend and the annual report never disagree
 * on the figure.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { mapTrialBalancesToK2, type TrialBalanceRowLike } from '@/lib/bokslut/ixbrl/k2-mapper'
import { dividendExceedsFreeEquity } from '@/lib/bokslut/arsredovisning/dividend-equity'
import { addDaysIso } from '@/lib/dates/iso'
import { roundOre, sumOre } from '@/lib/money'
import { unpostedEntries } from './steps'

export interface FreeEquityCheck {
  /**
   * balance_sheet: a fiscal year's balance sheet in the books;
   * opening_balance: the ingående balans that carries it (a year kept in
   * another system); unavailable: neither.
   */
  basis: 'balance_sheet' | 'opening_balance' | 'unavailable'
  /** The fiscal year whose balance sheet is the basis; null when it lies before the books. */
  fiscal_period_id: string | null
  balance_date: string | null
  /** The årsstämma date recorded for that year's årsredovisning, if any. */
  adopted_on: string | null
  /** Fritt eget kapital on the balance sheet. */
  free_equity: number | null
  /** Dividends, fondemissions from fritt eget kapital and tillskott repayments decided after the balance date. */
  later_transfers: number
  /** What is left for this dividend. */
  available: number | null
  amount: number
  exceeds: boolean
}

export interface BalanceSheetPeriod {
  id: string
  period_start: string
  period_end: string
  is_closed: boolean | null
  closing_entry_id: string | null
}

/** Fritt eget kapital in a trial balance mapped the årsredovisning's way. */
function freeEquityOf(full: TrialBalanceRowLike[], preClosing: TrialBalanceRowLike[], currentYearOpen: boolean): number {
  const mapping = mapTrialBalancesToK2({ full, preClosing }, null, { legalForm: 'aktiebolag', currentYearOpen })
  return roundOre(mapping.totals.frittEgetKapital.current)
}

/**
 * Fritt eget kapital on the balance sheet of a fiscal year, or null when the
 * year holds no bookkeeping. A year without its closing entry is read as the
 * årsredovisning previews it (build-data.ts): årets resultat as the result
 * accounts stand.
 */
export async function freeEquityOnBalanceSheet(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<BalanceSheetPeriod, 'id' | 'is_closed' | 'closing_entry_id'>,
): Promise<number | null> {
  const [full, preClosing] = await Promise.all([
    generateTrialBalance(supabase, companyId, period.id, { closingEntry: 'include' }),
    generateTrialBalance(supabase, companyId, period.id, { closingEntry: 'exclude-final' }),
  ])
  if (full.rows.length === 0 && preClosing.rows.length === 0) return null
  return freeEquityOf(full.rows, preClosing.rows, period.is_closed !== true && !period.closing_entry_id)
}

/** Fritt eget kapital in the ingående balans of a fiscal year, or null when it has none. */
export async function freeEquityAtOpening(supabase: SupabaseClient, companyId: string, periodId: string): Promise<number | null> {
  const tb = await generateTrialBalance(supabase, companyId, periodId, { closingEntry: 'include' })
  const rows: TrialBalanceRowLike[] = tb.rows
    .filter((r) => roundOre(r.opening_debit ?? 0) !== 0 || roundOre(r.opening_credit ?? 0) !== 0)
    .map((r) => ({
      account_number: r.account_number,
      account_name: r.account_name,
      closing_debit: roundOre(r.opening_debit ?? 0),
      closing_credit: roundOre(r.opening_credit ?? 0),
      period_debit: 0,
      period_credit: 0,
    }))
  if (rows.length === 0) return null
  return freeEquityOf(rows, rows, false)
}

async function periodsUpTo(supabase: SupabaseClient, companyId: string, decidedOn: string): Promise<BalanceSheetPeriod[]> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('id, period_start, period_end, is_closed, closing_entry_id')
    .eq('company_id', companyId)
    .lte('period_start', decidedOn)
    .order('period_end', { ascending: false })
  if (error) throw new Error(`fiscal_periods read failed: ${error.message}`)
  return (data ?? []) as BalanceSheetPeriod[]
}

async function agmDates(supabase: SupabaseClient, companyId: string, periodIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (periodIds.length === 0) return out
  const { data, error } = await supabase
    .from('arsredovisning_narratives')
    .select('fiscal_period_id, agm_date')
    .eq('company_id', companyId)
    .in('fiscal_period_id', periodIds)
  if (error) throw new Error(`arsredovisning_narratives read failed: ${error.message}`)
  for (const row of (data ?? []) as Array<{ fiscal_period_id: string; agm_date: string | null }>) {
    if (row.agm_date) out.set(row.fiscal_period_id, row.agm_date)
  }
  return out
}

export interface BalanceSheetBasis {
  /** The year whose balance sheet the decision rests on; null when it lies before the books. */
  period: BalanceSheetPeriod | null
  balance_date: string | null
  adopted_on: string | null
  /** The year whose ingående balans carries that balance sheet: the year after it, or the first year in the books. */
  opening_period: BalanceSheetPeriod | null
}

/** The balance sheet a value transfer decided on `decidedOn` rests on (ABL 17:3: the latest adopted one). */
export async function balanceSheetBasis(supabase: SupabaseClient, companyId: string, decidedOn: string): Promise<BalanceSheetBasis> {
  const periods = await periodsUpTo(supabase, companyId, decidedOn)
  const ended = periods.filter((p) => p.period_end < decidedOn)
  const agm = await agmDates(supabase, companyId, ended.map((p) => p.id))
  // A year whose recorded årsstämma comes after the decision was not adopted when it was taken.
  const candidates = ended.filter((p) => !agm.has(p.id) || agm.get(p.id)! <= decidedOn)
  const period = candidates.find((p) => agm.has(p.id)) ?? candidates[0] ?? null
  if (period) {
    const next = periods.find((q) => q.period_start === addDaysIso(period.period_end, 1)) ?? null
    return { period, balance_date: period.period_end, adopted_on: agm.get(period.id) ?? null, opening_period: next }
  }
  const first = periods[periods.length - 1] ?? null
  return { period: null, balance_date: first ? addDaysIso(first.period_start, -1) : null, adopted_on: null, opening_period: first }
}

/**
 * Value transfers decided after the balance date: dividends (not cancelled,
 * not this one), fondemissions from fritt eget kapital, and booked repayments
 * of villkorade tillskott (by the stämma's decision day, the payment day for
 * one recorded without it).
 */
async function laterTransfers(supabase: SupabaseClient, companyId: string, balanceDate: string, excludeDividendId: string | null): Promise<number> {
  const [dividends, changes, repayments] = await Promise.all([
    supabase.from('dividends').select('id, total_amount, status').eq('company_id', companyId).gt('decided_on', balanceDate),
    supabase
      .from('capital_changes')
      .select('id, share_capital_amount, status, source_account')
      .eq('company_id', companyId)
      .eq('kind', 'fondemission')
      .gt('decided_on', balanceDate),
    supabase
      .from('shareholder_contributions')
      .select('id, amount, status, decided_on, promised_on, journal_entry_id')
      .eq('company_id', companyId)
      .eq('kind', 'repayment')
      .eq('status', 'booked'),
  ])
  if (dividends.error) throw new Error(`dividends read failed: ${dividends.error.message}`)
  if (changes.error) throw new Error(`capital_changes read failed: ${changes.error.message}`)
  if (repayments.error) throw new Error(`shareholder_contributions read failed: ${repayments.error.message}`)
  const repaid = (repayments.data ?? []) as Array<{ amount: number | string; status: string; decided_on: string | null; promised_on: string; journal_entry_id: string | null }>
  const unposted = await unpostedEntries(supabase, companyId, repaid.map((r) => r.journal_entry_id))
  const amounts = [
    ...((dividends.data ?? []) as Array<{ id: string; total_amount: number | string; status: string }>)
      .filter((d) => d.status !== 'cancelled' && d.id !== excludeDividendId)
      .map((d) => Number(d.total_amount)),
    ...((changes.data ?? []) as Array<{ share_capital_amount: number | string; status: string; source_account: string | null }>)
      .filter((c) => c.status !== 'cancelled' && (c.source_account === '2091' || c.source_account === '2097'))
      .map((c) => Number(c.share_capital_amount)),
    ...repaid
      .filter((r) => r.status === 'booked' && !(r.journal_entry_id && unposted.has(r.journal_entry_id)) && (r.decided_on ?? r.promised_on) > balanceDate)
      .map((r) => Number(r.amount)),
  ]
  return sumOre(amounts)
}

export async function checkFreeEquity(
  supabase: SupabaseClient,
  companyId: string,
  decidedOn: string,
  amount: number,
  excludeDividendId: string | null = null,
): Promise<FreeEquityCheck> {
  const basis = await balanceSheetBasis(supabase, companyId, decidedOn)
  const unavailable: FreeEquityCheck = {
    basis: 'unavailable',
    fiscal_period_id: basis.period?.id ?? null,
    balance_date: basis.balance_date,
    adopted_on: basis.adopted_on,
    free_equity: null,
    later_transfers: 0,
    available: null,
    amount: roundOre(amount),
    exceeds: false,
  }
  if (!basis.balance_date) return unavailable
  let kind: FreeEquityCheck['basis'] = 'balance_sheet'
  let free = basis.period ? await freeEquityOnBalanceSheet(supabase, companyId, basis.period) : null
  if (free === null && basis.opening_period) {
    free = await freeEquityAtOpening(supabase, companyId, basis.opening_period.id)
    kind = 'opening_balance'
  }
  if (free === null) return unavailable
  const later = await laterTransfers(supabase, companyId, basis.balance_date, excludeDividendId)
  const available = roundOre(free - later)
  return {
    basis: kind,
    fiscal_period_id: basis.period?.id ?? null,
    balance_date: basis.balance_date,
    adopted_on: basis.adopted_on,
    free_equity: free,
    later_transfers: later,
    available,
    amount: roundOre(amount),
    exceeds: dividendExceedsFreeEquity(amount, available),
  }
}
