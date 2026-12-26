import { FX_GAIN_ACCOUNT, FX_LOSS_ACCOUNT } from '@/lib/bookkeeping/ore-rounding'
import { isSupplierDebtAccount } from '@/lib/bookkeeping/supplier-debt-lines'
import { SUPPLIER_INVOICE_PURCHASE_TYPES } from '@/lib/core/bookkeeping/journal-entry-references'
import { isZeroOre, ORE_ROUNDING_ACCOUNT, roundOre, sumOre } from '@/lib/money'
import {
  isFixedAssetAccount,
  isGoodsOrCostAccount,
  isVatClearingAccount,
  isVatInterestAccount,
  swedishVatSide,
} from '@/lib/vat/vat-registration-rules'
import type { ClassifyInput } from './classify'
import { add, byDayAndNumber, isVatPurpose, vatMovements, type Movement, type RegistrationEntry } from './movement'

/**
 * Which verifikat settle a registration's VAT, and so are no VAT of the
 * period. Asked only of VAT with neither a sale nor a supplier invoice beside
 * it: which way it goes and what stands against it say what it is (readVat).
 * Where that can be two things, what the filing periods left on the accounts
 * decides: a settlement moves what one of them added, or several in a row, or
 * all that was held when one ended (settled).
 */

/** The rounding and exchange differences a payment leaves beside the VAT it clears. */
const CLEARING_DIFFERENCES = new Set([ORE_ROUNDING_ACCOUNT, FX_GAIN_ACCOUNT, FX_LOSS_ACCOUNT])

/**
 * How far a settlement may be from the balance it settles: each box of a
 * return is in whole euro, and the payment can be booked at the rate of
 * another day.
 */
const isNearly = (left: number, value: number) => Math.abs(roundOre(left + value)) <= Math.max(25, 0.05 * Math.abs(value))

interface Reading {
  as: 'settlement' | 'unexplained' | 'trade'
  /** A settlement after all when it moves what a filing period left on the account. */
  orIfDue?: boolean
}

/** What a VAT account holds, on its own side, by the filing period that added it. */
interface AccountState {
  /** What no period added: what settlements left or took too much, and what the report leaves out or cannot explain. */
  rest: number
  /** Settlements of an amount that fits none of it: of a part, most often. */
  inPart: number
  /** What each filing period that has ended added, of those not settled yet, oldest first. */
  ended: readonly number[]
  /** What was added after the last of them. */
  since: number
}

/** All that is held on a day, when nothing says which period added it. */
const heldOn = (held: number): AccountState => ({ rest: 0, inPart: 0, ended: held === 0 ? [] : [held], since: 0 })

const periodEnds = (state: AccountState): AccountState => ({ ...state, ended: state.since === 0 ? state.ended : [...state.ended, state.since], since: 0 })

/** What the parts come to, each with those before it. */
const runningSums = (parts: readonly number[]): number[] => parts.map((_, i) => sumOre(parts.slice(0, i + 1)))

const heldNow = ({ rest, inPart, ended, since }: AccountState): number => sumOre([rest, inPart, ...ended, since])

/** The lowest it was: now, as a filing period ended, or in a period by itself, which older VAT can hide. */
const lowest = (state: AccountState): number =>
  Math.min(heldNow(state), ...runningSums([state.rest, ...state.ended]), ...state.ended)

/**
 * The account once `value` has settled what one filing period added, or several
 * in a row, or all that was held when one ended: whichever is closest. Null
 * when none is near. What was settled in part is not owed again: it leaves less
 * of all that was held, and was of a period other than one settled in full.
 * `early`: the period not over yet is settled too, as by a company that clears
 * its accounts every month of a quarter.
 */
function settled({ rest, inPart, ended, since }: AccountState, value: number, early: boolean): AccountState | null {
  const parts = early ? [...ended, since] : ended
  const inFull = (from: number, to: number) =>
    inPart * value <= 0 || Math.abs(inPart) <= Math.abs(sumOre(parts.filter((part, i) => (i < from || i > to) && part * inPart < 0)))
  const found = [
    // What is left of older ones is all that was held only when nothing has been added since.
    ...runningSums([rest + inPart, ...parts]).map((left, i) => ({ left, from: 0, to: i - 1, rest: 0, inPart: 0 })).slice(ended.length > 0 ? 1 : 0),
    ...parts.flatMap((_, from) => runningSums(parts.slice(from)).flatMap((left, i) =>
      (inFull(from, from + i) ? [{ left, from, to: from + i, rest, inPart }] : []))),
  ].filter(({ left }) => left * value < 0 && isNearly(left, value))
  if (found.length === 0) return null
  const closest = found.reduce((best, next) => (Math.abs(next.left + value) < Math.abs(best.left + value) ? next : best))
  return {
    rest: sumOre([closest.rest, closest.left, value]),
    inPart: closest.inPart,
    ended: ended.filter((_, i) => i < closest.from || i > closest.to),
    since: closest.to === ended.length ? 0 : since,
  }
}

