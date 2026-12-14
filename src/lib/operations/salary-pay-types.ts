/**
 * The company's own pay types (löneartsregister): list, create and update.
 * Rules live in lib/salary/pay-types.ts, shared with the dashboard routes
 * (/api/salary/pay-types) and the payslip line commands, which take a pay
 * type by pay_type_id or pay_type_code.
 */
import { z } from 'zod'
import {
  CreateSalaryPayTypeSchema,
  SalaryPayTypeItemTypeSchema,
  UpdateSalaryPayTypeSchema,
} from '@/lib/api/schemas'
import {
  createSalaryPayType,
  listSalaryPayTypes,
  updateSalaryPayType,
  type SalaryPayTypePreview,
  type SalaryPayTypeRow,
} from '@/lib/salary/pay-types'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { defineOperation } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const PayTypeFields = z.object({
  code: z.string().describe('The code another system sends, unique in the company whatever its case.'),
  name: z.string().describe('The name printed on the payslip.'),
  item_type: SalaryPayTypeItemTypeSchema.describe(
    'The payslip line type it is built on: tax, avgifter, AGI field and vacation basis follow it.',
  ),
  account_number: z
    .string()
    .nullable()
    .describe('BAS account a line of the pay type books on, as a string; null = the line type\'s default.'),
  default_unit_price: z.number().nullable().describe('SEK per unit filled in on a line that gives none.'),
  is_active: z.boolean(),
  employee_reportable: z
    .boolean()
    .describe('Employees may report quantities of it through their own login, for the employer to approve.'),
})

const PayType = PayTypeFields.extend({
  pay_type_id: z.string().uuid(),
  created_at: z.string(),
  updated_at: z.string(),
})

function toPayTypeFields(row: SalaryPayTypeRow | SalaryPayTypePreview): z.infer<typeof PayTypeFields> {
  return {
    code: row.code,
    name: row.name,
    item_type: row.item_type as z.infer<typeof SalaryPayTypeItemTypeSchema>,
    account_number: row.account_number,
    default_unit_price: row.default_unit_price,
    is_active: row.is_active,
    employee_reportable: row.employee_reportable,
  }
}

function toPayType(row: SalaryPayTypeRow): z.infer<typeof PayType> {
  return { pay_type_id: row.id, ...toPayTypeFields(row), created_at: row.created_at, updated_at: row.updated_at }
}

const PAY_TYPE_EXAMPLE = {
  pay_type_id: '7d2e…',
  code: 'OB1',
  name: 'OB kväll',
  item_type: 'ob_weekday_evening',
  account_number: null,
  default_unit_price: 38.5,
  is_active: true,
  employee_reportable: false,
  created_at: '2026-12-09T08:00:00Z',
  updated_at: '2026-12-09T08:00:00Z',
}

const PAY_TYPE_ID = z.string().uuid().describe('The pay type (gnubok_list_salary_pay_types).')

const LINE_TYPE_PITFALL =
  'What a line does to the pay (tax, avgifter, the AGI field, semestergrundande) follows item_type, never the pay type: a pay type has no flags of its own.'
const CALCULATED_TYPE_PITFALL =
  'A pay type built on a type the calculation derives (sick_*, vab, parental_leave, overtime_50, overtime_100, ob_*) is refused on an ordinary run\'s lines (SALARY_LINE_CALCULATED), as that type is.'
const REPORTABLE_PITFALL =
  'employee_reportable true needs item_type other and a default_unit_price above 0 (VALIDATION_ERROR otherwise): an employee reports a quantity, priced at the pay type\'s price.'
const SNAPSHOT_PITFALL =
  'A payslip line copies the pay type\'s type, name, account and price when it is added: a later change reaches only lines added afterwards, never a booked run.'

export const salaryPayTypesList = defineOperation({
  id: 'salary.pay-types.list',
  kind: 'read',
  scope: 'payroll:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the company pay types (löneartsregister).',
    description:
      'Returns the company\'s own pay types by code: each a code and a name over one payslip line type, with an optional account and default unit price. A payslip line names one by pay_type_code or pay_type_id. Active pay types only unless include_inactive is true.',
    useWhen:
      'You map another system\'s pay codes (a time or HR system) to Accounted, or you need the code to send on a payslip line.',
    doNotUseFor:
      'The lines of a salary run (gnubok_get_salary_run). OB and övertid rules that price worked hours (the premium rules).',
    pitfalls: [LINE_TYPE_PITFALL, 'Codes are compared without regard to case: "ob1" and "OB1" are the same pay type.'],
    example: { response: { data: { pay_types: [PAY_TYPE_EXAMPLE] }, meta: META } },
  },
  input: z.object({
    // A boolean over MCP, the strings 'true'/'false' in a v1 query string.
    include_inactive: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .optional()
      .describe('true also lists switched-off pay types. Default: active only.'),
  }),
  output: z.object({ pay_types: z.array(PayType) }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/salary/pay-types' },
  mcp: {
    name: 'gnubok_list_salary_pay_types',
    title: 'List Pay Types',
    description:
      'The company pay types (lönearter): code, name, the payslip line type each is built on, account and default price. Use the code as pay_type_code on a payslip line.',
    keywords: ['löneart', 'lönearter', 'löneartsregister', 'lönekod', 'lönekoder', 'pay code'],
  },
  run: async (ctx, { include_inactive }) => {
    const outcome = await listSalaryPayTypes(ctx, {
      includeInactive: include_inactive === true || include_inactive === 'true',
    })
    if (!outcome.ok) return outcome
    if (outcome.dryRun) return outcome
    return { ok: true, data: { pay_types: outcome.data.pay_types.map(toPayType) } }
  },
})

