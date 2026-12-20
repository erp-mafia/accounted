import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { accountClass } from '@/lib/invariants/account-number'
import { formatAmountInput, roundOre } from '@/lib/money'
import {
  resolveEffectiveVatRate,
  resolveRevenueDeclarationBox,
  type VatAccountClassificationRow,
} from '@/lib/reports/vat-revenue-accounts'
import { netVat, rateOfStatedVat, splitGrossVat, statedVatFitsRate, treatmentForRate } from './gross-split'
import { getOutputVatAccount } from './invoice-accounts'
import { isBalanceSheetAccount } from './result-account-ranges'
import { generateInputVatLine, vatAccountNature } from './vat-entries'
import {
  isVoucherLineVatRate,
  reverseChargeAccountConflict,
  vatCodeRuleForAccount,
  VOUCHER_LINE_VAT_RATES,
  type VoucherLineVatRate,
  type VoucherVatCodeAccountRow,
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
 * row directly under it. Together they are the amount the row had, so the
 * verifikat balances as it did before. The moms row stays editable: the moms
 * is the one the underlag states, which can be an öre off, or, on a purchase,
 * less than all of it (representation).
 *
 * Two kinds of row take it (DomesticVatKind). A purchase on an ordinary cost
 * account gets ingående moms on 2641. A sale on an account the momsdeklaration
 * reads in ruta 05 gets utgående moms on 2611, 2621 or 2631 by rate, the
 * accounts its ruta 10, 11 and 12 sum; such an account's own rate is picked
 * for it when the account is chosen (domesticVatAfterAccountChange).
 *
 * Nothing is stored about the pick. Which rate a row has is read back from
 * where the moms row stands and from the two amounts (ownVat), so it is the
 * same for a row split here, a proposal that came with its moms, a saved draft
 * and a Kopiera copy.
 */

/** Ingående moms, 2641: the account generateInputVatLine books. */
const INPUT_VAT_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'input_vat')

/** Utgående moms on a sale inside Sweden by rate (getOutputVatAccount): 2611, 2621, 2631. */
const SALE_VAT_ACCOUNT = new Map<VoucherLineVatRate, string>(
  VOUCHER_LINE_VAT_RATES.flatMap((rate) => {
    const treatment = treatmentForRate(rate)
    return treatment ? [[rate, getOutputVatAccount(treatment)] as const] : []
  }),
)
const SALE_VAT_RATE = new Map([...SALE_VAT_ACCOUNT].map(([rate, account]) => [account, rate]))

/** The form's line as this module reads and writes it. */
export interface DomesticVatLine extends VoucherVatCodeLine {
  line_description?: string
  amount_in_currency?: number
  /**
   * The sale row's moms was split at its account's own rate by the form
   * (domesticVatAfterAccountChange), not picked in the menu or brought by an
   * invoice or a proposal: it follows the account to another sales account.
   * Never stored or sent.
   */
  vat_by_account?: boolean
}

/**
 * Which moms a row takes: a purchase's ingående moms (an ordinary cost
 * account, vatCodeRuleForAccount's free) or a sale's utgående moms (an
 * account whose sales the declaration puts in ruta 05). Null for any other
 * row.
 */
export type DomesticVatKind = 'purchase' | 'sale'

/**
 * What the menu may offer on a row:
 *  - ready: the rates can be picked. `rate` is the one the row has now, with
 *    its moms on the row at `vatIndex`; both null when it has none.
 *  - no_amount: there is nothing to split yet.
 *  - vat_elsewhere: the verifikat already books moms of the row's kind on a
 *    row that is no such row's own. Splitting this row too would still
 *    balance and could book the moms twice, so no rate is offered.
 */
export type DomesticVatState =
  | { status: 'ready'; rate: VoucherLineVatRate | null; vatIndex: number | null }
  | { status: 'no_amount' }
  | { status: 'vat_elsewhere' }

type Side = 'debit_amount' | 'credit_amount'

/** A sales account: BAS class 3. */
const isSalesAccount = (account: string) => accountClass(account) === 3

/** The chart row as the declaration's revenue reading takes it. */
function classification(account: string, row: VoucherVatCodeAccountRow | null | undefined): VatAccountClassificationRow {
  return {
    account_number: account,
    account_name: row?.account_name ?? '',
    default_vat_rate: row?.default_vat_rate ?? null,
    default_vat_treatment: row?.default_vat_treatment ?? null,
  }
}

