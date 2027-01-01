/**
 * OB and övertid rules (shift_premium_rules, lib/salary/shift-premium-rules.ts)
 * and the deletion of a draft salary run, over MCP.
 *
 *   salary.premium-rules.list     the company's rules
 *   salary.premium-rules.create   a new rule (staged)
 *   salary.premium-rules.update   change a rule (staged)
 *   salary.premium-rules.delete   remove a rule, or switch it off (staged)
 *   salary-runs.delete            delete a draft run (staged)
 *
 * MCP only. The v1 doors are the hand-written routes under
 * /api/v1/companies/{companyId}/salary/premium-rules and DELETE
 * /salary-runs/{id}; binding these operations to them would change their
 * public contract (the v1 DELETEs answer 204 and the PATCH takes the bare
 * patch). Both doors run the same services, dry runs included, and share
 * operation ids and scopes. The staged writes carry medium risk: a rule
 * changes what every salary run pays from now on, and a deleted draft takes
 * its hand-entered lines with it.
 */
import { z } from 'zod'
import { dbError } from '@/lib/errors/db-error'
import { CreateShiftPremiumRuleSchema, UpdateShiftPremiumRuleSchema } from '@/lib/api/schemas'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { deleteDraftSalaryRun } from '@/lib/salary/delete-run'
import { EXAMPLE_RULE, PremiumRule, toV1Rule } from '@/lib/salary/premium-rule-resource'
import {
  createShiftPremiumRule,
  deleteShiftPremiumRule,
  getShiftPremiumRule,
  listShiftPremiumRules,
  mergeShiftPremiumRuleUpdate,
  updateShiftPremiumRule,
  verifyNamedEmployees,
} from '@/lib/salary/shift-premium-rules'
import { defineOperation, type OperationOutcome } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

type OperationFailure = Extract<OperationOutcome<unknown>, { ok: false }>

/** A service refusal as an operation outcome, code and details unchanged; a database failure goes to the log. */
function failed(result: { code: string; details?: Record<string, unknown> }): OperationFailure {
  if (result.code === 'INTERNAL_ERROR') return { ok: false, code: 'INTERNAL_ERROR', error: dbError(result.details) }
  return { ok: false, code: result.code, ...(result.details ? { details: result.details } : {}) }
}

const RECALCULATE_PITFALL =
  'A change to the rules clears the calculation of every salary run not yet approved: call gnubok_calculate_salary_run on the draft afterwards. Approved, paid and booked runs keep what they paid.'

const RULE_ERRORS = [
  'SHIFT_PREMIUM_RULE_EMPLOYEE_NOT_FOUND',
  'SHIFT_PREMIUM_RULE_HOURLY_EMPLOYEE',
  'SHIFT_PREMIUM_RULE_FORM_INVALID',
  'SHIFT_PREMIUM_RULE_SCOPE_INVALID',
  'SHIFT_PREMIUM_RULE_VALIDITY_INVALID',
  'VALIDATION_ERROR',
] as const

export const salaryPremiumRulesList = defineOperation({
  id: 'salary.premium-rules.list',
  kind: 'read',
  scope: 'payroll:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: "List the company's OB and övertid rules.",
    description:
      'Returns the rules the salary calculation prices worked hours with: the weekdays and clock window (an end at or before the start wraps past midnight), the amount (percent of the hourly wage, månadslön divided by a divisor, or kronor per hour), the payslip line type, who it applies to, its validity and priority. Switched-off rules only with include_inactive.',
    useWhen: 'Before setting up or changing OB or övertid, or to explain an OB line on a payslip.',
    doNotUseFor: 'One-off OB or övertid typed on a payslip: those are payslip lines (gnubok_get_salary_run). Pay types other systems send: gnubok_list_salary_pay_types.',
    pitfalls: ['The rules price worked hours by their times, shift by shift (gnubok_set_worked_days), and never for more than the hours of the day. Hours without times count as a day shift 08:00-17:00.'],
    example: { request: {}, response: { data: { premium_rules: [EXAMPLE_RULE] }, meta: META } },
  },
  input: z.object({
    include_inactive: z.boolean().optional().describe('true also returns switched-off rules. Default: active only.'),
  }),
  output: z.object({ premium_rules: z.array(PremiumRule) }),
  errorCodes: ['VALIDATION_ERROR'],
  mcp: {
    name: 'gnubok_list_premium_rules',
    title: 'List OB and Overtime Rules',
    description: "The company's OB and övertid rules: window, weekdays, amount form, line type, who it applies to, validity.",
    keywords: ['ob-tillägg', 'ob regler', 'övertid', 'obekväm arbetstid', 'kvällstillägg', 'helgtillägg', 'tilläggsregler'],
  },
  run: async (ctx, { include_inactive }) => {
    const result = await listShiftPremiumRules(ctx.supabase, { companyId: ctx.companyId, includeInactive: include_inactive === true })
    if (!result.ok) return failed(result)
    return { ok: true, data: { premium_rules: result.data.map(toV1Rule) } }
  },
})