/**
 * What stands against the VAT. Costs, goods and assets are added up, as is
 * what other VAT accounts gain: what the app adds for a Swedish reverse
 * charge on the tax authority's or an agent's bill cancels (4535 and 4598,
 * 2614 and 2645).
 */
function against(movement: Movement, direction: 1 | -1, otherVatSides: ReadonlyMap<string, 1 | -1>) {
  const found = {
    /** Money, tax accounts and other debts and claims (isVatClearingAccount). */
    clearing: false,
    /** A supplier's debt: a purchase's, or the tax authority's when it is booked as a supplier. */
    supplier: false,
    interest: false,
    /** Credit in all: above zero when they go down. */
    costs: 0,
    /** Sweden's VAT accounts, or another registration's. */
    otherVat: false,
    /** Credit in all of the ones that gain VAT: not zero when it was moved there. */
    movedThere: 0,
    otherCredited: false,
    otherDebited: false,
  }
  for (const [account, booked] of movement.counterparts) {
    const credit = direction * booked
    if (CLEARING_DIFFERENCES.has(account)) continue
    const side = swedishVatSide(account) ?? otherVatSides.get(account)
    if (side) {
      found.otherVat = true
      if (side * credit > 0) found.movedThere = roundOre(found.movedThere + credit)
    } else if (isVatClearingAccount(account)) found.clearing = true
    else if (isSupplierDebtAccount(account)) found.supplier = true
    else if (isVatInterestAccount(account)) found.interest = true
    else if (isFixedAssetAccount(account) || isGoodsOrCostAccount(account)) found.costs = roundOre(found.costs + credit)
    else if (credit > 0) found.otherCredited = true
    else found.otherDebited = true
  }
  return found
}

function readVat(entry: RegistrationEntry, movement: Movement, otherVatSides: ReadonlyMap<string, 1 | -1>): Reading {
  if (movement.hasSettlementLine || entry.source_type === 'vat_settlement') return { as: 'settlement' }
  // A storno is read as what it takes back.
  const direction = entry.reverses_id ? -1 : 1
  const {
    clearing, supplier, interest, costs, otherVat, movedThere, otherCredited, otherDebited,
  } = against(movement, direction, otherVatSides)
  const values = vatMovements(movement).filter((value) => value !== 0).map((value) => direction * value)
  const elsewhere = otherCredited || otherDebited
  const nothingElse = !clearing && !supplier && !interest && !otherVat && !elsewhere && isZeroOre(costs)

  if (values.some((value) => value > 0)) {
    // One side against a difference: what a payment left on the account. Two sides are a purchase typed by hand.
    if (nothingElse && values.length === 1) return { as: 'settlement' }
    // VAT that is added is the period's own, unless it pays for a period that ended below zero.
    const plain = isZeroOre(costs) && isZeroOre(movedThere) && !elsewhere
    return { as: 'trade', orIfDue: plain && (clearing || supplier || nothingElse) }
  }

  const inputAlone = movement.deductible !== 0 && values.length === 1
  if (!inputAlone) {
    // Moved to another VAT account, it was never this country's.
    if (!isZeroOre(movedThere)) return { as: 'trade' }
    // No trade takes VAT off sales and purchases at once, whatever stands against it.
    if (movement.deductible !== 0 && [...movement.output.values()].some((value) => value !== 0)) return { as: 'settlement' }
    if (costs > 0 || elsewhere) return { as: 'trade' }
    // A cost beside a payment is a fee: the bank's, an agent's, or for filing late.
    return { as: clearing || supplier || nothingElse ? 'settlement' : 'trade' }
  }

  // Sent back with the cost, the goods or the advance it was charged on.
  if (costs > 0 || otherCredited) return { as: 'trade' }
  if (!isZeroOre(movedThere)) return { as: clearing || supplier || otherDebited ? 'unexplained' : 'trade' }
  // The authority's refund claimed on a supplier's account, or VAT a supplier takes back.
  if (supplier || otherDebited) return { as: 'unexplained', orIfDue: true }
  if (clearing || nothingElse) return { as: 'settlement' }
  // Not deductible after all: it became a cost.
  return { as: costs < 0 || interest ? 'trade' : 'unexplained' }
}

export interface Settlements {
  settling: Set<string>
  /** Settlements that add VAT to an account with nothing below zero to bring up. */
  adding: Set<string>
  /** Verifikat that take input VAT off, and the books do not say for what. */
  unexplained: Set<string>
}

