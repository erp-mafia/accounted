import type { ResponseWarning } from '@/lib/api/v1/response'
import { stockholmYearMonth } from '@/lib/dates/iso'
import { salaryTaxColumn, taxColumnAgeLimit } from './tax-column'
import { needsTaxTable } from './tax-table-rule'

/**
 * The tax column of a new employee created through the API or MCP, where no
 * form asks for it. The column the caller names is kept. Left out, it is the
 * one for salary at the person's age (salaryTaxColumn), as in the employee
 * import; a number that gives no possible birth year keeps column 1.
 *
 * The warning says which column was chosen and why, so that the caller can
 * correct it. It is absent for a named column, for the ordinary column 1, and
 * for column 3 where no tax table is used (sidoinkomst, F-skatt): the column
 * then withholds nothing. It never repeats the personnummer.
 */
export function resolveTaxColumn(
  fields: { tax_column?: number } & Parameters<typeof needsTaxTable>[0],
  personnummer: string,
  now: Date = new Date(),
): { tax_column: number; warning?: ResponseWarning } {
  if (fields.tax_column !== undefined) return { tax_column: fields.tax_column }

  const year = stockholmYearMonth(now).year
  const age = taxColumnAgeLimit(year)
  const column = salaryTaxColumn(personnummer, year)
  if (column === null) {
    return {
      tax_column: 1,
      warning: {
        code: 'EMPLOYEE_TAX_COLUMN_UNKNOWN_AGE',
        message_sv: `Ingen skattekolumn angavs, och personnumret ger inget möjligt födelseår. Kolumn 1 valdes, som gäller lön till den som inte hade fyllt ${age} år vid årets ingång. Kontrollera personnumret.`,
        message_en: `No tax_column was given, and the personnummer gives no possible birth year. Column 1 was chosen, which is for salary to a person who had not turned ${age} when the year began. Check the personnummer.`,
      },
    }
  }
  if (column === 1 || !needsTaxTable(fields)) return { tax_column: column }
  return {
    tax_column: column,
    warning: {
      code: 'EMPLOYEE_TAX_COLUMN_SENIOR',
      message_sv: `Ingen skattekolumn angavs. Personen hade fyllt ${age} år vid årets ingång, så kolumn 3 valdes, som gäller lön. Gäller det pension, ändra skattekolumnen till 2.`,
      message_en: `No tax_column was given. The person had turned ${age} when the year began, so column 3 was chosen, which is for salary. If it is a pension, set tax_column to 2.`,
    },
  }
}
