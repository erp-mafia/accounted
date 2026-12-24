/**
 * The month's FoU-avdrag answers on a salary run, for agents over MCP:
 *
 *   salary-runs.rd-deduction.set  gnubok_set_rd_deduction_month  staged
 *
 * The run page saves them through PUT /api/salary/runs/[id]/rd-deduction;
 * both doors run the same service, lib/salary/rd-month.ts. The staging is the
 * service's dry run, and the approval is held to the payout month the preview
 * named: a run moved to another month since then refuses the answers
 * (SALARY_RUN_RD_MONTH_MOVED), because they were about another month.
 *
 * MCP only: no v1 endpoint. The person who approves is the one who confirms
 * the month; an agent never decides it.
 */
import { z } from 'zod'
import { joinTitleValues, stagedTitle, type StagedTitle } from '@/lib/pending-operations/staged-title'
import { RdMonthAnswersSchema, setRdMonthAnswers, type RdMonthAnswerRow } from '@/lib/salary/rd-month'
import { RD_MONTH_ANSWERS } from '@/lib/salary/rd-month-answers'
import { defineOperation } from './types'

const RUN_EXAMPLE_ID = 'run_a8f1…'
const EMPLOYEE_EXAMPLE_ID = 'emp_77b2…'

/** More names than this read as a number. */
const NAMES_IN_TITLE = 3

function people(rows: RdMonthAnswerRow[]): string | StagedTitle {
  if (rows.length > NAMES_IN_TITLE) return stagedTitle('rd_month_people')`${rows.length} anställda`
  return rows.map((row) => row.employee_name).join(', ')
}

/** The staged title: whose month was answered with what, before anything else. */
function answersTitle(_input: Record<string, unknown>, preview?: Record<string, unknown>): StagedTitle {
  const answers = (preview?.answers ?? []) as RdMonthAnswerRow[]
  const month = typeof preview?.month === 'string' ? preview.month : ''
  const of = (answer: RdMonthAnswerRow['answer']) => answers.filter((row) => row.answer === answer)
  const parts: StagedTitle[] = []
  if (of('hours_met').length > 0) parts.push(stagedTitle('rd_month_yes')`ja för ${people(of('hours_met'))}`)
  if (of('four_months_before').length > 0) {
    parts.push(stagedTitle('rd_month_four_months')`ja för ${people(of('four_months_before'))} (tidskravet uppfyllt i var och en av de fyra månaderna innan)`)
  }
  if (of('not_met').length > 0) parts.push(stagedTitle('rd_month_no')`nej för ${people(of('not_met'))}`)
  if (of(null).length > 0) parts.push(stagedTitle('rd_month_cleared')`inget svar för ${people(of(null))}`)
  return parts.length > 0
    ? stagedTitle('set_rd_deduction_month')`FoU-avdrag ${month}: ${joinTitleValues(parts)}`
    : stagedTitle('set_rd_deduction_month_run')`FoU-avdrag ${month}`
}

const Answer = z.enum(RD_MONTH_ANSWERS).nullable()

