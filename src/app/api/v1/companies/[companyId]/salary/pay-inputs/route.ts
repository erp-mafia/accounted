/**
 * /api/v1/companies/{companyId}/salary/pay-inputs
 *
 * The pay-input register (löneunderlag från andra system,
 * lib/salary/pay-inputs.ts): rows of employee, pay type code, date and
 * quantity or amount that a time, staffing or HR system sends. The salary run
 * whose avvikelseperiod holds a row's date makes a payslip line of it through
 * the company's pay type when it is calculated.
 *
 *   GET    list the company's rows, cursor-paginated
 *   PUT    store up to 1000 rows; sending them again converges, and with
 *          `replace` the request is the source's whole truth for a window
 *   DELETE delete one source's rows in a window
 */

import { z } from 'zod'
import { ok, paginated } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import {
  PaginationQueryShape,
  parsePaginationParams,
  parseUpdatedSince,
  takeListPage,
  UpdatedSinceQueryShape,
} from '@/lib/api/v1/pagination'
import { registerEndpoint, dataEnvelope, listEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import {
  ApiPayInputsUpsertSchema,
  PayInputSourceSchema,
  PAY_INPUTS_MAX_ROWS,
  deletePayInputs,
  listCompanyPayInputs,
  toPayInputResource,
  upsertPayInputs,
} from '@/lib/salary/pay-inputs'

const PayInputResource = z.object({
  salary_pay_input_id: z.string().uuid(),
  employee_id: z.string().uuid(),
  pay_type_id: z.string().uuid(),
  pay_type_code: z.string().nullable(),
  date: z.string(),
  quantity: z.number().nullable(),
  unit_price: z.number().nullable().describe('The price sent; null: the pay type\'s default price applies when the run is calculated.'),
  amount: z.number().nullable(),
  description: z.string().nullable(),
  dimensions: z.record(z.string(), z.string()),
  source: z.string(),
  external_ref: z.string().nullable(),
  carried_to_run_id: z.string().uuid().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
})

const PayInputPreview = z.object({
  employee_id: z.string().uuid(),
  pay_type_code: z.string(),
  date: z.string(),
  quantity: z.number().nullable(),
  unit_price: z.number().nullable(),
  amount: z.number().describe('What the payslip line will pay, priced now.'),
  description: z.string(),
  dimensions: z.record(z.string(), z.string()),
  source: z.string(),
  external_ref: z.string().nullable(),
  carried_to_run_id: z.string().uuid().nullable(),
})

const UpsertResponse = z.object({
  count: z.number().int(),
  deleted_count: z.number().int().describe('Rows replace deleted: the source\'s rows in the window the request did not send.'),
  rows: z.array(z.union([PayInputResource, PayInputPreview])),
})

const ListFilters = z.object({
  employee_id: z.string().uuid().optional().describe("Only this employee's rows. Default: every employee's."),
  source: PayInputSourceSchema.optional().describe('Only the rows one source sent.'),
  from: saneIsoDateSchema.optional().describe('YYYY-MM-DD. Only rows dated on or after this date.'),
  to: saneIsoDateSchema.optional().describe('YYYY-MM-DD. Only rows dated on or before this date.'),
})

const ListQuery = ListFilters.extend({
  ...PaginationQueryShape,
  updated_since: UpdatedSinceQueryShape.updated_since,
})

const ListRequest = ListFilters.refine((v) => !v.from || !v.to || v.from <= v.to, {
  message: 'from must be <= to',
  path: ['from'],
})

const DeleteQuery = z
  .object({
    source: PayInputSourceSchema.describe('The source whose rows go. Required: one sender never deletes another\'s.'),
    employee_id: z.string().uuid().optional().describe("Only this employee's rows. Default: every employee's."),
    from: saneIsoDateSchema.describe('YYYY-MM-DD. First day (inclusive).'),
    to: saneIsoDateSchema.describe('YYYY-MM-DD. Last day (inclusive), not before from.'),
  })
  .refine((v) => v.from <= v.to, { message: 'from must be <= to', path: ['from'] })

const LOCK_PITFALL =
  'Rows a salary run that is already calculated (review), approved, paid or booked has read are locked: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run and the employee (details.employee_id), nothing written, dry runs included. A run reads a row through its avvikelseperiod (deviation_period_start..deviation_period_end). Draft runs never lock. A new row on a date a paid, booked or declared run read (details.reason late_day_needs_later_run) is a late row: send it with carried_to_run_id = the next ordinary run that is neither paid nor declared (details.later_salary_run), a draft with the employee on it, which pays it and names its date on the payslip.'

registerEndpoint({
  operation: 'salary.pay-inputs.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/salary/pay-inputs',
  summary: "List the company's pay inputs.",
  description:
    'Returns the rows of the pay-input register (löneunderlag from other systems): employee_id, pay type, date, quantity, price or amount, dimensions, source and external_ref, in created-first order, cursor-paginated. Narrow with ?employee_id, ?source, ?from and ?to. With ?updated_since it returns only the rows added or changed at or after the timestamp, oldest change first.',
  useWhen: 'Checking what a time or HR system has sent before a salary run is calculated, or reconciling it with the sender.',
  doNotUseFor:
    'The pay itself: the payslip lines a run made from the rows are on the run after POST /salary-runs/{id}/calculate. Absence and worked hours: GET /salary/absence-days and GET /salary/worked-days.',
  pitfalls: [
    'A deleted row does not appear in ?updated_since: read a period (?from and ?to) to find what is gone.',
    'unit_price null means the pay type\'s default price applies when the run is calculated, so a changed pay type price changes an uncalculated row.',
  ],
  example: {
    response: {
      data: [
        {
          salary_pay_input_id: 'pi_7c1e…',
          employee_id: 'a8f1…',
          pay_type_id: 'pt_3b0d…',
          pay_type_code: 'OB1',
          date: '2026-11-14',
          quantity: 6.5,
          unit_price: null,
          amount: null,
          description: null,
          dimensions: { '1': '100' },
          source: 'planday',
          external_ref: null,
          carried_to_run_id: null,
          created_at: '2026-11-30T16:02:00Z',
          updated_at: '2026-11-30T16:02:00Z',
        },
      ],
      meta: { request_id: 'req_…', api_version: '2026-05-12', next_cursor: null },
    },
  },
  scope: 'payroll:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ListQuery },
  response: { success: listEnvelope(PayInputResource) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'salary.pay-inputs.list',
  async (request, ctx) => {
    const url = new URL(request.url)
    const { limit, cursor } = parsePaginationParams(url)
    const since = parseUpdatedSince(url)
    if (!since.ok) return v1ValidationError(ctx, since.error)

    const parsed = ListRequest.safeParse({
      employee_id: url.searchParams.get('employee_id') ?? undefined,
      source: url.searchParams.get('source') ?? undefined,
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
    })
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const filters = parsed.data

    const result = await listCompanyPayInputs(ctx.supabase, {
      companyId: ctx.companyId!,
      employeeId: filters.employee_id,
      source: filters.source,
      from: filters.from,
      to: filters.to,
      page: { limit, cursor, updatedSince: since.value },
    })
    if (!result.ok) return v1ErrorResponse(result.cause, ctx.log, { requestId: ctx.requestId })

    const { page, nextCursor } = takeListPage(result.data, limit, since.value)
    return paginated(
      page.map((row) => toPayInputResource(row, result.payTypeCodes)),
      { requestId: ctx.requestId, nextCursor },
    )
  },
)

registerEndpoint({
  operation: 'salary.pay-inputs.upsert',
  method: 'PUT',
  path: '/api/v1/companies/:companyId/salary/pay-inputs',
  summary: 'Send pay inputs (OB, overtime, bonus, traktamente) for any employees.',
  description:
    `Stores up to ${PAY_INPUTS_MAX_ROWS} rows of employee (employee_id or employee_number), pay_type_code, date and quantity or amount. The salary run whose avvikelseperiod holds a row's date makes a payslip line of it through the pay type when it is calculated: amount as sent, else quantity x unit_price, else x the pay type's default price. One row per employee, date, pay type, source and external_ref: sending the same rows again updates them, never adds a second copy. With replace, the request is the source's whole truth for the window: the source's other rows dated in it are deleted, for every employee.`,
  useWhen:
    'A time, staffing or HR system sends what employees are owed for a period: OB or overtime hours already sorted into pay types, mertid, a bonus, traktamente, a lunch deduction.',
  doNotUseFor:
    'Absence (sick, VAB, parental leave): PUT /employees/{id}/absence. Worked hours with shift times that premium rules price: PUT /employees/{id}/worked-days. Finished payslip lines: a run created with external_pay_lines, then POST /salary-runs/{id}/employees/{employeeId}/lines. A pay type that does not exist yet: POST /salary/pay-types first.',
  pitfalls: [
    'Every row is checked before anything is stored: 400 PAY_INPUT_ROWS_REFUSED lists each bad row by its index in rows (details.rows[]: index, field, reason, message), and nothing is written.',
    'A pay type built on a line type the run derives itself (sick pay, VAB, parental leave, OB and overtime by premium rule) or prices by its own rules (monthly_salary, vacation, semesterersättning, a förmån repayment) is refused (reason pay_type_not_allowed): send OB and overtime hours on a pay type over overtime or other, priced by its default price or unit_price.',
    'A row with a quantity needs a price: unit_price or the pay type\'s default price, else reason price_missing. A deduction type (bruttolöneavdrag, nettolöneavdrag) is stored negative whatever the sign of the quantity.',
    'Two rows of one employee, date and pay type need different external_ref, or they are refused as duplicate_row: sum them, or tell them apart.',
    'source keeps senders apart: replace and DELETE touch only the source they name. Without source the rows are "api".',
    LOCK_PITFALL,
    'Storing rows does not recalculate a draft run; it clears its calculation. Call POST /salary-runs/{id}/calculate afterwards.',
    'A run whose pay lines are given (external_pay_lines) reads no pay inputs.',
  ],
  example: {
    request: {
      source: 'planday',
      replace: { from: '2026-11-01', to: '2026-11-30' },
      rows: [
        { employee_number: '117', pay_type_code: 'OB1', date: '2026-11-14', quantity: 6.5, dimensions: { '1': '100' } },
        { employee_number: '117', pay_type_code: 'BONUS', date: '2026-11-30', amount: 2500 },
      ],
    },
    response: {
      data: { count: 2, deleted_count: 0, rows: [] },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'payroll:write',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: ApiPayInputsUpsertSchema },
  response: { success: dataEnvelope(UpsertResponse) },
})

export const PUT = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'salary.pay-inputs.upsert',
  async (request, ctx) => {
    const rawBody = await readV1JsonBody(request, ctx)
    if (!rawBody.ok) return rawBody.response
    const parsed = ApiPayInputsUpsertSchema.safeParse(rawBody.body)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)

    const result = await upsertPayInputs(ctx.supabase, {
      companyId: ctx.companyId!,
      request: parsed.data,
      dryRun: ctx.dryRun,
    })
    if (!result.ok) {
      return v1ErrorResponseFromCode(result.code, ctx.log, { requestId: ctx.requestId, details: result.details })
    }
    if (ctx.dryRun) return dryRunPreview(result.data, { requestId: ctx.requestId, log: ctx.log })
    return ok(result.data, { requestId: ctx.requestId })
  },
  { requireIdempotencyKey: false },
)

registerEndpoint({
  operation: 'salary.pay-inputs.delete',
  method: 'DELETE',
  path: '/api/v1/companies/:companyId/salary/pay-inputs',
  summary: "Delete one source's pay inputs in a date window.",
  description:
    'Deletes the rows the named ?source sent dated between ?from and ?to (inclusive), for every employee or one (?employee_id). Returns deleted_count (200, not 204).',
  useWhen: 'A sender pushed a period to the wrong company or with the wrong codes and wants a clean window before sending it again.',
  doNotUseFor: 'Correcting a row: send it again (PUT), or send the whole period with replace.',
  pitfalls: [
    'deleted_count: 0 with a 200 means nothing matched: not an error.',
    'A row a salary run that is already calculated (review), approved, paid or booked reads is not deleted: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run and the employee (details.employee_id), nothing deleted, dry runs included. Draft runs never lock.',
    'Lines a draft run made from the rows go with them; call POST /salary-runs/{id}/calculate again.',
  ],
  example: {
    response: { data: { deleted_count: 14 }, meta: { request_id: 'req_…', api_version: '2026-05-12' } },
  },
  scope: 'payroll:write',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  request: { query: DeleteQuery },
  response: { success: dataEnvelope(z.object({ deleted_count: z.number().int() })) },
})

export const DELETE = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'salary.pay-inputs.delete',
  async (request, ctx) => {
    const url = new URL(request.url)
    const parsed = DeleteQuery.safeParse({
      source: url.searchParams.get('source') ?? undefined,
      employee_id: url.searchParams.get('employee_id') ?? undefined,
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
    })
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)

    const result = await deletePayInputs(ctx.supabase, {
      companyId: ctx.companyId!,
      source: parsed.data.source,
      from: parsed.data.from,
      to: parsed.data.to,
      employeeId: parsed.data.employee_id,
      dryRun: ctx.dryRun,
    })
    if (!result.ok) {
      return v1ErrorResponseFromCode(result.code, ctx.log, { requestId: ctx.requestId, details: result.details })
    }
    if (ctx.dryRun) return dryRunPreview(result.data, { requestId: ctx.requestId, log: ctx.log })
    return ok(result.data, { requestId: ctx.requestId })
  },
)
