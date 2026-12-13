/**
 * The pay-input register over MCP (löneunderlag från andra system,
 * lib/salary/pay-inputs.ts): rows of employee, pay type code, date and
 * quantity or amount that a time, staffing or HR system sends, or that an
 * agent proposes ("Anna worked 6.5 hours OB on Saturday").
 *
 *   salary.pay-inputs.list     the company's rows, cursor-paginated
 *   salary.pay-inputs.upsert   store up to 1000 rows (staged)
 *   salary.pay-inputs.delete   one source's rows in a window (staged)
 *
 * MCP only. The v1 doors are the hand-written route
 * /api/v1/companies/{companyId}/salary/pay-inputs, which reads its list
 * filters and its delete window from the query string; binding these
 * operations to it would change its public contract (salary-employee-setup.ts
 * made the same choice for worked days). Both doors run the same service,
 * dry runs included, validate with the same request schema, and share
 * operation ids and scopes. The staged writes carry the payroll tools' medium
 * risk, not the v1 doors' low (risk-tiers.ts).
 *
 * Nothing here prices a row: the service and the calculation share
 * pricePayInput.
 */
import { z } from 'zod'
import { MAX_LIMIT, takeListPage } from '@/lib/api/v1/pagination'
import { dbError } from '@/lib/errors/db-error'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import {
  ApiPayInputsUpsertSchema,
  PAY_INPUTS_MAX_ROWS,
  PayInputPreviewSchema,
  PayInputResourceSchema,
  PayInputSourceSchema,
  deletePayInputs,
  listCompanyPayInputs,
  toPayInputResource,
  upsertPayInputs,
  type PayInputPreview,
} from '@/lib/salary/pay-inputs'
import { registerRefusalMessageSv } from '@/lib/salary/register-locks'
import { defineOperation, type OperationOutcome } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }
const DEFAULT_LIST_LIMIT = 50

type OperationFailure = Extract<OperationOutcome<unknown>, { ok: false }>

/**
 * A service failure as an operation outcome, code and details unchanged: the
 * agent reads details (PAY_INPUT_ROWS_REFUSED's rows[]) on the error. A
 * register lock gets the sentence that names the run holding the dates. A
 * database failure carries the database's own text in details: it goes to
 * the log as the error, never to the caller.
 */
function failed(result: { code: string; details?: Record<string, unknown> }): OperationFailure {
  if (result.code === 'INTERNAL_ERROR') return { ok: false, code: 'INTERNAL_ERROR', error: dbError(result.details) }
  const messageSv = registerRefusalMessageSv(result.code, result.details, 'api')
  return {
    ok: false,
    code: result.code,
    ...(result.details ? { details: result.details } : {}),
    ...(messageSv ? { messageSv } : {}),
  }
}

/** One date, or a span of dates, as a staged title names it. */
function dateSpan(from: string, to: string) {
  return from === to ? from : stagedTitle('date_span')`${from} till ${to}`
}

/** One stored row, the example both doors' docs show (the v1 route's list too). */
export const PAY_INPUT_EXAMPLE = {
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
}

const LOCK_PITFALL =
  'Rows a salary run that is calculated (review), approved, paid or booked has read are locked: SALARY_REGISTER_DATES_LOCKED_BY_RUN names the run and the employee (details.employee_id), nothing is written, dry runs included. A run reads a row through its avvikelseperiod (deviation_period_start..deviation_period_end). Draft runs never lock. A new row on a date a paid, booked or declared run read (details.reason late_day_needs_later_run) is a late row: send it with carried_to_run_id = the next ordinary run that is neither paid nor declared (details.later_salary_run), a draft with the employee on it.'

