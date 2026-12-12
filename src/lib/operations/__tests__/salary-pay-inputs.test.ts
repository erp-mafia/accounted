/**
 * The pay-input register over MCP (src/lib/operations/salary-pay-inputs.ts).
 * The service is mocked (its rules, pricing and locks are tested in
 * lib/salary/__tests__/pay-inputs.test.ts); pinned here is the operation
 * contract: each input schema, the dry run as the staging preview (the
 * service is asked with dryRun true), the service result mapped into the
 * output schema, the service's failure codes and details passing through,
 * and the approval titles.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const svc = vi.hoisted(() => ({
  listCompanyPayInputs: vi.fn(),
  upsertPayInputs: vi.fn(),
  deletePayInputs: vi.fn(),
}))

// Partial mock: the schemas, the mapper and the constants stay real.
vi.mock('@/lib/salary/pay-inputs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/pay-inputs')>()),
  listCompanyPayInputs: svc.listCompanyPayInputs,
  upsertPayInputs: svc.upsertPayInputs,
  deletePayInputs: svc.deletePayInputs,
}))

import type { AnyOperation, OperationContext, OperationOutcome } from '../types'
import { salaryPayInputsDelete, salaryPayInputsList, salaryPayInputsUpsert } from '../salary-pay-inputs'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PAY_TYPE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const INPUT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const RUN_ID = '11111111-1111-4111-8111-111111111111'
const STAMP = '2026-11-30T16:02:00Z'

const supabase = { tag: 'supabase' } as never
const ctx: OperationContext = { supabase, companyId: COMPANY_ID, userId: USER_ID, log: {} as never }

async function run(op: AnyOperation, raw: Record<string, unknown>, dryRun = false): Promise<OperationOutcome<unknown>> {
  return op.run(ctx, op.input.parse(raw), { dryRun })
}

function expectData(outcome: OperationOutcome<unknown>): Record<string, unknown> {
  if (!outcome.ok || outcome.dryRun) throw new Error(`expected committed data, got ${JSON.stringify(outcome)}`)
  return outcome.data as Record<string, unknown>
}

function expectPreview(outcome: OperationOutcome<unknown>): Record<string, unknown> {
  if (!outcome.ok || !outcome.dryRun) throw new Error(`expected a dry-run preview, got ${JSON.stringify(outcome)}`)
  return outcome.preview
}

function expectFailure(outcome: OperationOutcome<unknown>) {
  if (outcome.ok) throw new Error(`expected a failure, got ${JSON.stringify(outcome)}`)
  return outcome
}

const accepts = (op: AnyOperation, raw: Record<string, unknown>) => op.input.safeParse(raw).success

/** A stored row as the service reads it from salary_pay_inputs. */
const STORED_ROW = {
  id: INPUT_ID,
  employee_id: EMPLOYEE_ID,
  pay_type_id: PAY_TYPE_ID,
  input_date: '2026-11-14',
  quantity: '6.50',
  unit_price: null,
  amount: null,
  description: null,
  dimensions: { '1': '100' },
  source: 'planday',
  external_ref: '',
  carried_to_run_id: null,
  created_at: STAMP,
  updated_at: STAMP,
}

const PAY_INPUT = {
  salary_pay_input_id: INPUT_ID,
  employee_id: EMPLOYEE_ID,
  pay_type_id: PAY_TYPE_ID,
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
  created_at: STAMP,
  updated_at: STAMP,
}

const PREVIEW_ROW = {
  employee_id: EMPLOYEE_ID,
  pay_type_code: 'OB1',
  date: '2026-11-14',
  quantity: 6.5,
  unit_price: null,
  amount: 250.25,
  description: 'OB kväll',
  dimensions: { '1': '100' },
  source: 'planday',
  external_ref: null,
  carried_to_run_id: null,
}

