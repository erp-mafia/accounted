/**
 * A verifikat a register names, and when its rättelse goes through that
 * register's own flow instead of the generic one (correctEntry: a storno and
 * a corrected verifikat).
 *
 * Four registers name a verifikat by a pointer the database never moves, and
 * one verifikat is known by its own type:
 *
 *   - the year's opening balance (fiscal_periods.opening_balance_entry_id,
 *     source_type 'opening_balance'), which the year reads as its ingående
 *     balans;
 *   - a booked salary run (salary_runs.salary_entry_id, avgifter_entry_id,
 *     vacation_entry_id, pension_entry_id; the verifikat's source_id names the
 *     run, source_type 'salary_payment'), whose löneberäkning is the
 *     verifikat's underlag;
 *   - a planenlig avskrivning in the asset register
 *     (depreciation_schedules.journal_entry_id, source_type 'year_end'), the
 *     sidoordnad register of BFL 5 kap 4 §;
 *   - a booked transition to K3 (k3_transitions.journal_entry_id, source_type
 *     'system', read through k3TransitionRecordsVoucher), which reads as
 *     booked while that verifikat is posted;
 *   - the year's own currency revaluation (source_type
 *     'currency_revaluation', isCurrencyRevaluation). The year counts as
 *     valued, and the next year turns the valuation back, only by that type
 *     (postedBalansdagRevaluationIn, refuse_second_year_currency_revaluation
 *     and syncCurrencyRevaluationReversals), and a corrected verifikat has
 *     the type 'correction'.
 *
 * A generic rättelse reverses the verifikat and books a correction the
 * register does not name, so the register keeps reading the struck one. Each
 * register's own flow keeps it in step, and the generic rättelse is refused
 * only while that flow can make the correction:
 *
 *   - Rätta ingående balanser (lib/import/opening-balance/service.ts and
 *     the correct-inline route): refused in a closed or locked year, when the
 *     year's first day is on or before the company lock date, and once a
 *     year_end verifikat (a bokslut) is posted in the year;
 *   - Korrigera lönekörning (lib/salary/correct-run.ts): reverses every
 *     verifikat of the run on its own date with reverseEntry, so it cannot act
 *     while one of them is behind a lock;
 *   - the asset register: reverseEntry releases the register row of a
 *     reversed avskrivning (lib/bookkeeping/engine.ts) and the year's
 *     avskrivning is booked again from the register, both in the open year;
 *   - the K3 transition: Återför (reverseEntry on the verifikat's own date)
 *     opens it again, and commit_k3_transition books it again under Bokslut,
 *     both only while the first K3 year is open and after the company lock
 *     date. Here a generic rättelse does more than leave the register behind:
 *     its storno opens the transition too, and booking it again would post
 *     the adjustment beside the corrected verifikat, twice;
 *   - the year's own currency revaluation: Återför on its own date, and the
 *     year-end close (or a new run) values the year again from the invoices
 *     and the rate. A generic rättelse left the corrected amount in the
 *     ledger, the close booked the whole revaluation beside it, and no
 *     återföring turned the corrected one back in the next year. The
 *     återföring of the year before (it names a revaluation in source_id) is
 *     not one: while that year is closed no flow books it again, so it is
 *     corrected as any verifikat. Half of a month end's pair keeps its own
 *     refusal, whose way out is the month end run again
 *     (MonthlyRevaluationCorrectionRefusedError).
 *
 * Where the flow cannot act, the generic rättelse stays the way: above all a
 * verifikat whose own date takes no write (its year closed or locked, or the
 * date on or before the company lock date), whose storno and corrected
 * verifikat correctEntry dates in the first open period instead (`moved`). An
 * opening balance and a year_end verifikat never move (DATE_FIXED_SOURCE_TYPES):
 * assertStornoTarget refuses them there before this is asked.
 *
 * Moved, nothing is written to the verifikat: the K3 transition stays booked
 * on it and is never booked twice. The year's revaluation would stay posted
 * there too, with a storno against it, and in a year that is not closed that
 * is a dead end: the year-end close stops on it, and Återför answers that it
 * is done already. So behind a lock it is refused as well until the year is
 * closed: the way out opens the date first, which the close needs anyway. In
 * a closed year, which no close values again, the rättelse stays the way.
 *
 * Reads only for the four registers' source types and for a currency
 * revaluation; every other verifikat passes with no read. The registers are
 * read by table, as voucher-owner.ts reads them, so the ledger imports no
 * block.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  BookkeepingDatabaseError,
  CurrencyRevaluationCorrectionOwnFlowError,
  DepreciationCorrectionOwnFlowError,
  K3TransitionCorrectionOwnFlowError,
  MonthlyRevaluationCorrectionRefusedError,
  OpeningBalanceCorrectionOwnFlowError,
  SalaryRunCorrectionOwnFlowError,
} from '@/lib/bookkeeping/errors'
import { isMonthEndRevaluationHalf } from '@/lib/bookkeeping/month-end-revaluation-shape'
import { toError } from '@/lib/errors/to-error'
import { isCurrencyRevaluation } from './correction-paths'
import { k3TransitionRecordsVoucher } from './k3-transition-voucher'
import { resolvePeriodLocksForDates, resolvePeriodStatusForDate } from './period-status'

/** Every read here fails as one operation: the register could not be read. */
const LOAD = 'load_correction_register'

