/**
 * The review step's manual adjustment of skatteavdrag and arbetsgivaravgifter,
 * for agents over MCP:
 *
 *   salary-runs.employees.adjust  gnubok_set_payslip_adjustment  staged
 *
 * The app's Avancerat läge on the run page saves it through PATCH
 * /api/salary/runs/[id]/employees/[employeeId]; both doors run the same
 * service, lib/salary/payslip-adjustment.ts: the same rules
 * (SalaryEmployeeOverrideSchema), the same review gate and the same write.
 * The staging is the service's dry run, so an adjustment that could never be
 * saved is refused before it is staged; the approval runs it for real.
 *
 * MCP only: the v1 salary-run payslip PATCH sets this month's salary and
 * does not take an adjustment, and giving it one would change its public
 * contract. No rule lives here; run() translates the service's answer into
 * qualified ids.
 */
import { z } from 'zod'
import { SalaryEmployeeOverrideSchema } from '@/lib/api/schemas'
import { roundOre } from '@/lib/money'
import { setPayslipAdjustment } from '@/lib/salary/payslip-adjustment'
import { defineOperation } from './types'

const OVERRIDE = SalaryEmployeeOverrideSchema.shape

const META = { request_id: 'req_…', api_version: '2026-05-12' }
const RUN_EXAMPLE_ID = 'run_a8f1…'
const EMPLOYEE_EXAMPLE_ID = 'emp_77b2…'

const RunTotals = z.object({
  total_tax: z.number(),
  total_net: z.number(),
  total_avgifter: z.number(),
  total_employer_cost: z.number(),
})

/** The staged title: what the approver reads before anything else. */
function adjustmentTitle(input: Record<string, unknown>, preview?: Record<string, unknown>): string {
  const name = typeof preview?.employee_name === 'string' && preview.employee_name ? preview.employee_name : null
  const tax = input.tax_withheld_override
  const avgifter = input.avgifter_amount_override
  const noUnderlag = input.avgifter_basis_override === 0
  if (tax == null && avgifter == null && input.avgifter_basis_override == null) {
    return name ? `Rensa justering av skatt och avgifter för ${name}` : 'Rensa justering av skatt och avgifter'
  }
  const parts = [
    typeof tax === 'number' ? `skatteavdrag ${roundOre(tax)} kr` : 'beräknat skatteavdrag',
    noUnderlag
      ? 'inte underlag för arbetsgivaravgifter'
      : typeof avgifter === 'number'
        ? `arbetsgivaravgifter ${roundOre(avgifter)} kr`
        : 'beräknade arbetsgivaravgifter',
  ]
  return `Justera skatt och avgifter${name ? ` för ${name}` : ''}: ${parts.join(', ')}`
}

