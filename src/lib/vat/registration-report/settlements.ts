import { FX_GAIN_ACCOUNT, FX_LOSS_ACCOUNT } from '@/lib/bookkeeping/ore-rounding'
import { isSupplierDebtAccount } from '@/lib/bookkeeping/supplier-debt-lines'
import { isZeroOre, ORE_ROUNDING_ACCOUNT, roundOre, sumOre } from '@/lib/money'
import {
  isFixedAssetAccount,
  isGoodsOrCostAccount,
  isVatClearingAccount,
  isVatInterestAccount,
  swedishVatSide,
} from '@/lib/vat/vat-registration-rules'
import type { ClassifyInput } from './classify'
import { accountSide, add, byDayAndNumber, isVatPurpose, rootOf, vatMovements, type Movement, type RegistrationEntry } from './movement'

/**
 * Which verifikat settle a registration's VAT, and so are no VAT of the
 * period. Asked only of VAT with neither a sale nor a supplier invoice beside
 * it. One on the settlement account says it itself. Any other can as well be
 * VAT that a supplier, Customs or a customer gave or got back, so it is a
 * settlement only when it moves what was due: what one filing period added, or
 * several in a row, or all that was held when one ended (settled). A return is
 * paid net, so VAT off one account is no payment of a period whose other VAT
 * stays, unless it is that net (leavesTheRest). If it is no settlement, which
 * way it goes and what stands against it say what it is (readVat), and what
 * they cannot say is named.
 *
 * A storno is what its original was, however long ago that was booked. It is
 * not held against what is due: taking back a period's only VAT moves all of
 * it, too. What was due when an older original was booked is not read here, so
 * it is asked of the report of the period that holds the original.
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
  /** A settlement after all when it moves what was due. */
  orIfDue?: boolean
}

/** What a filing period added to a VAT account, and what was booked in it that the report leaves out or cannot explain. */
interface Added {
  own: number
  aside: number
  /** The day the period ended. None where nothing says which one it was. */
  until?: string
}

/** What a VAT account holds, on its own side, by the filing period that added it. */
interface AccountState {
  /** What no period added: what settlements left or took too much. */
  rest: number
  /** Settlements of an amount that fits none of it: of a part, most often. */
  inPart: number
  /** The filing periods that have ended and are not settled yet, oldest first. */
  ended: readonly Added[]
  /** The one after the last of them. */
  since: Added
}

const NOTHING: Added = { own: 0, aside: 0 }
const wholeOf = ({ own, aside }: Added) => roundOre(own + aside)
const isEmpty = ({ own, aside }: Added) => own === 0 && aside === 0

/** All that is held on a day, when nothing says which period added it. */
const heldOn = (held: number): AccountState => ({ rest: 0, inPart: 0, ended: held === 0 ? [] : [{ own: held, aside: 0 }], since: NOTHING })

/** A period that added nothing is none to settle: what older ones left would be due again when it ended. */
const periodEnds = (state: AccountState, until: string): AccountState =>
  ({ ...state, ended: isEmpty(state.since) ? state.ended : [...state.ended, { ...state.since, until }], since: NOTHING })

/** Oldest first, and what is of no known period before them. */
const byEnd = (a: Added, b: Added) => (a.until ?? '').localeCompare(b.until ?? '')

/** What the parts come to, each with those before it. */
const runningSums = (parts: readonly number[]): number[] => parts.map((_, i) => sumOre(parts.slice(0, i + 1)))

const heldNow = ({ rest, inPart, ended, since }: AccountState): number => sumOre([rest, inPart, ...[...ended, since].map(wholeOf)])

/**
 * The lowest it was: now, as a filing period ended, or in a period by itself,
 * which older VAT can hide. What was added and is no period's hides nothing.
 * What was settled in part since is not owed any more. Nothing says of which
 * period that was: one can still be as far below zero as it was, but no
 * further than what is left of them all.
 */