export const salaryPayInputsList = defineOperation({
  id: 'salary.pay-inputs.list',
  kind: 'read',
  scope: 'payroll:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: "List the company's pay inputs (löneunderlag from other systems).",
    description:
      'Returns the rows of the pay-input register: employee, pay type, date, quantity, price or amount, dimensions, source and external_ref, created first, cursor-paginated. Narrow with employee_id, source, from and to.',
    useWhen:
      'Checking what a time or HR system (or an earlier proposal) has sent before a salary run is calculated, or reconciling it with the sender.',
    doNotUseFor:
      'The pay itself: the payslip lines a run made from the rows are on the run after gnubok_calculate_salary_run (gnubok_get_salary_run). Absence: gnubok_list_absence. Worked hours: gnubok_list_worked_days.',
    pitfalls: [
      'unit_price null means the pay type\'s default price applies when the run is calculated, so a changed pay type price changes an uncalculated row.',
      'Paginated: pass next_cursor back as cursor until it is null.',
    ],
    example: {
      request: { source: 'planday', from: '2026-11-01', to: '2026-11-30' },
      response: { data: { pay_inputs: [PAY_INPUT_EXAMPLE], next_cursor: null }, meta: META },
    },
  },
  input: z
    .object({
      employee_id: z.string().uuid().optional().describe("Only this employee's rows. Default: every employee's."),
      source: PayInputSourceSchema.optional().describe('Only the rows one source sent.'),
      from: saneIsoDateSchema.optional().describe('YYYY-MM-DD. Only rows dated on or after this date.'),
      to: saneIsoDateSchema.optional().describe('YYYY-MM-DD. Only rows dated on or before this date.'),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(MAX_LIMIT)
        .default(DEFAULT_LIST_LIMIT)
        .describe(`Page size, 1-${MAX_LIMIT} (default ${DEFAULT_LIST_LIMIT}).`),
      cursor: z.string().optional().describe('next_cursor from the previous page. Omit for the first page.'),
    })
    .refine((v) => !v.from || !v.to || v.from <= v.to, { message: 'from must be <= to', path: ['from'] }),
  output: z.object({
    pay_inputs: z.array(PayInputResourceSchema),
    next_cursor: z.string().nullable(),
  }),
  errorCodes: ['VALIDATION_ERROR'],
  mcp: {
    name: 'gnubok_list_pay_inputs',
    title: 'List Pay Inputs',
    description:
      'Pay inputs (löneunderlag) other systems or proposals sent: employee, pay type code, date, quantity or amount, source. A salary run makes payslip lines of the rows in its avvikelseperiod when calculated.',
    keywords: ['löneunderlag', 'lönerader', 'tidrapport', 'ob', 'övertid', 'tillägg', 'planday', 'paxml', 'import lön'],
  },
  run: async (ctx, { employee_id, source, from, to, limit, cursor }) => {
    const result = await listCompanyPayInputs(ctx.supabase, {
      companyId: ctx.companyId,
      employeeId: employee_id,
      source,
      from,
      to,
      page: { limit, cursor: cursor ?? null, updatedSince: null },
    })
    if (!result.ok) return { ok: false, code: 'INTERNAL_ERROR', error: dbError(result.cause) }
    const { page, nextCursor } = takeListPage(result.data, limit, null)
    return {
      ok: true,
      data: {
        pay_inputs: page.map((row) => toPayInputResource(row, result.payTypeCodes)),
        next_cursor: nextCursor ?? null,
      },
    }
  },
})

