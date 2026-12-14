import type { SupabaseClient } from '@supabase/supabase-js'
import { decryptPersonnummer } from '@/lib/salary/personnummer'
import { employeeNumberKey } from '@/lib/salary/employee-number'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

export interface ExistingEmployeeRef {
  employee_id: string
  existing_name: string
}

/** The company's employees by personnummer and by anställningsnummer. */
export interface ExistingEmployeeIndex {
  /** 12-digit personnummer -> employee. */
  byPersonnummer: Map<string, ExistingEmployeeRef>
  /** employeeNumberKey(number) -> employee. */
  byNumber: Map<string, ExistingEmployeeRef>
}

/**
 * The company's employees, keyed for the import's matching: a row is the
 * employee with its personnummer, and a row's anställningsnummer must not
 * belong to someone else.
 *
 * employees.personnummer is ciphertext with a random IV, so no equality query
 * can find a number: the roster is decrypted in this process, as the register
 * and payslip reads do, and only the match leaves it. A row that does not
 * decrypt (a wrong key on a restored database) cannot match anything and is
 * left out.
 */
export async function loadExistingEmployeeIndex(
  supabase: SupabaseClient,
  companyId: string,
): Promise<ExistingEmployeeIndex> {
  const rows = (await fetchAllRows(({ from, to }) =>
    supabase
      .from('employees')
      .select('id, first_name, last_name, personnummer, employee_number')
      .eq('company_id', companyId)
      .order('id')
      .range(from, to),
  )) as Array<{
    id: string
    first_name: string
    last_name: string
    personnummer: string | null
    employee_number: string | null
  }>

  const index: ExistingEmployeeIndex = { byPersonnummer: new Map(), byNumber: new Map() }
  for (const row of rows) {
    const ref = { employee_id: row.id, existing_name: `${row.first_name} ${row.last_name}`.trim() }
    if (row.employee_number) index.byNumber.set(employeeNumberKey(row.employee_number), ref)
    if (!row.personnummer) continue
    let plain: string
    try {
      plain = decryptPersonnummer(row.personnummer).replace(/\D/g, '')
    } catch {
      // Safe to skip: a row that does not decrypt (a wrong key on a restored
      // database) cannot be compared with any file's personnummer; the file's
      // row is then read as a new person, as the Ny anställd form would.
      continue
    }
    if (plain.length === 12) index.byPersonnummer.set(plain, ref)
  }
  return index
}

/**
 * The refusal for a row whose anställningsnummer another employee holds: the
 * employee with the row's personnummer may keep or take it, nobody else.
 */
export function employeeNumberConflict(
  index: ExistingEmployeeIndex,
  employeeNumber: string | undefined,
  matchedEmployeeId: string | null,
): string | null {
  if (!employeeNumber) return null
  const holder = index.byNumber.get(employeeNumberKey(employeeNumber))
  if (!holder || holder.employee_id === matchedEmployeeId) return null
  return `Anställningsnummer ${employeeNumber} har redan ${holder.existing_name}`
}