export const salaryRunsEmployeesAdjust = defineOperation({
  id: 'salary-runs.employees.adjust',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Adjust one employee\'s skatteavdrag and arbetsgivaravgifter on a salary run in review, with a reason.',
    description:
      'The review step\'s manual adjustment (Avancerat läge in the app), saved by the same service under the same rules: the adjusted figures replace the calculated ones in the booking, the AGI and the payment file, and the net pay moves by the tax difference. Send the whole adjustment, as the app saves it: tax_withheld_override, avgifter_amount_override and avgifter_basis_override (a number, or null for the calculated figure) and reason. All three null clears it. Dry-runnable: the preview shows the employee\'s tax, net pay, avgifter and employer cost before and after.',
    useWhen:
      'The user has a fact the calculation cannot know: a jämkning decision from Skatteverket for this month that is not on the employee, FoU-avdrag on the arbetsgivaravgifter, or pay that is no underlag for arbetsgivaravgifter (for example under 1 000 kr from the employer in the year).',
    doNotUseFor:
      'Changing pay (gnubok_add_payslip_line or gnubok_update_payslip_line, gnubok_set_run_salary on a draft), the employee\'s tax table or a standing jämkning (gnubok_update_employee: the calculation applies it), or a run that is approved, paid or booked.',
    pitfalls: [
      'Review only: SALARY_RUN_ADJUSTMENT_NOT_REVIEW on a draft (gnubok_calculate_salary_run first) and once the run is approved (gnubok_unapprove_salary_run brings an approved run back to review; a paid or booked run is changed by gnubok_correct_salary_run).',
      'Never on your own estimate: every figure comes from the user or a document they hold. reason is required with any adjustment (VALIDATION_ERROR otherwise) and is kept on the payslip row next to the figures it replaced.',
      'tax_withheld_override is the month\'s whole skatteavdrag in whole kronor (öretal bortfaller): öre are refused.',
      'avgifter_basis_override is a switch, not an amount: 0 means the pay is no underlag for arbetsgivaravgifter (declared in the AGI in fält 131-134) and goes with avgifter_amount_override 0; null keeps the calculated underlag. A partial underlag above 0 cannot be declared in the AGI and is refused.',
      'An avgifter adjustment is ignored for an F-skatt payee, who forms no underlag for arbetsgivaravgifter.',
      'The adjustment stays through a recalculation: it replaces whatever the engine calculates. Clear it (all three null) when it no longer applies.',
      'A tax adjustment that turns the net pay negative stops the approval of the run; the preview\'s warnings say so before staging.',
    ],
    example: {
      request: {
        salary_run_id: RUN_EXAMPLE_ID,
        employee_id: EMPLOYEE_EXAMPLE_ID,
        tax_withheld_override: 6200,
        avgifter_amount_override: null,
        avgifter_basis_override: null,
        reason: 'Jämkning enligt beslut från Skatteverket',
      },
      response: {
        data: {
          salary_run_id: RUN_EXAMPLE_ID,
          employee_id: EMPLOYEE_EXAMPLE_ID,
          salary_run_employee_id: 'sre_41d0…',
          tax_withheld: 7000,
          tax_withheld_override: 6200,
          avgifter_amount: 9426,
          avgifter_amount_override: null,
          avgifter_basis: 30000,
          avgifter_basis_override: null,
          override_reason: 'Jämkning enligt beslut från Skatteverket',
          run_totals: { total_tax: 6200, total_net: 23800, total_avgifter: 9426, total_employer_cost: 44157.12 },
        },
        meta: META,
      },
    },
  },
  input: z.object({
    salary_run_id: z.string().uuid().describe('The salary run, in review (salary_run_id from gnubok_list_salary_runs).'),
    employee_id: z
      .string()
      .uuid()
      .describe('The employee: employee_id on gnubok_get_salary_run. Not the salary_run_employee_id.'),
    tax_withheld_override: OVERRIDE.tax_withheld_override
      .unwrap()
      .describe('The month\'s skatteavdrag in whole kronor, replacing the calculated one. null = the calculated skatteavdrag.'),
    avgifter_amount_override: OVERRIDE.avgifter_amount_override
      .unwrap()
      .describe('The arbetsgivaravgifter in SEK, replacing the calculated ones. null = the calculated avgifter. 0 together with avgifter_basis_override 0 when the pay is no underlag.'),
    avgifter_basis_override: OVERRIDE.avgifter_basis_override
      .unwrap()
      .describe('0 = the pay is no underlag for arbetsgivaravgifter (send avgifter_amount_override 0 with it); null = the calculated underlag. No other amount is accepted.'),
    reason: OVERRIDE.reason
      .unwrap()
      .describe('Why the calculated figures are replaced, e.g. "Jämkning enligt beslut från Skatteverket". Required with any adjustment; null only when clearing.'),
  }),
  output: z.object({
    salary_run_id: z.string().uuid(),
    employee_id: z.string().uuid(),
    salary_run_employee_id: z.string().uuid(),
    tax_withheld: z.number().describe('The calculated skatteavdrag, kept for the calculation trace.'),
    tax_withheld_override: z.number().nullable(),
    avgifter_amount: z.number().describe('The calculated arbetsgivaravgifter.'),
    avgifter_amount_override: z.number().nullable(),
    avgifter_basis: z.number().describe('The calculated avgiftsunderlag.'),
    avgifter_basis_override: z.number().nullable(),
    override_reason: z.string().nullable(),
    run_totals: RunTotals.nullable().describe('The run totals with the adjustment; null when they could not be refreshed (the figures are still right on every read).'),
  }),
  errorCodes: ['SALARY_RUN_NOT_FOUND', 'SALARY_RUN_ADJUSTMENT_NOT_REVIEW', 'SALARY_RUN_EMPLOYEE_NOT_FOUND', 'VALIDATION_ERROR'],
  mcp: {
    name: 'gnubok_set_payslip_adjustment',
    title: 'Set Payslip Tax Adjustment',
    description:
      'Stage the review step\'s manual adjustment of one employee\'s skatteavdrag and arbetsgivaravgifter on a salary run in review, with a reason, under the app\'s rules. Send the whole adjustment; null keeps a calculated figure, all null clears it.',
    keywords: [
      'justera skatt',
      'skattejustering',
      'justera arbetsgivaravgifter',
      'avgiftsjustering',
      'avancerat läge',
      'jämkning',
      'fou-avdrag',
      'inte underlag för arbetsgivaravgifter',
      'manuell skatt',
    ],
    stage: {
      pendingType: 'set_payslip_adjustment',
      title: adjustmentTitle,
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const { salary_run_id, employee_id, ...fields } = input
    const result = await setPayslipAdjustment(ctx.supabase, {
      companyId: ctx.companyId,
      salaryRunId: salary_run_id,
      employeeId: employee_id,
      fields,
      dryRun,
      log: ctx.log,
    })
    if (!result.ok) return { ok: false, code: result.code, details: result.details }
    if (result.data.dryRun) {
      return {
        ok: true,
        dryRun: true,
        preview: {
          salary_run_id,
          employee_id,
          ...result.data.preview,
          note: 'The adjusted figures replace the calculated ones in the booking, the AGI and the payment file once approved.',
        },
      }
    }
    const { row, run_totals } = result.data
    return {
      ok: true,
      data: {
        salary_run_id,
        employee_id,
        salary_run_employee_id: row.id,
        tax_withheld: row.tax_withheld,
        tax_withheld_override: row.tax_withheld_override,
        avgifter_amount: row.avgifter_amount,
        avgifter_amount_override: row.avgifter_amount_override,
        avgifter_basis: row.avgifter_basis,
        avgifter_basis_override: row.avgifter_basis_override,
        override_reason: row.override_reason,
        run_totals,
      },
    }
  },
})
