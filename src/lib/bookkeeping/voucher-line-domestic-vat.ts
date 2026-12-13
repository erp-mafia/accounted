import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { formatAmountInput, roundOre } from '@/lib/money'
import { netVat, rateOfStatedVat, splitGrossVat } from './gross-split'
import { generateInputVatLine, vatAccountNature } from './vat-entries'
import {
  reverseChargeAccountConflict,
  vatCodeRuleForAccount,
  type VoucherLineVatRate,
  type VoucherVatCodeLine,
  type VoucherVatCodeRowLookup,
} from './voucher-line-vat-code'

/**
 * Svensk moms on a konteringsrad in the verifikat form: 25, 12 or 6 % picked
 * in the same menu as the reverse-charge momskod (./voucher-line-vat-code.ts).
 *
 * A reverse-charge code is derived: its lines net to zero and follow the row.
 * Domestic moms is inside what the row pays, so a pick here rewrites the
 * lines once instead: the row keeps the net, and the moms becomes an ordinary
 * row on 2641 directly under it. Together they are the amount the row had, so
 * the verifikat balances as it did before. The moms row stays editable: the
 * moms to deduct is the one the underlag states, which can be an öre off, or
 * less than all of it (representation).
 *
 * Nothing is stored about the pick. Which rate a row has is read back from
 * where the moms row stands and from the two amounts (ownVat), so it is the
 * same for a row split here, a proposal that came with its moms, a saved draft
 * and a Kopiera copy.
 */

/** Ingående moms, 2641: the account generateInputVatLine books. */
const INPUT_VAT_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'input_vat')

/** The form's line as this module reads and writes it. */
export interface DomesticVatLine extends VoucherVatCodeLine {
  line_description?: string
  amount_in_currency?: number
}

/**
 * What the menu may offer on a row:
 *  - ready: the rates can be picked. `rate` is the one the row has now, with
 *    its moms on the row at `vatIndex`; both null when it has none.
 *  - no_amount: there is nothing to split yet.
 *  - vat_elsewhere: the verifikat already books a purchase's moms on a row
 *    that is no cost row's own. Splitting this row too would still balance and
 *    could deduct the moms twice, so no rate is offered.
 */
export type DomesticVatState =
  | { status: 'ready'; rate: VoucherLineVatRate | null; vatIndex: number | null }
  | { status: 'no_amount' }
  | { status: 'vat_elsewhere' }

type Side = 'debit_amount' | 'credit_amount'

/** The side the line has its amount on, and the amount; null without one. */
function amountOf(line: DomesticVatLine): { side: Side; amount: number } | null {
  const debit = roundOre(parseFloat(line.debit_amount) || 0)
  if (debit > 0) return { side: 'debit_amount', amount: debit }
  const credit = roundOre(parseFloat(line.credit_amount) || 0)
  return credit > 0 ? { side: 'credit_amount', amount: credit } : null
}

/** The rate `vatLine` is nearest to as the moms of `costLine` (rateOfStatedVat, within a krona), or null. */
function nearRate(costLine: DomesticVatLine, vatLine: DomesticVatLine | undefined): VoucherLineVatRate | null {
  if (vatLine?.account_number !== INPUT_VAT_ACCOUNT || vatLine.amount_in_currency != null) return null
  const cost = amountOf(costLine)
  const vat = amountOf(vatLine)
  return cost && vat && cost.side === vat.side ? rateOfStatedVat(vat.amount, cost.amount) : null
}

/** A split takes the moms out of the gross, so it can sit an öre from the moms on the net. */
const ONE_ORE = 0.01

/** The same to the öre: near a rate of this cost is as likely another cost's moms. */
function exactRate(costLine: DomesticVatLine, vatLine: DomesticVatLine | undefined): VoucherLineVatRate | null {
  const rate = nearRate(costLine, vatLine)
  if (!rate || !vatLine) return null
  const gap = (amountOf(vatLine)?.amount ?? 0) - netVat(amountOf(costLine)?.amount ?? 0, rate)
  return roundOre(Math.abs(gap)) <= ONE_ORE ? rate : null
}

/**
 * The moms row of the cost row at `index`, and its rate, or null. A wrong
 * answer would fold one cost's moms into another, so it is given in two cases:
 *
 *  - the two are the only rows on their side: the moms can be no other row's,
 *    wherever it stands (a bank proposal puts it after the bank row), also
 *    when it was corrected to the underlag.
 *  - the moms row is directly under the cost row, where a pick puts it, and is
 *    its moms to the öre, and is not just as well the moms of another row that
 *    has none under it: 120 is 25 % of 480 and 12 % of 1 000.
 */
function ownVat(lines: readonly DomesticVatLine[], index: number): { rate: VoucherLineVatRate; vatIndex: number } | null {
  const side = amountOf(lines[index])?.side
  const others = lines.flatMap((line, i) => (i !== index && amountOf(line)?.side === side ? [i] : []))
  if (others.length === 1) {
    const rate = nearRate(lines[index], lines[others[0]])
    return rate ? { rate, vatIndex: others[0] } : null
  }
  const vatIndex = index + 1
  const rate = exactRate(lines[index], lines[vatIndex])
  const anothers = others.some((i) =>
    exactRate(lines[i], lines[vatIndex]) !== null && exactRate(lines[i], lines[i + 1]) === null)
  return rate && !anothers ? { rate, vatIndex } : null
}