/** The verifikat being corrected, as correctEntry and the correction doors read it. */
export interface OwnFlowOriginal {
  id: string
  entry_date: string
  source_type?: string | null
  source_id: string | null
  fiscal_period_id: string
}

/**
 * Throws the register's refusal when the verifikat is one a register names
 * and that register's own flow can correct it now; returns otherwise.
 * `target` is where the storno lands (assertStornoTarget): moved, no
 * register's flow can act, and only a currency revaluation is asked. A failed
 * read throws BookkeepingDatabaseError: unknown is never let through.
 */
export async function assertNoOwnCorrectionFlow(
  supabase: SupabaseClient,
  companyId: string,
  original: OwnFlowOriginal,
  target: { moved: boolean },
): Promise<void> {
  if (original.source_type === 'currency_revaluation') {
    return refuseCurrencyRevaluationCorrection(supabase, companyId, original, target)
  }
  if (target.moved) return
  switch (original.source_type) {
    case 'opening_balance':
      return refuseOpeningBalance(supabase, companyId, original)
    case 'salary_payment':
      return refuseSalaryRun(supabase, companyId, original)
    case 'year_end':
      return refuseDepreciation(supabase, companyId, original)
    case 'system':
      return refuseK3TransitionCorrection(supabase, companyId, original)
    default:
      return
  }
}

/** The verifikat the year names as its opening balance, while Rätta ingående balanser can correct it. */
async function refuseOpeningBalance(
  supabase: SupabaseClient,
  companyId: string,
  original: OwnFlowOriginal,
): Promise<void> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('id, period_start, opening_balances_set')
    .eq('company_id', companyId)
    .eq('opening_balance_entry_id', original.id)
    .limit(1)
    .maybeSingle()
  if (error) throw new BookkeepingDatabaseError(LOAD, error.message, error.code)
  const year = data as { id: string; period_start: string; opening_balances_set: boolean | null } | null
  // No year names it (an IB booked without the pointer, or one replaced):
  // Rätta ingående balanser corrects the IB the year names, not this one.
  if (!year?.opening_balances_set) return

  // A bokslut posted in the year: Rätta ingående balanser refuses until it is reversed.
  const { count, error: closingError } = await supabase
    .from('journal_entries')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('fiscal_period_id', year.id)
    .eq('source_type', 'year_end')
    .eq('status', 'posted')
  if (closingError) throw new BookkeepingDatabaseError(LOAD, closingError.message, closingError.code)
  if ((count ?? 0) > 0) return

  // The flow books on the year's first day. The verifikat's own date is open
  // (not moved); the first day is asked only when it is another day.
  if (year.period_start !== original.entry_date) {
    const firstDay = await resolvePeriodStatusForDate(supabase, companyId, year.period_start)
    if (firstDay.lookup_failed) throw new BookkeepingDatabaseError(LOAD, 'the lock of the year could not be read')
    if (firstDay.status !== 'open') return
  }
  throw new OpeningBalanceCorrectionOwnFlowError(year.id)
}

interface BookedRunRow {
  id: string
  status: string
  salary_entry_id: string | null
  avgifter_entry_id: string | null
  vacation_entry_id: string | null
  pension_entry_id: string | null
}

/**
 * A verifikat of a booked salary run, while Korrigera lönekörning can reverse
 * the run. The run is the one the verifikat's source_id names, and only when
 * it is booked and one of its pointers names the verifikat, as the run's
 * reversal hook reads it (lib/salary/run-verifikat-reversal.ts).
 */
async function refuseSalaryRun(
  supabase: SupabaseClient,
  companyId: string,
  original: OwnFlowOriginal,
): Promise<void> {
  if (!original.source_id) return
  const { data, error } = await supabase
    .from('salary_runs')
    .select('id, status, salary_entry_id, avgifter_entry_id, vacation_entry_id, pension_entry_id')
    .eq('company_id', companyId)
    .eq('id', original.source_id)
    .maybeSingle()
  if (error) throw new BookkeepingDatabaseError(LOAD, error.message, error.code)
  const run = data as BookedRunRow | null
  if (!run || run.status !== 'booked') return
  const runEntryIds = [run.salary_entry_id, run.avgifter_entry_id, run.vacation_entry_id, run.pension_entry_id].filter(
    (id): id is string => !!id,
  )
  if (!runEntryIds.includes(original.id)) return

  // Korrigera lönekörning reverses each posted verifikat of the run on its own
  // date: one behind a lock stops it. The run books them all on its payment
  // date, so normally there is no other date to ask.
  const { data: entries, error: entriesError } = await supabase
    .from('journal_entries')
    .select('id, entry_date, status')
    .eq('company_id', companyId)
    .in('id', runEntryIds)
  if (entriesError) throw new BookkeepingDatabaseError(LOAD, entriesError.message, entriesError.code)
  const otherDates = ((entries ?? []) as Array<{ entry_date: string; status: string }>)
    .filter((entry) => entry.status === 'posted' && entry.entry_date !== original.entry_date)
    .map((entry) => entry.entry_date)
  if (otherDates.length > 0) {
    const verdicts = await resolvePeriodLocksForDates(supabase, companyId, otherDates)
    for (const { status } of verdicts.values()) {
      if (status.lookup_failed) throw new BookkeepingDatabaseError(LOAD, 'the lock of a run verifikat could not be read')
      if (status.status !== 'open') return
    }
  }
  throw new SalaryRunCorrectionOwnFlowError(run.id)
}