/** Whether the declaration puts a sale on the account in ruta 05 (resolveRevenueDeclarationBox). */
function isDomesticSaleAccount(account: string, row: VoucherVatCodeAccountRow | null | undefined): boolean {
  return isSalesAccount(account) && resolveRevenueDeclarationBox(classification(account, row)) === '05'
}

/** See DomesticVatKind. `row` is the account's chart row. */
export function domesticVatKind(account: string, row: VoucherVatCodeAccountRow | null | undefined): DomesticVatKind | null {
  if (vatCodeRuleForAccount(account, row).mode === 'free') return 'purchase'
  return isDomesticSaleAccount(account, row) ? 'sale' : null
}

/**
 * The rate a sales account books its sales at, as the declaration resolves it
 * (resolveEffectiveVatRate: the momssats, else its momskod's, else the one a
 * 30x1-30x3 account's name states). Null for any other account, and for a
 * sales account without one of the three rates.
 */
export function saleVatRateOfAccount(account: string, row: VoucherVatCodeAccountRow | null | undefined): VoucherLineVatRate | null {
  if (!isDomesticSaleAccount(account, row)) return null
  const rate = resolveEffectiveVatRate(classification(account, row))
  return isVoucherLineVatRate(rate) ? rate : null
}

/** The side the line has its amount on, and the amount; null without one. */
function amountOf(line: DomesticVatLine): { side: Side; amount: number } | null {
  const debit = roundOre(parseFloat(line.debit_amount) || 0)
  if (debit > 0) return { side: 'debit_amount', amount: debit }
  const credit = roundOre(parseFloat(line.credit_amount) || 0)
  return credit > 0 ? { side: 'credit_amount', amount: credit } : null
}

/**
 * The rate `vatLine` is nearest to as the moms of `line`, within a krona, or
 * null. A purchase's moms is on 2641 at any rate (rateOfStatedVat); a sale's
 * account names its rate, and the amount has to fit it (statedVatFitsRate).
 */
function nearRate(kind: DomesticVatKind, line: DomesticVatLine, vatLine: DomesticVatLine | undefined): VoucherLineVatRate | null {
  if (!vatLine || vatLine.amount_in_currency != null) return null
  const own = amountOf(line)
  const vat = amountOf(vatLine)
  if (!own || !vat || own.side !== vat.side) return null
  if (kind === 'purchase') {
    return vatLine.account_number === INPUT_VAT_ACCOUNT ? rateOfStatedVat(vat.amount, own.amount) : null
  }
  const rate = SALE_VAT_RATE.get(vatLine.account_number)
  return rate && statedVatFitsRate(vat.amount, own.amount, rate) ? rate : null
}

/** A split takes the moms out of the gross, so it can sit an öre from the moms on the net. */
const ONE_ORE = 0.01

/** The same to the öre: near a rate of this row is as likely another row's moms. */
function exactRate(kind: DomesticVatKind, line: DomesticVatLine, vatLine: DomesticVatLine | undefined): VoucherLineVatRate | null {
  const rate = nearRate(kind, line, vatLine)
  if (!rate || !vatLine) return null
  const gap = (amountOf(vatLine)?.amount ?? 0) - netVat(amountOf(line)?.amount ?? 0, rate)
  return roundOre(Math.abs(gap)) <= ONE_ORE ? rate : null
}

/**
 * The moms row of the row at `index`, and its rate, or null. A wrong answer
 * would fold one row's moms into another, so it is given in two cases:
 *
 *  - the two are the only rows on their side: the moms can be no other row's,
 *    wherever it stands (a bank proposal puts it after the bank row), also
 *    when it was corrected to the underlag.
 *  - the moms row is directly under the row, where a pick puts it, and is
 *    its moms to the öre, and is not just as well the moms of another row that
 *    has none under it: 120 is 25 % of 480 and 12 % of 1 000.
 */
