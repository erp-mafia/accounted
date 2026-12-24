/**
 * The employer's monthly answer for the FoU-avdrag (rd-deduction.ts): did
 * this person meet 7 § lagen (2023:747) in the payout month? Asked per payslip
 * of a salary run, for the employees ticked as working with research and
 * development (employees.rd_deduction), and stored on the payslip with the
 * month it is about, who answered and when (migration 20261223150507).
 *
 * The tick only asks the question. The answer decides: a payslip counts when
 * its month was confirmed, whatever the tick says later, so a correction of
 * an old month (which copies the payslip) keeps the answer of that month. No
 * answer means no avdrag and a warning: an avdrag left out can be corrected
 * later, one nobody was entitled to is an incorrect declaration.
 *
 * The answer is an input of the calculation: writing it clears the payslip's
 * calculation in the same statement, so a run is never approved on another
 * answer than it shows. A run moved to another payout month asks again
 * (rdMonthAnswer).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { addMonthsIso, previousMonthEndIso } from '@/lib/dates/iso'
import { agiReportingPeriod, formatAgiPeriodDashed } from './agi/reporting-period'
import { PRE_APPROVAL_STATUSES } from './calculation-state'
import { declaredAvgifterForRun } from './declared-avgifter'
import type { BilingualWarning } from './entered-hours-warnings'
import { calculationClearedColumn } from './invalidate-calculation'
import { runNoLongerOpen, whileRunOpen } from './open-run'
import { rdDeductionForRun, type RdDeductionRunRow } from './rd-deduction'
import { RD_MONTH_ANSWERS, rdMonthAnswer, rdMonthUnanswered, rdMonthWithoutAvdrag, type RdMonthAnswer, type RdMonthRow } from './rd-month-answers'
import type { RunEmployeeResult } from './run-employees'
import { YTD_COUNTED_STATUSES } from './ytd'

/** How many months before 7 § second paragraph looks at. */
const MONTHS_BEFORE = 4

export const RdMonthAnswersSchema = z.object({
  /** The payout month the answers are about: refused when the run is paid in another by now. */
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Månaden skrivs ÅÅÅÅ-MM').optional(),
  answers: z
    .array(
      z.object({
        employee_id: z.string().uuid(),
        /** null takes an answer back. */
        answer: z.enum(RD_MONTH_ANSWERS).nullable(),
      }),
    )
    .min(1)
    .max(1000)
    .refine((answers) => new Set(answers.map((a) => a.employee_id)).size === answers.length, {
      message: 'Varje anställd kan bara ha ett svar',
    }),
})

export interface RdMonthAnswerRow {
  employee_id: string
  employee_name: string
  previous: RdMonthAnswer | null
  answer: RdMonthAnswer | null
}

export interface RdMonthAnswersData {
  salary_run_id: string
  /** The payout month the answers are about, YYYY-MM. */
  month: string
  answers: RdMonthAnswerRow[]
  /** True when an answer changed: the run must be calculated again. */
  needs_calculation: boolean
}

interface AnsweredRow {
  id: string
  employee_id: string
  rd_month: string | null
  rd_month_period: string | null
  employee: { first_name: string; last_name: string } | null
}

const nameOf = (employee: { first_name?: string | null; last_name?: string | null } | null | undefined): string =>
  [employee?.first_name, employee?.last_name].filter(Boolean).join(' ')

/**
 * Save the month's answers for one or more employees on a run before
 * approval. Every employee is checked before anything is written; an answer
 * that is already there is left alone, with its calculation.
 */
