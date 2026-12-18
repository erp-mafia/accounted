/**
 * The proposal that moves last year's result off the result account (AB 2099
 * to 2098), prepared by the button on Bokslut > Kontroll when
 * PRIOR_RESULT_NOT_DISPOSED blocks the close (POST
 * /api/bookkeeping/fiscal-periods/:id/prior-result-omforing).
 *
 * The lines, the date and the text are the ones the year-end close books for
 * itself (planResultAppropriation), staged as a create_voucher proposal a
 * person approves under Att godkänna. The approval asks the same questions
 * again (priorResultOmforingRefusal) and refuses a proposal the books have
 * moved away from, so a result moved in between is never moved twice.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { stagedVoucherSeries } from '@/lib/bookkeeping/entry-preview'
import { resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { previousYearStillOpen } from '@/lib/core/bookkeeping/previous-year-open'
import { carryStandsOnAccount, resultAccountResidual } from '@/lib/core/bookkeeping/prior-result-guard'
import {
  planResultAppropriation,
  resultAppropriationDescription,
  type ResultAppropriationPlan,
} from '@/lib/core/bookkeeping/result-appropriation-service'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { stagedTitle, type StagedTitle } from '@/lib/pending-operations/staged-title'
import type { CreateJournalEntryLineInput } from '@/types'

export type PriorResultOmforing =
  | {
      ok: true
      title: StagedTitle
      /** create_voucher params; moves_prior_result makes the approval check the plan again. */
      params: Record<string, unknown> & { moves_prior_result: true }
      preview: Record<string, unknown>
    }
  /** A registry code (lib/errors/structured-errors.ts) whose sentence says why. */
  | { ok: false; code: string }

/**
 * The omföring the books ask for, and whether the result account holds its
 * amount, by the year-end check's own measure (carryStandsOnAccount). Null
 * when there is nothing to move.
 */
async function plannedOmforing(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<{ plan: ResultAppropriationPlan; stands: boolean } | null> {
  const plan = await planResultAppropriation(supabase, companyId, fiscalPeriodId)
  if (!plan) return null
  const { rows } = await generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include' })
  return { plan, stands: carryStandsOnAccount(plan.net, resultAccountResidual(rows, plan.resultAccount)) }
}

/**
 * The omföring of one fiscal period as a proposal, or why it cannot be
 * prepared. Reads only; a read that failed throws.
 */
export async function preparePriorResultOmforing(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<PriorResultOmforing> {
  const { data: period, error } = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, previous_period_id')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`Failed to read the fiscal period: ${error.message}`)
  if (!period) return { ok: false, code: 'PERIOD_NOT_FOUND' }

  // While the year before takes verifikat its result can still change, and so
  // the amount: that year is closed first. No year before (the books start
  // here, on an imported ingående balans) leaves nothing to close.
  const openYear = await previousYearStillOpen(supabase, companyId, period)
  if (openYear === 'unknown') return { ok: false, code: 'TRANSIENT_ERROR' }
  if (openYear) return { ok: false, code: 'PRIOR_RESULT_PREVIOUS_YEAR_OPEN' }

  // The omföring is dated the year's first day.
  const lock = await resolvePeriodLockForDate(supabase, companyId, period.period_start)
  if (lock.status.lookup_failed) return { ok: false, code: 'TRANSIENT_ERROR' }
  if (lock.status.status !== 'open') {
    if (lock.layer === 'company_lock_date') return { ok: false, code: 'PRIOR_RESULT_COMPANY_LOCK_DATE' }
    return { ok: false, code: lock.status.status === 'closed' ? 'TARGET_PERIOD_CLOSED' : 'PERIOD_LOCKED' }
  }

  const planned = await plannedOmforing(supabase, companyId, fiscalPeriodId)
  if (!planned) return { ok: false, code: 'PRIOR_RESULT_NOTHING_TO_MOVE' }
  if (!planned.stands) return { ok: false, code: 'PRIOR_RESULT_PARTLY_MOVED' }
  const { plan } = planned

  // The series the close numbers its own omföring in, stated on the card.
  const series = await stagedVoucherSeries(supabase, companyId, 'result_appropriation')
  if (!series) return { ok: false, code: 'TRANSIENT_ERROR' }

  // read-error-ignored: account names on the card only; unread, the BAS reference names them
  const { data: accounts } = await supabase
    .from('chart_of_accounts')
    .select('account_number, account_name')
    .eq('company_id', companyId)
    .in('account_number', plan.lines.map((line) => line.account_number))
  const names = new Map(
    ((accounts ?? []) as { account_number: string; account_name: string | null }[]).map((a) => [a.account_number, a.account_name]),
  )

  const voucher = {
    entry_date: plan.periodStart,
    description: resultAppropriationDescription(plan),
    fiscal_period_id: fiscalPeriodId,
    voucher_series: series,
  }
  return {
    ok: true,
    title: stagedTitle('prior_result_omforing')`Omföring av föregående års resultat: ${period.name}`,
    params: { ...voucher, lines: plan.lines, moves_prior_result: true },
    preview: {
      ...voucher,
      total_debit: plan.amount,
      total_credit: plan.amount,
      line_count: plan.lines.length,
      lines: plan.lines.map((line) => ({
        account_number: line.account_number,
        account_name: names.get(line.account_number) ?? getBASReference(line.account_number)?.account_name ?? null,
        debit_amount: line.debit_amount,
        credit_amount: line.credit_amount,
        line_description: line.line_description ?? null,
      })),
    },
  }
}

/** Whether `params` is the omföring's proposal, which one fiscal year has one of. */
export function movesPriorResult(params: Record<string, unknown>): boolean {
  return params.moves_prior_result === true
}

/**
 * Why an omföring staged earlier may not be posted as the books stand, as a
 * registry code, or null when it may:
 *
 * - the year before takes verifikat again, so the amount can still change,
 * - the result was moved meanwhile (by hand, or by the close of the year
 *   before), in whole or in part, or the carried amount is another.
 *
 * TRANSIENT_ERROR when a lock state could not be read. Throws on a failed read.
 */
export async function priorResultOmforingRefusal(
  supabase: SupabaseClient,
  companyId: string,
  staged: { fiscalPeriodId: string; entryDate: string; lines: readonly CreateJournalEntryLineInput[] },
): Promise<string | null> {
  const planned = await plannedOmforing(supabase, companyId, staged.fiscalPeriodId)
  if (!planned || !planned.stands || !sameOmforing(planned.plan, staged)) return 'PRIOR_RESULT_OMFORING_CHANGED'
  const openYear = await previousYearStillOpen(supabase, companyId, { period_start: planned.plan.periodStart })
  if (openYear === 'unknown') return 'TRANSIENT_ERROR'
  return openYear ? 'PRIOR_RESULT_PREVIOUS_YEAR_OPEN' : null
}

function sameOmforing(
  plan: ResultAppropriationPlan,
  staged: { entryDate: string; lines: readonly CreateJournalEntryLineInput[] },
): boolean {
  return (
    plan.periodStart === staged.entryDate &&
    plan.lines.length === staged.lines.length &&
    plan.lines.every((line, i) => {
      const other = staged.lines[i]
      return (
        line.account_number === other.account_number &&
        line.debit_amount === other.debit_amount &&
        line.credit_amount === other.credit_amount
      )
    })
  )
}