function ownVat(
  kind: DomesticVatKind,
  lines: readonly DomesticVatLine[],
  index: number,
): { rate: VoucherLineVatRate; vatIndex: number } | null {
  const side = amountOf(lines[index])?.side
  const others = lines.flatMap((line, i) => (i !== index && amountOf(line)?.side === side ? [i] : []))
  if (others.length === 1) {
    const rate = nearRate(kind, lines[index], lines[others[0]])
    return rate ? { rate, vatIndex: others[0] } : null
  }
  const vatIndex = index + 1
  const rate = exactRate(kind, lines[index], lines[vatIndex])
  const anothers = others.some((i) =>
    exactRate(kind, lines[i], lines[vatIndex]) !== null && exactRate(kind, lines[i], lines[i + 1]) === null)
  return rate && !anothers ? { rate, vatIndex } : null
}

/** The moms accounts of each kind (vatAccountNature): ingående moms for a purchase, utgående for a sale. */
const VAT_NATURE: Record<DomesticVatKind, 'expense' | 'income'> = { purchase: 'expense', sale: 'income' }

/**
 * The domestic moms of every row that can take one, by row index: the rows
 * with a DomesticVatKind. Absent: an account with a momskod of its own, which
 * declares another kind of purchase or sale, and a row that states its amount
 * in another currency, which a split would leave stating the whole.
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

  for (const kind of ['purchase', 'sale'] as const) {
    const rows = lines.flatMap((line, index) =>
      line.amount_in_currency == null
      && domesticVatKind(line.account_number, rowOf(line.account_number)) === kind ? [index] : [])
    const explained = new Set<number>()
    for (const index of rows) {
      const own = lines[index].vat_code ? null : ownVat(kind, lines, index)
      if (!own) continue
      explained.add(own.vatIndex)
      states.set(index, { status: 'ready', ...own })
    }

    const vatElsewhere = lines.some((line, index) =>
      vatAccountNature(line.account_number) === VAT_NATURE[kind] && !explained.has(index))
    for (const index of rows) {
      if (states.has(index)) continue
      if (vatElsewhere) states.set(index, { status: 'vat_elsewhere' })
      else if (!amountOf(lines[index])) states.set(index, { status: 'no_amount' })
      else states.set(index, { status: 'ready', rate: null, vatIndex: null })
    }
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
function vatText(kind: DomesticVatKind, current: string | undefined, from: VoucherLineVatRate | null, rate: VoucherLineVatRate): string {
  const kept = from === null ? '' : (current ?? '').replace(new RegExp(`\\b${percentOf(from)}(?=\\s?%)`), String(percentOf(rate)))
  if (kept) return kept
  return kind === 'purchase'
    ? generateInputVatLine(1, rate)?.line_description ?? ''
    : `Utgående moms ${percentOf(rate)}%`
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
 * that is there already keeps its place and its dimensions; on a sale it moves
 * to the account of the new rate. The row at `index` never moves, so a focus
 * on its way to it lands right: moms taken back from a row above it leaves
 * that row empty.
 */
export function pickDomesticVat<T extends DomesticVatLine>(
  lines: T[],
  index: number,
  rate: VoucherLineVatRate | null,
  rowOf: VoucherVatCodeRowLookup | null,
  blank: () => T,
): T[] {
  const state = domesticVatStates(lines, rowOf).get(index)
  if (state?.status !== 'ready' || state.rate === rate || !rowOf) return lines
  const kind = domesticVatKind(lines[index].account_number, rowOf(lines[index].account_number))
  const row = amountOf(lines[index])
  if (!row || !kind) return lines

  const { vatIndex } = state
  const gross = roundOre(row.amount + (vatIndex === null ? 0 : amountOf(lines[vatIndex])?.amount ?? 0))
  const own = (net: number): T => ({
    ...lines[index],
    [row.side]: formatAmountInput(net, '.'),
    vat_code: undefined,
    vat_by_account: undefined,
  })
  if (rate === null) {
    return lines.flatMap((line, i) => {
      if (i === vatIndex) return i < index ? [blank()] : []
      return [i === index ? own(gross) : line]
    })
  }

  const { net, vat } = splitGrossVat(gross, rate)
  if (!(vat > 0)) return lines
  const before = vatIndex === null ? blank() : lines[vatIndex]
  const vatRow: T = {
    ...before,
    account_number: kind === 'purchase' ? INPUT_VAT_ACCOUNT : SALE_VAT_ACCOUNT.get(rate) ?? before.account_number,
    [row.side]: formatAmountInput(vat, '.'),
    line_description: vatText(kind, before.line_description, state.rate, rate),
  }
  return lines.flatMap((line, i) => {
    if (i === index) return vatIndex === null ? [own(net), vatRow] : [own(net)]
    return [i === vatIndex ? vatRow : line]
  })
}