export const salaryPremiumRulesCreate = defineOperation({
  id: 'salary.premium-rules.create',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Create an OB or övertid rule.',
    description:
      'Stages a rule the salary calculation prices worked hours with from valid_from: on the given ISO weekdays (1 Monday to 7 Sunday) between start_time and end_time, an amount in one form (amount_form percent_of_hourly with premium_percent, monthly_divisor with monthly_divisor, sek_per_hour with sek_per_hour), booked as item_type. For everyone (applies_to_all_employees) or named employees. The dry run (the staging preview) checks the named employees.',
    useWhen: 'The user describes an OB or övertid rule from their agreement ("OB kväll 18-22 vardagar, månadslönen delat med 600").',
    doNotUseFor: 'One evening of OB for one person: a pay input (gnubok_set_pay_inputs) or a payslip line. Changing an existing rule: gnubok_update_premium_rule.',
    pitfalls: [
      'monthly_divisor divides the månadslön, so it never names an employee paid by the hour (SHIFT_PREMIUM_RULE_HOURLY_EMPLOYEE).',
      'Exactly one amount field, the one of amount_form (SHIFT_PREMIUM_RULE_FORM_INVALID).',
      'Two rules over the same hours both pay unless priority settles it: check gnubok_list_premium_rules first.',
      RECALCULATE_PITFALL,
    ],
    example: {
      request: { name: 'OB kväll', day_of_week: [1, 2, 3, 4, 5], start_time: '18:00', end_time: '22:00', amount_form: 'monthly_divisor', monthly_divisor: 600, valid_from: '2026-01-01', item_type: 'ob_weekday_evening' },
      response: { data: EXAMPLE_RULE, meta: META },
    },
  },
  input: CreateShiftPremiumRuleSchema,
  output: PremiumRule,
  errorCodes: [...RULE_ERRORS],
  mcp: {
    name: 'gnubok_create_premium_rule',
    title: 'Create OB or Overtime Rule',
    description: 'Stage an OB or övertid rule: weekdays, clock window, amount (percent of hourly, månadslön / divisor, or kr per hour), line type, who it applies to, valid from.',
    keywords: ['ob-tillägg', 'ny ob regel', 'övertidsregel', 'obekväm arbetstid', 'kvällstillägg', 'helgtillägg', 'kollektivavtal ob'],
    stage: {
      pendingType: 'create_premium_rule',
      title: (input) => stagedTitle('create_premium_rule')`Ny tilläggsregel: ${String(input.name)}`,
    },
  },
  run: async (ctx, input, { dryRun }) => {
    if (dryRun) {
      const employeesOk = await verifyNamedEmployees(ctx.supabase, {
        companyId: ctx.companyId,
        amountForm: input.amount_form,
        employeeIds: input.applies_to_employee_ids,
      })
      if (!employeesOk.ok) return failed(employeesOk)
      return { ok: true, dryRun: true, preview: { ...input, note: RECALCULATE_PITFALL } }
    }
    const result = await createShiftPremiumRule(ctx.supabase, { companyId: ctx.companyId, userId: ctx.userId, input })
    if (!result.ok) return failed(result)
    return { ok: true, data: toV1Rule(result.data) }
  },
})

