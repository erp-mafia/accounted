/**
 * Kontroll for the API and agents (lib/salary/run-review.ts): a salary run as
 * it is checked before approval. Per employee what changed since the last
 * booked run and why, what to look at, and which payslips a person marked
 * checked. The run page shows the same review.
 */
import { z } from 'zod'
import { dbError } from '@/lib/errors/db-error'
import { loadRunReview } from '@/lib/salary/run-review'
import { defineOperation } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const ReasonSchema = z
  .object({ code: z.string() })
  .passthrough()
  .describe(
    'Why the pay differs from last month: new_employee; salary_changed {from, to}; degree_changed {from, to}; tax_table_changed {from, to}; absence {absence_type, days}; vacation {days}; worked_hours {hours}; premiums {amount} (OB and övertid); pay_inputs {count, amount}; one_off {amount} (typed on the payslip).',
  )

const WarningSchema = z
  .object({ code: z.string(), blocking: z.boolean() })
  .passthrough()
  .describe(
    'What to look at before approval. Blocking (approval refuses the run): not_calculated, negative_net {net}. The rest: bank_details (no payable account), f_skatt_not_verified, email_missing, tax_table_missing, hourly_no_hours, reports_waiting {count} (the employee reported absence or hours that wait for a decision), employment_ends {date}, sports_compensation_limit {paid, limit} (the year\'s idrottsersättning has reached half a prisbasbelopp, so it is no longer free from tax and avgifter), sports_compensation_earlier {exempt, limit} (the limit is reached and {exempt} was paid without avgifter earlier in the year: if it was idrottsersättning, avgifter are due on it, so correct those runs), a1_certificate_expired {to} (the A1 certificate on the employee ran out before the days the pay is for, so the pay carries avgifter: if it has been renewed, change foreign_social_insurance_to and calculate again), a1_certificate_partly {from, to} (it does not cover all the time the pay is for, late hours, additions and semesterersättning included, so the whole pay carries avgifter).',
  )

export const salaryRunsReviewGet = defineOperation({
  id: 'salary-runs.review.get',
  kind: 'read',
  scope: 'payroll:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Check a salary run before approval: what changed per employee and why, and what to look at.',
    description:
      "Returns one row per employee, sorted by the size of the change: gross and net, last booked run's gross and net, the change, the reasons from the run's own inputs (a salary, degree or tax table other than last month's, absence, vacation and worked hours in the avvikelseperiod, OB and övertid, pay inputs, one-off lines), warnings (blocking: no calculation, negative net; the rest as listed), and whether a person marked the payslip checked (a check holds for the net it was made at). Totals: checked of total, blocking and other warnings.",
    useWhen:
      "After gnubok_calculate_salary_run and before approval: summarise for the person what changed and what to look at (\"3 changes worth a look, all explained; Anna has no bank account\").",
    doNotUseFor: "A payslip's lines: gnubok_get_salary_run. The month's steps: gnubok_get_payroll_cycle.",
    pitfalls: [
      'Read it after calculating: an uncalculated payslip carries the blocking warning not_calculated, and its amounts are 0 or those of the previous calculation.',
      'A reason explains, it does not price: the amounts are on the payslip lines.',
      'The checked mark is a person\'s; there is no tool to set it.',
    ],
    example: {
      request: { salary_run_id: '7e2a…' },
      response: {
        data: {
          salary_run_id: '7e2a…',
          status: 'review',
          previous_run: { salary_run_id: '5c1b…', period_year: 2026, period_month: 11 },
          employees: [
            {
              employee_id: 'a8f1…',
              name: 'Anna Andersson',
              gross: 33240,
              net: 25110,
              previous: { gross: 35000, net: 26300 },
              change: -1760,
              reasons: [{ code: 'absence', absence_type: 'sick', days: 2 }],
              warnings: [],
              checked: null,
            },
          ],
          checked: 0,
          total: 1,
          blocking: 0,
          warnings: 0,
        },
        meta: META,
      },
    },
  },
  input: z.object({ salary_run_id: z.string().uuid() }),
  output: z.object({
    salary_run_id: z.string().uuid(),
    status: z.string(),
    previous_run: z.object({ salary_run_id: z.string().uuid(), period_year: z.number().int(), period_month: z.number().int() }).nullable(),
    employees: z.array(
      z.object({
        employee_id: z.string().uuid(),
        name: z.string(),
        gross: z.number(),
        net: z.number(),
        previous: z.object({ gross: z.number(), net: z.number() }).nullable(),
        change: z.number(),
        reasons: z.array(ReasonSchema),
        warnings: z.array(WarningSchema),
        checked: z.object({ at: z.string(), by: z.string().nullable() }).nullable(),
      }),
    ),
    checked: z.number().int(),
    total: z.number().int(),
    blocking: z.number().int(),
    warnings: z.number().int(),
  }),
  errorCodes: ['SALARY_RUN_NOT_FOUND'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/salary-runs/:id/review',
    pathParams: { id: 'salary_run_id' },
  },
  mcp: {
    name: 'gnubok_get_run_review',
    title: 'Review Salary Run',
    description:
      'Before approving a calculated salary run: per employee the change since last month and why (absence, vacation, hours, OB, new salary or tax table, one-off lines), warnings (no bank account, no tax table, reports waiting...) and checked marks.',
    keywords: ['kontrollera lönekörning', 'granska lön', 'varför ändrades lönen', 'avvikelser lön', 'lönekontroll', 'innan godkännande'],
  },
  run: async (ctx, { salary_run_id }) => {
    try {
      const review = await loadRunReview(ctx.supabase, ctx.companyId, salary_run_id)
      if (!review) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
      return { ok: true, data: review }
    } catch (err) {
      return { ok: false, code: 'INTERNAL_ERROR', error: dbError(err) }
    }
  },
})