/**
 * The HINT correct_entry_lines_inline raises with when it refuses the lines of
 * a booked salary run's verifikat by the rule refuseSalaryRun reads (migration
 * 20261128150000_inline_rattelse_refuses_booked_salary_run), and
 * correct_entry_metadata when it refuses a date change of one (migration
 * 20261128170000_inline_date_rattelse_refuses_booked_salary_run); the DETAIL
 * is the run's id.
 */
export const SALARY_RUN_OWN_FLOW_HINT = 'salary_run_correction_own_flow'

/**
 * That database refusal as the error correctEntry throws for the same
 * verifikat, so the inline rättelse answers SALARY_RUN_CORRECTION_OWN_FLOW
 * with details.salaryRunId on every door; null for any other error.
 */
export function salaryRunOwnFlowRefusal(error: {
  hint?: string | null
  details?: string | null
}): SalaryRunCorrectionOwnFlowError | null {
  if (error.hint !== SALARY_RUN_OWN_FLOW_HINT || !error.details) return null
  return new SalaryRunCorrectionOwnFlowError(error.details)
}

/** A planenlig avskrivning the asset register names: its year is open here, so Återför and a new booking from the register can act. */
async function refuseDepreciation(
  supabase: SupabaseClient,
  companyId: string,
  original: OwnFlowOriginal,
): Promise<void> {
  const { data, error } = await supabase
    .from('depreciation_schedules')
    .select('asset_id')
    .eq('company_id', companyId)
    .eq('journal_entry_id', original.id)
    .limit(1)
    .maybeSingle()
  if (error) throw new BookkeepingDatabaseError(LOAD, error.message, error.code)
  const row = data as { asset_id: string } | null
  if (row) throw new DepreciationCorrectionOwnFlowError(row.asset_id)
}

/**
 * The verifikat a booked transition to K3 was posted with: its storno is not
 * moved here, so Återför and booking the transition again under Bokslut can
 * act, and a rättelse's storno would reverse the verifikat, which opens the
 * transition again (k3_transition_is_committed reads its status). Asked by
 * assertNoOwnCorrectionFlow, and by the redate preview
 * (journal-entry-corrections.ts), whose storno is never moved: it lands on
 * the verifikat's own date or is refused.
 */
export async function refuseK3TransitionCorrection(
  supabase: SupabaseClient,
  companyId: string,
  original: Pick<OwnFlowOriginal, 'id' | 'source_type'>,
): Promise<void> {
  let recorded: boolean
  try {
    recorded = await k3TransitionRecordsVoucher(supabase, companyId, {
      id: original.id,
      source_type: original.source_type ?? null,
    })
  } catch (err) {
    throw new BookkeepingDatabaseError(LOAD, toError(err).message)
  }
  if (recorded) throw new K3TransitionCorrectionOwnFlowError(original.id)
}

/**
 * The year's own currency revaluation: Återför takes it back, and the year is
 * valued again. Moved (its date takes no write), it is refused too until the
 * year is closed. Half of a month end's pair answers its own refusal first,
 * moved or not, as correctEntry and recordateEntry answer it
 * (refuseMonthEndRevaluationHalf in storno-service.ts). Asked by
 * assertNoOwnCorrectionFlow, and by the redate preview, whose storno is never
 * moved.
 */
export async function refuseCurrencyRevaluationCorrection(
  supabase: SupabaseClient,
  companyId: string,
  original: OwnFlowOriginal,
  target: { moved: boolean },
): Promise<void> {
  if (await isMonthEndRevaluationHalf(supabase, companyId, original, 'load_month_end_revaluation_pair')) {
    throw new MonthlyRevaluationCorrectionRefusedError(original.id)
  }
  if (!isCurrencyRevaluation(original)) return
  if (target.moved && (await yearIsClosed(supabase, companyId, original.fiscal_period_id))) return
  throw new CurrencyRevaluationCorrectionOwnFlowError(original.id)
}

/**
 * Whether the year is closed, so no year-end close values it again. Read from
 * the year itself: the lock verdict of a date answers the company lock date
 * first, and calls a closed year behind it locked.
 */
async function yearIsClosed(supabase: SupabaseClient, companyId: string, fiscalPeriodId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('is_closed')
    .eq('company_id', companyId)
    .eq('id', fiscalPeriodId)
    .maybeSingle()
  if (error) throw new BookkeepingDatabaseError(LOAD, error.message, error.code)
  return (data as { is_closed: boolean | null } | null)?.is_closed === true
}