/**
 * The lines before the row at `index` moves to `account`: the moms split out
 * of it goes back into it when it no longer belongs to it.
 *
 *  - A purchase moved to an account that declares a purchase without svensk
 *    moms, or to any sales account (export, momsfri and OSS ones included):
 *    the 2641 moms is no sale's.
 *  - A sale moved to any account whose sales are not in ruta 05 (export, EU,
 *    momsfri, OSS, a sales account the declaration cannot place, a customer
 *    payment on 1510, a cost): utgående moms there would be declared without
 *    its sale, or on money that is no sale.
 *  - A sale whose moms the form split at its account's own rate
 *    (vat_by_account), moved to a sales account with another rate of its own:
 *    the next step splits it again at that rate. Moms picked by hand or
 *    brought by an invoice stays.
 */
export function domesticVatBeforeAccountChange<T extends DomesticVatLine>(
  lines: T[],
  index: number,
  account: string,
  rowOf: VoucherVatCodeRowLookup | null,
  blank: () => T,
): T[] {
  if (!rowOf || !lines[index]) return lines
  const from = domesticVatKind(lines[index].account_number, rowOf(lines[index].account_number))
  const to = domesticVatKind(account, rowOf(account))
  const back = () => pickDomesticVat(lines, index, null, rowOf, blank)
  if (from === 'purchase') return isSalesAccount(account) || declaresPurchaseWithoutDomesticVat(account, rowOf) ? back() : lines
  if (from !== 'sale') return lines
  if (to !== 'sale') return back()
  const state = domesticVatStates(lines, rowOf).get(index)
  const rate = saleVatRateOfAccount(account, rowOf(account))
  const followsAccount = lines[index].vat_by_account === true
    && state?.status === 'ready' && state.rate !== null && rate !== null && rate !== state.rate
  return followsAccount ? back() : lines
}

/**
 * Whether the row at `index` is all of its side of a balanced verifikat whose
 * other side is money or a claim: the bank leg (or a kundfordran) on one side,
 * this row for the same amount on the other. Its amount is then what was paid
 * or received, moms included. A row beside others is as likely a net typed
 * before its moms row, and one against a result account or a moms account
 * moves an amount that is already net (3001 to 3002 in a reclassification).
 */
function isWholeOfItsSide(lines: readonly DomesticVatLine[], index: number): boolean {
  const own = amountOf(lines[index])
  if (!own) return false
  let other = 0
  for (const [i, line] of lines.entries()) {
    const amount = amountOf(line)
    if (i === index || !amount) continue
    if (amount.side === own.side || !isMoneyOrClaim(line.account_number)) return false
    other += amount.amount
  }
  return roundOre(other) === own.amount
}

/** A balance-sheet account that is no moms account: what a sale's gross is received on or owed as. */
function isMoneyOrClaim(account: string): boolean {
  return isBalanceSheetAccount(account) && vatAccountNature(account) === null
}

/**
 * The lines after the person chose the account of the row at `index`: a sale
 * on an account with a rate of its own (saleVatRateOfAccount, 3922 set to 6 %)
 * is split at that rate, so its utgående moms is not left out, and marked
 * vat_by_account. Only a row with no moms of its own that is all of its side
 * (isWholeOfItsSide): moms already there (an invoice's, a proposal's, one
 * picked by hand) stays, and the menu changes it.
 */
export function domesticVatAfterAccountChange<T extends DomesticVatLine>(
  lines: T[],
  index: number,
  rowOf: VoucherVatCodeRowLookup | null,
  blank: () => T,
): T[] {
  if (!rowOf || !lines[index]) return lines
  const account = lines[index].account_number
  const rate = saleVatRateOfAccount(account, rowOf(account))
  const state = domesticVatStates(lines, rowOf).get(index)
  if (rate === null || state?.status !== 'ready' || state.rate !== null || !isWholeOfItsSide(lines, index)) return lines
  const split = pickDomesticVat(lines, index, rate, rowOf, blank)
  return split === lines ? lines : split.map((line, i) => (i === index ? { ...line, vat_by_account: true } : line))
}