export const salaryPayInputsUpsert = defineOperation({
  id: 'salary.pay-inputs.upsert',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Send pay inputs (OB, overtime, bonus, traktamente) for any employees.',
    description: `Stores up to ${PAY_INPUTS_MAX_ROWS} rows of employee (employee_id or employee_number), pay_type_code, date and quantity or amount. The salary run whose avvikelseperiod holds a row's date makes a payslip line of it through the pay type when it is calculated: amount as sent, else quantity x unit_price, else x the pay type's default price. One row per employee, date, pay type, source and external_ref: sending the same rows again updates them. With replace, the rows are the source's whole truth for the window: the source's other rows dated in it are deleted, for every employee. The dry run (the staging preview) prices every row as the run will and counts what replace deletes.`,
    useWhen:
      'The person says what an employee is owed beyond the monthly salary (hours of OB or overtime, a bonus, traktamente, a lunch deduction), or a time or HR system\'s export for a period is brought in.',
    doNotUseFor:
      'Absence (sick, VAB, parental leave): gnubok_register_absence. The worked hours of an employee paid by the hour, and worked hours with shift times that premium rules price: gnubok_set_worked_days. A line on one payslip of a run already calculated: gnubok_add_payslip_line. A pay type that does not exist yet: gnubok_create_salary_pay_type first (gnubok_list_salary_pay_types lists the codes).',
    pitfalls: [
      'Every row is checked before anything is stored: PAY_INPUT_ROWS_REFUSED lists each bad row by its index in rows (details.rows[]: index, field, reason, message), and nothing is written.',
      'A pay type built on a line type the run derives itself (sick pay, VAB, parental leave, OB and overtime by premium rule) or prices by its own rules (monthly_salary, vacation, semesterersättning, a förmån repayment) is refused (reason pay_type_not_allowed): send OB and overtime hours on a pay type over overtime or other.',
      "A pay type built on hourly_salary (Timlön) is mertid on a monthly-paid employee's payslip, paid on top of the salary. For an employee paid by the hour it is refused (reason pay_type_not_allowed): the run prices their timlön from the worked hours (gnubok_set_worked_days); pay at another hourly price goes on a pay type over other.",
      "A row with a quantity needs a price: unit_price or the pay type's default price, else reason price_missing. A deduction type is stored negative whatever the sign of the quantity.",
      'Two rows of one employee, date and pay type need different external_ref, or they are refused as duplicate_row.',
      'source keeps senders apart: replace and gnubok_delete_pay_inputs touch only the source they name. Without source the rows are "api".',
      LOCK_PITFALL,
      'Storing rows does not recalculate a draft run; it clears its calculation. Call gnubok_calculate_salary_run afterwards.',
      'A run whose pay lines are given (external_pay_lines) reads no pay inputs.',
    ],
    example: {
      request: {
        source: 'planday',
        rows: [
          { employee_number: '117', pay_type_code: 'OB1', date: '2026-11-14', quantity: 6.5, dimensions: { '1': '100' } },
          { employee_number: '117', pay_type_code: 'BONUS', date: '2026-11-30', amount: 2500 },
        ],
      },
      response: { data: { count: 2, deleted_count: 0, pay_inputs: [PAY_INPUT_EXAMPLE] }, meta: META },
    },
  },
  input: ApiPayInputsUpsertSchema,
  output: z.object({
    count: z.number().int(),
    deleted_count: z
      .number()
      .int()
      .describe("Rows replace deleted: the source's rows in the window the call did not send."),
    pay_inputs: z.array(PayInputResourceSchema),
  }),
  errorCodes: [
    'PAY_INPUT_ROWS_REFUSED',
    'PAY_INPUT_IN_USE',
    'VALIDATION_ERROR',
    'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
    'SALARY_REGISTER_LATE_DAY_REFUSED',
  ],
  mcp: {
    name: 'gnubok_set_pay_inputs',
    title: 'Set Pay Inputs',
    description:
      "Stage pay inputs (löneunderlag): rows of employee (id or employee_number), pay_type_code, date, quantity or amount. Sending a row again updates it; replace makes the rows a source's whole truth for a window. Recalculate the draft run afterwards.",
    keywords: ['löneunderlag', 'ob-tillägg', 'övertid', 'bonus', 'traktamente', 'tillägg', 'avdrag', 'tidrapport', 'import lön', 'paxml'],
    stage: {
      pendingType: 'set_pay_inputs',
      title: (input) => {
        const dates = (input.rows as Array<{ date: string }>).map((row) => row.date).sort()
        const count =
          dates.length === 1 ? stagedTitle('pay_input_count_one')`1 rad` : stagedTitle('pay_input_count')`${dates.length} rader`
        return stagedTitle('set_pay_inputs')`Registrera löneunderlag (${count}, ${dateSpan(dates[0], dates[dates.length - 1])})`
      },
    },
  },
  run: async (ctx, request, { dryRun }) => {
    const result = await upsertPayInputs(ctx.supabase, { companyId: ctx.companyId, request, dryRun })
    if (!result.ok) return failed(result)
    if (dryRun) {
      const rows = result.data.rows as PayInputPreview[]
      const dates = rows.map((row) => row.date).sort()
      return {
        ok: true,
        dryRun: true,
        preview: {
          count: result.data.count,
          deleted_count: result.data.deleted_count,
          from: dates[0] ?? null,
          to: dates[dates.length - 1] ?? null,
          rows: rows.map((row) => PayInputPreviewSchema.parse(row)),
          note: request.replace
            ? `The source's other rows dated ${request.replace.from} to ${request.replace.to} are deleted (deleted_count).`
            : 'A row already stored (same employee, date, pay type, source and external_ref) is updated.',
        },
      }
    }
    return {
      ok: true,
      data: {
        count: result.data.count,
        deleted_count: result.data.deleted_count,
        pay_inputs: result.data.rows as Array<ReturnType<typeof toPayInputResource>>,
      },
    }
  },
})