export const salaryPremiumRulesUpdate = defineOperation({
  id: 'salary.premium-rules.update',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Change an OB or övertid rule.',
    description:
      'Stages a change of the fields in changes; the rest keep their value. The amount fields and the scope are checked on the rule as it will be. Sending amount_form switches the form and clears the other forms\' fields. valid_to ends the rule on a date, is_active false switches it off. The dry run (the staging preview) answers the rule as it would be.',
    useWhen: 'The agreement changed (a new divisor, other hours) or the rule should stop on a date.',
    doNotUseFor: 'A rule nothing has paid under yet that should go: gnubok_delete_premium_rule.',
    pitfalls: [
      'A changed rule prices runs not yet approved the new way, back to their own dates. To change from a date, end the old rule (valid_to) and create a new one from the next day.',
      RECALCULATE_PITFALL,
    ],
    example: {
      request: { premium_rule_id: 'c3f2…', changes: { monthly_divisor: 480 } },
      response: { data: EXAMPLE_RULE, meta: META },
    },
  },
  input: z.object({
    premium_rule_id: z.string().uuid(),
    changes: UpdateShiftPremiumRuleSchema.describe('Only the fields to change.'),
  }),
  output: PremiumRule,
  errorCodes: ['SHIFT_PREMIUM_RULE_NOT_FOUND', ...RULE_ERRORS],
  mcp: {
    name: 'gnubok_update_premium_rule',
    title: 'Update OB or Overtime Rule',
    description: 'Stage changing an OB or övertid rule (gnubok_list_premium_rules): only the fields in changes; valid_to ends it, is_active false switches it off.',
    keywords: ['ändra ob regel', 'ob-tillägg', 'övertidsregel', 'avsluta ob regel', 'kollektivavtal ob'],
    stage: {
      pendingType: 'update_premium_rule',
      title: () => stagedTitle('update_premium_rule')`Ändra tilläggsregel`,
    },
  },
  run: async (ctx, { premium_rule_id, changes }, { dryRun }) => {
    if (dryRun) {
      const existing = await getShiftPremiumRule(ctx.supabase, { companyId: ctx.companyId, ruleId: premium_rule_id })
      if (!existing.ok) return failed(existing)
      const merged = await mergeShiftPremiumRuleUpdate(ctx.supabase, { companyId: ctx.companyId, existing: existing.data, input: changes })
      if (!merged.ok) return failed(merged)
      return { ok: true, dryRun: true, preview: { before: toV1Rule(existing.data), after: toV1Rule(merged.data.rule) } }
    }
    const result = await updateShiftPremiumRule(ctx.supabase, { companyId: ctx.companyId, ruleId: premium_rule_id, input: changes })
    if (!result.ok) return failed(result)
    return { ok: true, data: toV1Rule(result.data) }
  },
})

export const salaryPremiumRulesDelete = defineOperation({
  id: 'salary.premium-rules.delete',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Remove an OB or övertid rule, or switch it off when a payslip used it.',
    description:
      'Stages removing a rule. A rule no payslip line derives from is deleted; one a payslip line derives from (draft or booked) is kept and switched off, so the line keeps the rule it was paid under (deactivated true). The dry run (the staging preview) answers the rule.',
    useWhen: 'A rule was set up by mistake, or the agreement no longer has it.',
    doNotUseFor: 'Stopping a rule from a date while keeping its history: gnubok_update_premium_rule with valid_to.',
    pitfalls: [RECALCULATE_PITFALL],
    example: {
      request: { premium_rule_id: 'c3f2…' },
      response: { data: { premium_rule_id: 'c3f2…', deleted: false, deactivated: true }, meta: META },
    },
  },
  input: z.object({ premium_rule_id: z.string().uuid() }),
  output: z.object({ premium_rule_id: z.string().uuid(), deleted: z.boolean(), deactivated: z.boolean() }),
  errorCodes: ['SHIFT_PREMIUM_RULE_NOT_FOUND'],
  mcp: {
    name: 'gnubok_delete_premium_rule',
    title: 'Delete OB or Overtime Rule',
    description: 'Stage removing an OB or övertid rule; one a payslip already used is switched off instead.',
    keywords: ['ta bort ob regel', 'radera övertidsregel', 'ob-tillägg', 'stäng av ob regel'],
    stage: {
      pendingType: 'delete_premium_rule',
      title: () => stagedTitle('delete_premium_rule')`Ta bort tilläggsregel`,
    },
  },
  run: async (ctx, { premium_rule_id }, { dryRun }) => {
    if (dryRun) {
      const existing = await getShiftPremiumRule(ctx.supabase, { companyId: ctx.companyId, ruleId: premium_rule_id })
      if (!existing.ok) return failed(existing)
      return {
        ok: true,
        dryRun: true,
        preview: { ...toV1Rule(existing.data), note: 'A rule a payslip line derives from is kept and switched off instead of deleted.' },
      }
    }
    const result = await deleteShiftPremiumRule(ctx.supabase, { companyId: ctx.companyId, ruleId: premium_rule_id })
    if (!result.ok) return failed(result)
    return { ok: true, data: { premium_rule_id: result.data.id, deleted: result.data.deleted, deactivated: result.data.deactivated } }
  },
})

