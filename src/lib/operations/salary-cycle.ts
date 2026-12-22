/**
 * The month's payroll as a checklist, for the API and agents
 * (lib/salary/payroll-cycle.ts): the steps from the inputs to the booking,
 * which are done, the one to take now, who takes it and by when. The Löner
 * page shows the same cycle.
 */
import { z } from 'zod'
import { dbError } from '@/lib/errors/db-error'
import { CYCLE_STEP_KEYS, loadPayrollCycle } from '@/lib/salary/payroll-cycle'
import { defineOperation } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const StepSchema = z.object({
  key: z.enum(CYCLE_STEP_KEYS),
  state: z
    .enum(['done', 'current', 'attention', 'upcoming'])
    .describe('current: the step to take now. attention: it waits on the employer (reports to decide, a salary whose payment was stopped) or its day has passed.'),
  actor: z.enum(['you', 'employees', 'accounted']).describe('Who takes the step: the employer, the employees through their own login, or Accounted.'),
  due_date: z.string().nullable().describe('The last day for the step (YYYY-MM-DD), when there is one.'),
})

export const salaryCycleGet = defineOperation({
  id: 'salary.cycle.get',
  kind: 'read',
  scope: 'payroll:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: "The month's payroll as a checklist: what is done, what is next, who acts and by when.",
    description:
      "Returns the payroll month in progress: the oldest salary run of the last months whose payroll is not finished (booked with its AGI filed), else the next month with no run yet. Seven steps in order (eight with Ägarskuld turned on): inputs (absence, vacation and hours employees reported through their own login wait for a decision), calculate, approve (by the banking day before payday, so the pay reaches the employees on the day), payslips (sent before the pay, so an employee can point out a missed day while the run can still be unapproved), pay (attention while the bank payment of a salary is stopped, also on a run marked as paid or booked; run.salaries_not_paid_out says how many), owner_interest (only with Ägarskuld on: the month's kontoförd ränta on the owner's loan, credited on the run's payment date and booked from the run page before the AGI so its skatteavdrag is declared; the AGI is refused before), agi (the arbetsgivardeklaration of the payout month, with the day its tax and avgifter are due; done with Skatteverket's kvittens, or when the month was marked as filed outside Accounted after the pay went out) and book. next_step is the first step not done; on a run marked as paid or booked the agi comes before a stopped pay, because it has its day. waiting counts what waits on the employer from the employees, and how many employees report through a login of their own.",
    useWhen: 'Running the month: start here to know what to do next, and come back after each step.',
    doNotUseFor: "A run's figures: gnubok_get_salary_run. The list of runs: gnubok_list_salary_runs.",
    pitfalls: [
      'run is null when the month has no salary run yet: next_step is then inputs or calculate, and the run is created with gnubok_create_salary_run.',
      'A step can be done before the step listed above it (paid before the payslips went out; the pay never waits for them): read each step\'s state, not only next_step.',
    ],
    example: {
      request: {},
      response: {
        data: {
          period: { period_year: 2026, period_month: 12 },
          payment_date: '2026-12-23',
          run: { salary_run_id: '7e2a…', status: 'draft', calculation: 'stale', salaries_not_paid_out: 0 },
          steps: [
            { key: 'inputs', state: 'attention', actor: 'you', due_date: '2026-12-22' },
            { key: 'calculate', state: 'upcoming', actor: 'you', due_date: '2026-12-22' },
            { key: 'approve', state: 'upcoming', actor: 'you', due_date: '2026-12-22' },
            { key: 'payslips', state: 'upcoming', actor: 'you', due_date: '2026-12-23' },
            { key: 'pay', state: 'upcoming', actor: 'you', due_date: '2026-12-23' },
            { key: 'agi', state: 'upcoming', actor: 'you', due_date: '2027-01-18' },
            { key: 'book', state: 'upcoming', actor: 'you', due_date: null },
          ],
          next_step: 'inputs',
          waiting: { absence_requests: 2, worked_hours_reports: 0, pay_input_reports: 0, employees_with_login: 5 },
          auto_run_date: null,
        },
        meta: META,
      },
    },
  },
  input: z.object({}),
  output: z.object({
    period: z.object({ period_year: z.number().int(), period_month: z.number().int() }),
    payment_date: z.string(),
    run: z
      .object({
        salary_run_id: z.string().uuid(),
        status: z.string(),
        calculation: z.enum(['not_calculated', 'stale', 'current']),
        salaries_not_paid_out: z
          .number()
          .int()
          .describe('Salaries the run still owes whose bank payment was stopped: refused or cancelled at the bank, or left unsigned in a signing that stopped. One is counted until it is in a new payment or payment file, or, left unsigned, waits to be signed again (it usually goes back by itself, else it has to be cancelled first), a bank transaction shows that it has left, somebody has answered on a correction that the employee has got all of it, or, refused or cancelled, a week has passed. Not counted: a payment that was stopped on a run that has since been corrected, and a refused or cancelled payment of the correction to the same employee. Att göra in Accounted asks for what is left of those by itself. Above 0, pay is attention, also on a run marked as paid or booked.'),
      })
      .nullable(),
    steps: z.array(StepSchema),
    next_step: z.enum(CYCLE_STEP_KEYS).nullable(),
    waiting: z.object({
      absence_requests: z.number().int(),
      worked_hours_reports: z.number().int(),
      pay_input_reports: z
        .number()
        .int()
        .describe('Tillägg (restid, mattillägg) employees reported through their own login, waiting for a decision.'),
      employees_with_login: z.number().int(),
    }),
    auto_run_date: z
      .string()
      .nullable()
      .describe('The day the month\'s run is created by itself (the company setting salary_auto_run_days_before), while it has none; else null.'),
    owner_interest: z
      .object({
        pending: z
          .object({ from: z.string(), through: z.string(), gross: z.number(), tax: z.number(), net: z.number() })
          .nullable()
          .describe('The kontoförd ränta to book (POST /api/owner-debt/vouchers, kind credit, date through) before the AGI; null when booked.'),
      })
      .optional()
      .describe('Present only with Ägarskuld turned on.'),
  }),
  errorCodes: ['VALIDATION_ERROR'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/salary/cycle' },
  mcp: {
    name: 'gnubok_get_payroll_cycle',
    title: 'Get Payroll Cycle',
    description:
      "The month's payroll as a checklist: inputs, calculate, approve, payslips, pay, AGI, book; each done or not, who acts and by when, and the next step. Start a payroll month here.",
    keywords: ['lönekörning', 'månadens lön', 'löneprocess', 'nästa steg lön', 'checklista lön', 'när ska lönen godkännas', 'agi senast'],
  },
  run: async (ctx) => {
    try {
      return { ok: true, data: await loadPayrollCycle(ctx.supabase, ctx.companyId) }
    } catch (err) {
      return { ok: false, code: 'INTERNAL_ERROR', error: dbError(err) }
    }
  },
})