export const salaryPayInputsDelete = defineOperation({
  id: 'salary.pay-inputs.delete',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: "Delete one source's pay inputs in a date window.",
    description:
      'Deletes the rows the named source sent dated between from and to (inclusive), for every employee or one (employee_id). Answers deleted_count. The dry run (the staging preview) counts the rows that would go and checks the register lock.',
    useWhen:
      'Rows were sent to the wrong company, on the wrong codes or for the wrong period, and the source wants a clean window before sending it again.',
    doNotUseFor:
      'Correcting a row: send it again with gnubok_set_pay_inputs, which updates it, or send the whole period with replace.',
    pitfalls: [
      'deleted_count 0 means nothing matched: not an error.',
      'A row a salary run that is calculated (review), approved, paid or booked reads is not deleted: SALARY_REGISTER_DATES_LOCKED_BY_RUN names the run and the employee (details.employee_id), nothing deleted, dry runs included. Draft runs never lock.',
      'Lines a draft run made from the rows go with them; call gnubok_calculate_salary_run again.',
    ],
    example: {
      request: { source: 'planday', from: '2026-11-01', to: '2026-11-30' },
      response: { data: { source: 'planday', from: '2026-11-01', to: '2026-11-30', deleted_count: 14 }, meta: META },
    },
  },
  input: z
    .object({
      source: PayInputSourceSchema.describe("The source whose rows go (\"api\" for rows sent without one). Required: one sender never deletes another's."),
      employee_id: z.string().uuid().optional().describe("Only this employee's rows. Default: every employee's."),
      from: saneIsoDateSchema.describe('YYYY-MM-DD. First day (inclusive).'),
      to: saneIsoDateSchema.describe('YYYY-MM-DD. Last day (inclusive), not before from.'),
    })
    .refine((v) => v.from <= v.to, { message: 'from must be <= to', path: ['from'] }),
  output: z.object({
    source: z.string(),
    from: z.string(),
    to: z.string(),
    deleted_count: z.number().int(),
  }),
  errorCodes: ['PAY_INPUT_IN_USE', 'SALARY_REGISTER_DATES_LOCKED_BY_RUN'],
  mcp: {
    name: 'gnubok_delete_pay_inputs',
    title: 'Delete Pay Inputs',
    description:
      "Stage removing one source's pay inputs dated in a window, for every employee or one. Rows a calculated, approved, paid or booked salary run reads are refused. The preview counts the rows that would go.",
    keywords: ['ta bort löneunderlag', 'radera löneunderlag', 'löneunderlag', 'import lön'],
    stage: {
      pendingType: 'delete_pay_inputs',
      title: (input) =>
        stagedTitle('delete_pay_inputs')`Ta bort löneunderlag från ${String(input.source)}, ${dateSpan(String(input.from), String(input.to))}`,
    },
  },
  run: async (ctx, { source, employee_id, from, to }, { dryRun }) => {
    const result = await deletePayInputs(ctx.supabase, {
      companyId: ctx.companyId,
      source,
      from,
      to,
      employeeId: employee_id,
      dryRun,
    })
    if (!result.ok) return failed(result)
    if (dryRun) {
      return { ok: true, dryRun: true, preview: { source, from, to, would_delete_count: result.data.deleted_count } }
    }
    return { ok: true, data: { source, from, to, deleted_count: result.data.deleted_count } }
  },
})