const UPSERT_INPUT = {
  source: 'planday',
  rows: [
    { employee_number: '117', pay_type_code: 'OB1', date: '2026-11-14', quantity: 6.5, dimensions: { '1': '100' } },
    { employee_id: EMPLOYEE_ID, pay_type_code: 'BONUS', date: '2026-11-30', amount: 2500 },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('operation contract', () => {
  const EXPECTED = [
    { op: salaryPayInputsList, id: 'salary.pay-inputs.list', kind: 'read', scope: 'payroll:read', risk: 'low', tool: 'gnubok_list_pay_inputs' },
    { op: salaryPayInputsUpsert, id: 'salary.pay-inputs.upsert', kind: 'write', scope: 'payroll:write', risk: 'medium', tool: 'gnubok_set_pay_inputs', pendingType: 'set_pay_inputs' },
    { op: salaryPayInputsDelete, id: 'salary.pay-inputs.delete', kind: 'write', scope: 'payroll:write', risk: 'medium', tool: 'gnubok_delete_pay_inputs', pendingType: 'delete_pay_inputs' },
  ] as const

  it.each(EXPECTED)('$id: the v1 id and scope; MCP-only; search-only tool', (row) => {
    const op = row.op as AnyOperation
    expect(op.id).toBe(row.id)
    expect(op.kind).toBe(row.kind)
    expect(op.scope).toBe(row.scope)
    expect(op.risk).toBe(row.risk)
    expect(op.http, 'no http binding: the v1 door is the hand-written route').toBeUndefined()
    expect(op.mcp?.name).toBe(row.tool)
    expect(op.mcp?.visibility, 'search-only by default: zero tools/list cost').toBeUndefined()
    expect(op.input instanceof z.ZodObject).toBe(true)
    if (row.kind === 'write') expect(op.mcp!.stage?.pendingType).toBe(row.pendingType)
    else expect(op.mcp!.stage).toBeUndefined()
  })

  it('never uses an em or en dash in what an agent or approver reads', () => {
    for (const row of EXPECTED) {
      const op = row.op as AnyOperation
      const text = JSON.stringify([op.docs, op.mcp?.description, op.mcp?.title, op.mcp?.keywords])
      expect(text, op.id).not.toMatch(/[–—]/)
    }
  })

  it('staged params survive the round trip to the commit', () => {
    const parsed = salaryPayInputsUpsert.input.parse(UPSERT_INPUT)
    expect(salaryPayInputsUpsert.input.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed)
    const window = { source: 'planday', from: '2026-11-01', to: '2026-11-30' }
    const parsedDelete = salaryPayInputsDelete.input.parse(window)
    expect(salaryPayInputsDelete.input.parse(JSON.parse(JSON.stringify(parsedDelete)))).toEqual(parsedDelete)
  })
})

describe('approval titles', () => {
  it('names the row count and the date span, in Swedish', () => {
    const title = salaryPayInputsUpsert.mcp!.stage!.title(
      salaryPayInputsUpsert.input.parse(UPSERT_INPUT) as Record<string, unknown>,
    )
    expect(title.text).toBe('Registrera löneunderlag (2 rader, 2026-11-14 till 2026-11-30)')
    expect(title.message?.key).toBe('set_pay_inputs')
  })

  it('says one row and one date for a single row', () => {
    const title = salaryPayInputsUpsert.mcp!.stage!.title(
      salaryPayInputsUpsert.input.parse({ rows: [UPSERT_INPUT.rows[0]] }) as Record<string, unknown>,
    )
    expect(title.text).toBe('Registrera löneunderlag (1 rad, 2026-11-14)')
  })

  it('names the source and the window of a delete', () => {
    const title = salaryPayInputsDelete.mcp!.stage!.title(
      salaryPayInputsDelete.input.parse({ source: 'planday', from: '2026-11-01', to: '2026-11-30' }) as Record<string, unknown>,
    )
    expect(title.text).toBe('Ta bort löneunderlag från planday, 2026-11-01 till 2026-11-30')
  })
})

describe('salary.pay-inputs.list', () => {
  it('refuses a window that ends before it starts, and a page size over the cap', () => {
    expect(accepts(salaryPayInputsList, { from: '2026-11-30', to: '2026-11-01' })).toBe(false)
    expect(accepts(salaryPayInputsList, { limit: 101 })).toBe(false)
    expect(accepts(salaryPayInputsList, { source: 'Planday' })).toBe(false)
    expect(accepts(salaryPayInputsList, {})).toBe(true)
  })

  it('passes the filters and the page to the service and answers the rows with their pay type codes', async () => {
    svc.listCompanyPayInputs.mockResolvedValue({
      ok: true,
      data: [STORED_ROW],
      payTypeCodes: new Map([[PAY_TYPE_ID, 'OB1']]),
    })
    const data = expectData(
      await run(salaryPayInputsList, { employee_id: EMPLOYEE_ID, source: 'planday', from: '2026-11-01', to: '2026-11-30' }),
    )
    expect(svc.listCompanyPayInputs).toHaveBeenCalledWith(supabase, {
      companyId: COMPANY_ID,
      employeeId: EMPLOYEE_ID,
      source: 'planday',
      from: '2026-11-01',
      to: '2026-11-30',
      page: { limit: 50, cursor: null, updatedSince: null },
    })
    expect(data).toEqual({ pay_inputs: [PAY_INPUT], next_cursor: null })
    expect(salaryPayInputsList.output.parse(data)).toEqual(data)
  })

  it('answers a next_cursor when the service read one row past the page', async () => {
    const second = { ...STORED_ROW, id: RUN_ID, created_at: '2026-11-30T16:03:00Z', updated_at: '2026-11-30T16:03:00Z' }
    svc.listCompanyPayInputs.mockResolvedValue({ ok: true, data: [STORED_ROW, second], payTypeCodes: new Map() })
    const data = expectData(await run(salaryPayInputsList, { limit: 1 }))
    expect((data.pay_inputs as unknown[]).length).toBe(1)
    expect(typeof data.next_cursor).toBe('string')
  })

  it('turns a database failure into an internal error that carries no database text', async () => {
    svc.listCompanyPayInputs.mockResolvedValue({ ok: false, cause: { message: 'relation does not exist' } })
    const failure = expectFailure(await run(salaryPayInputsList, {}))
    expect(failure.code).toBe('INTERNAL_ERROR')
    expect(failure.details).toBeUndefined()
    expect(failure.error).toBeInstanceOf(Error)
    expect((failure.error as Error).message).toBe('Database error: relation does not exist')
  })
})

describe('salary.pay-inputs.upsert', () => {
  it('takes the v1 request: rows of employee_id or employee_number, a quantity or an amount', () => {
    expect(accepts(salaryPayInputsUpsert, UPSERT_INPUT)).toBe(true)
    expect(accepts(salaryPayInputsUpsert, { rows: [] })).toBe(false)
    expect(
      accepts(salaryPayInputsUpsert, { rows: [{ employee_number: '117', employee_id: EMPLOYEE_ID, pay_type_code: 'OB1', date: '2026-11-14', quantity: 1 }] }),
    ).toBe(false)
    expect(accepts(salaryPayInputsUpsert, { rows: [{ employee_number: '117', pay_type_code: 'OB1', date: '2026-11-14' }] })).toBe(false)
    expect(
      accepts(salaryPayInputsUpsert, { rows: [UPSERT_INPUT.rows[0]], replace: { from: '2026-11-30', to: '2026-11-01' } }),
    ).toBe(false)
  })

  it('previews through the service dry run: the priced rows, their span and what replace deletes', async () => {
    svc.upsertPayInputs.mockResolvedValue({ ok: true, data: { count: 1, deleted_count: 3, rows: [PREVIEW_ROW] } })
    const input = { ...UPSERT_INPUT, rows: [UPSERT_INPUT.rows[0]], replace: { from: '2026-11-01', to: '2026-11-30' } }
    const preview = expectPreview(await run(salaryPayInputsUpsert, input, true))
    expect(svc.upsertPayInputs).toHaveBeenCalledWith(supabase, {
      companyId: COMPANY_ID,
      request: salaryPayInputsUpsert.input.parse(input),
      dryRun: true,
    })
    expect(preview).toEqual({
      count: 1,
      deleted_count: 3,
      from: '2026-11-14',
      to: '2026-11-14',
      rows: [PREVIEW_ROW],
      note: "The source's other rows dated 2026-11-01 to 2026-11-30 are deleted (deleted_count).",
    })
  })

  it('answers the stored rows when committed', async () => {
    svc.upsertPayInputs.mockResolvedValue({ ok: true, data: { count: 1, deleted_count: 0, rows: [PAY_INPUT] } })
    const data = expectData(await run(salaryPayInputsUpsert, UPSERT_INPUT))
    expect(svc.upsertPayInputs.mock.calls[0][1].dryRun).toBe(false)
    expect(data).toEqual({ count: 1, deleted_count: 0, pay_inputs: [PAY_INPUT] })
    expect(salaryPayInputsUpsert.output.parse(data)).toEqual(data)
  })

  it('passes refused rows through with their details, so the agent reads each index', async () => {
    const details = {
      rows: [{ index: 1, field: 'pay_type_code', reason: 'pay_type_unknown', message: 'No pay type BONUS in the company.' }],
    }
    svc.upsertPayInputs.mockResolvedValue({ ok: false, code: 'PAY_INPUT_ROWS_REFUSED', details })
    const failure = expectFailure(await run(salaryPayInputsUpsert, UPSERT_INPUT, true))
    expect(failure.code).toBe('PAY_INPUT_ROWS_REFUSED')
    expect(failure.details).toEqual(details)
    expect(failure.messageSv).toBeUndefined()
  })

  it('names the run that holds the dates when the register is locked', async () => {
    svc.upsertPayInputs.mockResolvedValue({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: {
        salary_run_id: RUN_ID,
        period_year: 2026,
        period_month: 11,
        status: 'review',
        locked_dates: ['2026-11-14'],
        employee_id: EMPLOYEE_ID,
      },
    })
    const failure = expectFailure(await run(salaryPayInputsUpsert, UPSERT_INPUT, true))
    expect(failure.code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
    expect(failure.messageSv).toContain('2026-11-14')
    expect(failure.details?.employee_id).toBe(EMPLOYEE_ID)
  })

  it('keeps the database text of an internal failure out of what the caller reads', async () => {
    svc.upsertPayInputs.mockResolvedValue({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'deadlock detected' } })
    const failure = expectFailure(await run(salaryPayInputsUpsert, UPSERT_INPUT))
    expect(failure.code).toBe('INTERNAL_ERROR')
    expect(failure.details).toBeUndefined()
    expect(failure.messageSv).toBeUndefined()
    expect((failure.error as Error).message).toBe('Database error: deadlock detected')
  })
})

describe('salary.pay-inputs.delete', () => {
  it('needs the source and a window that does not end before it starts', () => {
    expect(accepts(salaryPayInputsDelete, { from: '2026-11-01', to: '2026-11-30' })).toBe(false)
    expect(accepts(salaryPayInputsDelete, { source: 'planday', from: '2026-11-30', to: '2026-11-01' })).toBe(false)
    expect(accepts(salaryPayInputsDelete, { source: 'planday', from: '2026-11-01', to: '2026-11-30' })).toBe(true)
  })

  it('counts the rows that would go in the preview', async () => {
    svc.deletePayInputs.mockResolvedValue({ ok: true, data: { deleted_count: 14 } })
    const preview = expectPreview(
      await run(salaryPayInputsDelete, { source: 'planday', employee_id: EMPLOYEE_ID, from: '2026-11-01', to: '2026-11-30' }, true),
    )
    expect(svc.deletePayInputs).toHaveBeenCalledWith(supabase, {
      companyId: COMPANY_ID,
      source: 'planday',
      from: '2026-11-01',
      to: '2026-11-30',
      employeeId: EMPLOYEE_ID,
      dryRun: true,
    })
    expect(preview).toEqual({ source: 'planday', from: '2026-11-01', to: '2026-11-30', would_delete_count: 14 })
  })

  it('answers deleted_count when committed', async () => {
    svc.deletePayInputs.mockResolvedValue({ ok: true, data: { deleted_count: 14 } })
    const data = expectData(await run(salaryPayInputsDelete, { source: 'planday', from: '2026-11-01', to: '2026-11-30' }))
    expect(data).toEqual({ source: 'planday', from: '2026-11-01', to: '2026-11-30', deleted_count: 14 })
    expect(salaryPayInputsDelete.output.parse(data)).toEqual(data)
  })

  it('passes a lock refusal through with the employee it holds', async () => {
    svc.deletePayInputs.mockResolvedValue({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: RUN_ID, locked_dates: ['2026-11-14'], employee_id: EMPLOYEE_ID },
    })
    const failure = expectFailure(await run(salaryPayInputsDelete, { source: 'planday', from: '2026-11-01', to: '2026-11-30' }))
    expect(failure.code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
    expect(failure.details?.employee_id).toBe(EMPLOYEE_ID)
  })
})