export const salaryRunsRdDeductionSet = defineOperation({
  id: 'salary-runs.rd-deduction.set',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Answer whether employees met the conditions for FoU-avdrag in the month a salary run is paid out.',
    description:
      'FoU-avdrag (lag 2023:747) takes 20 % of the pay off the arbetsgivaravgifter for a person who works with research or development, never below the ålderspensionsavgift (10,21 %) and at most 3 000 000 kr a month for the company or koncern. It is asked per person and month. hours_met: FoU was at least half of the person\'s actual working time in the payout month and at least 15 hours. four_months_before: not this month (holiday, sick or parental leave), but the hours were met in each of the four months before and the reason is not changed duties; a month that used this exception does not count, so never two months in a row. not_met: neither. null takes an answer back. A confirmed person gets the avdrag when the run is calculated: it is booked on 7510 and 2731 and declared in the AGI in ruta 470 and 475. Gross pay, tax and net pay do not change.',
    useWhen:
      'A salary run has an employee with rd_deduction (gnubok_get_employee) and the user has said whether the month met the conditions, or the calculation warns that nobody has answered.',
    doNotUseFor:
      'Ticking who works with research or development (gnubok_update_employee, rd_deduction), another reduction of the avgifter (gnubok_set_payslip_adjustment), or a run that is approved, paid or booked.',
    pitfalls: [
      'Never answer from your own estimate: the user says it for each person and month, and should be able to show it (time records). The one who approves confirms it.',
      'Before approval only: SALARY_RUN_RD_MONTH_NOT_OPEN once the run is approved (gnubok_unapprove_salary_run brings it back to review; a paid or booked run is changed by gnubok_correct_salary_run, which keeps the answers).',
      'Calculate the run again afterwards (gnubok_calculate_salary_run): a changed answer clears the payslip\'s calculation, and a run in review goes back to draft first (gnubok_revert_salary_run).',
      'The month is the payout month (the AGI period), not the month the pay was earned. The answers of a run moved to another payout month no longer count, so ask again; an answer staged before the move is refused (SALARY_RUN_RD_MONTH_MOVED).',
      'No avdrag is made for a person who was 67 or older at the start of the year, or whose arbetsgivaravgifter were adjusted by hand: the calculation warns.',
      'Companies in one koncern share the 3 000 000 kr a month: only the company\'s own runs are counted here.',
    ],
    example: {
      request: { salary_run_id: RUN_EXAMPLE_ID, answers: [{ employee_id: EMPLOYEE_EXAMPLE_ID, answer: 'hours_met' }] },
      response: {
        data: {
          salary_run_id: RUN_EXAMPLE_ID,
          month: '2026-12',
          answers: [{ employee_id: EMPLOYEE_EXAMPLE_ID, employee_name: 'Anna Andersson', previous: null, answer: 'hours_met' }],
          needs_calculation: true,
        },
        meta: { request_id: 'req_…', api_version: '2026-05-12' },
      },
    },
  },
  input: z.object({
    salary_run_id: z.string().uuid().describe('The salary run, before approval (salary_run_id from gnubok_list_salary_runs).'),
    answers: RdMonthAnswersSchema.shape.answers.describe(
      'One per employee on the run: employee_id (gnubok_get_salary_run) and answer: hours_met, four_months_before, not_met, or null to take it back.',
    ),
    month: RdMonthAnswersSchema.shape.month.describe('Set by the staging: the payout month the answers are about, YYYY-MM. Leave it out.'),
  }),
  output: z.object({
    salary_run_id: z.string().uuid(),
    month: z.string().describe('The payout month the answers are about, YYYY-MM.'),
    answers: z.array(
      z.object({ employee_id: z.string().uuid(), employee_name: z.string(), previous: Answer, answer: Answer }),
    ),
    needs_calculation: z.boolean().describe('True when an answer changed: calculate the run again.'),
  }),
  errorCodes: [
    'SALARY_RUN_NOT_FOUND',
    'SALARY_RUN_RD_MONTH_NOT_OPEN',
    'SALARY_RUN_RD_MONTH_MOVED',
    'SALARY_RUN_EMPLOYEE_NOT_FOUND',
  ],
  mcp: {
    name: 'gnubok_set_rd_deduction_month',
    title: 'Answer FoU-avdrag for the Month',
    description:
      'Stage the user\'s answers on FoU-avdrag (forskningsavdrag) for a salary run: whether each employee met the conditions in the payout month. Calculate the run again after approval.',
    keywords: ['fou-avdrag', 'fou', 'forskningsavdrag', 'forskning och utveckling', 'r&d deduction', 'ruta 470', 'ruta 475'],
    stage: {
      pendingType: 'set_rd_deduction_month',
      title: answersTitle,
      pinParams: (input, preview) => (typeof preview?.month === 'string' ? { ...input, month: preview.month } : input),
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const result = await setRdMonthAnswers(ctx.supabase, {
      companyId: ctx.companyId,
      userId: ctx.userId,
      salaryRunId: input.salary_run_id,
      answers: input.answers,
      month: input.month,
      dryRun,
    })
    if (!result.ok) return { ok: false, code: result.code, details: result.details }
    if (dryRun) return { ok: true, dryRun: true, preview: { ...result.data } }
    return { ok: true, data: result.data }
  },
})
