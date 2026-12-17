import type { AnnotatedEmployeeRow } from './types'

/**
 * A review row after the person picked its folkbokföringskommun in the
 * employee import's review step: what a PAXml file never states (Fortnox
 * Lön's export has no kommun) and an Excel file may leave out.
 *
 * The kommun is set, and the skattetabell comes from it unless the file gave
 * one: a payroll system's own table can differ from the kommun's standard
 * one (church fee), and the file knows that, the kommun list does not. The
 * row's errors about the kommun and the table (tax_place_errors) are the
 * ones the pick settles, so they go; any other error stays. The execute
 * route checks the row against the schema again, so nothing here can let an
 * invalid row in.
 */
export function withPickedKommun(row: AnnotatedEmployeeRow, kommun: string, kommunTable: number): AnnotatedEmployeeRow {
  // The table is the file's when the file stated one and no earlier pick replaced it.
  const tableFromFile = row.stated.includes('tax_table_number') && !row.kommun_table_derived
  const tax_table_number = tableFromFile ? row.employee.tax_table_number : kommunTable
  const settled = new Set(row.tax_place_errors)
  const validation_errors = row.validation_errors.filter((error) => !settled.has(error))
  const stated = new Set(row.stated)
  stated.add('tax_municipality')
  stated.add('tax_table_number')
  return {
    ...row,
    employee: { ...row.employee, tax_municipality: kommun, tax_table_number },
    stated: [...stated],
    validation_errors,
    is_valid: validation_errors.length === 0,
    tax_place_errors: [],
    kommun_picked: true,
    kommun_table_derived: !tableFromFile,
  }
}
