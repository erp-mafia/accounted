import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { CreateEmployeeSchema, UpdateEmployeeSchema } from '@/lib/api/schemas'
import { employeeNumberKey, findEmployeesByNumber } from '@/lib/salary/employee-number'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

let mock: ReturnType<typeof createQueuedMockSupabase>
let supabase: SupabaseClient

beforeEach(() => {
  mock = createQueuedMockSupabase()
  supabase = mock.supabase as unknown as SupabaseClient
})

describe('employeeNumberKey', () => {
  it('compares the trimmed number in lower case, as the unique index does', () => {
    expect(employeeNumberKey(' A-12 ')).toBe('a-12')
    expect(employeeNumberKey('Ö7')).toBe(employeeNumberKey('ö7'))
  })
})

describe('findEmployeesByNumber', () => {
  it('finds the company employee with the number whatever its case, and nobody else', async () => {
    mock.enqueue({
      data: [
        { id: 'e1', employee_number: 'A12' },
        { id: 'e2', employee_number: 'A120' },
        { id: 'e3', employee_number: '12' },
      ],
    })

    const found = await findEmployeesByNumber(supabase, COMPANY_ID, 'a12')

    expect(found).toEqual({ ids: ['e1'], error: null })
    expect(mock.findCall('employees', 'eq')).toEqual(['company_id', COMPANY_ID])
    expect(mock.findCall('employees', 'not')).toEqual(['employee_number', 'is', null])
  })

  it('treats % and _ as characters, not wildcards', async () => {
    mock.enqueue({ data: [{ id: 'e1', employee_number: 'A_1' }, { id: 'e2', employee_number: 'AB1' }] })

    expect((await findEmployeesByNumber(supabase, COMPANY_ID, 'a_1')).ids).toEqual(['e1'])
  })

  it('answers the read error instead of an empty match', async () => {
    mock.enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const found = await findEmployeesByNumber(supabase, COMPANY_ID, 'A12')

    expect(found.ids).toEqual([])
    expect(found.error).toBeTruthy()
  })
})

describe('employee_number in the employee schemas', () => {
  const base = {
    first_name: 'Anna',
    last_name: 'Andersson',
    personnummer: '190001010000',
    employment_start: '2024-01-15',
    monthly_salary: 35000,
    tax_table_number: 33,
    tax_municipality: 'Stockholm',
  }

  it('trims the number and takes up to 30 characters', () => {
    const parsed = CreateEmployeeSchema.parse({ ...base, employee_number: '  A-1007 ' })
    expect(parsed.employee_number).toBe('A-1007')
    expect(CreateEmployeeSchema.safeParse({ ...base, employee_number: 'x'.repeat(30) }).success).toBe(true)
  })

  it.each(['', '   ', 'x'.repeat(31), 'A\u000012', 'A\n12'])('refuses %j', (employeeNumber) => {
    expect(CreateEmployeeSchema.safeParse({ ...base, employee_number: employeeNumber }).success).toBe(false)
  })

  it('clears with null on update, and leaves an absent key out', () => {
    expect(UpdateEmployeeSchema.parse({ employee_number: null })).toEqual({ employee_number: null })
    expect(UpdateEmployeeSchema.parse({})).not.toHaveProperty('employee_number')
  })
})
