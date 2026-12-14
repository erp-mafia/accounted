import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { refreshRunEmployeeSalaryType, rowsTheSwapTakesOver, rowTheSwapTakesOverMessage, runMonthlySalaryFor } from '../base-salary-line'
import { baseSalaryLineType } from '../line-item-roles'

const ARGS = {
  companyId: 'company-1',
  salaryRunEmployeeId: 'sre-1',
  salaryType: 'hourly',
  monthlySalary: 0,
  amount: 4000,
  quantity: 20,
  unitPrice: 200,
}

function callOrder(mock: ReturnType<typeof createQueuedMockSupabase>): string[] {
  const writes = new Set(['select', 'insert', 'delete', 'update'])
  return mock.calls.filter((c) => writes.has(c.method)).map((c) => `${c.table}.${c.method}`)
}

describe('baseSalaryLineType', () => {
  it('maps the pay type to its display line', () => {
    expect(baseSalaryLineType('monthly')).toBe('monthly_salary')
    expect(baseSalaryLineType('hourly')).toBe('hourly_salary')
  })
})

describe('runMonthlySalaryFor (crm#1337)', () => {
  it("is the employee's monthly salary for monthly pay", () => {
    expect(runMonthlySalaryFor({ salary_type: 'monthly', monthly_salary: 32000 })).toBe(32000)
    expect(runMonthlySalaryFor({ salary_type: 'monthly', monthly_salary: null })).toBe(0)
  })

  it('is 0 for hourly pay, whatever monthly figure is left on the employee', () => {
    expect(runMonthlySalaryFor({ salary_type: 'hourly', monthly_salary: 28000 })).toBe(0)
    expect(runMonthlySalaryFor({ salary_type: 'hourly', monthly_salary: null })).toBe(0)
  })
})

describe('refreshRunEmployeeSalaryType', () => {
  it('deletes the old base line, then inserts the new one, then rewrites the snapshot', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [{ id: 'li-old', item_type: 'monthly_salary' }] }) // base lines read
    mock.enqueue({ data: null }) // old line delete
    mock.enqueue({ data: null }) // new line insert
    mock.enqueue({ data: null }) // snapshot update

    const { error } = await refreshRunEmployeeSalaryType(mock.supabase as unknown as SupabaseClient, ARGS)

    expect(error).toBeNull()
    expect(callOrder(mock)).toEqual([
      'salary_line_items.select',
      'salary_line_items.delete',
      'salary_line_items.insert',
      'salary_run_employees.update',
    ])
    expect(mock.findCall('salary_line_items', 'insert')?.[0]).toMatchObject({
      salary_run_employee_id: 'sre-1',
      item_type: 'hourly_salary',
      description: 'Timlön',
      quantity: 20,
      unit_price: 200,
      amount: 4000,
      // The default is resolved at booking (account-mapping.ts), never cached.
      account_number: null,
    })
    // Only the OTHER base type is deleted: never the line just inserted.
    const inCalls = mock.findCalls('salary_line_items', 'in')
    expect(inCalls.at(-1)).toEqual(['item_type', ['monthly_salary']])
    // The row's monthly salary goes with the pay type (crm#1337).
    expect(mock.findCall('salary_run_employees', 'update')).toEqual([{ salary_type: 'hourly', monthly_salary: 0, calculation_breakdown: null }])
  })

  it("writes the employee's monthly salary with a switch to monthly pay", async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [{ id: 'li-old', item_type: 'hourly_salary' }] })
    mock.enqueue({ data: null }) // old line delete
    mock.enqueue({ data: null }) // new line insert
    mock.enqueue({ data: null }) // snapshot update

    const { error } = await refreshRunEmployeeSalaryType(mock.supabase as unknown as SupabaseClient, {
      ...ARGS,
      salaryType: 'monthly',
      monthlySalary: 32000,
      amount: 0,
      quantity: null,
      unitPrice: null,
    })

    expect(error).toBeNull()
    expect(mock.findCall('salary_run_employees', 'update')).toEqual([{ salary_type: 'monthly', monthly_salary: 32000, calculation_breakdown: null }])
  })

  it('does not insert a second new line when a retry finds one (idempotent after a partial failure)', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [{ id: 'li-new', item_type: 'hourly_salary' }, { id: 'li-old', item_type: 'monthly_salary' }] })
    mock.enqueue({ data: null }) // old line delete
    mock.enqueue({ data: null }) // snapshot update

    const { error } = await refreshRunEmployeeSalaryType(mock.supabase as unknown as SupabaseClient, ARGS)

    expect(error).toBeNull()
    expect(mock.findCalls('salary_line_items', 'insert')).toHaveLength(0)
    expect(callOrder(mock)).toEqual([
      'salary_line_items.select',
      'salary_line_items.delete',
      'salary_run_employees.update',
    ])
  })

  it('leaves no base line and the old snapshot when the insert fails, never the new line beside the old one', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [{ id: 'li-old', item_type: 'monthly_salary' }] })
    mock.enqueue({ data: null }) // old line delete
    mock.enqueue({ data: null, error: { message: 'boom' } }) // insert fails

    const { error } = await refreshRunEmployeeSalaryType(mock.supabase as unknown as SupabaseClient, {
      ...ARGS,
      salaryType: 'hourly',
    })

    expect(error).toEqual({ message: 'boom' })
    expect(mock.findCalls('salary_line_items', 'delete')).toHaveLength(1)
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('writes nothing more, and leaves the snapshot stale (so the next call retries), when the delete fails', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [] })
    mock.enqueue({ data: null, error: { message: 'boom' } }) // delete fails

    const { error } = await refreshRunEmployeeSalaryType(mock.supabase as unknown as SupabaseClient, ARGS)

    expect(error).toEqual({ message: 'boom' })
    expect(mock.findCalls('salary_line_items', 'insert')).toHaveLength(0)
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })
})

