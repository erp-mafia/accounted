import { parseEmployeesFile, normalizeKommunName } from '@/lib/import/employees/parser'
import { employeeNumberConflict, loadExistingEmployeeIndex } from '@/lib/import/employees/existing'
import { registerParseRoute } from '@/lib/import/shared/register-parse-route'
import { fetchKommunTaxRates } from '@/lib/salary/tax-tables'
import { employeeNumberKey } from '@/lib/salary/employee-number'
import { stockholmYearMonth } from '@/lib/dates/iso'
import { EMPLOYEE_COLUMN_KEYS } from '@/lib/import/employees/column-detector'
import { PAXML_EMPLOYEE_EXTENSIONS } from '@/lib/import/employees/paxml'
import type { AnnotatedEmployeeRow, DetectedEmployeeColumns, ParsedEmployeeRow } from '@/lib/import/employees/types'

// Kommun -> skattetabell from Skatteverket's open data, once per year per
// process: the mapping changes once a year. A failed read is not fatal: rows
// that name only a kommun keep no table, and the review step says how many.
const kommunTables = new Map<number, ReadonlyMap<string, number>>()

async function kommunTableMap(year: number): Promise<ReadonlyMap<string, number>> {
  const cached = kommunTables.get(year)
  if (cached) return cached
  try {
    const map = new Map<string, number>()
    for (const entry of await fetchKommunTaxRates(year)) map.set(normalizeKommunName(entry.kommun), entry.tableNumber)
    kommunTables.set(year, map)
    return map
  } catch {
    // Safe to drop: the open-data read is a convenience. With an empty map
    // every kommun-only row keeps no table, the parser counts them and the
    // review step says how many (employees_kommun_unmapped), and each row is
    // then refused by the schema until a table is given.
    return new Map()
  }
}

/** The client's column mapping: every key a column index or null, nothing else. */
function validateOverrides(raw: unknown): DetectedEmployeeColumns | null {
  if (typeof raw !== 'object' || raw === null) return null
  const source = raw as Record<string, unknown>
  const out: Record<string, number | null> = {}
  for (const key of EMPLOYEE_COLUMN_KEYS) {
    const value = source[key]
    if (value === undefined || value === null) out[key] = null
    else if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 1000) out[key] = value
    else return null
  }
  return { ...(out as Omit<DetectedEmployeeColumns, 'confidence'>), confidence: 1 }
}

/**
 * POST /api/import/employees/parse
 *
 * Reads an Excel, CSV or PAXml employee register, detects its columns and parses
 * each person into the "Ny anställd" payload, then marks the rows whose
 * personnummer the company already employs. Only a member who may write
 * reads a file here: matching decrypts the roster's personnummer.
 */
export const POST = registerParseRoute<DetectedEmployeeColumns, ParsedEmployeeRow, AnnotatedEmployeeRow>({
  operation: 'register_import.employees.parse',
  register: 'employee',
  requireWrite: true,
  // Fortnox Lön exports its personnel register only as PAXml (paxml.ts).
  extraExtensions: PAXML_EMPLOYEE_EXTENSIONS,
  validateOverrides,
  async parse(buffer, filename, overrides) {
    const now = new Date()
    const parsed = await parseEmployeesFile(buffer, filename, overrides, { now })
    // The kommun lookup is a network read: only for a file that names a
    // kommun without a table.
    const needsKommun = parsed.rows.some((r) => r.employee.tax_municipality && r.employee.tax_table_number === undefined)
    if (!needsKommun) return parsed
    const kommunTableByName = await kommunTableMap(stockholmYearMonth(now).year)
    return parseEmployeesFile(buffer, filename, overrides, { now, kommunTableByName })
  },
  async annotate(supabase, companyId, rows) {
    const index = await loadExistingEmployeeIndex(supabase, companyId)
    let duplicateCount = 0
    // The first row of a person in the file goes in; a later one is refused.
    const firstRowOf = new Map<string, number>()
    const firstRowOfNumber = new Map<string, number>()
    const annotated: AnnotatedEmployeeRow[] = rows.map((row) => {
      const pnr = row.employee.personnummer.length === 12 ? row.employee.personnummer : null
      const match = pnr ? index.byPersonnummer.get(pnr) : undefined
      if (match) duplicateCount++
      const conflict = employeeNumberConflict(index, row.employee.employee_number, match?.employee_id ?? null)
      const earlier = pnr ? firstRowOf.get(pnr) : undefined
      if (pnr && earlier === undefined) firstRowOf.set(pnr, row.row_index)
      const numberKey = row.employee.employee_number ? employeeNumberKey(row.employee.employee_number) : null
      const earlierNumber = numberKey ? firstRowOfNumber.get(numberKey) : undefined
      if (numberKey && earlierNumber === undefined) firstRowOfNumber.set(numberKey, row.row_index)
      const errors = [
        ...row.validation_errors,
        ...(conflict ? [conflict] : []),
        ...(earlier !== undefined ? [`Personnumret står redan på rad ${earlier}`] : []),
        ...(earlier === undefined && earlierNumber !== undefined
          ? [`Anställningsnummer ${row.employee.employee_number} står redan på rad ${earlierNumber}`]
          : []),
      ]
      return {
        ...row,
        is_valid: errors.length === 0,
        validation_errors: errors,
        duplicate_match: match ? { employee_id: match.employee_id, matched_by: 'personnummer', existing_name: match.existing_name } : null,
      }
    })
    return { rows: annotated, duplicateCount }
  },
})