function lowest(state: AccountState): number {
  const broughtUp = Math.max(state.inPart, 0)
  const rest = sumOre([state.rest, state.since.aside, ...state.ended.map(({ aside }) => aside)])
  const ended = state.ended.map(({ own }) => own)
  const below = [rest, ...ended].filter((part) => part < 0)
  return Math.min(
    heldNow(state),
    ...runningSums([Math.min(rest, 0), ...ended]).map((held) => roundOre(held + broughtUp)),
    Math.max(sumOre([...below, broughtUp]), Math.min(0, ...below)),
  )
}

const turned = ({ rest, inPart, ended, since }: AccountState): AccountState => {
  const turn = ({ own, aside }: Added): Added => ({ own: -own, aside: -aside })
  return { rest: -rest, inPart: -inPart, ended: ended.map(turn), since: turn(since) }
}

/** Whether `value` brings up no more than was below zero or, when it takes VAT off, takes no more than was held. */
function wasThere(state: AccountState, value: number): boolean {
  const moved = Math.abs(value)
  const low = lowest(value > 0 ? state : turned(state))
  return low < 0 && (low + moved <= 0 || isNearly(low, moved))
}

/** What a settlement leaves on the account, and how far its amount was from what it settled. */
interface Settled {
  leaves: AccountState
  missed: number
}

/**
 * The account once `value` has settled what one filing period added, or several
 * in a row, or all that was held when one ended: whichever is closest. Null
 * when none is near. A company settles what its ledger says, so what the
 * report cannot explain of a period may be with it or not. What was settled in
 * part is not owed again: it leaves less of all that was held, and was of a
 * period other than one settled in full. `early`: the period not over yet is
 * settled too, as by a company that clears its accounts every month of a quarter.
 */
function settled({ rest, inPart, ended, since }: AccountState, value: number, early: boolean): Settled | null {
  const parts = early ? [...ended, since] : ended
  const own = parts.map((part) => part.own)
  const inFull = (from: number, to: number) =>
    inPart * value <= 0 || Math.abs(inPart) <= Math.abs(sumOre(own.filter((part, i) => (i < from || i > to) && part * inPart < 0)))
  /** One period or several in a row, each with what was set aside in it, or without: that stays then. */
  const inARow = (added: readonly number[], stays: (part: Added) => number) => added.flatMap((_, from) =>
    runningSums(added.slice(from)).map((left, i) => ({
      left, from, to: from + i, rest: sumOre([rest, ...parts.slice(from, from + i + 1).map(stays)]), inPart, aside: since.aside,
    }))).filter(({ from, to }) => inFull(from, to))
  /** All that was held when each of them ended. */
  const allHeld = (before: number, of: readonly Added[], aside: number) =>
    runningSums([before + inPart, ...of.map(wholeOf)]).slice(1).map((left, to) => ({ left, from: 0, to, rest: 0, inPart: 0, aside }))
  const found = [
    // What is left of older ones is all that was held only when nothing has been added since.
    ...(ended.length === 0 ? [{ left: rest + inPart, from: 0, to: -1, rest: 0, inPart: 0, aside: since.aside }] : []),
    ...allHeld(rest, parts, since.aside),
    // What was set aside since can have been a part of it, paid or given back.
    ...allHeld(rest + since.aside, ended, 0),
    ...inARow(own, ({ aside }) => aside),
    ...inARow(parts.map(wholeOf), () => 0),
  ].filter(({ left }) => left * value < 0 && isNearly(left, value))
  if (found.length === 0) return null
  const closest = found.reduce((best, next) => (Math.abs(next.left + value) < Math.abs(best.left + value) ? next : best))
  const missed = roundOre(closest.left + value)
  return {
    missed,
    leaves: {
      rest: roundOre(closest.rest + missed),
      inPart: closest.inPart,
      ended: ended.filter((_, i) => i < closest.from || i > closest.to),
      since: closest.to === ended.length ? NOTHING : { own: since.own, aside: closest.aside },
    },
  }
}

/**
 * What a settlement took that the report of its own period knew: that was due
 * by itself, so it is told apart from what was held before the periods read here.
 */