/**
 * The domestic moms of every row that can take one, by row index: the rows on
 * an ordinary cost account (vatCodeRuleForAccount's free). Absent: an account
 * with a momskod of its own, which declares another kind of purchase, and a
 * row that states its amount in another currency, which a split would leave
 * stating the whole.
 *
 * `rowOf` null: no row takes moms (the chart is not known yet, or the company
 * is not registered for moms).
 */
export function domesticVatStates(
  lines: readonly DomesticVatLine[],
  rowOf: VoucherVatCodeRowLookup | null,
): Map<number, DomesticVatState> {
  const states = new Map<number, DomesticVatState>()
  if (!rowOf) return states

  const costRows = lines.flatMap((line, index) =>
    line.amount_in_currency == null
    && vatCodeRuleForAccount(line.account_number, rowOf(line.account_number)).mode === 'free' ? [index] : [])
  const explained = new Set<number>()
  for (const index of costRows) {
    const own = lines[index].vat_code ? null : ownVat(lines, index)
    if (!own) continue
    explained.add(own.vatIndex)
    states.set(index, { status: 'ready', ...own })
  }

  const vatElsewhere = lines.some((line, index) =>
    vatAccountNature(line.account_number) === 'expense' && !explained.has(index))
  for (const index of costRows) {
    if (states.has(index)) continue
    if (vatElsewhere) states.set(index, { status: 'vat_elsewhere' })
    else if (!amountOf(lines[index])) states.set(index, { status: 'no_amount' })
    else states.set(index, { status: 'ready', rate: null, vatIndex: null })
  }
  return states
}

/**
 * Whether an account declares a purchase without svensk moms itself: its own
 * ruta 20-24, or a box outside them (import ruta 50, trepartshandel ruta 37).
 * A row moved to one takes back the moms that was split out of it. An asset or
 * any other account outside BAS class 4-6 keeps it.
 */
export function declaresPurchaseWithoutDomesticVat(account: string, rowOf: VoucherVatCodeRowLookup): boolean {
  const row = rowOf(account)
  return vatCodeRuleForAccount(account, row).mode === 'fixed' || reverseChargeAccountConflict(account, row) !== null
}

const percentOf = (rate: VoucherLineVatRate) => Math.round(rate * 100)

/** The moms row's radtext at `rate`: what it says now with the old rate replaced, or the generator's text. */
function vatText(current: string | undefined, from: VoucherLineVatRate | null, rate: VoucherLineVatRate): string {
  const kept = from === null ? '' : (current ?? '').replace(new RegExp(`\\b${percentOf(from)}(?=\\s?%)`), String(percentOf(rate)))
  return kept || (generateInputVatLine(1, rate)?.line_description ?? '')
}

/**
 * The lines after picking `rate` on the row at `index`; null takes the moms
 * back into the row. The row's amount is what was paid, moms included: moms it
 * already has is added back first, so changing 25 % to 12 % splits the same
 * total, and null restores it to the öre. A reverse-charge code on the row
 * goes: the seller charged Swedish moms, or none did.
 *
 * Nothing changes while no rate is offered (domesticVatStates), for the rate
 * the row already has, or on an amount too small to hold an öre of moms.
 *
 * `blank` makes a new row, with what the form gives every new row. A moms row
 * that is there already keeps its place and its dimensions. The row at `index`
 * never moves, so a focus on its way to it lands right: moms taken back from a
 * row above it leaves that row empty.
 */
export function pickDomesticVat<T extends DomesticVatLine>(
  lines: T[],
  index: number,
  rate: VoucherLineVatRate | null,
  rowOf: VoucherVatCodeRowLookup | null,
  blank: () => T,
): T[] {
  const state = domesticVatStates(lines, rowOf).get(index)
  if (state?.status !== 'ready' || state.rate === rate) return lines
  const row = amountOf(lines[index])
  if (!row) return lines

  const { vatIndex } = state
  const gross = roundOre(row.amount + (vatIndex === null ? 0 : amountOf(lines[vatIndex])?.amount ?? 0))
  const cost = (net: number): T => ({ ...lines[index], [row.side]: formatAmountInput(net, '.'), vat_code: undefined })
  if (rate === null) {
    return lines.flatMap((line, i) => {
      if (i === vatIndex) return i < index ? [blank()] : []
      return [i === index ? cost(gross) : line]
    })
  }

  const { net, vat } = splitGrossVat(gross, rate)
  if (!(vat > 0)) return lines
  const before = vatIndex === null ? blank() : lines[vatIndex]
  const vatRow: T = {
    ...before,
    account_number: INPUT_VAT_ACCOUNT,
    [row.side]: formatAmountInput(vat, '.'),
    line_description: vatText(before.line_description, state.rate, rate),
  }
  return lines.flatMap((line, i) => {
    if (i === index) return vatIndex === null ? [cost(net), vatRow] : [cost(net)]
    return [i === vatIndex ? vatRow : line]
  })
}