export const salaryPayTypesCreate = defineOperation({
  id: 'salary.pay-types.create',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Create a company pay type (löneart).',
    description:
      'Adds a pay type: a code (what another system sends), a name for the payslip, the payslip line type it is built on, and optionally an account (active in the chart, never 2710-2739) and a default unit price. The code never changes and is unique in the company whatever its case. Dry-runnable: the preview is the row as it would be stored.',
    useWhen:
      'A time or HR system sends its own pay codes, or the company wants named lines (OB kväll, Jourtillägg) with their own account on the payslip.',
    doNotUseFor:
      'A one-off line on one payslip (gnubok_add_payslip_line). OB and övertid rules that price worked hours (the premium rules).',
    pitfalls: [
      LINE_TYPE_PITFALL,
      CALCULATED_TYPE_PITFALL,
      SNAPSHOT_PITFALL,
      'A code that exists already, in any case, answers 409 PAY_TYPE_CODE_TAKEN with details.pay_type_id.',
      'An account that is not active in the chart, or one in 2710-2739, answers VALIDATION_ERROR on account_number.',
      REPORTABLE_PITFALL,
    ],
    example: {
      request: { code: 'OB1', name: 'OB kväll', item_type: 'ob_weekday_evening', default_unit_price: 38.5 },
      response: { data: { pay_type: PAY_TYPE_EXAMPLE }, meta: META },
    },
  },
  input: CreateSalaryPayTypeSchema,
  output: z.object({ pay_type: PayType }),
  errorCodes: ['PAY_TYPE_CODE_TAKEN', 'VALIDATION_ERROR'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/salary/pay-types' },
  mcp: {
    name: 'gnubok_create_salary_pay_type',
    title: 'Create Pay Type',
    description:
      'Stage a company pay type (löneart): a code another system sends, a payslip name, the payslip line type it is built on, and optionally an account and a default price. The code never changes.',
    keywords: ['ny löneart', 'skapa löneart', 'löneartsregister', 'lönekod', 'lönetillägg'],
    stage: {
      pendingType: 'create_salary_pay_type',
      title: (input) =>
        stagedTitle('create_salary_pay_type')`Ny löneart: ${String(input.code)} ${String(input.name)}`,
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const outcome = await createSalaryPayType(ctx, input, { dryRun })
    if (!outcome.ok) return outcome
    // The would-be row has no id yet: the preview is its fields.
    if (outcome.dryRun) {
      return { ok: true, dryRun: true, preview: { pay_type: toPayTypeFields(outcome.preview.pay_type as SalaryPayTypePreview) } }
    }
    return { ok: true, created: true, data: { pay_type: toPayType(outcome.data.pay_type) } }
  },
})

const UPDATE_FIELDS = Object.keys(UpdateSalaryPayTypeSchema.shape)

export const salaryPayTypesUpdate = defineOperation({
  id: 'salary.pay-types.update',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Update a company pay type.',
    description:
      'Changes a pay type\'s name, account, default unit price or active switch (is_active false switches it off; it is never deleted), or its line type while no payslip line uses it. The code never changes. Dry-runnable: the preview is the merged row.',
    useWhen: 'The payslip name or account of a pay type changes, or a pay type is no longer used (switch it off).',
    doNotUseFor: 'A new code: create a new pay type and switch the old one off.',
    pitfalls: [
      SNAPSHOT_PITFALL,
      'Changing item_type once a payslip line uses the pay type answers 409 PAY_TYPE_IN_USE.',
      'A switched-off pay type cannot be named on a new line (PAY_TYPE_INACTIVE); lines that already name it keep it.',
      REPORTABLE_PITFALL,
    ],
    example: {
      request: { pay_type_id: '7d2e…', name: 'OB kväll (Handels)' },
      response: { data: { pay_type: { ...PAY_TYPE_EXAMPLE, name: 'OB kväll (Handels)' } }, meta: META },
    },
  },
  input: UpdateSalaryPayTypeSchema.extend({ pay_type_id: PAY_TYPE_ID }).refine(
    (input) => UPDATE_FIELDS.some((field) => (input as Record<string, unknown>)[field] !== undefined),
    { message: 'At least one updatable field is required.' },
  ),
  output: z.object({ pay_type: PayType }),
  errorCodes: ['PAY_TYPE_NOT_FOUND', 'PAY_TYPE_IN_USE', 'VALIDATION_ERROR'],
  http: {
    method: 'PATCH',
    path: '/api/v1/companies/:companyId/salary/pay-types/:id',
    pathParams: { id: 'pay_type_id' },
  },
  mcp: {
    name: 'gnubok_update_salary_pay_type',
    title: 'Update Pay Type',
    description:
      'Stage a change to a company pay type: name, account, default price, is_active (false switches it off), or its line type while no payslip line uses it. The code never changes.',
    keywords: ['ändra löneart', 'stäng av löneart', 'löneartsregister', 'lönekod'],
    stage: {
      pendingType: 'update_salary_pay_type',
      title: (_input, preview) => {
        const payType = (preview?.pay_type ?? {}) as { code?: unknown; name?: unknown }
        return stagedTitle('update_salary_pay_type')`Ändra löneart: ${String(payType.code ?? '')} ${String(payType.name ?? '')}`
      },
    },
  },
  run: async (ctx, { pay_type_id, ...patch }, { dryRun }) => {
    const outcome = await updateSalaryPayType(ctx, pay_type_id, patch, { dryRun })
    if (!outcome.ok) return outcome
    if (outcome.dryRun) {
      return { ok: true, dryRun: true, preview: { pay_type: toPayType(outcome.preview.pay_type as SalaryPayTypeRow) } }
    }
    return { ok: true, data: { pay_type: toPayType(outcome.data.pay_type) } }
  },
})
