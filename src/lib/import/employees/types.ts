import type { ImportNotice } from '@/lib/import/notices'

/**
 * Employee register import (CSV, Excel, OpenDocument): the people a company
 * moves over from its old payroll system, in the register import wizard
 * beside customers, suppliers and articles.
 *
 * A row becomes the payload the "Ny anställd" dialog posts (CreateEmployeeSchema
 * input), the fields the file itself states (an update writes only those), and
 * an optional cutover block that becomes the employee's ingående saldon
 * (OpeningBalancesFieldsSchema). The parser validates with the dialog's schema,
 * so a file row fails with the sentence a typed form would.
 */

/** Result of auto-detecting columns in an employee register file. */
export interface DetectedEmployeeColumns {
  first_name_col: number | null
  last_name_col: number | null
  /** A combined "Namn" column, used only when neither half was found. */
  full_name_col: number | null
  personnummer_col: number | null
  employee_number_col: number | null
  personnel_category_col: number | null
  email_col: number | null
  phone_col: number | null
  address_line1_col: number | null
  postal_code_col: number | null
  city_col: number | null
  employment_start_col: number | null
  /** Slutdatum: a fixed-term or notice period's last day (PAXml avgdatum). */
  employment_end_col: number | null
  employment_degree_col: number | null
  salary_type_col: number | null
  monthly_salary_col: number | null
  hourly_rate_col: number | null
  tax_table_col: number | null
  tax_column_col: number | null
  municipality_col: number | null
  clearing_number_col: number | null
  bank_account_col: number | null
  vacation_days_col: number | null
  hours_per_week_col: number | null
  /** Cutover (ingående saldon) columns: a value in any makes the row carry a block. */
  ytd_gross_col: number | null
  ytd_tax_col: number | null
  ytd_net_col: number | null
  vacation_paid_days_remaining_col: number | null
  cutover_date_col: number | null
  /** 0-1 confidence score for the detection */
  confidence: number
}

/** CreateEmployeeSchema input, as assembled from one file row. */
export interface EmployeeImportPayload {
  first_name: string
  last_name: string
  /** 12 digits when the cell parsed; the cell as written otherwise (the row is invalid). */
  personnummer: string
  employee_number?: string
  employment_type: 'employee'
  personnel_category: 'arbetare' | 'tjansteman'
  employment_start: string
  employment_end?: string
  employment_degree: number
  hours_per_week: number
  workdays_per_week: number
  salary_type: 'monthly' | 'hourly'
  monthly_salary?: number
  hourly_rate?: number
  tax_table_number?: number
  tax_column: number
  tax_municipality?: string
  clearing_number?: string
  bank_account_number?: string
  vacation_days_per_year: number
  email?: string
  phone?: string
  address_line1?: string
  postal_code?: string
  city?: string
}

/** The payload keys a row's own cells gave a value (an update writes only these). */
export type EmployeeImportStatedField = Exclude<keyof EmployeeImportPayload, 'personnummer' | 'employment_type'>

/**
 * OpeningBalancesFieldsSchema input for the cutover block: the brytdatum and
 * only the saldon the row's cells give. A new employee gets the schema's
 * zero for the rest; an existing one keeps what it has.
 */
export interface EmployeeOpeningBalancesPayload {
  cutover_date: string
  ytd_gross?: number
  ytd_tax?: number
  ytd_net?: number
  vacation_paid_days_remaining?: number
}

/** A single parsed row from the employee register file. */
export interface ParsedEmployeeRow {
  row_index: number
  /** First and last name, for the review table and the result's error rows. */
  name: string
  /** YYYYMMDD-XXXX for the review step; the full number rides in `employee`. */
  personnummer_masked: string
  employee: EmployeeImportPayload
  stated: EmployeeImportStatedField[]
  opening_balances: EmployeeOpeningBalancesPayload | null
  is_valid: boolean
  validation_errors: string[]
  /**
   * The errors in validation_errors about the folkbokföringskommun and the
   * skattetabell (a PAXml file names neither kommun nor, often, a table).
   * Picking a kommun in the review step settles them and drops these.
   */
  tax_place_errors: string[]
}

/** Parsed row + the existing employee it is, annotated by the parse route. */
export interface AnnotatedEmployeeRow extends ParsedEmployeeRow {
  /** The employee with the row's personnummer, if the company has one. */
  duplicate_match: {
    employee_id: string
    matched_by: 'personnummer'
    existing_name: string
  } | null
  /** Review step only: the kommun was picked there (picked-kommun.ts). */
  kommun_picked?: boolean
  /** Review step only: the skattetabell came from the picked kommun, not the file. */
  kommun_table_derived?: boolean
}

/** One row as posted to the execute route. */
export interface EmployeeImportExecuteRow {
  row_index: number
  name: string
  employee: EmployeeImportPayload
  stated: EmployeeImportStatedField[]
  opening_balances: EmployeeOpeningBalancesPayload | null
}

/** Result of executing the employee import. */
export interface EmployeeImportExecuteResult {
  success: boolean
  created: number
  updated: number
  skipped: number
  failed: number
  errors: { row_index: number; name: string; reason: string }[]
  /** Employees whose ingående saldon were written. */
  opening_balances_set: number
  warnings: string[]
  notices: ImportNotice[]
}