export async function setRdMonthAnswers(
  supabase: SupabaseClient,
  args: {
    companyId: string
    userId: string
    salaryRunId: string
    answers: Array<{ employee_id: string; answer: RdMonthAnswer | null }>
    /** The payout month the person answered for: another by now refuses. */
    month?: string
    /** Check and answer what would change; nothing is written. */
    dryRun?: boolean
  },
): Promise<RunEmployeeResult<RdMonthAnswersData>> {
  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('id, status, period_year, period_month, payment_date')
    .eq('id', args.salaryRunId)
    .eq('company_id', args.companyId)
    .maybeSingle()
  if (runError) return { ok: false, code: 'INTERNAL_ERROR', details: { message: runError.message } }
  if (!run) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const status = (run as { status: string }).status
  if (!(PRE_APPROVAL_STATUSES as readonly string[]).includes(status)) {
    return { ok: false, code: 'SALARY_RUN_RD_MONTH_NOT_OPEN', details: { current_status: status } }
  }
  const month = formatAgiPeriodDashed(agiReportingPeriod(run as Parameters<typeof agiReportingPeriod>[0]))
  if (args.month !== undefined && args.month !== month) {
    return { ok: false, code: 'SALARY_RUN_RD_MONTH_MOVED', details: { answered_month: args.month, current_month: month } }
  }

  const { data, error } = await supabase
    .from('salary_run_employees')
    .select('id, employee_id, rd_month, rd_month_period, employee:employees(first_name, last_name)')
    .eq('salary_run_id', args.salaryRunId)
    .eq('company_id', args.companyId)
    .in('employee_id', args.answers.map((a) => a.employee_id))
  if (error) return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  const rows = new Map(((data ?? []) as unknown as AnsweredRow[]).map((row) => [row.employee_id, row]))
  const missing = args.answers.filter((a) => !rows.has(a.employee_id)).map((a) => a.employee_id)
  if (missing.length > 0) return { ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND', details: { employee_ids: missing } }

  const answers = args.answers.map(({ employee_id, answer }): RdMonthAnswerRow => {
    const row = rows.get(employee_id)!
    return { employee_id, employee_name: nameOf(row.employee), previous: rdMonthAnswer(row, month), answer }
  })
  const changed = answers.filter((a) => a.answer !== a.previous)

  if (!args.dryRun) {
    for (const answer of [...RD_MONTH_ANSWERS, null]) {
      const ids = changed.filter((a) => a.answer === answer).map((a) => rows.get(a.employee_id)!.id)
      if (ids.length === 0) continue
      const { error: writeError } = await whileRunOpen(
        supabase
          .from('salary_run_employees')
          .update({
            rd_month: answer,
            rd_month_period: answer ? month : null,
            rd_month_set_by: answer ? args.userId : null,
            rd_month_set_at: answer ? new Date().toISOString() : null,
            ...calculationClearedColumn(),
          })
          .eq('salary_run_id', args.salaryRunId)
          .eq('company_id', args.companyId)
          .in('id', ids),
      )
      if (writeError) {
        const now = runNoLongerOpen(writeError)
        if (now) return { ok: false, code: 'SALARY_RUN_RD_MONTH_NOT_OPEN', details: { current_status: now } }
        return { ok: false, code: 'INTERNAL_ERROR', details: { message: writeError.message } }
      }
    }
  }

  return {
    ok: true,
    data: {
      salary_run_id: args.salaryRunId,
      month,
      answers,
      needs_calculation: changed.length > 0,
    },
  }
}

/**
 * For the 7 § second paragraph answers: the months of the four before the
 * payout month in which no approved, paid or booked run here was answered
 * hours_met for the employee. Empty for an employee who had it in all four.
 *
 * Only hours_met counts. The law asks for four months that allowed the avdrag
 * under the FIRST paragraph, so a month that used the exception breaks the
 * row: it "kan inte göras under två månader i en följd" (prop. 2013/14:1, the
 * commentary on 2 kap. 30 § SAL, which 7 § took over: prop. 2023/24:14).
 */
export async function monthsWithoutRdHours(
  supabase: SupabaseClient,
  companyId: string,
  paymentDate: string,
  employeeIds: string[],
): Promise<{ ok: true; months: Map<string, string[]> } | { ok: false; error: unknown }> {
  if (employeeIds.length === 0) return { ok: true, months: new Map() }
  const monthStart = `${paymentDate.slice(0, 7)}-01`
  const before = Array.from({ length: MONTHS_BEFORE }, (_, i) => addMonthsIso(monthStart, i - MONTHS_BEFORE).slice(0, 7))
  const { data, error } = await supabase
    .from('salary_runs')
    .select('payment_date, rows:salary_run_employees!inner(employee_id, rd_month, rd_month_period)')
    .eq('company_id', companyId)
    .in('status', [...YTD_COUNTED_STATUSES])
    .gte('payment_date', `${before[0]}-01`)
    .lte('payment_date', previousMonthEndIso(monthStart))
    .eq('rows.rd_month', 'hours_met')
    .in('rows.employee_id', employeeIds)
  if (error) return { ok: false, error }
  const had = new Set(
    ((data ?? []) as unknown as Array<{ payment_date: string; rows: Array<RdMonthRow & { employee_id: string }> }>).flatMap((run) => {
      const month = run.payment_date.slice(0, 7)
      return run.rows.filter((row) => rdMonthAnswer(row, month) === 'hours_met').map((row) => `${row.employee_id}:${month}`)
    }),
  )
  return {
    ok: true,
    months: new Map(employeeIds.map((id) => [id, before.filter((month) => !had.has(`${id}:${month}`))])),
  }
}

/** A payslip as the calculation leaves it, with what the warnings name it by. */
export type RdMonthPayslip = RdDeductionRunRow & RdMonthRow & {
  employee?: { first_name?: string | null; last_name?: string | null; rd_deduction?: boolean | null; f_skatt_status?: string | null } | null
}

/** What the person approving the run should hear about the avdrag, from the figures just calculated. */
export function rdMonthWarnings(
  payslips: RdMonthPayslip[],
  /** The run's payout month, YYYY-MM. */
  month: string,
  calculationParams: Record<string, unknown>,
  missingMonths: Map<string, string[]>,
): BilingualWarning[] {
  const names = (rows: RdMonthPayslip[]) => rows.map((row) => nameOf(row.employee)).join(', ')
  const warnings: BilingualWarning[] = []

  const unanswered = payslips.filter((row) => rdMonthUnanswered(row, month))
  if (unanswered.length > 0) {
    warnings.push({
      sv:
        `FoU-avdrag görs inte för ${names(unanswered)}: ingen har svarat på om villkoren är uppfyllda den här månaden. ` +
        'Svara under FoU-avdrag och beräkna om.',
      en:
        `No R&D deduction is made for ${names(unanswered)}: nobody has answered whether the conditions are met this month. ` +
        'Answer under R&D deduction and calculate again.',
    })
  }

  const deduction = rdDeductionForRun(payslips, calculationParams)
  const without = rdMonthWithoutAvdrag(payslips, month, calculationParams).map(({ row }) => row)
  if (without.length > 0) {
    warnings.push({
      sv:
        `FoU-avdrag kan inte göras för ${names(without)}, fast villkoren är bekräftade. ` +
        'Avdraget kräver arbetsgivaravgifter över ålderspensionsavgiften: det görs inte för den som fyllt 67 vid årets ingång, ' +
        'inte utan avgiftspliktig lön och inte när arbetsgivaravgiften är justerad för hand.',
      en:
        `The R&D deduction cannot be made for ${names(without)}, although the conditions are confirmed. ` +
        'It needs employer contributions above the old-age pension contribution: it is not made for a person who was 67 or older at the start of the year, ' +
        'without pay subject to contributions, or when the employer contributions were adjusted by hand.',
    })
  }

  for (const row of payslips) {
    const relies = rdMonthAnswer(row, month) === 'four_months_before' && row.employee_id != null
    const missing = relies ? (missingMonths.get(row.employee_id!) ?? []) : []
    if (missing.length === 0) continue
    warnings.push({
      sv:
        `FoU-avdraget för ${nameOf(row.employee)} bygger på att tidskravet var uppfyllt i var och en av de fyra månaderna innan, men här saknas det för ${missing.join(', ')}. ` +
        'En månad med samma undantag räknas inte, så det går inte att använda två månader i rad. Uppfylldes kravet inte heller enligt ett annat löneprogram, ändra svaret till Nej och beräkna om.',
      en:
        `The R&D deduction for ${nameOf(row.employee)} relies on the time requirement having been met in each of the four months before, but it is not found here for ${missing.join(', ')}. ` +
        'A month that used the same exception does not count, so it cannot be used two months in a row. If the requirement was not met in another payroll system either, change the answer to No and calculate again.',
    })
  }

  // Skatteverket's kontroll B_001 compares FK470 with the full-rate underlag
  // alone, without the youth rate's part (IK7001).
  const fullRate = declaredAvgifterForRun(payslips, calculationParams).byCategory.standard?.basis ?? 0
  if (deduction && deduction.underlag > fullRate) {
    warnings.push({
      sv:
        'Underlaget för FoU-avdraget (ruta 470) är större än lönen med full arbetsgivaravgift, eftersom det innehåller lön med nedsatt avgift för unga. ' +
        'Skatteverkets kontroll jämför med den fulla avgiften och kan säga ifrån när arbetsgivardeklarationen lämnas.',
      en:
        'The basis for the R&D deduction (box 470) is larger than the pay at the full contribution rate, because it includes pay at the reduced rate for young people. ' +
        "The Swedish Tax Agency's check compares with the full rate and may object when the employer declaration is filed.",
    })
  }
  return warnings
}
