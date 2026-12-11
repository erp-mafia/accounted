/**
 * The employee's anställningsnummer (employees.employee_number, migration
 * 20261211100000): the key another system names an employee by. A time or
 * HR system, a separate payroll app and a PAXml file (the anstid attribute on
 * every transaction) match people on it, so an import can name an employee
 * without our id or the personnummer.
 *
 * One number per company whatever its case: the unique index
 * employees_company_employee_number_key is on lower(employee_number), and
 * every lookup here compares the same key, so "a12" finds "A12".
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

/** The unique index a duplicate number trips (23505). */
export const EMPLOYEE_NUMBER_UNIQUE_INDEX = 'employees_company_employee_number_key'

/** The comparison key: the number as stored (trimmed), in lower case. */
export function employeeNumberKey(employeeNumber: string): string {
  return employeeNumber.trim().toLowerCase()
}

/**
 * The company's employees that carry the number, whatever its case: none,
 * or one (the unique index keeps it to one). Inactive employees count: a
 * number stays with the person it was given to.
 */
export async function findEmployeesByNumber(
  supabase: SupabaseClient,
  companyId: string,
  employeeNumber: string,
): Promise<{ ids: string[]; error: unknown }> {
  const key = employeeNumberKey(employeeNumber)
  try {
    const rows = await fetchAllRows<{ id: string; employee_number: string | null }>(({ from, to }) =>
      supabase
        .from('employees')
        .select('id, employee_number')
        .eq('company_id', companyId)
        .not('employee_number', 'is', null)
        .order('id', { ascending: true })
        .range(from, to),
    )
    const ids = rows
      .filter((row) => typeof row.employee_number === 'string' && employeeNumberKey(row.employee_number) === key)
      .map((row) => row.id)
    return { ids, error: null }
  } catch (error) {
    return { ids: [], error }
  }
}