function toldApart(state: AccountState, value: number): AccountState {
  const dated = state.ended.filter(({ until }) => until !== undefined)
  const held = sumOre([...state.ended.filter(({ until }) => until === undefined).map(wholeOf), value])
  return { ...state, ended: [...(held === 0 ? [] : [{ own: held, aside: 0 }]), { own: -value, aside: 0 }, ...dated] }
}

/** What a settlement did to an account, and the day the filing period it was booked in ends. */
interface Taken {
  before: AccountState
  after: AccountState
  inPeriod: string | undefined
}

/**
 * The account when the storno of a settlement puts back `value`: what was
 * taken is there again, of the periods it was of, to be settled again.
 */
function putBack(now: AccountState, value: number, { before, after, inPeriod }: Taken, period: string | undefined): AccountState {
  const taken: Added = { own: roundOre(before.since.own - after.since.own), aside: roundOre(before.since.aside - after.since.aside), until: inPeriod }
  const isOver = inPeriod !== period
  const back = {
    ...now,
    inPart: sumOre([now.inPart, before.inPart, -after.inPart]),
    ended: [
      ...before.ended.filter((part) => !after.ended.includes(part)),
      ...now.ended.filter((part) => before.ended.includes(part) || !after.ended.includes(part)),
      ...(isOver && !isEmpty(taken) ? [taken] : []),
    ].sort(byEnd),
    since: isOver ? now.since : { own: roundOre(now.since.own + taken.own), aside: roundOre(now.since.aside + taken.aside) },
  }
  // The account moves by the value and nothing else, whatever was settled in between.
  return { ...back, rest: sumOre([back.rest, heldNow(now), value, -heldNow(back)]) }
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

/** `direction`: a storno is read as what it takes back (-1), and the storno of a storno as what it books again (rootOf). */
function readVat(entry: RegistrationEntry, movement: Movement, direction: 1 | -1, otherVatSides: ReadonlyMap<string, 1 | -1>): Reading {
  if (movement.hasSettlementLine || entry.source_type === 'vat_settlement') return { as: 'settlement' }
  const {
    clearing, supplier, interest, costs, otherVat, movedThere, otherCredited, otherDebited,
  } = against(movement, direction, otherVatSides)
  const values = vatMovements(movement).filter((value) => value !== 0).map((value) => direction * value)
  const elsewhere = otherCredited || otherDebited
  const nothingElse = !clearing && !supplier && !interest && !otherVat && !elsewhere && isZeroOre(costs)
  const inputAlone = movement.deductible !== 0 && values.length === 1

  if (values.some((value) => value > 0)) {
    // VAT that is added is the period's own, unless it pays for a period that ended below zero.
    const orIfDue = isZeroOre(costs) && isZeroOre(movedThere) && !elsewhere && (clearing || supplier || nothingElse)
    // Against a difference alone it is no trade's, nor with VAT taken off beside it. Two sides are a purchase typed by hand.
    const noTrade = (nothingElse && values.length === 1) || values.some((value) => value < 0)
    return { as: orIfDue && noTrade ? 'unexplained' : 'trade', orIfDue }
  }

  if (!inputAlone) {
    // Moved to another VAT account, it was never this country's.
    if (!isZeroOre(movedThere)) return { as: 'trade' }
    // No trade takes VAT off sales and purchases at once, whatever stands against it.
    const both = movement.deductible !== 0 && [...movement.output.values()].some((value) => value !== 0)
    if (!both && (costs > 0 || elsewhere)) return { as: 'trade' }
    // A cost beside a payment is a fee: the bank's, an agent's, or for filing late.
    return both || clearing || supplier || nothingElse ? { as: 'unexplained', orIfDue: true } : { as: 'trade' }
  }

  // Sent back with the cost, the goods or the advance it was charged on.
  if (costs > 0 || otherCredited) return { as: 'trade' }
  if (!isZeroOre(movedThere)) return { as: clearing || supplier || otherDebited ? 'unexplained' : 'trade' }
  // The authority's refund, or VAT that a supplier or Customs gives back.
  if (clearing || supplier || otherDebited || nothingElse) return { as: 'unexplained', orIfDue: true }
  // Not deductible after all: it became a cost.
  return { as: costs < 0 || interest ? 'trade' : 'unexplained' }
}

export interface Settlements {
  settling: Set<string>
  /** Settlements that only their amount says are one: nothing in them is on the settlement account. */
  byAmount: Set<string>
  /** Settlements that move VAT that was not there: they add it with nothing below zero to bring up, or take more off than was held. */
  notDue: Set<string>
  /** Verifikat that move VAT, and the books do not say what it was for. */
  unexplained: Set<string>
  /** The originals of stornos that settled VAT or did not, as only the report of their own period can say. */
  asked: Set<string>
}

/** `movements`: of every verifikat, the ones of the filing period before this report's too. */
export function settlementsOf(input: ClassifyInput, movements: ReadonlyMap<string, Movement>): Settlements {
  const entries = [...input.earlier, ...input.entries]
  const reverses = new Map([...input.olderStornos, ...entries.map((entry) => [entry.journal_entry_id, entry.reverses_id] as const)])
  const roots = new Map(entries.map(({ journal_entry_id: id }) => [id, rootOf(id, reverses)]))
  const own = new Set(input.entries.map((entry) => entry.journal_entry_id))
  const readings = new Map(entries.flatMap((entry) => {
    const id = entry.journal_entry_id
    const movement = movements.get(id)!
    const asked = !input.leftOut.has(id) && !input.purchases.has(id) && movement.sales.size === 0 && vatMovements(movement).some((value) => value !== 0)
    return asked ? [[id, readVat(entry, movement, roots.get(id)!.direction, input.otherVatSides)] as const] : []
  }))
  const vatAccounts = new Map(input.accounts.filter(({ purpose }) => isVatPurpose(purpose)).map((account) => [account.account_number, accountSide(account.purpose)]))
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

  const states = new Map([...vatAccounts.keys()].map((account) => [account, heldOn(input.vatBefore.get(account) ?? 0)]))
  /** By the verifikat a storno goes back to (rootOf), then by account. */
  const taken = new Map<string, Map<string, Taken>>()
  const ends = [...input.filingEnds]
  const found: Settlements = { settling: new Set(), byAmount: new Set(), notDue: new Set(), unexplained: new Set(), asked: new Set() }
  // On one day: the opening balance, what the day booked, what may be a settlement of it, and what is one.
  const place = (entry: RegistrationEntry) => {
    const reading = readings.get(entry.journal_entry_id)
    if (opens(entry)) return 0
    return reading?.as === 'settlement' ? 4 : !reading?.orIfDue ? 1 : reading.as === 'trade' ? 2 : 3
  }
  const inOrder = entries.sort((a, b) => a.entry_date.localeCompare(b.entry_date) || place(a) - place(b) || byDayAndNumber(a, b))
  for (const entry of inOrder) {
    const id = entry.journal_entry_id
    while (ends.length > 0 && ends[0]! < entry.entry_date) {
      const until = ends.shift()!
      for (const [account, state] of states) states.set(account, periodEnds(state, until))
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
    const isDeclared = reading?.as === 'settlement'
    // The last day of a filing period can settle it, and what was left before it.
    const ending = ends[0] === entry.entry_date
    const stateOf = (account: string) => (ending ? periodEnds(states.get(account)!, ends[0]!) : states.get(account)!)
    const dueIn = (account: string, value: number) => [states.get(account)!, stateOf(account)].find((state) => settled(state, value, false))
    // Beside what brings an account up from below zero, what is claimed with it can be a part of what is due.
    const brings = moved.some(([, value]) => value > 0)
    const isDue = ([account, value]: [string, number]) => dueIn(account, value) !== undefined
      || (brings && value < 0 && wasThere({ ...stateOf(account), since: NOTHING }, value))
    /** What the other accounts still hold of a period, with the sign it would have on this one: a return adds them all up. */
    const onOthers = (account: string, until: string) => vatAccounts.get(account)! * sumOre([...vatAccounts].flatMap(([other, side]) =>
      (other === account ? [] : stateOf(other).ended.filter((part) => part.until === until).map((part) => side * part.own))))
    // A supplier that gives back the VAT of a period's only purchase moves as much as the refund of that VAT would.
    // VAT that is put on the account is not asked: as no payment it would count in the period without a word.
    const leavesTheRest = () => {
      if (moved.length !== 1) return false
      const [account, value] = moved[0]!
      if (value > 0) return false
      const periods = stateOf(account).ended.filter((part) => isNearly(part.own, value) || isNearly(wholeOf(part), value))
      return periods.length > 0 && periods.every((part) => {
        if (part.until === undefined) return false
        const rest = onOthers(account, part.until)
        const alone = isNearly(part.own, value) ? part.own : wholeOf(part)
        // Nearer to what the return came to than to this account's part of it: the net, booked on one account.
        const isNet = Math.abs(roundOre(alone + rest + value)) < Math.abs(roundOre(alone + value))
        return !isNearly(rest, 0) && !isNet
      })
    }
    /**
     * A net booked on one account leaves there what the others hold of each
     * period it settles: that is still the period's. One that moves several
     * has paid each its own part.
     */
    const ofItsPeriods = (account: string, state: AccountState, { leaves, missed }: Settled): AccountState => {
      if (moved.length !== 1) return leaves
      const ended = state.ended.map((part) =>
        (leaves.ended.includes(part) ? part : { own: part.until ? roundOre(-onOthers(account, part.until)) : 0, aside: 0, until: part.until }))
      const left = sumOre([...ended.map(wholeOf), ...leaves.ended.map((part) => -wholeOf(part))])
      const isNet = Math.abs(roundOre(missed - left)) < Math.abs(missed)
      return isNet ? { ...leaves, rest: roundOre(leaves.rest - left), ended: ended.filter((part) => !isEmpty(part)) } : leaves
    }
    const { id: original, direction } = roots.get(id)!
    const isStorno = original !== id
    const isRead = movements.has(original)
    const knownThen = input.settledThen.get(original)
    const told = knownThen ?? (isStorno && isRead ? found.settling.has(original) : undefined)
    const inDoubt = isStorno && reading?.orIfDue === true
    if (inDoubt && !(isRead && own.has(original) === own.has(id))) found.asked.add(original)
    const settles = reading !== undefined && (isDeclared || (told ?? (!isStorno && reading.orIfDue === true && moved.every(isDue) && !leavesTheRest())))
    if (settles) {
      found.settling.add(id)
      if (!isDeclared) found.byAmount.add(id)
    }
    // A storno dated before its original is of nothing yet. Output VAT without a sale is named as such.
    else if (reading?.as === 'unexplained' || (inDoubt && told === undefined && movements.get(id)!.deductible !== 0)) found.unexplained.add(id)
    for (const [account, value] of moved) {
      const booked = states.get(account)!
      const { own: added, aside } = booked.since
      if (found.unexplained.has(id) || input.leftOut.has(id)) states.set(account, { ...booked, since: { own: added, aside: roundOre(aside + value) } })
      else if (!settles) states.set(account, { ...booked, since: { own: roundOre(added + value), aside } })
      else if (direction < 0) {
        const settlement = taken.get(original)?.get(account)
        // Of one that is not read here, all that is known is that this much was due.
        states.set(account, settlement
          ? putBack(booked, value, settlement, ends[0])
          : { ...stateOf(account), ended: [{ own: value, aside: 0 }, ...stateOf(account).ended] })
      } else {
        const state = dueIn(account, value) ?? (knownThen ? toldApart(stateOf(account), value) : stateOf(account))
        const inFull = settled(state, value, isDeclared)
        const isNotDue = !inFull && !wasThere(state, value)
        if (isNotDue) found.notDue.add(id)
        const after = inFull
          ? ofItsPeriods(account, state, inFull)
          : isNotDue ? { ...state, rest: roundOre(state.rest + value) } : { ...state, inPart: roundOre(state.inPart + value) }
        states.set(account, after)
        taken.set(original, (taken.get(original) ?? new Map<string, Taken>()).set(account, { before: state, after, inPeriod: ends[0] }))
      }
    }
  }
  return found
}
