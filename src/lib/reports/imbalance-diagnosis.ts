import type { SupabaseClient } from '@supabase/supabase-js'
import { computedResult } from './computed-result'
import { internalAccountingNet } from './internal-accounting'
import { generateTrialBalance } from './trial-balance'
import { roundOre, ORE_TOLERANCE } from '@/lib/bokslut/rounding'
import { equalOre } from '@/lib/money'
import { dbError } from '@/lib/errors/db-error'
import { formatCurrency } from '@/lib/utils'
import type { BalanceImbalanceDiagnosis, UntransferredResult } from '@/types'

/**
 * Find fiscal years whose result was never booked into equity.
 *
 * A period is a culprit when a chronologically later period exists AND its
 * accounts outside the balance sheet do not net to zero (computedResult, what
 * the next year's derived opening balance carries): class 9 is counted, since
 * a source system may close a year with it. One that closed it without leaves
 * class 9 alone (class_9_only): the result is in equity, that amount is not.
 * It is named for the last of the candidates only, since it is the year right
 * after that opens with the amount, and not when that year has an IB verifikat
 * of its own, which opens it instead.
 * The running (latest) year legitimately carries its result until bokslut, so
 * it is never flagged.
 *
 * Such a result no longer unbalances a later year: the derived opening
 * balance carries it on the form's closing account
 * (prior_opening_balance_lines, migration 20261024140000). The SIE import
 * still names these years, because the year itself has no booked
 * resultatavslut.
 *
 * Cost: one trial balance per candidate period, so it runs right after an
 * SIE import only. A failed read throws: no answer is not "none found".
 */
export async function findUntransferredResults(
  supabase: SupabaseClient,
  companyId: string,
  options?: { beforePeriodStart?: string }
): Promise<UntransferredResult[]> {
  const { data: periods, error } = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, opening_balance_entry_id')
    .eq('company_id', companyId)
    .order('period_start', { ascending: true })
  if (error) throw dbError(error, 'fiscal_periods read failed')

  if (!Array.isArray(periods) || periods.length < 2) {
    return []
  }

  // Every period except the chronologically last is a candidate; an
  // explicit beforePeriodStart narrows to periods before the caller's year
  // (later years never leak backwards into earlier IB).
  let candidates = periods.slice(0, -1) as typeof periods
  if (options?.beforePeriodStart) {
    const cutoff = options.beforePeriodStart
    candidates = candidates.filter((p) => p.period_start < cutoff)
  }

  const culprits: UntransferredResult[] = []
  for (const period of candidates) {
    const { rows } = await generateTrialBalance(supabase, companyId, period.id, {
      // Diagnostics must see the ledger exactly as posted.
      closingEntry: 'include',
    })
    const plNet = computedResult(rows)
    if (Math.abs(plNet) >= ORE_TOLERANCE) {
      const class9Only = equalOre(plNet, internalAccountingNet(rows, (row) => row.closing_credit - row.closing_debit))
      const yearAfter = periods[periods.indexOf(period) + 1]
      if (class9Only && (period !== candidates.at(-1) || yearAfter.opening_balance_entry_id)) continue
      culprits.push({
        fiscal_period_id: period.id,
        period_name: period.name,
        pl_net: plNet,
        ...(class9Only ? { class_9_only: true as const } : {}),
      })
    }
  }

  return culprits
}

function sek(amount: number): string {
  return formatCurrency(amount, 'SEK', { minimumFractionDigits: 2 })
}

/**
 * Build the user-facing explanation for an unbalanced balance report.
 * Returns null when the differens is below one öre (nothing to explain).
 * An earlier year's untransferred result used to be the usual cause; the
 * derived opening balance now carries it, so no cause is known that the
 * books could name. The message is Swedish (user-facing domain messages are
 * Swedish).
 */
export function buildImbalanceDiagnosis(differens: number): BalanceImbalanceDiagnosis | null {
  const rounded = roundOre(differens)
  if (Math.abs(rounded) < 0.01) {
    return null
  }

  return {
    differens: rounded,
    message:
      `Balansrapporten balanserar inte (differens ${sek(Math.abs(rounded))}). ` +
      'Ingen orsak kunde fastställas automatiskt: kontrollera tidigare års bokslut och ingående balanser.',
  }
}
