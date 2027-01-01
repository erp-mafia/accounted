/**
 * Employees whose skattetabell number is their kommun's for last year.
 *
 * The number is saved when the kommun is picked and then stays, while the
 * kommun's tax rate, which it comes from, is decided for one year at a time
 * (SFL 55 kap. 8 §, SFF 13 kap. 5 §). At the turn of the year a kommun can
 * get another table, and the run goes on withholding by the old one.
 *
 * The run says so and changes nothing: what applies is Skatteverket's decision
 * for the person (SFL 11 kap. 16 §), which can name another table than the
 * kommun's own, for example for a member of a church with a church fee. The
 * kommun's tables are read without that fee, so the warning asks for a look at
 * the decision, and a number that only the fee makes last year's is not found.
 * During January the table used last may still be used (the same provision,
 * second paragraph).
 */
import { isJamkningValid } from './calculation-engine'
import type { BilingualWarning } from './entered-hours-warnings'
import { kommunTableNumbers, normalizeKommunName } from './kommun-tables'
import { needsTaxTable, type TaxTableFacts } from './tax-table-rule'

export interface TaxTableEmployee extends TaxTableFacts {
  first_name: string
  last_name: string
  tax_municipality?: string | null
  tax_table_number?: number | null
  jamkning_percentage?: number | null
  jamkning_valid_from?: string | null
  jamkning_valid_to?: string | null
}

export interface LastYearsTaxTable {
  name: string
  kommun: string
  onFile: number
  thisYear: number
}

/** A-skatt reads a table, and so does FA-skatt with a number on file: the engine then withholds as for A-skatt. */
function readsTaxTable(employee: TaxTableEmployee): boolean {
  return needsTaxTable(employee.f_skatt_status === 'fa_skatt' ? { ...employee, f_skatt_status: 'a_skatt' } : employee)
}

/**
 * Those paid on `paymentDate` whose tax is read from a table, whose number is
 * not their kommun's in the payment year, and was last year's. A number that
 * was neither was chosen for the person and is left alone, and so is a kommun
 * Skatteverket does not list. Throws when Skatteverket does not answer.
 */
export async function lastYearsTaxTables(
  employees: readonly TaxTableEmployee[],
  paymentDate: string,
): Promise<LastYearsTaxTable[]> {
  const year = Number(paymentDate.slice(0, 4))
  const withKommun = employees.flatMap((employee) => {
    const kommun = employee.tax_municipality?.trim()
    const onFile = employee.tax_table_number
    if (!kommun || !onFile || !readsTaxTable(employee)) return []
    const jamkning =
      employee.jamkning_percentage != null &&
      isJamkningValid(employee.jamkning_valid_from ?? null, employee.jamkning_valid_to ?? null, paymentDate)
    return jamkning ? [] : [{ name: `${employee.first_name} ${employee.last_name}`, kommun, onFile }]
  })
  if (withKommun.length === 0) return []

  const now = await kommunTableNumbers(year)
  const other = withKommun.flatMap((employee) => {
    const thisYear = now.get(normalizeKommunName(employee.kommun))
    return thisYear === undefined || thisYear === employee.onFile ? [] : [{ ...employee, thisYear }]
  })
  if (other.length === 0) return []

  const before = await kommunTableNumbers(year - 1)
  return other.filter((employee) => before.get(normalizeKommunName(employee.kommun)) === employee.onFile)
}

export function lastYearsTaxTableWarning(found: readonly LastYearsTaxTable[], paymentDate: string): BilingualWarning | null {
  if (found.length === 0) return null
  const year = Number(paymentDate.slice(0, 4))
  const january = paymentDate.slice(5, 7) === '01'
  const names = (instead: string) =>
    found.map((e) => `${e.name} (${e.kommun}: ${e.thisYear} ${instead} ${e.onFile})`).join(', ')
  return {
    sv:
      `Kommunens skattesats ger en annan skattetabell ${year} än ${year - 1}: ${names('i stället för')}. ` +
      'Jämför Skattetabell på den anställda med beskedet från Skatteverket, där kyrkoavgift kan ge en annan tabell än kommunens. ' +
      'Stämmer numret inte, ändra det och beräkna om.' +
      (january ? ' I januari får förra årets tabell fortfarande användas.' : ''),
    en:
      `The municipality's tax rate gives another tax table in ${year} than in ${year - 1}: ${names('instead of')}. ` +
      "Compare Tax table on the employee with the notice from Skatteverket, where a church fee can give another table than the municipality's. " +
      'If the number is not right, change it and calculate again.' +
      (january ? " In January last year's table may still be used." : ''),
  }
}