export const salaryRunsDelete = defineOperation({
  id: 'salary-runs.delete',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Delete a draft salary run.',
    description:
      'Stages deleting a salary run in draft, with its employees and payslip lines. Only a draft: it has booked nothing. The dry run (the staging preview) checks the run is still a draft.',
    useWhen: 'A run was created for the wrong month or by mistake, or the user wants to start the month over.',
    doNotUseFor:
      'A calculated run that needs changes: gnubok_revert_salary_run sends it back to draft. An approved run: gnubok_unapprove_salary_run. A paid or booked run: gnubok_correct_salary_run (rättelsekörning).',
    pitfalls: [
      'Anything past draft is refused (SALARY_RUN_DELETE_NOT_DRAFT with details.current_status).',
      'A draft can still be held, and the approval is then refused: SALARY_RUN_DELETE_BLOCKED_BY_PAYMENT_FILE, _BY_BANK_PAYMENT (one that was put up for signing or sent to the bank) or _BY_AGI (made from the run and kept: edit the run instead), or _BY_LATE_DAYS (remove those days first).',
      'Bank payments for the run that were cancelled before they were put up for signing are deleted with it.',
      'Lines typed on its payslips go with it. Absence, worked days and pay inputs stay in their registers and the next run of the period reads them.',
    ],
    example: {
      request: { salary_run_id: '7e2a…' },
      response: { data: { salary_run_id: '7e2a…', deleted: true }, meta: META },
    },
  },
  input: z.object({ salary_run_id: z.string().uuid() }),
  output: z.object({ salary_run_id: z.string().uuid(), deleted: z.literal(true) }),
  errorCodes: [
    'SALARY_RUN_NOT_FOUND',
    'SALARY_RUN_DELETE_NOT_DRAFT',
    'SALARY_RUN_DELETE_HAS_JOURNAL_ENTRY',
    'SALARY_RUN_DELETE_BLOCKED_BY_PAYMENT_FILE',
    'SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT',
    'SALARY_RUN_DELETE_BLOCKED_BY_AGI',
    'SALARY_RUN_DELETE_BLOCKED_BY_LATE_DAYS',
  ],
  mcp: {
    name: 'gnubok_delete_salary_run',
    title: 'Delete Draft Salary Run',
    description: 'Stage deleting a salary run still in draft, with its payslip lines. Absence, worked days and pay inputs stay.',
    keywords: ['ta bort lönekörning', 'radera lönekörning', 'börja om lönekörning', 'fel månad lönekörning'],
    stage: {
      pendingType: 'delete_salary_run',
      title: () => stagedTitle('delete_salary_run')`Ta bort lönekörning (utkast)`,
    },
  },
  run: async (ctx, { salary_run_id }, { dryRun }) => {
    const result = await deleteDraftSalaryRun(ctx.supabase, { companyId: ctx.companyId, salaryRunId: salary_run_id, dryRun })
    if (!result.ok) {
      if (result.code === 'DB_ERROR') return { ok: false, code: 'INTERNAL_ERROR', error: dbError(result.error) }
      return { ok: false, code: result.code, ...('details' in result ? { details: result.details } : {}) }
    }
    if (dryRun) return { ok: true, dryRun: true, preview: { salary_run_id, deleted: true } }
    return { ok: true, data: { salary_run_id, deleted: true as const } }
  },
})
