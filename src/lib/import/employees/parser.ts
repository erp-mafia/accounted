import { CreateEmployeeSchema, OpeningBalancesFieldsSchema } from '@/lib/api/schemas'
import { parseDecimalInput, parseSwedishAmount } from '@/lib/money'
import {
  expandPersonnummerTo12,
  maskPersonnummer,
  validatePersonnummer,
} from '@/lib/salary/personnummer-format'
import { salaryTaxColumn, taxColumnAgeLimit } from '@/lib/salary/tax-column'
import { stockholmYearMonth, todayIsoStockholm } from '@/lib/dates/iso'
import { makeNotice, type ImportNotice } from '@/lib/import/notices'
import { normalizeDate } from '../bank-file/date-utils'
import { cellOrNull } from '../shared/column-utils'
import { columnName } from '../shared/column-checks'
import { readBestSheet } from '../shared/workbook-reader'
import { detectEmployeeColumns } from './column-detector'
import { isPaxmlPersonnelFile, paxmlEmployeeTable } from './paxml'
import { employeeIssueText, EMPLOYEE_FIELD_LABELS } from './labels'
import type {
  DetectedEmployeeColumns,
  EmployeeImportPayload,
  EmployeeImportStatedField,
  EmployeeOpeningBalancesPayload,
  ParsedEmployeeRow,
} from './types'

export interface ParseEmployeesOptions {
  /**
   * Kommun name (normalizeKommunName) -> skattetabell, for a row that names
   * its kommun but no table. The route reads it from Skatteverket's open data;
   * without it such a row keeps no table.
   */
  kommunTableByName?: ReadonlyMap<string, number>
  /** The clock for a 10-digit personnummer's century and the derived tax column. */
  now?: Date
}

const MONTHLY_WORDS = ['månadslön', 'manadslon', 'månad', 'manad', 'mån', 'monthly', 'month', 'm']
const HOURLY_WORDS = ['timlön', 'timlon', 'timme', 'tim', 'hourly', 'hour', 'h']

function normalizeSalaryType(value: string): 'monthly' | 'hourly' | null {
  const lower = value.toLowerCase().trim()
  if (MONTHLY_WORDS.includes(lower) || lower.startsWith('månad') || lower.startsWith('month')) return 'monthly'
  if (HOURLY_WORDS.includes(lower) || lower.startsWith('tim') || lower.startsWith('hour')) return 'hourly'
  return null
}

const ARBETARE_WORDS = ['arbetare', 'kollektivanställd', 'kollektivanstalld', 'kollektiv', 'worker', 'blue collar']
const TJANSTEMAN_WORDS = ['tjänsteman', 'tjansteman', 'tjänstemän', 'tjanstemannen', 'tjm', 'salaried', 'white collar']

function normalizePersonnelCategory(value: string): 'arbetare' | 'tjansteman' | null {
  const lower = value.toLowerCase().trim()
  if (ARBETARE_WORDS.includes(lower)) return 'arbetare'
  if (TJANSTEMAN_WORDS.includes(lower)) return 'tjansteman'
  return null
}

/** Kommun names as keys: lowercase, trimmed, without a trailing "kommun". */
export function normalizeKommunName(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/\s+kommun$/, '')
    .replace(/\s+/g, ' ')
}

/**
 * A date cell as YYYY-MM-DD. Besides the Swedish and ISO shapes normalizeDate
 * reads, a spreadsheet date cell can come out of the sheet reader in its
 * default "m/d/yy" display form.
 */
