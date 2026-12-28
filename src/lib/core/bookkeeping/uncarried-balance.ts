import { isZeroOre, roundOre, sumOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import type { TrialBalanceRow } from '@/types'

/** How many accounts the sentence names before it counts the rest. */
const ACCOUNTS_NAMED = 8

const kronor = (amount: number) => formatCurrency(amount, 'SEK', { minimumFractionDigits: 2 })

/**
 * Why a year cannot be closed for what it holds outside classes 1-8, or null
 * when it can.
 *
 * The close moves classes 3-8 to equity and opens the next year on classes 1-2.
 * An account in class 9 (internredovisning) or 0 is in neither, so what those
 * accounts hold together is missing from the next year's ingående balans, which
 * then does not balance and is refused, after the year has been closed for
 * good. Booked against one another they net to zero and nothing is missing.
 */
export function uncarriedBalanceMessage(
  rows: readonly Pick<TrialBalanceRow, 'account_number' | 'account_name' | 'account_class' | 'closing_debit' | 'closing_credit'>[],
): string | null {
  const held = rows
    .filter((row) => !(row.account_class >= 1 && row.account_class <= 8))
    .map((row) => ({ row, balance: roundOre(row.closing_debit - row.closing_credit) }))
    .filter(({ balance }) => !isZeroOre(balance))
  const net = sumOre(held.map(({ balance }) => balance))
  if (isZeroOre(net)) return null

  const named = held
    .slice(0, ACCOUNTS_NAMED)
    .map(({ row, balance }) => `${row.account_number} ${row.account_name} (${kronor(balance)})`)
    .join(', ')
  const more = held.length > ACCOUNTS_NAMED ? ` och ${held.length - ACCOUNTS_NAMED} konton till` : ''
  const subject = held.length === 1
    ? `Konto ${named} ligger utanför klass 1-8 och är inte noll.`
    : `Kontona ${named}${more} ligger utanför klass 1-8 och är tillsammans ${kronor(net)}, inte noll.`
  return `${subject} Beloppet följer inte med till nästa år, så nästa års ingående balans går inte ihop. ` +
    `Bokför om ${kronor(Math.abs(net))} till det konto i klass 1-8 där beloppet hör hemma innan bokslutet.`
}
