import type { SupplierType } from '@/types'
import type { ImportNotice } from '@/lib/import/notices'
import type { RegisterMatchKey } from '@/lib/import/shared/register-match'
import type { TypeStated } from '@/lib/import/shared/stated-fields'

/** Result of auto-detecting columns in a supplier register file. */
export interface DetectedSupplierColumns {
  name_col: number
  org_number_col: number | null
  supplier_type_col: number | null
  email_col: number | null
  phone_col: number | null
  address_line1_col: number | null
  address_line2_col: number | null
  postal_code_col: number | null
  city_col: number | null
  country_col: number | null
  vat_number_col: number | null
  bankgiro_col: number | null
  plusgiro_col: number | null
  clearing_number_col: number | null
  bank_account_col: number | null
  iban_col: number | null
  bic_col: number | null
  payment_terms_col: number | null
  default_currency_col: number | null
  notes_col: number | null
  /** 0-1 confidence score for the detection */
  confidence: number
}

/** A single parsed row from the supplier register file. */
export interface ParsedSupplierRow {
  row_index: number
  name: string
  /** Read from the file, or filled in when it gives none (see supplier_type_stated). */
  supplier_type: SupplierType
  /**
   * What the row states (lib/import/shared/stated-fields.ts): of the type,
   * 'type' when its cell in a type column names one or the user picks one in
   * the review step, 'business' when the cell says only that the supplier is
   * a company (a word like Företag), null when it says nothing;
   * country_stated, the row's cell in a country column has a value;
   * default_currency_stated, its cell in a currency column names a currency
   * the register knows. What the row does not state is filled in (the type
   * from classifySupplier, SE, SEK) for a new supplier only: an update keeps
   * the supplier's own.
   */
  supplier_type_stated: TypeStated
  country_stated: boolean
  default_currency_stated: boolean
  org_number: string | null
  email: string | null
  phone: string | null
  address_line1: string | null
  address_line2: string | null
  postal_code: string | null
  city: string | null
  country: string
  vat_number: string | null
  bankgiro: string | null
  plusgiro: string | null
  /** The two halves of a bank account; a clearing number never comes without its account. */
  clearing_number: string | null
  account_number: string | null
  iban: string | null
  bic: string | null
  /** Null when the file gives none. */
  default_payment_terms: number | null
  default_currency: string
  notes: string | null
  is_valid: boolean
  validation_errors: string[]
}

/** Supplier-row + dedup annotation produced by the API route. */
export interface AnnotatedSupplierRow extends ParsedSupplierRow {
  duplicate_match: {
    supplier_id: string
    /** Never 'customer_number': suppliers have no number column. */
    matched_by: RegisterMatchKey
    existing_name: string
  } | null
  /**
   * Same name as an existing supplier and nothing else matched
   * (lib/import/shared/register-match.ts). Only a suggestion: the review step
   * asks the user, who sets `confirmed_duplicate_of`. Absent in a response
   * from before this field existed.
   */
  possible_duplicate?: {
    supplier_id: string
    existing_name: string
  } | null
  /** Set in the review step when the user says the row is that supplier. */
  confirmed_duplicate_of?: string | null
}

/** Full result from parsing a supplier register file. */
export interface SupplierImportParseResult {
  filename: string
  sheet_name: string
  total_rows: number
  detected_columns: DetectedSupplierColumns
  headers: string[]
  preview_rows: string[][]
  rows: AnnotatedSupplierRow[]
  duplicate_count: number
  warnings: string[]
  /** Structured twins of `warnings` (lib/import/notices.ts). */
  notices?: ImportNotice[]
}


/** Result of executing the supplier import. */
export interface SupplierImportExecuteResult {
  success: boolean
  created: number
  updated: number
  skipped: number
  failed: number
  errors: { row_index: number; name: string; reason: string }[]
}