/** `movements`: of every verifikat, the ones of the filing period before this report's too. */
export function settlementsOf(input: ClassifyInput, movements: ReadonlyMap<string, Movement>): Settlements {
  const entries = [...input.earlier, ...input.entries]
  // The invoices behind the earlier ones are not read, only that they book one: a credit note can be of nothing but VAT.
  const earlierPurchases = new Set(input.earlier.flatMap((entry) =>
    (SUPPLIER_INVOICE_PURCHASE_TYPES.has(entry.source_type ?? '') ? [entry.journal_entry_id] : [])))
  const purchases = new Set([...input.purchases.keys(), ...earlierPurchases, ...input.earlier.flatMap((entry) =>
    (entry.reverses_id && earlierPurchases.has(entry.reverses_id) ? [entry.journal_entry_id] : []))])
  const readings = new Map(entries.flatMap((entry) => {
    const id = entry.journal_entry_id
    const movement = movements.get(id)!
    const asked = !input.leftOut.has(id) && !purchases.has(id) && movement.sales.size === 0 && vatMovements(movement).some((value) => value !== 0)
    return asked ? [[id, readVat(entry, movement, input.otherVatSides)] as const] : []
  }))
  const vatAccounts = new Set(input.accounts.filter((account) => isVatPurpose(account.purpose)).map((account) => account.account_number))
  const vatOf = (entry: RegistrationEntry) =>
    [...movements.get(entry.journal_entry_id)!.byAccount].filter(([account, value]) => vatAccounts.has(account) && value !== 0)

  // An opening balance restates, on its day, everything booked before it. Its storno on another day only moves what it says.
  const openingDays = new Set(entries.filter((entry) => entry.source_type === 'opening_balance').map((entry) => entry.entry_date))
  const opens = (entry: RegistrationEntry) => openingDays.has(entry.entry_date)
    && ['carried_opening_balance', 'counted_opening_balance'].includes(input.leftOut.get(entry.journal_entry_id) ?? '')
  const opened = new Map<string, Map<string, number>>()
  for (const entry of entries.filter(opens)) {
    const day = opened.get(entry.entry_date) ?? new Map<string, number>()
    for (const [account, value] of vatOf(entry)) add(day, account, value)
    opened.set(entry.entry_date, day)
  }

  const states = new Map([...vatAccounts].map((account) => [account, heldOn(input.vatBefore.get(account) ?? 0)]))
  const ends = [...input.filingEnds]
  const found: Settlements = { settling: new Set(), adding: new Set(), unexplained: new Set() }
  // On one day: the opening balance, what the day booked, what may be a settlement of it, and what is one.
  const place = (entry: RegistrationEntry) => {
    const reading = readings.get(entry.journal_entry_id)
    return opens(entry) ? 0 : reading?.as === 'settlement' ? 3 : reading?.orIfDue ? 2 : 1
  }
  const inOrder = entries.sort((a, b) => a.entry_date.localeCompare(b.entry_date) || place(a) - place(b) || byDayAndNumber(a, b))
  for (const entry of inOrder) {
    const id = entry.journal_entry_id
    while (ends.length > 0 && ends[0]! < entry.entry_date) {
      ends.shift()
      for (const [account, state] of states) states.set(account, periodEnds(state))
    }
    if (opens(entry)) {
      // All of the day's at once. The same amount is still made of what it was.
      const day = opened.get(entry.entry_date)!
      for (const [account, state] of states) {
        const held = day.get(account) ?? 0
        if (heldNow(state) !== held) states.set(account, heldOn(held))
      }
      continue
    }

    const moved = vatOf(entry)
    const reading = readings.get(id)
    // The last day of a filing period can settle it.
    const stateOf = (account: string) => (ends[0] === entry.entry_date ? periodEnds(states.get(account)!) : states.get(account)!)
    const raised = moved.filter(([, value]) => value > 0)
    const isDue = ([account, value]: [string, number]) => settled(stateOf(account), value, false) !== null
    // A storno is one when its original was. It is not held against what is due: taking back a period's only VAT moves all of it, too.
    const settles = reading !== undefined && (reading.as === 'settlement' || (entry.reverses_id
      ? found.settling.has(entry.reverses_id)
      : reading.orIfDue === true && (raised.length > 0 ? raised : moved).every(isDue)))
    if (settles) found.settling.add(id)
    else if (reading?.as === 'unexplained') found.unexplained.add(id)
    for (const [account, value] of moved) {
      const state = settles ? stateOf(account) : states.get(account)!
      const setAside = { ...state, rest: roundOre(state.rest + value) }
      if (found.unexplained.has(id) || input.leftOut.has(id)) states.set(account, setAside)
      else if (!settles) states.set(account, { ...state, since: roundOre(state.since + value) })
      // It puts back what its settlement took, to be settled again.
      else if (entry.reverses_id) states.set(account, { ...state, ended: [value, ...state.ended] })
      else {
        const after = settled(state, value, true)
        const low = lowest(state)
        const wasBelow = low < 0 && (low + value <= 0 || isNearly(low, value))
        if (value > 0 && !after && !wasBelow) found.adding.add(id)
        states.set(account, after ?? { ...state, inPart: roundOre(state.inPart + value) })
      }
    }
  }
  return found
}