function parseCellDate(raw: string): string | null {
  const iso = normalizeDate(raw)
  if (iso) return iso
  const short = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/)
  if (!short) return null
  const month = Number(short[1])
  const day = Number(short[2])
  const year = 2000 + Number(short[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** "Anna Maria Svensson" -> first "Anna Maria", last "Svensson". */
export function splitFullName(full: string): { first_name: string; last_name: string } {
  const parts = full.trim().split(/\s+/)
  if (parts.length < 2) return { first_name: full.trim(), last_name: '' }
  return { first_name: parts.slice(0, -1).join(' '), last_name: parts[parts.length - 1] }
}

/** "8327-9 123 456 789" -> clearing "83279", account "123456789". */
function splitCombinedAccount(raw: string): { clearing: string; account: string } | null {
  const m = raw.trim().match(/^(\d{4})(?:[\s-]?(\d))?[\s,-]+(\d[\d\s-]*)$/)
  if (!m) return null
  return { clearing: `${m[1]}${m[2] ?? ''}`, account: m[3].replace(/[\s-]/g, '') }
}

/**
 * Parse an employee-register file (Excel, CSV, OpenDocument, or a PAXml
 * personnel register such as Fortnox Lön's export) into rows: the
 * "Ny anställd" payload of each person, which of its fields the file states,
 * and the row's ingående saldon. Pure apart from the sheet read: the kommun
 * map and the clock come in through `options`, so the route owns the network.
 */
export async function parseEmployeesFile(
  buffer: ArrayBuffer,
  filename: string,
  columnOverrides?: DetectedEmployeeColumns,
  options: ParseEmployeesOptions = {},
): Promise<{
  filename: string
  sheet_name: string
  detected_columns: DetectedEmployeeColumns
  headers: string[]
  preview_rows: string[][]
  rows: ParsedEmployeeRow[]
  warnings: string[]
  notices: ImportNotice[]
}> {
  const now = options.now ?? new Date()
  const paxml = isPaxmlPersonnelFile(buffer, filename) ? paxmlEmployeeTable(buffer, todayIsoStockholm(now)) : null
  const sheet = paxml ?? (await readBestSheet(buffer, filename))
  const { sheetName, rawData } = sheet
  // Amounts are read from the cell's number, not from how Excel shows it; a PAXml file has only text.
  const values: (string | number)[][] = 'values' in sheet ? sheet.values : rawData
  // The income year the tax column is derived for: the Swedish calendar's.
  const year = stockholmYearMonth(now).year

  const headers = (rawData[0] ?? []).map((h) => String(h))
  const columns = columnOverrides ?? detectEmployeeColumns(headers)
  const header = (index: number | null) => (index === null ? '' : columnName(headers, index))

  if (rawData.length < 2) {
    return {
      filename,
      sheet_name: sheetName,
      detected_columns: columns,
      headers,
      preview_rows: [],
      rows: [],
      warnings: ['Filen innehåller för få rader.'],
      notices: [
        makeNotice('employees_too_few_rows', 'action'),
        ...(paxml && paxml.ended > 0 ? [makeNotice('employees_paxml_ended', 'info', { count: paxml.ended })] : []),
      ],
    }
  }

  const dataRows = rawData.slice(1)
  const rows: ParsedEmployeeRow[] = []
  const warnings: string[] = []
  const notices: ImportNotice[] = []
  let kommunUnmapped = 0
  let seniorColumns = 0
  let unknownAgeColumns = 0
  let cutoverRows = 0

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i]
    const rowIndex = i + 2 // the header is line 1
    const cell = (col: number | null): string | null => (col === null ? null : cellOrNull(row[col]))
    const value = (col: number | null): string | number | null => (col === null ? null : values[i + 1][col])
    const stated: EmployeeImportStatedField[] = []
    const errors: string[] = []

    // Name: the two halves win; a combined column is split on its last space.
    let first_name = cell(columns.first_name_col) ?? ''
    let last_name = cell(columns.last_name_col) ?? ''
    if (!first_name && !last_name) {
      const full = cell(columns.full_name_col)
      if (full) ({ first_name, last_name } = splitFullName(full))
    }
    const personnummerRaw = cell(columns.personnummer_col)
    // A row with neither a name nor a personnummer is blank: skipped silently.
    if (!first_name && !last_name && !personnummerRaw) continue
    if (first_name) stated.push('first_name')
    if (last_name) stated.push('last_name')
    if (!first_name) errors.push('Förnamn saknas')
    if (!last_name) errors.push('Efternamn saknas')

    // Personnummer: 10 or 12 digits, with or without separator, Luhn-checked.
    // The message names the column, never the number.
    let personnummer = personnummerRaw ?? ''
    if (!personnummerRaw) {
      errors.push('Personnummer saknas')
    } else {
      const expanded = expandPersonnummerTo12(personnummerRaw, now)
      if (!expanded) {
        errors.push(`Personnummer i kolumnen "${header(columns.personnummer_col)}": ange 10 eller 12 siffror (ÅÅÅÅMMDDNNNN)`)
      } else {
        const check = validatePersonnummer(expanded)
        if (!check.valid) errors.push(`Personnummer i kolumnen "${header(columns.personnummer_col)}": ${check.error}`)
        personnummer = expanded
      }
    }

    const employee_number = cell(columns.employee_number_col) ?? undefined
    if (employee_number) stated.push('employee_number')

    const categoryRaw = cell(columns.personnel_category_col)
    let personnel_category: 'arbetare' | 'tjansteman' = 'tjansteman'
    if (categoryRaw) {
      const category = normalizePersonnelCategory(categoryRaw)
      if (category) {
        personnel_category = category
        stated.push('personnel_category')
      } else {
        errors.push(`Okänd personalkategori "${categoryRaw}" i kolumnen "${header(columns.personnel_category_col)}" (ange arbetare eller tjänsteman)`)
      }
    }

    // Employment start: required by the schema.
    const startRaw = cell(columns.employment_start_col)
    const employment_start = startRaw ? (parseCellDate(startRaw) ?? '') : ''
    if (!startRaw) {
      errors.push('Anställningsdatum saknas')
    } else if (!employment_start) {
      errors.push(`Anställningsdatum "${startRaw}" i kolumnen "${header(columns.employment_start_col)}" är inte ett datum (ange ÅÅÅÅ-MM-DD)`)
    } else {
      stated.push('employment_start')
    }

    // Employment end: optional, a fixed term or a notice period's last day.
    const endRaw = cell(columns.employment_end_col)
    const employment_end = endRaw ? (parseCellDate(endRaw) ?? '') : ''
    if (endRaw && !employment_end) {
      errors.push(`Slutdatum "${endRaw}" i kolumnen "${header(columns.employment_end_col)}" är inte ett datum (ange ÅÅÅÅ-MM-DD)`)
    } else if (employment_end) {
      stated.push('employment_end')
    }

    // Employment degree in percent; a share in (0, 1) is read as one.
    let employment_degree = 100
    const degreeRaw = cell(columns.employment_degree_col)
    if (degreeRaw) {
      const degree = parseDecimalInput(degreeRaw.replace(/%$/, ''))
      if (degree === null) {
        errors.push(`Sysselsättningsgrad "${degreeRaw}" i kolumnen "${header(columns.employment_degree_col)}" är inte ett tal`)
      } else {
        employment_degree = degree > 0 && degree < 1 ? Math.round(degree * 100) : degree
        stated.push('employment_degree')
      }
    }

    // Salary: a stated löneform wins; otherwise whichever amount is there.
    const monthlyRaw = cell(columns.monthly_salary_col)
    const hourlyRaw = cell(columns.hourly_rate_col)
    const monthly = monthlyRaw ? parseSwedishAmount(value(columns.monthly_salary_col)) : null
    const hourly = hourlyRaw ? parseSwedishAmount(value(columns.hourly_rate_col)) : null
    if (monthlyRaw && monthly === null) {
      errors.push(`Månadslön "${monthlyRaw}" i kolumnen "${header(columns.monthly_salary_col)}" är inte ett belopp`)
    }
    if (hourlyRaw && hourly === null) {
      errors.push(`Timlön "${hourlyRaw}" i kolumnen "${header(columns.hourly_rate_col)}" är inte ett belopp`)
    }
    const typeRaw = cell(columns.salary_type_col)
    const explicitType = typeRaw ? normalizeSalaryType(typeRaw) : null
    if (typeRaw && !explicitType) {
      errors.push(`Okänd löneform "${typeRaw}" i kolumnen "${header(columns.salary_type_col)}" (ange månadslön eller timlön)`)
    }
    const salary_type: 'monthly' | 'hourly' =
      explicitType ?? (hourly !== null && hourly > 0 && !(monthly !== null && monthly > 0) ? 'hourly' : 'monthly')
    if (explicitType || (monthly !== null && monthly > 0) || (hourly !== null && hourly > 0)) stated.push('salary_type')
    if (salary_type === 'monthly' && monthly !== null) stated.push('monthly_salary')
    if (salary_type === 'hourly' && hourly !== null) stated.push('hourly_rate')

    // Tax: the table from the file, or from the kommun when the route has
    // the map. The column from the file, else the one for salary at the
    // person's age: every row here is an employee with a monthly or hourly pay.
    const tableRaw = cell(columns.tax_table_col)
    const municipality = cell(columns.municipality_col) ?? undefined
    let tax_table_number: number | undefined
    if (tableRaw) {
      const table = parseDecimalInput(tableRaw)
      if (table === null) {
        errors.push(`Skattetabell "${tableRaw}" i kolumnen "${header(columns.tax_table_col)}" är inte ett tal`)
      } else {
        tax_table_number = table
        stated.push('tax_table_number')
      }
    } else if (municipality && options.kommunTableByName) {
      const mapped = options.kommunTableByName.get(normalizeKommunName(municipality))
      if (mapped !== undefined) {
        tax_table_number = mapped
        stated.push('tax_table_number')
      } else {
        kommunUnmapped++
      }
    }
    if (municipality) stated.push('tax_municipality')
    const columnRaw = cell(columns.tax_column_col)
    let tax_column = 1
    if (!columnRaw) {
      // A personnummer that could not be read has already given the row its error.
      if (personnummer.length === 12) {
        const derived = salaryTaxColumn(personnummer, year)
        if (derived === null) unknownAgeColumns++
        else tax_column = derived
        if (derived === 3) seniorColumns++
      }
    } else {
      const column = parseDecimalInput(columnRaw)
      if (column === null) {
        errors.push(`Skattekolumn "${columnRaw}" i kolumnen "${header(columns.tax_column_col)}" är inte ett tal`)
      } else {
        tax_column = column
        stated.push('tax_column')
      }
    }

    // Bank: two columns, or one cell with clearing and account together.
    let clearing_number = cell(columns.clearing_number_col)?.replace(/[\s-]/g, '') || undefined
    let bank_account_number = cell(columns.bank_account_col)?.replace(/[\s-]/g, '') || undefined
    if (!clearing_number && columns.bank_account_col !== null) {
      const combined = cell(columns.bank_account_col)
      const split = combined ? splitCombinedAccount(combined) : null
      if (split) {
        clearing_number = split.clearing
        bank_account_number = split.account
      }
    }
    if (clearing_number) stated.push('clearing_number')
    if (bank_account_number) stated.push('bank_account_number')

    const vacationRaw = cell(columns.vacation_days_col)
    let vacation_days_per_year = 25
    if (vacationRaw) {
      const days = parseDecimalInput(vacationRaw)
      if (days === null) {
        errors.push(`Semesterdagar "${vacationRaw}" i kolumnen "${header(columns.vacation_days_col)}" är inte ett tal`)
      } else {
        vacation_days_per_year = days
        stated.push('vacation_days_per_year')
      }
    }
    const hoursRaw = cell(columns.hours_per_week_col)
    let hours_per_week = 40
    if (hoursRaw) {
      const hours = parseDecimalInput(hoursRaw)
      if (hours === null) {
        errors.push(`Timmar per vecka "${hoursRaw}" i kolumnen "${header(columns.hours_per_week_col)}" är inte ett tal`)
      } else {
        hours_per_week = hours
        stated.push('hours_per_week')
      }
    }

    const optional = (key: 'email' | 'phone' | 'address_line1' | 'postal_code' | 'city', col: number | null) => {
      const value = cell(col)
      if (!value) return {}
      stated.push(key)
      return { [key]: value }
    }

    const employee: EmployeeImportPayload = {
      first_name,
      last_name,
      personnummer,
      ...(employee_number ? { employee_number } : {}),
      employment_type: 'employee',
      personnel_category,
      employment_start,
      ...(employment_end ? { employment_end } : {}),
      employment_degree,
      hours_per_week,
      workdays_per_week: 5,
      salary_type,
      ...(salary_type === 'monthly' && monthly !== null ? { monthly_salary: monthly } : {}),
      ...(salary_type === 'hourly' && hourly !== null ? { hourly_rate: hourly } : {}),
      ...(tax_table_number !== undefined ? { tax_table_number } : {}),
      tax_column,
      ...(municipality ? { tax_municipality: municipality } : {}),
      ...(clearing_number ? { clearing_number } : {}),
      ...(bank_account_number ? { bank_account_number } : {}),
      vacation_days_per_year,
      ...optional('email', columns.email_col),
      ...optional('phone', columns.phone_col),
      ...optional('address_line1', columns.address_line1_col),
      ...optional('postal_code', columns.postal_code_col),
      ...optional('city', columns.city_col),
    }

    // The dialog's own gate: every schema message the form would show, the
    // file row shows, bar a field the checks above already named.
    const named = new Set(errors.map((e) => e.split(/[ :"]/)[0]))
    const tax_place_errors: string[] = []
    const parsed = CreateEmployeeSchema.safeParse(employee)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const label = EMPLOYEE_FIELD_LABELS[String(issue.path[0] ?? '')]
        if (label && named.has(label.split(' ')[0])) continue
        const text = employeeIssueText(issue)
        errors.push(text)
        // A pick settles a missing kommun and a missing table, never a table the file got wrong.
        const field = String(issue.path[0] ?? '')
        if (field === 'tax_municipality' || (field === 'tax_table_number' && tax_table_number === undefined)) {
          tax_place_errors.push(text)
        }
      }
    }

    // Ingående saldon: present when any cutover column has a value.
    const ytdGrossRaw = cell(columns.ytd_gross_col)
    const ytdTaxRaw = cell(columns.ytd_tax_col)
    const ytdNetRaw = cell(columns.ytd_net_col)
    const vacationRemainingRaw = cell(columns.vacation_paid_days_remaining_col)
    const cutoverRaw = cell(columns.cutover_date_col)
    let opening_balances: EmployeeOpeningBalancesPayload | null = null
    if (ytdGrossRaw || ytdTaxRaw || ytdNetRaw || vacationRemainingRaw || cutoverRaw) {
      const amount = (raw: string | null, field: string, col: number | null): number | undefined => {
        if (!raw) return undefined
        const parsed = parseSwedishAmount(value(col))
        if (parsed === null) errors.push(`${field} "${raw}" i kolumnen "${header(col)}" är inte ett belopp`)
        return parsed ?? undefined
      }
      const cutover_date = cutoverRaw ? (parseCellDate(cutoverRaw) ?? '') : ''
      const ytd_gross = amount(ytdGrossRaw, 'Ingående bruttolön', columns.ytd_gross_col)
      const ytd_tax = amount(ytdTaxRaw, 'Ingående skatt', columns.ytd_tax_col)
      const ytd_net = amount(ytdNetRaw, 'Ingående nettolön', columns.ytd_net_col)
      let vacation_paid_days_remaining: number | undefined
      if (vacationRemainingRaw) {
        const days = parseDecimalInput(vacationRemainingRaw)
        if (days === null) {
          errors.push(`Kvarvarande semesterdagar "${vacationRemainingRaw}" i kolumnen "${header(columns.vacation_paid_days_remaining_col)}" är inte ett tal`)
        } else {
          vacation_paid_days_remaining = days
        }
      }
      opening_balances = {
        cutover_date,
        ...(ytd_gross !== undefined ? { ytd_gross } : {}),
        ...(ytd_tax !== undefined ? { ytd_tax } : {}),
        ...(ytd_net !== undefined ? { ytd_net } : {}),
        ...(vacation_paid_days_remaining !== undefined ? { vacation_paid_days_remaining } : {}),
      }
      if (!cutoverRaw) {
        errors.push('Brytdatum saknas för de ingående saldona')
      } else if (!cutover_date) {
        errors.push(`Brytdatum "${cutoverRaw}" i kolumnen "${header(columns.cutover_date_col)}" är inte ett datum (ange ÅÅÅÅ-MM-DD)`)
      } else {
        const obParsed = OpeningBalancesFieldsSchema.safeParse(opening_balances)
        if (!obParsed.success) for (const issue of obParsed.error.issues) errors.push(employeeIssueText(issue))
      }
      cutoverRows++
    }

    rows.push({
      row_index: rowIndex,
      name: `${first_name} ${last_name}`.trim(),
      personnummer_masked: personnummer.length === 12 ? maskPersonnummer(personnummer) : '',
      employee,
      stated,
      opening_balances,
      is_valid: errors.length === 0,
      validation_errors: errors,
      tax_place_errors,
    })
  }

  if (columns.personnummer_col === null) {
    warnings.push('Ingen personnummerkolumn hittades. Välj kolumnen i kolumnmappningen.')
    notices.push(makeNotice('employees_no_personnummer_column', 'action'))
  }
  if (rows.length === 0) {
    warnings.push('Inga anställda hittades i filen. Kontrollera att namn- och personnummerkolumnerna är rätt valda.')
    notices.push(makeNotice('employees_no_rows', 'action'))
  }
  if (kommunUnmapped > 0) {
    warnings.push(`${kommunUnmapped} rader har en kommun som inte kunde matchas mot en skattetabell.`)
    notices.push(makeNotice('employees_kommun_unmapped', 'notice', { count: kommunUnmapped }))
  }
  if (seniorColumns > 0) {
    const age = taxColumnAgeLimit(year)
    warnings.push(`${seniorColumns} rader saknar skattekolumn för en person som hade fyllt ${age} år vid årets ingång och får kolumn 3 (lön). Gäller det pension är det kolumn 2.`)
    notices.push(makeNotice('employees_tax_column_senior', 'action', { count: seniorColumns, age }))
  }
  if (unknownAgeColumns > 0) {
    warnings.push(`${unknownAgeColumns} rader saknar skattekolumn och har ett personnummer utan möjligt födelseår. De får kolumn 1.`)
    notices.push(makeNotice('employees_tax_column_unknown_age', 'action', { count: unknownAgeColumns }))
  }
  if (paxml && paxml.ended > 0) {
    warnings.push(`${paxml.ended} anställda i filen har slutat och importeras inte.`)
    notices.push(makeNotice('employees_paxml_ended', 'info', { count: paxml.ended }))
  }
  if (cutoverRows > 0) {
    warnings.push(`Ingående saldon finns för ${cutoverRows} anställda och sparas med importen.`)
    notices.push(makeNotice('employees_opening_balances_detected', 'info', { count: cutoverRows }))
  }

  return {
    filename,
    sheet_name: sheetName,
    detected_columns: columns,
    headers,
    preview_rows: dataRows.slice(0, 5),
    rows,
    warnings,
    notices,
  }
}
