/**
 * The read of the company_settings answers that date a company's helårsmoms
 * and its income return, for every door that dates them: the deadline
 * generator and its nightly repair, the VAT filing record and the VAT close
 * check. They sit with the company settings, so the ledger's reports read
 * them without reaching into the deadlines block.
 *
 * - income_return_required: whether a förening whose duty depends on its
 *   income files an inkomstdeklaration (./income-return-answer.ts; how it
 *   counts: answeredIncomeReturn, lib/tax/deadline-config.ts).
 * - vat_byraanstand: whether an enskild firma's byrå has byråanstånd for its
 *   helårsmoms (./vat-byraanstand.ts, SFL 36 kap. 6 §).
 *
 * The momsdeklaration reads one more the same way:
 * - vat_vmb_forenklad: whether the company applies förenklad
 *   vinstmarginalbeskattning (./vat-vmb-forenklad.ts, ML 20 kap. 14 §), which
 *   decides whether a VMB excess is carried into ruta 07 of the next period.
 *
 * Each answer keeps its own literal select, so the schema guard
 * (tests/schema/no-phantom-columns.test.ts) checks the column; what they
 * share is here.
 */

/** The answers read while their migrations may still be on their way. */
export type StatedSettingColumn = 'income_return_required' | 'vat_byraanstand' | 'vat_vmb_forenklad'

/**
 * Every company's stored answer in `column` from `read` (its rows, every
 * page), only where one is stored. A database without the column yet
 * (Vercel serves the code before CI applies the migration: Postgres 42703)
 * reads as no answers instead of failing every company's deadlines.
 */
export async function collectStatedSettings(
  column: StatedSettingColumn,
  read: () => Promise<Array<Record<string, unknown>>>,
): Promise<Map<string, boolean>> {
  let rows: Array<Record<string, unknown>>
  try {
    rows = await read()
  } catch (err) {
    if ((err as { code?: string }).code === '42703') return new Map()
    throw err
  }
  const byCompany = new Map<string, boolean>()
  for (const row of rows) {
    const value = row[column]
    if (typeof value === 'boolean' && typeof row.company_id === 'string') byCompany.set(row.company_id, value)
  }
  return byCompany
}
