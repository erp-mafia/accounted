import { isBasInternalAccount } from '@/lib/bookkeeping/result-account-ranges'
import { isZeroOre, roundOre, sumOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import type { TrialBalanceRow } from '@/types'

/** What the books themselves may be apart: a result moved to equity in whole kronor, by hand or by a previous system. */
export const ROUNDING_TOLERANCE_KR = 2

/**
 * Whether two amounts behind an income tax return agree. Both are the books'
 * own, with their öre.
 *
 * Every row of the form is in whole kronor and drops its own öre ("Ange belopp
 * i hela kronor"), so the rows add up to as much as a krona per row from the
 * books: SKV 294, "Bortse från eventuella avrundningsfel som därvid kan
 * uppstå". Five cost rows are enough for 3 kr in a year that ties to the öre,
 * so a check on the filed rows refuses years with nothing wrong, and can hide
 * a real difference as well.
 */
export function agreesInBooks(a: number, b: number): boolean {
  return Math.abs(roundOre(a - b)) <= ROUNDING_TOLERANCE_KR
}

/**
 * An amount a check compared, for its text. With its öre: in whole kronor two
 * amounts 2,50 kr apart can read as 1 kr apart, or as the same. Plus 0, since
 * an empty account read with its sign turned is -0, which prints as a loss.
 */
export function comparedAmount(amount: number): string {
  return formatCurrency(roundOre(amount) + 0, 'SEK', { minimumFractionDigits: 2 })
}

const difference = (a: number, b: number): string =>
  `Differensen är ${comparedAmount(Math.abs(roundOre(a - b)))}, före avrundning till hela kronor.`

/** Why the balance sheet behind INK2R or INK3R does not tie, or null when it does. Amounts with their öre. */
export function checkBalanceWarning(totalAssets: number, totalEquityLiabilities: number): string | null {
  if (agreesInBooks(totalAssets, totalEquityLiabilities)) return null
  if (totalAssets <= 0 && totalEquityLiabilities <= 0) return null
  return `Balansräkningen är inte i balans. Tillgångar: ${comparedAmount(totalAssets)}, eget kapital och skulder: ${comparedAmount(totalEquityLiabilities)}. ${difference(totalAssets, totalEquityLiabilities)}`
}

/** Why the result behind INK2R or INK3R is not the one the bokslut booked on `account`, or null when it is. Amounts with their öre. */
export function checkResultWarning(result: number, booked: number, account: string): string | null {
  if (agreesInBooks(result, booked)) return null
  return `Årets resultat enligt resultaträkningen (${comparedAmount(result)}) stämmer inte med det bokförda resultatet på konto ${account} (${comparedAmount(booked)}). ${difference(result, booked)}`
}

/**
 * What to say in place of checkResultWarning when the resultatavslut did put
 * the whole result into equity (resultMovedToEquity, ./result-in-equity.ts):
 * the account is worth a look, and does not stop the form. Amounts with their öre.
 */
export function closingAccountWarning(result: number, booked: number, account: string): string {
  const movedOn = isZeroOre(booked)
  return `Konto ${account} står på ${comparedAmount(booked)}, men årets resultat är ${comparedAmount(result)}. Bokslutet har fört hela resultatet till ${
    movedOn ? 'ett annat konto för eget kapital' : 'eget kapital'
  }, så det hindrar inte deklarationen.${movedOn ? '' : ' Skillnaden kan vara förra årets resultat som står kvar på kontot, eller en omföring inom eget kapital.'}`
}

/**
 * Why a closed year's balance sheet does not have årets resultat right: its
 * resultatavslut moved some of it into equity, or none (a year closed in a
 * previous system), or moved it twice. `unclosedResult` is what is left on the
 * result accounts. The totals on the page have it added back, so no other
 * check says so.
 */
export function resultLeftWarning(unclosedResult: number): string | null {
  if (agreesInBooks(unclosedResult, 0)) return null
  return `Räkenskapsåret är stängt men ${comparedAmount(unclosedResult)} finns kvar på resultatkontona, så årets resultat är inte rätt fört till eget kapital. Kontrollera bokslutet innan deklarationen lämnas in.`
}

/**
 * Why the form stops when 899x moved another amount to eget kapital than the
 * year's result, in a verifikat that books something else too, such as the
 * tax (resultInEquity's `partTransferred`, ./result-in-equity.ts). The balance
 * sheet ties on what it left, so this says what is wrong in its place. Amounts
 * with their öre, credit-positive.
 */
export function partialTransferWarning(moved: number, unclosedResult: number): string {
  return `Årets resultat är ${comparedAmount(moved + unclosedResult)}, men ${comparedAmount(moved)} har förts till eget kapital genom konto 8990-8999, så ${comparedAmount(unclosedResult)} finns kvar på resultatkontona. Kontrollera omföringen av årets resultat innan deklarationen lämnas in.`
}

/**
 * Why INK2R, INK3R or the NE-bilaga lacks what BAS class 9 holds, or null when
 * it lacks nothing. Class 9 is for internal accounting, which no row of the
 * form takes: booked against one another its accounts net to zero, and the form
 * is right without them. A balance against classes 1-8, such as a cost moved to
 * 9010 without its motkonto or a previous system's 9999 observation account, is
 * missing from the form, and its balance sheet or its result is off by it.
 * Debit-positive. Our resultatavslut never books on class 9, but one from
 * another system may have closed it with the result: the rows from before the
 * closing hold it either way.
 */
export function class9Warning(rows: readonly TrialBalanceRow[]): string | null {
  const held = rows
    .filter((row) => isBasInternalAccount(row.account_number))
    .map((row) => ({ row, balance: roundOre((Number(row.closing_debit) || 0) - (Number(row.closing_credit) || 0)) }))
    .filter(({ balance }) => !isZeroOre(balance))
  if (agreesInBooks(sumOre(held.map(({ balance }) => balance)), 0)) return null
  const accounts = held.map(({ row, balance }) => `${row.account_number} ${row.account_name} (${comparedAmount(balance)})`)
  return `${accounts.length === 1 ? 'Konto' : 'Kontona'} ${accounts.join(', ')} i klass 9 kommer inte med i deklarationen, så den stämmer inte med bokföringen. Klass 9 är för intern redovisning: bokför om beloppet till det konto där det hör hemma.`
}

/**
 * The text for a year whose income statement was emptied (emptiedIncomeStatement,
 * ./result-in-equity.ts), or null. The balance sheet and the result tie on what
 * is left, so no other check says so.
 */
export function emptiedIncomeStatementWarning(
  emptied: { booked: number; left: number } | null,
  closingAccount: string,
): string | null {
  if (!emptied) return null
  return `Resultatkonton med ${comparedAmount(emptied.booked)} bokfört under året står på noll, och de övriga har ${comparedAmount(emptied.left)} kvar. Deklarationen får då inga belopp från de tömda kontona. Det händer bland annat när ett bokslutsverifikat tömmer kontona mot något annat än bara konto ${closingAccount}. Kontrollera bokslutet innan deklarationen lämnas in.`
}