describe('rowsTheSwapTakesOver', () => {
  const grundlon = { id: 'li-base', item_type: 'monthly_salary', description: 'Grundlön' }
  const mertid = { id: 'li-mertid', item_type: 'hourly_salary', description: 'Mertid' }

  it('names a Timlön row typed beside the Grundlön row once the employee is paid by the hour, and nothing before', () => {
    expect(rowsTheSwapTakesOver([grundlon, mertid], 'monthly', 'hourly')).toEqual([mertid])
    expect(rowsTheSwapTakesOver([grundlon, mertid], 'monthly', 'monthly')).toEqual([])
  })

  it('names a Grundlön row typed beside the Timlön row once the employee is paid monthly', () => {
    const timlon = { id: 'li-base', item_type: 'hourly_salary', description: 'Timlön' }
    const fixed = { id: 'li-fixed', item_type: 'monthly_salary', description: 'Fast tillägg' }
    expect(rowsTheSwapTakesOver([timlon, fixed], 'hourly', 'monthly')).toEqual([fixed])
  })

  it('names nothing once the old display row is gone, and leaves a pay input row to its own rule', () => {
    expect(rowsTheSwapTakesOver([mertid], 'monthly', 'hourly')).toEqual([])
    expect(rowsTheSwapTakesOver([grundlon, { ...mertid, source_pay_input_id: 'in-1' }], 'monthly', 'hourly')).toEqual([])
  })

  it('says what happens to the row and what to do, in both languages', () => {
    expect(rowTheSwapTakesOverMessage(mertid).sv).toContain('Raden Mertid är Timlön')
    expect(rowTheSwapTakesOverMessage(mertid).en).toContain('register the hours as worked hours')
    expect(rowTheSwapTakesOverMessage({ item_type: 'monthly_salary', description: 'Fast tillägg' }).sv).toContain('skrivas över med grundlönen')
  })
})
