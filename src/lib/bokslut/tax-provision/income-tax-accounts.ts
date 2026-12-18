import { INK2R_ACCOUNT_MAPPINGS, isAccountInMapping } from '@/lib/reports/ink2/account-mappings'

/** SRU code of INK2R 3.25 Skatt på årets resultat, the amount INK2S 4.3a adds back. */
const INCOME_TAX_SRU_CODE = '7528'

/**
 * True for an income-tax account: one INK2 reads into 3.25 Skatt på årets
 * resultat and adds back on INK2S 4.3a (BAS 8900-8989; 899x is årets
 * resultat). Read from the INK2 mapping, so the bolagsskatt and
 * periodiseringsfond base and the declaration use one definition.
 */
export function isIncomeTaxAccount(accountNumber: string): boolean {
  const mapping = INK2R_ACCOUNT_MAPPINGS.find((m) => m.sruCode === INCOME_TAX_SRU_CODE)
  if (!mapping) throw new Error(`INK2R mapping ${INCOME_TAX_SRU_CODE} (Skatt på årets resultat) is missing`)
  return isAccountInMapping(accountNumber, mapping)
}

/**
 * True for an account that holds the year's own income tax as booked: BAS
 * 8910 Skatt som belastar årets resultat and its underkonton 8911-8919 (BAS
 * 2026 lists 8910 as a huvudkonto; an underkonto belongs to it). Not 8920
 * Skatt på grund av ändrad beskattning, 8930 Restituerad skatt, 8940
 * Uppskjuten skatt or 8980 Övriga skatter, which INK2 3.25 also holds.
 *
 * What these accounts hold is what the bokslut counts as bolagsskatt already
 * booked (getBookedBolagsskatt) and what the INK2 check compares with the
 * declared överskott. The result before tax leaves every income-tax account
 * out, so a tax booked here and not read as booked would be proposed again.
 */
export function isYearTaxAccount(accountNumber: string): boolean {
  return /^891\d$/.test(accountNumber)
}
