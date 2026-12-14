/**
 * Unit tests for lib/salary/payslip-lines.ts (payroll gap-closure 1.2).
 *
 * The service is the single source of truth for payslip line commands across
 * internal routes, v1, and the MCP executor: draft gate, run-membership
 * verification, roundOre money math, account auto-resolution.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  createPayslipLine,
  updatePayslipLine,
  deletePayslipLine,
  OWN_BASE_SALARY_ROW_KEPT,
  OWN_HOURLY_SALARY_ROW_KEPT_MESSAGE,
  OWN_MONTHLY_SALARY_ROW_KEPT_MESSAGE,
} from '@/lib/salary/payslip-lines'
import { invalidateRunCalculation } from '@/lib/salary/invalidate-calculation'
import { GIVEN_VACATION_DEDUCTION_MESSAGE } from '@/lib/salary/external-pay-lines'
import { payslipLineFlags } from '@/lib/salary/line-item-roles'
import { TEXT_ROW_RETYPE_MESSAGE, VACATION_ROW_MESSAGE, ZERO_AMOUNT_MESSAGE } from '@/lib/salary/text-rows'
import { RUN_COMPUTED_TAX_ACCOUNT_MESSAGE } from '@/lib/salary/line-account-override'

// The step every input write takes has its own suite (invalidate-calculation.test.ts).
vi.mock('@/lib/salary/invalidate-calculation', async (original) => ({
  ...(await original<typeof import('@/lib/salary/invalidate-calculation')>()),
  invalidateRunCalculation: vi.fn(async () => null),
  invalidateRunCalculationAgain: vi.fn(async () => undefined),
}))

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const SRE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const LINE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

const BASE_INPUT = {
  item_type: 'bonus' as const,
  description: 'Kvartalsbonus',
  amount: 5000,
  is_taxable: true,
  is_avgift_basis: true,
  is_vacation_basis: true,
  is_gross_deduction: false,
  is_net_deduction: false,
  sort_order: 0,
}

const EXISTING_LINE = {
  id: LINE_ID,
  salary_run_employee_id: SRE_ID,
  company_id: COMPANY_ID,
  item_type: 'bonus',
  description: 'Kvartalsbonus',
  quantity: null,
  unit_price: null,
  amount: 5000,
  is_taxable: true,
  is_avgift_basis: true,
  is_vacation_basis: true,
  is_gross_deduction: false,
  is_net_deduction: false,
  account_number: '7210',
  sort_order: 0,
  created_at: '2026-05-01T08:00:00Z',
  updated_at: '2026-05-01T08:00:00Z',
  salary_run_employee: { salary_run_id: RUN_ID },
}

let mock: ReturnType<typeof createQueuedMockSupabase>
let supabase: SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  supabase = mock.supabase as unknown as SupabaseClient
})

describe('createPayslipLine', () => {
  it('returns SALARY_RUN_NOT_FOUND when the run is missing', async () => {
    mock.enqueue({ data: null })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: BASE_INPUT,
    })
    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
  })

  it('returns SALARY_RUN_LINE_NOT_DRAFT with the current status once the run advanced', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: BASE_INPUT,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('SALARY_RUN_LINE_NOT_DRAFT')
      expect(result.details).toEqual({ current_status: 'review' })
    }
  })

  it('returns SALARY_RUN_EMPLOYEE_NOT_FOUND when the employee is not in the run', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: null })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: BASE_INPUT,
    })
    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' })
  })

  it('creates a line with roundOre money math and no cached account', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, amount: 1.01 } })

    // 1.005 is the exact-half value where naive Math.round(x*100)/100 fails
    // (rounds down to 1.00); roundOre must produce 1.01.
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { salaryRunEmployeeId: SRE_ID },
      input: { ...BASE_INPUT, amount: 1.005 },
    })

    expect(result.ok).toBe(true)
    // Assert what the service sent to the DB, not just what the mock echoed.
    const fromCalls = (mock.supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls).toEqual(['salary_runs', 'salary_run_employees', 'salary_line_items'])
    // No override given: NULL, resolved at booking (account-mapping.ts).
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ account_number: null })
  })

  it('dry-run validates and returns the would-be row without inserting', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })

    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, amount: 1.005 },
      dryRun: true,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data.id).toBeNull()
      expect(result.data.amount).toBe(1.01)
      // No override: the booking resolves the default (account-mapping.ts).
      expect(result.data.account_number).toBeNull()
    }
    // Only the gate + sre lookups hit the DB; no insert.
    const fromCalls = (mock.supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls).toEqual(['salary_runs', 'salary_run_employees'])
  })
})

describe('updatePayslipLine', () => {
  it('returns SALARY_LINE_NOT_FOUND when the line belongs to a different run', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({
      data: {
        ...EXISTING_LINE,
        salary_run_employee: { salary_run_id: '99999999-9999-4999-8999-999999999999' },
      },
    })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: 6000 },
    })
    expect(result).toEqual({ ok: false, code: 'SALARY_LINE_NOT_FOUND' })
  })

  it('rounds a patched amount via roundOre and returns the updated row', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: { ...EXISTING_LINE, amount: 1.01, salary_run_employee: undefined } })

    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: 1.005 },
    })

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.amount).toBe(1.01)
  })

  it('dry-run returns the merged row without writing', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })

    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: 1.005, description: 'Justerad bonus' },
      dryRun: true,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data.amount).toBe(1.01)
      expect(result.data.description).toBe('Justerad bonus')
    }
    const fromCalls = (mock.supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls).toEqual(['salary_runs', 'salary_line_items'])
  })

  // Plan 1: the stored account belonged to the old type. A bonus turned into
  // a union deduction must book on 2794, not stay on 7210.
  it('clears the stored account when the item type changes', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    // The retype reads whether the stored line names a pay type: it does not.
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'net_deduction_union', account_number: null } })

    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'net_deduction_union', amount: -300 },
    })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'update')?.[0]).toMatchObject({
      item_type: 'net_deduction_union',
      account_number: null,
    })
  })

  it('keeps an account the type-change patch names itself', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'commission', account_number: '7010' } })

    await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'commission', account_number: '7010' },
    })

    expect(mock.findCall('salary_line_items', 'update')?.[0]).toMatchObject({
      item_type: 'commission',
      account_number: '7010',
    })
  })

  it('leaves the stored account alone when the patch keeps the type', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: EXISTING_LINE })

    await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'bonus', amount: 6000 },
    })

    expect(mock.findCall('salary_line_items', 'update')?.[0]).not.toHaveProperty('account_number')
  })

  it('gates on draft status', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'booked' } })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: 6000 },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_RUN_LINE_NOT_DRAFT')
  })
})

describe('deletePayslipLine', () => {
  it('deletes a line in a draft run', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: null })

    const result = await deletePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data.deleted).toBe(true)
      expect(result.data.salary_line_item_id).toBe(LINE_ID)
    }
  })

  it('dry-run verifies gates without deleting', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })

    const result = await deletePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      dryRun: true,
    })

    expect(result.ok).toBe(true)
    const fromCalls = (mock.supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls).toEqual(['salary_runs', 'salary_line_items'])
  })

  it('returns SALARY_LINE_NOT_FOUND for a missing line', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: null })

    const result = await deletePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
    })
    expect(result).toEqual({ ok: false, code: 'SALARY_LINE_NOT_FOUND' })
  })
})

describe("the payslip's own Grundlön or Timlön row stays", () => {
  const OWN_ROW = { ...EXISTING_LINE, item_type: 'monthly_salary', description: 'Grundlön', amount: 42000, account_number: null }

  it.each([
    ['the Grundlön row of a monthly payslip', 'monthly_salary', 'monthly', OWN_MONTHLY_SALARY_ROW_KEPT_MESSAGE],
    ['the Timlön row of an hourly payslip', 'hourly_salary', 'hourly', OWN_HOURLY_SALARY_ROW_KEPT_MESSAGE],
  ])('refuses deleting %s, on a dry run too, and neither deletes nor clears the calculation', async (_label, itemType, salaryType, message) => {
    for (const dryRun of [true, false]) {
      mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
      mock.enqueue({ data: { ...OWN_ROW, item_type: itemType } })
      mock.enqueue({ data: { salary_type: salaryType } })
      const result = await deletePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID, dryRun })
      expect(result).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { reason: OWN_BASE_SALARY_ROW_KEPT, field: 'item_type', message: message.sv, message_en: message.en },
      })
    }
    expect(mock.findCalls('salary_run_employees', 'eq')).toContainEqual(['id', SRE_ID])
    expect(mock.findCalls('salary_line_items', 'delete')).toHaveLength(0)
    expect(vi.mocked(invalidateRunCalculation)).not.toHaveBeenCalled()
  })

  it.each([
    ['a Timlön row typed as mertid on a monthly payslip', 'hourly_salary', 'monthly'],
    ['a Grundlön row typed as a fixed sum on top of hourly pay', 'monthly_salary', 'hourly'],
  ])('deletes %s: pay on top, not the display', async (_label, itemType, salaryType) => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { ...OWN_ROW, item_type: itemType, description: 'Tillägg', amount: 2000 } })
    mock.enqueue({ data: { salary_type: salaryType } })
    mock.enqueue({ data: null })
    const result = await deletePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID })
    expect(result.ok).toBe(true)
    expect(mock.findCalls('salary_line_items', 'delete')).toHaveLength(1)
  })

  it('deletes a Grundlön row on a run whose pay lines are given: a sent line', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft', external_pay_lines: true } })
    mock.enqueue({ data: OWN_ROW })
    mock.enqueue({ data: null })
    const result = await deletePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID })
    expect(result.ok).toBe(true)
    expect(mock.findCalls('salary_line_items', 'delete')).toHaveLength(1)
    const fromCalls = (mock.supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls).not.toContain('salary_run_employees')
  })

  it('refuses changing the type of the Grundlön row of a monthly payslip, and writes nothing', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: OWN_ROW })
    mock.enqueue({ data: { salary_type: 'monthly' } })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'other' },
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { reason: OWN_BASE_SALARY_ROW_KEPT, field: 'item_type', message: OWN_MONTHLY_SALARY_ROW_KEPT_MESSAGE.sv },
    })
    expect(mock.findCalls('salary_line_items', 'update')).toHaveLength(0)
  })

  it.each([
    // Grundlön on an hourly payslip is pay on top, which a new row may be; the row itself is the display.
    ['the Timlön row of an hourly payslip into Grundlön', 'hourly_salary', 'hourly', 'monthly_salary', OWN_HOURLY_SALARY_ROW_KEPT_MESSAGE],
    // The run row still monthly, the employee paid by the hour since: the swap will take this row away.
    ['the Grundlön row of a monthly payslip into Timlön', 'monthly_salary', 'monthly', 'hourly_salary', OWN_MONTHLY_SALARY_ROW_KEPT_MESSAGE],
  ])('refuses changing %s by its own reason, and writes nothing', async (_label, itemType, salaryType, target, message) => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { ...OWN_ROW, item_type: itemType } })
    mock.enqueue({ data: { salary_type: salaryType } })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: target as 'monthly_salary' | 'hourly_salary' },
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { reason: OWN_BASE_SALARY_ROW_KEPT, message: message.sv },
    })
    expect(mock.findCalls('salary_line_items', 'update')).toHaveLength(0)
  })
})

describe('engångsskatt (one_off_tax_percent)', () => {
  it('passes the percentage through to the row on create', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, one_off_tax_percent: 30 },
      dryRun: true,
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.one_off_tax_percent).toBe(30)
  })

  it('stores null when no percentage is given', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: BASE_INPUT,
      dryRun: true,
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.one_off_tax_percent).toBeNull()
  })

  it('refuses a percentage on a net deduction line at create, before any write', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, item_type: 'net_deduction_union', amount: -300, one_off_tax_percent: 30 },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('VALIDATION_ERROR')
      expect(result.details?.field).toBe('one_off_tax_percent')
    }
    const fromCalls = (mock.supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls).toEqual(['salary_runs', 'salary_run_employees'])
  })

  it('validates one-off tax against the merged line before a sparse update', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { ...EXISTING_LINE, one_off_tax_percent: 34 } })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'net_deduction_other', amount: -500 },
      dryRun: true,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('VALIDATION_ERROR')
  })

  it('lets the same sparse update through when it also clears the percentage', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { ...EXISTING_LINE, one_off_tax_percent: 34 } })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'net_deduction_other', amount: -500, one_off_tax_percent: null },
      dryRun: true,
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.one_off_tax_percent).toBeNull()
  })
})

describe('vacation_category on payslip lines', () => {
  const VACATION_INPUT = {
    ...BASE_INPUT,
    item_type: 'vacation' as const,
    description: 'Semester',
    quantity: 2,
    amount: -3000,
  }

  it('stores the category and saved year on a vacation line', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation', vacation_category: 'saved', vacation_saved_year: '2025' } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { salaryRunEmployeeId: SRE_ID },
      input: { ...VACATION_INPUT, vacation_category: 'saved', vacation_saved_year: '2025' },
    })
    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({
      item_type: 'vacation',
      vacation_category: 'saved',
      vacation_saved_year: '2025',
    })
  })

  it('writes null for both columns when the caller sends neither (paid by default)', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation' } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { salaryRunEmployeeId: SRE_ID },
      input: VACATION_INPUT,
    })
    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({
      vacation_category: null,
      vacation_saved_year: null,
    })
  })

  it('refuses a category on a non-vacation line with a 400 before writing', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { salaryRunEmployeeId: SRE_ID },
      input: { ...BASE_INPUT, vacation_category: 'paid' },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('VALIDATION_ERROR')
      expect(result.details?.field).toBe('vacation_category')
    }
    expect(mock.findCall('salary_line_items', 'insert')).toBeUndefined()
  })

  it('refuses a saved year without category saved', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { salaryRunEmployeeId: SRE_ID },
      input: { ...VACATION_INPUT, vacation_category: 'paid', vacation_saved_year: '2025' },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('VALIDATION_ERROR')
  })

  it('validates the merged row on update: a category patch onto a bonus line is refused', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { vacation_category: 'unpaid' },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.details?.field).toBe('vacation_category')
    expect(mock.findCall('salary_line_items', 'update')).toBeUndefined()
  })

  it('accepts a category patch on a vacation line and clears it with null', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation', vacation_category: 'saved', vacation_saved_year: '2025' } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation', vacation_category: null, vacation_saved_year: null } })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { vacation_category: null, vacation_saved_year: null },
    })
    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'update')?.[0]).toEqual({
      vacation_category: null,
      vacation_saved_year: null,
      ...payslipLineFlags('vacation'),
    })
  })

  it('a category patch alone off saved retires the origin year (null returns the line to paid days)', async () => {
    for (const category of [null, 'unpaid'] as const) {
      mock.reset()
      mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
      mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation', vacation_category: 'saved', vacation_saved_year: '2025' } })
      mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation', vacation_category: category, vacation_saved_year: null } })
      const result = await updatePayslipLine(supabase, {
        companyId: COMPANY_ID,
        salaryRunId: RUN_ID,
        lineId: LINE_ID,
        patch: { vacation_category: category },
      })
      expect(result.ok).toBe(true)
      expect(mock.findCall('salary_line_items', 'update')?.[0]).toEqual({
        vacation_category: category,
        vacation_saved_year: null,
        ...payslipLineFlags('vacation'),
      })
    }
  })

  it('keeps an explicitly patched saved year and refuses it without category saved', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation', vacation_category: 'saved', vacation_saved_year: '2025' } })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { vacation_category: null, vacation_saved_year: '2024' },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.details?.field).toBe('vacation_category')
    expect(mock.findCall('salary_line_items', 'update')).toBeUndefined()
  })
})

describe('lines the calculation owns (#3185)', () => {
  const draftRun = () => mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })

  it.each(['overtime_50', 'overtime_100', 'ob_weekend', 'ob_night', 'sick_karens', 'vab', 'unpaid_leave'])(
    'refuses a hand-added %s line after reading only the run, writing nothing',
    async (itemType) => {
      draftRun()
      const result = await createPayslipLine(supabase, {
        companyId: COMPANY_ID,
        salaryRunId: RUN_ID,
        target: { employeeId: EMPLOYEE_ID },
        input: { ...BASE_INPUT, item_type: itemType as never },
      })

      expect(result).toEqual({ ok: false, code: 'SALARY_LINE_CALCULATED', details: { item_type: itemType } })
      expect(mock.supabase.from).toHaveBeenCalledTimes(1)
      expect(mock.supabase.from).toHaveBeenCalledWith('salary_runs')
    },
  )

  it('still adds a one-off övertid amount on item_type overtime', async () => {
    draftRun()
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'overtime', description: 'Övertid 50 %' } })

    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, item_type: 'overtime', description: 'Övertid 50 %', amount: 1800 },
    })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')).toBeDefined()
  })

  it.each([
    ['a derived OB row', { item_type: 'ob_night' }],
    ['a derived sick row', { item_type: 'sick_day2_14' }],
    ['a förmån row', { item_type: 'benefit_car', source_benefit_id: '11111111-1111-4111-8111-111111111111' }],
    ['a recurring-line row', { item_type: 'net_deduction_union', source_recurring_line_id: '22222222-2222-4222-8222-222222222222' }],
    ['the engine semesterersättning row', { item_type: 'semesterersattning', calculation_source: 'vacation_compensation' }],
    ['the öresavrundning row', { item_type: 'oresavrundning' }],
  ])('refuses editing %s, which the next calculation would overwrite', async (_label, fields) => {
    draftRun()
    mock.enqueue({ data: { ...EXISTING_LINE, ...fields } })

    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: 1234 },
    })

    expect(result).toEqual({
      ok: false,
      code: 'SALARY_LINE_CALCULATED',
      details: { salary_line_item_id: LINE_ID, item_type: fields.item_type },
    })
    expect(mock.findCall('salary_line_items', 'update')).toBeUndefined()
  })

  it('refuses a patch that turns a manual line into a calculated type, after reading only the run', async () => {
    draftRun()
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'overtime_100' },
    })

    expect(result).toEqual({
      ok: false,
      code: 'SALARY_LINE_CALCULATED',
      details: { salary_line_item_id: LINE_ID, item_type: 'overtime_100' },
    })
    expect(mock.supabase.from).toHaveBeenCalledTimes(1)
    expect(mock.supabase.from).toHaveBeenCalledWith('salary_runs')
  })

  it('refuses deleting a derived row, which the next calculation would bring back', async () => {
    draftRun()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'sick_karens' } })

    const result = await deletePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID })

    expect(result).toEqual({
      ok: false,
      code: 'SALARY_LINE_CALCULATED',
      details: { salary_line_item_id: LINE_ID, item_type: 'sick_karens' },
    })
    expect(mock.findCall('salary_line_items', 'delete')).toBeUndefined()
  })

  it('still deletes a hand-entered semesterersättning line (no calculation_source)', async () => {
    draftRun()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'semesterersattning', calculation_source: null } })
    mock.enqueue({ data: null })

    const result = await deletePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'delete')).toBeDefined()
  })

  it('reads the provenance columns but never returns them in the row', async () => {
    draftRun()
    mock.enqueue({ data: { ...EXISTING_LINE, calculation_source: null, source_benefit_id: null, source_recurring_line_id: null } })

    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: 5500 },
      dryRun: true,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data).not.toHaveProperty('calculation_source')
      expect(result.data).not.toHaveProperty('source_benefit_id')
      expect(result.data).not.toHaveProperty('source_recurring_line_id')
    }
  })
})

describe('a run whose pay lines are given (external-pay-lines.ts)', () => {
  const givenRun = () => mock.enqueue({ data: { id: RUN_ID, status: 'draft', external_pay_lines: true } })

  it.each(['overtime_50', 'ob_night', 'sick_karens', 'sick_day2_14', 'vab', 'unpaid_leave', 'semesterersattning'])(
    'accepts a %s line, which the calculation of such a run never derives',
    async (itemType) => {
      givenRun()
      mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
      const result = await createPayslipLine(supabase, {
        companyId: COMPANY_ID,
        salaryRunId: RUN_ID,
        target: { employeeId: EMPLOYEE_ID },
        input: { ...BASE_INPUT, item_type: itemType as never, description: 'Från tidrapporten' },
        dryRun: true,
      })
      expect(result).toMatchObject({ ok: true, data: { item_type: itemType } })
    },
  )

  it("accepts the employee's own Grundlön, which an ordinary run refuses", async () => {
    const input = { ...BASE_INPUT, item_type: 'monthly_salary' as const, description: 'Månadslön', amount: 28000 }

    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { salary_type: 'monthly', employee: { salary_type: 'monthly' } } })
    const ordinary = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input,
      dryRun: true,
    })
    expect(ordinary).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'item_type' } })

    mock = createQueuedMockSupabase()
    supabase = mock.supabase as unknown as SupabaseClient
    givenRun()
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const given = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input,
      dryRun: true,
    })
    expect(given).toMatchObject({ ok: true, data: { item_type: 'monthly_salary', amount: 28000 } })
  })

  it('edits and deletes a given sick row, which an ordinary run keeps for the calculation', async () => {
    givenRun()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'sick_day2_14', calculation_source: null } })
    const edited = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: -1250 },
      dryRun: true,
    })
    expect(edited).toMatchObject({ ok: true, data: { item_type: 'sick_day2_14' } })

    givenRun()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'sick_day2_14', calculation_source: null } })
    mock.enqueue({ data: null })
    const deleted = await deletePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID })
    expect(deleted.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'delete')).toBeDefined()
  })

  it.each([
    ['a förmån row', { item_type: 'benefit_car', source_benefit_id: '11111111-1111-4111-8111-111111111111' }],
    ['a recurring-line row', { item_type: 'net_deduction_union', source_recurring_line_id: '22222222-2222-4222-8222-222222222222' }],
    ['the öresavrundning row', { item_type: 'oresavrundning' }],
  ])('still refuses editing %s, which the calculation of such a run still owns', async (_label, fields) => {
    givenRun()
    mock.enqueue({ data: { ...EXISTING_LINE, ...fields } })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: 1234 },
    })
    expect(result).toMatchObject({ ok: false, code: 'SALARY_LINE_CALCULATED' })
    expect(mock.findCall('salary_line_items', 'update')).toBeUndefined()
  })

  it('reads the run with every column, so it needs no column a database without the migration lacks', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, item_type: 'overtime_50', description: 'Övertid' },
      dryRun: true,
    })
    expect(mock.findCall('salary_runs', 'select')).toEqual(['*'])
    // A run row without the column is an ordinary run: the calculated type is refused.
    expect(result).toMatchObject({ ok: false, code: 'SALARY_LINE_CALCULATED' })
  })

  it.each(['overtime_50', 'monthly_salary'])('retypes a sent row into %s', async (itemType) => {
    givenRun()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'bonus', calculation_source: null } })
    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: itemType as never },
      dryRun: true,
    })
    expect(result).toMatchObject({ ok: true, data: { item_type: itemType } })
  })

  it('refuses a negative vacation row: a semesterlöneavdrag is sent as a negative monthly_salary row', async () => {
    givenRun()
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const created = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, item_type: 'vacation', description: 'Semesterlöneavdrag', quantity: 3, amount: -4970 },
      dryRun: true,
    })
    expect(created).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'amount', message: GIVEN_VACATION_DEDUCTION_MESSAGE },
    })

    givenRun()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation', amount: 4970, quantity: 3, calculation_source: null } })
    const updated = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: -4970 },
    })
    expect(updated).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'amount' } })
    expect(mock.findCall('salary_line_items', 'update')).toBeUndefined()

    givenRun()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'bonus', amount: -500, calculation_source: null } })
    const retyped = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'vacation' },
      dryRun: true,
    })
    expect(retyped).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'amount' } })
  })

  it('accepts a days-only vacation line of category unpaid: obetald semester records its days', async () => {
    givenRun()
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const created = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, item_type: 'vacation', description: 'Obetald semester', quantity: 2, amount: 0, vacation_category: 'unpaid' },
      dryRun: true,
    })
    expect(created).toMatchObject({ ok: true, data: { item_type: 'vacation', amount: 0, quantity: 2, vacation_category: 'unpaid' } })
  })

  it('accepts a positive vacation row and a negative own base row', async () => {
    givenRun()
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const vacation = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, item_type: 'vacation', description: 'Semesterlön', quantity: 3, amount: 4970 },
      dryRun: true,
    })
    expect(vacation).toMatchObject({ ok: true, data: { item_type: 'vacation', amount: 4970 } })

    givenRun()
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const deduction = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, item_type: 'monthly_salary', description: 'Semesterlöneavdrag', amount: -4970 },
      dryRun: true,
    })
    expect(deduction).toMatchObject({ ok: true, data: { item_type: 'monthly_salary', amount: -4970, is_vacation_basis: true } })
  })

  it('leaves a negative vacation row alone on an ordinary run', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, item_type: 'vacation', description: 'Semester', quantity: 3, amount: -4970 },
      dryRun: true,
    })
    expect(result).toMatchObject({ ok: true, data: { item_type: 'vacation', amount: -4970 } })
  })
})

describe('the avgiftsunderlag of a line (agent feedback seq 947288)', () => {
  it('follows the type: a caller cannot take a taxable line out of the underlag it is charged on', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { ...BASE_INPUT, item_type: 'benefit_meals', is_avgift_basis: false } as never,
      dryRun: true,
    })
    expect(result).toMatchObject({ ok: true, data: { is_avgift_basis: true, is_vacation_basis: false } })
  })
})

describe('text rows and the zero-amount rule (crm#1076)', () => {
  const TEXT_INPUT = {
    ...BASE_INPUT,
    item_type: 'text' as const,
    description: '  Lönen består av grundlön\n och personligt tillägg ',
    amount: undefined,
  }
  const TEXT_LINE = {
    ...EXISTING_LINE,
    item_type: 'text',
    description: 'Lönen enligt avtal',
    amount: 0,
    is_taxable: false,
    is_avgift_basis: false,
    is_vacation_basis: false,
    account_number: null,
  }
  const gates = () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
  }
  const create = (input: Record<string, unknown>) =>
    createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { salaryRunEmployeeId: SRE_ID },
      input: input as never,
    })
  const update = (patch: Record<string, unknown>) =>
    updatePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID, patch: patch as never })

  it('stores a text row as words only: amount 0, every flag false, no account, normalised text', async () => {
    gates()
    mock.enqueue({ data: TEXT_LINE })
    const result = await create(TEXT_INPUT)
    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({
      item_type: 'text',
      description: 'Lönen består av grundlön och personligt tillägg',
      quantity: null,
      unit_price: null,
      amount: 0,
      is_taxable: false,
      is_avgift_basis: false,
      is_vacation_basis: false,
      is_gross_deduction: false,
      is_net_deduction: false,
      account_number: null,
    })
  })

  it('ignores a caller account on a text row', async () => {
    gates()
    mock.enqueue({ data: TEXT_LINE })
    await create({ ...TEXT_INPUT, amount: 0, account_number: '7210' })
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ account_number: null, amount: 0 })
  })

  it.each([
    ['an amount', { amount: 500 }, 'amount'],
    ['a quantity', { quantity: 1 }, 'quantity'],
    ['an à-pris', { unit_price: 100 }, 'unit_price'],
    ['blank text', { description: ' \n ' }, 'description'],
  ])('refuses a text row with %s before writing', async (_label, fields, field) => {
    gates()
    const result = await create({ ...TEXT_INPUT, ...fields })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field } })
    expect(mock.findCall('salary_line_items', 'insert')).toBeUndefined()
  })

  it('refuses a 0 kr money row from every door, before writing', async () => {
    gates()
    const result = await create({ ...BASE_INPUT, item_type: 'other', description: 'Semesterdagar kvar: 12', amount: 0 })
    expect(result).toEqual({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'amount', message: ZERO_AMOUNT_MESSAGE },
    })
    expect(mock.findCall('salary_line_items', 'insert')).toBeUndefined()
  })

  it('refuses a money row without an amount, and one that rounds to 0 kr', async () => {
    gates()
    expect(await create({ ...BASE_INPUT, amount: undefined })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    gates()
    expect(await create({ ...BASE_INPUT, amount: 0.004 })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })

  it('accepts a vacation row that carries days and no amount', async () => {
    gates()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation', quantity: 3, amount: 0 } })
    const result = await create({ ...BASE_INPUT, item_type: 'vacation', description: 'Semester', quantity: 3, amount: 0 })
    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ item_type: 'vacation', quantity: 3, amount: 0 })
  })

  it('accepts a vacation row whose amount is left out, and stores it at 0 kr (crm#1331)', async () => {
    // The test above sends amount 0 explicitly; the docs say the days alone
    // are enough, and an omitted amount was refused before its days were read.
    gates()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'vacation', quantity: 5, amount: 0 } })
    const result = await create({ ...BASE_INPUT, item_type: 'vacation', description: 'Semester', quantity: 5, amount: undefined })
    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ item_type: 'vacation', quantity: 5, amount: 0 })
  })

  it('refuses a vacation row with neither days nor an amount, before writing', async () => {
    gates()
    const result = await create({ ...BASE_INPUT, item_type: 'vacation', description: 'Semester', amount: undefined })
    expect(result).toEqual({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'quantity', message: VACATION_ROW_MESSAGE },
    })
    expect(mock.findCall('salary_line_items', 'insert')).toBeUndefined()
  })

  it('refuses turning a money row into a text row', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { ...EXISTING_LINE, amount: 0 } })
    const result = await update({ item_type: 'text', amount: 0 })
    expect(result).toEqual({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'item_type', message: TEXT_ROW_RETYPE_MESSAGE },
    })
    expect(mock.findCall('salary_line_items', 'update')).toBeUndefined()
  })

  it('refuses turning a text row into a money row', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: TEXT_LINE })
    const result = await update({ item_type: 'other', amount: 100 })
    expect(result).toMatchObject({ ok: false, details: { field: 'item_type' } })
  })

  it('a patch on a text row keeps it words only: no flags, account null, text normalised', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: TEXT_LINE })
    mock.enqueue({ data: { ...TEXT_LINE, salary_run_employee: undefined } })
    const result = await update({ description: 'Ny\ntext', is_taxable: true, account_number: '7210' } as never)
    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'update')?.[0]).toEqual({
      description: 'Ny text',
      account_number: null,
      ...payslipLineFlags('text'),
    })
    expect(payslipLineFlags('text')).toMatchObject({ is_taxable: false, is_avgift_basis: false, is_vacation_basis: false })
  })

  it('refuses an amount patched onto a text row', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: TEXT_LINE })
    const result = await update({ amount: 250 })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'amount' } })
  })

  it('refuses patching a money row down to 0 kr', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    const result = await update({ amount: 0 })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'amount' } })
    expect(mock.findCall('salary_line_items', 'update')).toBeUndefined()
  })

  it('lets an unrelated patch through on a 0 kr row stored before the rule', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'other', amount: 0 } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'other', amount: 0, description: 'Ny', salary_run_employee: undefined } })
    const result = await update({ description: 'Ny' })
    expect(result.ok).toBe(true)
  })
})

// A net deduction on 2710 credited personalskatt the AGI never declared: the
// verifikat said 7 847 kr, the AGI 7 347 kr. The run books 2710-2739 itself.
describe('accounts the run books itself (2710-2739)', () => {
  const NET_DEDUCTION = {
    ...BASE_INPUT,
    item_type: 'net_deduction_other' as const,
    description: 'Frivilligt extra skatteavdrag',
    amount: -500,
    is_taxable: false,
    is_avgift_basis: false,
    is_vacation_basis: false,
    is_net_deduction: true,
  }
  const NET_LINE = { ...EXISTING_LINE, ...NET_DEDUCTION, account_number: '2794' }
  const REFUSAL = {
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { field: 'account_number', message: RUN_COMPUTED_TAX_ACCOUNT_MESSAGE },
  }
  const gates = () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
  }
  const create = (input: Record<string, unknown>, dryRun?: boolean) =>
    createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: input as never,
      dryRun,
    })
  const update = (patch: Record<string, unknown>, dryRun?: boolean) =>
    updatePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID, patch: patch as never, dryRun })

  it.each(['2710', '2731', '2739'])('refuses a net deduction on %s, before writing', async (account) => {
    gates()
    const result = await create({ ...NET_DEDUCTION, account_number: account })
    expect(result).toEqual(REFUSAL)
    expect(mock.findCall('salary_line_items', 'insert')).toBeUndefined()
  })

  it('refuses it on a pay row and in a dry run (the staging preview) too', async () => {
    gates()
    expect(await create({ ...BASE_INPUT, account_number: '2710' }, true)).toEqual(REFUSAL)
  })

  it.each(['2794', '2750', '2799'])('still books a net deduction on %s (happy path)', async (account) => {
    gates()
    mock.enqueue({ data: { ...NET_LINE, account_number: account, salary_run_employee: undefined } })
    const result = await create({ ...NET_DEDUCTION, account_number: account })
    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ account_number: account })
  })

  it('ignores the account on a text row, which stores none', async () => {
    gates()
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'text', amount: 0, account_number: null } })
    const result = await create({ ...BASE_INPUT, item_type: 'text', description: 'Extra skatt enligt begäran', amount: undefined, account_number: '2710' })
    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ account_number: null })
  })

  it('refuses a patch that moves a line onto 2710, before writing', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: NET_LINE })
    expect(await update({ account_number: '2710' })).toEqual(REFUSAL)
    expect(mock.findCall('salary_line_items', 'update')).toBeUndefined()
  })

  it('refuses a type change that names 2731 for the new type', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    expect(await update({ ...NET_DEDUCTION, account_number: '2731' }, true)).toEqual(REFUSAL)
  })

  it('accepts a patch onto 2794 and one that clears the account', async () => {
    for (const account_number of ['2794', null]) {
      mock.reset()
      mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
      mock.enqueue({ data: { ...NET_LINE, account_number: '2799' } })
      mock.enqueue({ data: { ...NET_LINE, account_number, salary_run_employee: undefined } })
      const result = await update({ account_number })
      expect(result.ok).toBe(true)
      expect(mock.findCall('salary_line_items', 'update')?.[0]).toEqual({
        account_number,
        ...payslipLineFlags(NET_LINE.item_type),
      })
    }
  })

  it('lets an unrelated patch through on a row stored on 2710 before the refusal', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { ...NET_LINE, account_number: '2710' } })
    const result = await update({ description: 'Nettolöneavdrag' }, true)
    expect(result.ok).toBe(true)
  })
})

// A line that names a company pay type (lib/salary/pay-types.ts): the pay
// type is read first, then the run gate and the roster row as for any line.
describe('payslip lines naming a company pay type', () => {
  const PAY_TYPE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const PAY_TYPE = {
    id: PAY_TYPE_ID,
    company_id: COMPANY_ID,
    code: 'JOUR',
    name: 'Jourtillägg',
    item_type: 'other',
    account_number: '7290',
    default_unit_price: 150,
    is_active: true,
    created_at: '2026-12-09T08:00:00Z',
    updated_at: '2026-12-09T08:00:00Z',
  }

  function create(input: Record<string, unknown>, dryRun = false) {
    return createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { sort_order: 0, ...input } as never,
      dryRun,
    })
  }

  it('takes the type, name, account and price from the pay type and stores which one', async () => {
    mock.enqueue({ data: PAY_TYPE })
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'other', description: 'Jourtillägg', account_number: '7290', amount: 600 } })

    const result = await create({ pay_type_code: 'jour', quantity: 4, amount: 600 })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({
      item_type: 'other',
      description: 'Jourtillägg',
      account_number: '7290',
      unit_price: 150,
      quantity: 4,
      amount: 600,
      pay_type_id: PAY_TYPE_ID,
      ...payslipLineFlags('other'),
    })
    if (result.ok) expect(result.data.pay_type_id).toBe(PAY_TYPE_ID)
  })

  it('prices a code and a quantity without an amount at quantity x the pay type price', async () => {
    mock.enqueue({ data: PAY_TYPE })
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'other', amount: 487.5 } })

    const result = await create({ pay_type_code: 'JOUR', quantity: 3.25 })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ quantity: 3.25, unit_price: 150, amount: 487.5 })
  })

  it('prices at the line own à-pris when it gives one, and rounds to whole öre', async () => {
    mock.enqueue({ data: PAY_TYPE })
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'other', amount: 3.35 } })

    await create({ pay_type_code: 'JOUR', quantity: 1, unit_price: 3.345 })

    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ unit_price: 3.345, amount: 3.35 })
  })

  it('stores a deduction pay type priced from a quantity as negative', async () => {
    mock.enqueue({ data: { ...PAY_TYPE, code: 'FACK', name: 'Fackavgift', item_type: 'net_deduction_union', account_number: null, default_unit_price: 320 } })
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'net_deduction_union', amount: -320 } })

    await create({ pay_type_code: 'FACK', quantity: 1 })

    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ item_type: 'net_deduction_union', amount: -320 })
  })

  it('keeps the description, account and price the line gives itself', async () => {
    mock.enqueue({ data: PAY_TYPE })
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })

    const result = await create(
      { pay_type_id: PAY_TYPE_ID, description: 'Jour v.49', account_number: '7210', unit_price: 175, amount: 700 },
      true,
    )

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data).toMatchObject({
        id: null,
        item_type: 'other',
        description: 'Jour v.49',
        account_number: '7210',
        unit_price: 175,
        pay_type_id: PAY_TYPE_ID,
      })
    }
    expect(mock.findCall('salary_line_items', 'insert')).toBeUndefined()
  })

  it('refuses an item_type other than the pay type\'s before reading the run', async () => {
    mock.enqueue({ data: PAY_TYPE })
    const result = await create({ pay_type_code: 'JOUR', item_type: 'bonus', amount: 100 })
    expect(result).toMatchObject({ ok: false, code: 'PAY_TYPE_ITEM_TYPE_MISMATCH' })
    expect((mock.supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).toEqual(['salary_pay_types'])
  })

  it('refuses a switched-off pay type', async () => {
    mock.enqueue({ data: { ...PAY_TYPE, is_active: false } })
    const result = await create({ pay_type_code: 'JOUR', amount: 100 })
    expect(result).toMatchObject({ ok: false, code: 'PAY_TYPE_INACTIVE' })
  })

  it('refuses a code the company has no pay type for', async () => {
    mock.enqueue({ data: null })
    const result = await create({ pay_type_code: 'NOPE', amount: 100 })
    expect(result).toMatchObject({ ok: false, code: 'PAY_TYPE_UNKNOWN', details: { pay_type_code: 'NOPE' } })
  })

  it('applies the rules of the pay type\'s line type: a derived type stays refused on an ordinary run', async () => {
    mock.enqueue({ data: { ...PAY_TYPE, item_type: 'ob_weekday_evening' } })
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    const result = await create({ pay_type_code: 'JOUR', amount: 100 })
    expect(result).toMatchObject({ ok: false, code: 'SALARY_LINE_CALCULATED' })
    expect(mock.findCall('salary_line_items', 'insert')).toBeUndefined()
  })

  it('accepts a pay type built on a derived type on a run whose pay lines are given', async () => {
    mock.enqueue({ data: { ...PAY_TYPE, item_type: 'ob_weekday_evening', account_number: null } })
    mock.enqueue({ data: { id: RUN_ID, status: 'draft', external_pay_lines: true } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'ob_weekday_evening', amount: 1800 } })

    const result = await create({ pay_type_code: 'JOUR', quantity: 12 })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({
      item_type: 'ob_weekday_evening',
      quantity: 12,
      amount: 1800,
      pay_type_id: PAY_TYPE_ID,
    })
  })

  it('needs item_type and description when the line names no pay type', async () => {
    expect(await create({ amount: 100, description: 'Bonus' })).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'item_type' },
    })
    expect(await create({ amount: 100, item_type: 'bonus' })).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'description' },
    })
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('retypes a line to a pay type, with its account', async () => {
    mock.enqueue({ data: PAY_TYPE })
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'other', account_number: '7290' } })

    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { pay_type_code: 'JOUR' },
    })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'update')?.[0]).toMatchObject({
      item_type: 'other',
      description: 'Jourtillägg',
      account_number: '7290',
      pay_type_id: PAY_TYPE_ID,
    })
    if (result.ok) expect(result.data.pay_type_id).toBe(PAY_TYPE_ID)
  })

  it('leaves the pay type behind on a retype by hand', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    // The stored line names a pay type.
    mock.enqueue({ data: { ...EXISTING_LINE, pay_type_id: PAY_TYPE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'commission' } })

    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'commission' },
    })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'update')?.[0]).toMatchObject({ item_type: 'commission', pay_type_id: null })
  })

  it('writes no pay type on a retype of a line that names none', async () => {
    // Also the line as read before migration 20261210222100: no pay_type_id column.
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'commission' } })

    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { item_type: 'commission' },
    })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'update')?.[0]).not.toHaveProperty('pay_type_id')
  })

  it('writes no pay type on an edit that keeps the type', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: { ...EXISTING_LINE, amount: 6000 } })

    await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { amount: 6000 },
    })

    expect(mock.findCall('salary_line_items', 'update')?.[0]).not.toHaveProperty('pay_type_id')
  })
})

describe('payslip lines with dimensions of their own', () => {
  it('stores a normalized bag on create and answers with it', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'bonus' } })

    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { item_type: 'bonus', description: 'Projektbonus', amount: 5000, sort_order: 0, dimensions: { '6': ' P001 ' } } as never,
    })

    expect(result.ok).toBe(true)
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({ dimensions: { '6': 'P001' } })
    if (result.ok) expect(result.data.dimensions).toEqual({ '6': 'P001' })
  })

  it('writes no dimensions column for a line without a bag', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })
    mock.enqueue({ data: { ...EXISTING_LINE, item_type: 'bonus' } })

    await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { item_type: 'bonus', description: 'Bonus', amount: 5000, sort_order: 0, dimensions: {} } as never,
    })

    expect(mock.findCall('salary_line_items', 'insert')?.[0]).not.toHaveProperty('dimensions')
  })

  it('refuses dimensions on a text row', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: { id: SRE_ID, employee_id: EMPLOYEE_ID } })

    const result = await createPayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      target: { employeeId: EMPLOYEE_ID },
      input: { item_type: 'text', description: 'Hej', sort_order: 0, dimensions: { '6': 'P001' } } as never,
    })

    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'dimensions' } })
    expect(mock.findCall('salary_line_items', 'insert')).toBeUndefined()
  })

  it('refuses a malformed bag instead of reading it as none', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })

    const result = await updatePayslipLine(supabase, {
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      lineId: LINE_ID,
      patch: { dimensions: { project: 'P001' } } as never,
    })

    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'dimensions' } })
    expect(mock.findCall('salary_line_items', 'update')).toBeUndefined()
  })

  it('clears the bag on an update with {}, and writes nothing about it when the patch names none', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: EXISTING_LINE })

    await updatePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID, patch: { dimensions: {} } })
    expect(mock.findCall('salary_line_items', 'update')?.[0]).toMatchObject({ dimensions: {} })

    mock = createQueuedMockSupabase()
    supabase = mock.supabase as unknown as SupabaseClient
    mock.enqueue({ data: { id: RUN_ID, status: 'draft' } })
    mock.enqueue({ data: EXISTING_LINE })
    mock.enqueue({ data: { ...EXISTING_LINE, amount: 6000 } })
    await updatePayslipLine(supabase, { companyId: COMPANY_ID, salaryRunId: RUN_ID, lineId: LINE_ID, patch: { amount: 6000 } })
    expect(mock.findCall('salary_line_items', 'update')?.[0]).not.toHaveProperty('dimensions')
  })
})
