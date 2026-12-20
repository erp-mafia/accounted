import { extractBirthDate } from './personnummer-format'

/**
 * Skattetabell columns (1-6) per Skatteverket. The numbering matches the
 * column order in the imported tax-table data (lib/salary/tax-tables-fallback.ts)
 * and the project payroll reference (.claude/skills/swedish-payroll/references/tax-tables.md).
 */
export interface TaxColumnOption {
  value: number
  /** Short label for the select option. */
  label: string
  /** One-line clarification shown under the select / in the option. */
  description: string
}

/**
 * The age that separates the columns of an income year's tax tables: whether
 * the person had turned it when the year began. Skatteverket states it in the
 * year's technical description (SKV 433): 66 in edition 36 (2026), 67 in
 * edition 37 (2027), for every column but 5. The law behind it is IL 63 kap 3 a §
 * and 67 kap 7-8 §§, the latter at 67 from 2027 by SFS 2026:2175.
 *
 * Not the age limit for reduced arbetsgivaravgifter, which became 67 a year
 * earlier and is read from the payroll config (avgift-tier.ts).
 */
export function taxColumnAgeLimit(year: number): number {
  return year >= 2027 ? 67 : 66
}

/** The six columns as the tax tables of `year` draw them. */
export function taxColumnOptions(year: number): TaxColumnOption[] {
  const age = taxColumnAgeLimit(year)
  return [
    { value: 1, label: `Anställd under ${age} år`, description: 'Standard: det vanligaste valet' },
    { value: 2, label: `Pensionär ${age}+ år`, description: `Pension till den som fyllt ${age} år vid årets ingång` },
    { value: 3, label: `Anställd ${age}+ år`, description: 'Lön med förhöjt jobbskatteavdrag' },
    { value: 4, label: `Sjuk- eller aktivitetsersättning, under ${age} år`, description: 'Ersättning från Försäkringskassan' },
    { value: 5, label: 'Kolumn 5 (särskilda fall)', description: 'Andra pensionsgrundande ersättningar än lön, till exempel a-kassa' },
    { value: 6, label: `Pension under ${age} år`, description: `Pension till den som inte fyllt ${age} år vid årets ingång` },
  ]
}

export function getTaxColumnOption(value: number, year: number): TaxColumnOption | undefined {
  return taxColumnOptions(year).find((o) => o.value === value)
}

/**
 * Whether the person had turned the year's age limit when the year began; null
 * when the number gives no possible birth year.
 */
function hadTurnedAgeLimit(personnummer: string, year: number): boolean | null {
  const digits = personnummer.replace(/\D/g, '')
  if (digits.length < 8) return null

  const { year: birthYear } = extractBirthDate(personnummer)
  if (!birthYear || birthYear < 1900 || birthYear > year) return null

  // Born in (year - limit) or later means they had not turned the limit by
  // Jan 1 of `year`.
  return birthYear < year - taxColumnAgeLimit(year)
}

/**
 * Derive the tax column for a salaried EMPLOYEE from their birth year.
 *
 * Only the unambiguous, dominant case is auto-derived: an employee who has NOT
 * turned the year's age limit (taxColumnAgeLimit) by the start of the income
 * year → column 1. The age at the start of the year follows from the birth year
 * alone (born 1960 or later = column 1 for both 2026 and 2027), so we compare
 * birth year, not exact date.
 *
 * At the age limit and above the column is genuinely ambiguous from age alone:
 * column 2 (pension) vs column 3 (working senior with förhöjt jobbskatteavdrag)
 * depends on the income type, which the system can't infer. In that case this
 * returns null and the UI asks the user to pick from the named column list.
 *
 * @param personnummer Full (YYYYMMDDNNNN) or masked (YYYYMMDD-XXXX): only the
 *                      leading 8 birthdate digits are used.
 * @param year         The income/payment year the column applies to.
 * @returns 1 for an employee confidently under the age limit, otherwise null.
 */
export function deriveTaxColumn(personnummer: string, year: number): number | null {
  return hadTurnedAgeLimit(personnummer, year) === false ? 1 : null
}

/**
 * The column for SALARY, where the caller knows that salary is what is paid:
 * 1 under the year's age limit, 3 for a person who had turned it. Null when the
 * number gives no possible birth year.
 */
export function salaryTaxColumn(personnummer: string, year: number): 1 | 3 | null {
  const turned = hadTurnedAgeLimit(personnummer, year)
  if (turned === null) return null
  return turned ? 3 : 1
}
