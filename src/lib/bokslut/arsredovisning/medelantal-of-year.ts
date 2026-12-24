/**
 * What a räkenskapsår's books say about its medelantal anställda
 * (medelantalOfYear, lib/salary/medelantal.ts).
 *
 * The figure counts the time "för vilken lön eller annan ersättning har
 * utgått från företaget i utbyte mot arbete" (BFNAR 2006:11, beräkning av
 * medelantalet anställda), and Accounted counts it from the employees in
 * Löner. The books say whether Löner has everyone: it does when its salary
 * runs booked all the salaries of the year.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { TrialBalancePair } from '@/lib/bokslut/ixbrl/k2-mapper'
import type { IxbrlArsredovisningInput } from '@/lib/bokslut/ixbrl/types'
import { fetchEntriesWithAccountLines, type AccountLinesEntry } from '@/lib/bookkeeping/entry-lines'
import { isResultClosingDay } from '@/lib/bookkeeping/result-closing-day'
import { dbError } from '@/lib/errors/db-error'
import { sumOre } from '@/lib/money'
import {
  hasMedelantalOverride,
  holdsMissingMedelantal,
  medelantalOfYear,
  type RegisteredPerson,
  type YearMedelantal,
  type YearPay,
} from '@/lib/salary/medelantal'
import { getMedelantalOverride } from './narrative-service'

/**
 * Löner till kollektivanställda, tjänstemän and företagsledare: BAS 70-72 less
 *   - 7240 Styrelsearvoden: who only sits on the board is no employee
 *     (BFNAR 2006:11);
 *   - 7090 and 7290-7292 Förändring av semesterlöneskuld, which pays nobody.
 */
function isSalaryAccount(account: string): boolean {
  return account >= '7000' && account <= '7299' && !['724', '709', '729'].some((group) => account.startsWith(group))
}

/**
 * The accounts that say somebody worked in the company: the salaries, and
 * Kostnadsersättningar och förmåner (73). A traktamente or a bilersättning is
 * no salary, but whoever travelled worked for the company, and an owner who
 * does is an employee "oavsett om denne tar ut lön eller inte" (BFN, frågor
 * och svar, K3 Noter). Pensions, courses and coffee (74-76) tell nothing of
 * who was employed.
 */
function isPayAccount(account: string): boolean {
  return isSalaryAccount(account) || (account >= '7300' && account <= '7399')
}

/**
 * The pay accounts a year moved, from its trial balance before the closing
 * entry. None when all of them net to 0: a salary that was booked and reversed
 * is no pay. A credit is not nothing: more of last year's upplupna löner may
 * have been taken back than was paid. The accounts are not netted against each
 * other: a car benefit (7385) is pay, though its counter account (7399) takes
 * it out of the result.
 */
export function payAccountsOf(preClosing: TrialBalancePair['preClosing']): readonly string[] {
  const rows = preClosing.filter((row) => isPayAccount(row.account_number))
  return rows.some((row) => row.closing_debit !== row.closing_credit) ? rows.map((row) => row.account_number) : []
}

/**
 * The figure an earlier year has stated: typed on its årsredovisning, else the
 * one its registered årsredovisning was filed with, whose text takes no more
 * changes (ARSREDOVISNING_REGISTERED). Null when it has stated none.
 */
export async function statedMedelantal(supabase: SupabaseClient, companyId: string, fiscalPeriodId: string): Promise<number | null> {
  const typed = await getMedelantalOverride(supabase, companyId, fiscalPeriodId)
  if (typed !== null) return typed
  const { data, error } = await supabase
    .from('annual_report_versions')
    .select('ixbrl_data')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('status', 'registered')
    .order('version_number', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw dbError(error)
  const filed = data?.ixbrl_data as Pick<IxbrlArsredovisningInput, 'medelantalAnstallda' | 'noter'> | null | undefined
  return filed && !holdsMissingMedelantal(filed.noter) ? filed.medelantalAnstallda.current : null
}

/**
 * Whether salary runs in Löner booked all the salaries of the year. What else
 * is on the salary accounts pays nobody more: the resultatavslut, a storno (of
 * the resultatavslut too, when the year was opened again), a salary moved
 * between them, and upplupna löner at the year's end, which are paid next
 * year. Kostnadsersättningar och förmåner outside the runs are not asked
 * about: they are often booked from an expense claim or an invoice, for
 * somebody the runs pay.
 */
async function salaryRunsPaidAll(
  supabase: SupabaseClient,
  companyId: string,
  year: { period_start: string; period_end: string },
  payAccounts: readonly string[],
): Promise<boolean> {
  const verifikat =
    (await fetchEntriesWithAccountLines(supabase, companyId, {
      start: year.period_start,
      end: year.period_end,
      accounts: payAccounts,
      statuses: ['posted'],
      allLines: true,
    })) ?? []
  const named = verifikat.flatMap(({ source_type, source_id }) => (source_type === 'salary_payment' && source_id ? [source_id] : []))
  if (named.length === 0) return false
  // Read, not trusted: the API lets a caller put salary_payment on a verifikat of its own.
  const { data, error } = await supabase.from('salary_runs').select('id').eq('company_id', companyId).in('id', [...new Set(named)])
  if (error) throw dbError(error)
  const runs = new Set((data ?? []).map((run) => run.id as string))

  const salaries = (entry: AccountLinesEntry) =>
    sumOre(
      entry.lines
        .filter((line) => isSalaryAccount(line.account_number))
        .map((line) => (Number(line.debit_amount) || 0) - (Number(line.credit_amount) || 0)),
    )
  // Upplupna löner: on the year's last day, and no balance account is credited
  // but BAS 29 (upplupna kostnader), so nobody was paid by the verifikat.
  const accrual = (entry: AccountLinesEntry) =>
    isResultClosingDay(entry.entry_date, year.period_end)
    && !entry.lines.some(
      (line) => line.account_number < '3000' && !line.account_number.startsWith('29') && Number(line.credit_amount) > 0,
    )
  const paidOutsideLoner = (entry: AccountLinesEntry) =>
    !(entry.source_id && runs.has(entry.source_id)) && !entry.reverses_id && !accrual(entry) && salaries(entry) > 0
  return runs.size > 0 && !verifikat.some(paidOutsideLoner)
}

/** Medelantal anställda of one year. Its verifikat are read only when they decide whether the figure is known. */
export async function loadMedelantalOfYear(
  supabase: SupabaseClient,
  companyId: string,
  year: {
    period_start: string
    period_end: string
    /** The figure typed on the year's årsredovisning, or filed with it (statedMedelantal). */
    override: number | null | undefined
    register: readonly RegisteredPerson[]
    /** payAccountsOf the year's books; null when they do not say whether it paid anybody. */
    payAccounts: readonly string[] | null
  },
): Promise<YearMedelantal> {
  const { period_start: periodStart, period_end: periodEnd, override, register, payAccounts } = year
  let pay: YearPay = payAccounts?.length === 0 ? 'none' : 'unexplained'
  if (payAccounts?.length && !hasMedelantalOverride(override) && (await salaryRunsPaidAll(supabase, companyId, year, payAccounts))) {
    pay = 'salary_runs'
  }
  return medelantalOfYear({ override, register, periodStart, periodEnd, pay })
}
