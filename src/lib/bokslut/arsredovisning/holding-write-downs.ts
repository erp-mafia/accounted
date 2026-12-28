/**
 * Nedskrivningar of finansiella anläggningstillgångar that are booked straight
 * on the holding's own account, read from the verifikat for the note on them
 * (ledger-fixed-asset-notes.ts), K2 and K3 alike.
 *
 * ÅRL 5 kap. 8 § första stycket asks for the anskaffningsvärde (1), what came
 * in and went out (2) and årets nedskrivningar (5), each on its own. BAS has
 * accounts for the accumulated nedskrivningar (1318, 1358, 1389, ...), and the
 * note reads those by their names. Booked on the holding's account instead,
 * the balance there is anskaffningsvärde less nedskrivningar, a nedskrivning
 * looks like something sold and an återföring like something bought. What the
 * verifikat books it against tells them apart:
 *   - an account of nedskrivningar and återföringar (BAS 807x-808x, 817x-818x,
 *     827x-828x) says that it is one;
 *   - a verifikat that has only holdings and their result, no payment, and
 *     whose text begins with it is one too, whatever result account it is on;
 *   - a debit against the result of a sale and nothing else is no purchase. It
 *     corrects what the year's sales or uttag of the account were booked at
 *     (for a kapitalförsäkring, the part of an uttag that was its värdeökning
 *     and so income, BFNAR 2016:10 punkt 8.4C and 11.13A). Without one it
 *     takes back what stands written down;
 *   - what goes from the holding's account to the account of its
 *     nedskrivningar is moved there, and neither written down nor taken back.
 *     The other way is a holding that is gone with its nedskrivning, as booked.
 * The years before are read as well: what they wrote down is in the opening
 * balance, and an återföring takes back no more than that (punkt 11.23). Where
 * the books show a nedskrivning but not how it belongs in the note, the figures
 * stay as booked, and the user is told.
 */
import { roundOre, sumOre } from '@/lib/money'
import { inOrder, isOpening, nameOf, netDebits, type HoldingVoucher } from './financial-asset-revaluations'

/** The year's figures of a post, positive amounts. */
interface Figures {
  /** Written down at the start of the year. */
  opening: number
  /** The part of `opening` that no verifikat shows, only that it was taken back or moved in the year. */
  assumed: number
  written: number
  released: number
  /** Gone with holdings that were sold. */
  left: number
  /** Moved to the post's accounts of nedskrivningar, and back from them. */
  movedOut: number
  movedIn: number
  /** Debits that lowered what the year's sales and uttag were booked at. */
  corrected: number
  /** Taken back beyond what was written down, on a holding whose purchase is in the books: left as booked. */
  excess: number
}

/** What a post's holdings were written down by on their own accounts. */
export interface HoldingWriteDowns extends Figures {
  /** The verifikat `corrected` is from. */
  corrections: string[]
  /** The verifikat read as nedskrivningar or återföringar though they are on other result accounts, of every year while it stands. */
  interpreted: string[]
  /** Whether one of them is the year's. */
  interpretedInYear: boolean
  /** A part of what is on a written down account was sold, and the books do not say how much of the nedskrivning went along, if any. */
  partSold: boolean
  /** All that was left on a written down account was sold or paid, and the books do not say whether a holding that is written down to nothing is still there. */
  allSold: boolean
  /** The verifikat that may leave holdings at an anskaffningsvärde less nedskrivningar, of every year while their accounts have any. */
  unsettled: string[]
}

const NAMED_WRITE_DOWN = /^\s*(?:rättelse:\s*)*(?:årets\s+)?(?:nedskrivning|återför(?:ing|d|t|a)\b.{0,40}\bnedskrivning)/i
const isIn = (...groups: string[]) => (account: string) => groups.includes(account.slice(0, 3))
/** BAS: nedskrivningar and återföringar of finansiella anläggningstillgångar. */
const isWriteDownResult = isIn('807', '808', '817', '818', '827', '828')
/** BAS: those of them that take a nedskrivning back. */
const isTakenBackResult = isIn('808', '818', '828')
/** BAS: the result when they are sold. */
const isSaleResult = isIn('802', '812', '822')
/** BAS 80-82: every result of theirs. */
const isHoldingResult = (account: string) => account >= '8000' && account <= '8299'
/** Omsättningstillgångar but for the bank, which some write down on the same result accounts. */
const isCurrentAsset = (account: string) => account >= '1400' && account < '1900'
/** BAS: andelar and värdepapper, where each purchase can be a holding of its own. A kapitalförsäkring is one, however it was paid in. */
const isShare = isIn('131', '133', '135')

type Amounts = Map<string, number>
/** A holding that moved: its nedskrivning, and what was paid for it. */
interface Carried { from: string; to: string; pool: number; costs: number[] }
/** One of several holdings that was sold: what was paid for it, and the nedskrivning it took along. */
interface OneSold { cost: number; pool: number }
/**
 * What moved to an account beside others of its post: a part of a holding that
 * is written down, whose nedskrivning stayed; all of one that the amount says
 * is another; the one it says is written down, with its nedskrivning; or
 * something from an account with nothing written down.
 */
interface Part { at: number; from: string; amount: number; is: 'part' | 'another' | 'writtenDown' | 'unwritten' }
const get = (amounts: ReadonlyMap<string, number>, key: string) => amounts.get(key) ?? 0
const add = (amounts: Amounts, key: string, amount: number) => amounts.set(key, roundOre(get(amounts, key) + amount))
const near = (a: number, b: number, within = 0.005) => Math.abs(a - b) <= within
const totalOf = (amounts: Iterable<readonly [string, number]>) => sumOre([...amounts].map(([, amount]) => amount))

/**
 * Per balance sheet post, from the verifikat of every year in the books up to
 * the year's end. A post without any of it is left out.
 */
export function holdingWriteDowns(
  vouchers: readonly HoldingVoucher[],
  /** The first day of each year in the books, in order, the last of them that of the note's year. */
  yearStarts: readonly string[],
  accounts: {
    /** The post an account of finansiella anläggningstillgångar is in, or null for any other account. */
    postOf: (account: string) => string | null
    /** Whether it is an account of accumulated nedskrivningar. */
    isImpairment: (account: string) => boolean
  },
): Map<string, HoldingWriteDowns> {
  const { postOf, isImpairment } = accounts
  const isHolding = (account: string) => postOf(account) !== null
  const isCost = (account: string) => isHolding(account) && !isImpairment(account)
  const yearOf = (voucher: HoldingVoucher) => Math.max(0, yearStarts.findLastIndex((start) => start <= voucher.entry_date))

  let balances: Amounts = new Map()
  /**
   * What stands written down on each account. An återföring booked on the
   * holding's account of what is on an account of nedskrivningar is below zero
   * under the post's own name: the two are one sum in the note.
   */
  const pools: Amounts = new Map()
  /** What was paid for the holdings on each account, a sum for each verifikat. */
  const paid = new Map<string, number[]>()
  const paidOn = (account: string) => paid.get(account) ?? []
  /** Accounts with holdings from before the books, whose nedskrivningar then the books do not show. */
  const fromBefore = new Set<string>()
  /** The verifikat read by their text, and those that moved a nedskrivning: a storno in a later year is read as its verifikat. */
  const named = new Set<string>()
  const moves = new Map<string, number>()
  /** What a verifikat moved from one account to another with a holding, booked as paid or took back too much of, for its storno in a later year. */
  const carried = new Map<string, Carried[]>()
  const bought: Amounts = new Map()
  const tooMuchBack: Amounts = new Map()
  const on = (id: string | null, account: string) => `${id} ${account}`
  /** What moved to each account like that, until it is sold or moved back, or what stayed is sold. */
  const partOf = new Map<string, Part>()
  const lowerPart = (account: string, by: number) => {
    const part = partOf.get(account)
    if (!part) return
    if (part.amount - by >= 0.005) partOf.set(account, { ...part, amount: roundOre(part.amount - by) })
    else partOf.delete(account)
  }
  const interpreted = new Map<string, string[]>()
  const partSold = new Set<string>()
  /** Those of them at the start of the year. */
  let partSoldBefore = new Set<string>()
  const unsettled = new Map<string, Array<{ at: number; name: string }>>()
  /** The verifikat of the sales that a nedskrivning went with. */
  const tookAlong = new Set<string>()

  const accountsIn = (post: string) => [...pools.keys()].filter((key) => postOf(key) === post)
  const standsIn = (post: string) => roundOre(sumOre(accountsIn(post).map((key) => get(pools, key))) + get(pools, post))
  const onImpairmentAccounts = (post: string) => -totalOf([...balances].filter(([account]) => postOf(account) === post && isImpairment(account)))

  /** The year's figures, begun anew each year. */
  let byPost = new Map<string, HoldingWriteDowns>()
  const of = (post: string) => {
    const known = byPost.get(post)
    if (known) return known
    const none: HoldingWriteDowns = {
      opening: 0,
      assumed: 0,
      written: 0,
      released: 0,
      left: 0,
      movedOut: 0,
      movedIn: 0,
      corrected: 0,
      excess: 0,
      corrections: [],
      interpreted: [],
      interpretedInYear: false,
      partSold: false,
      allSold: false,
      unsettled: [],
    }
    byPost.set(post, none)
    return none
  }
  const tally = (post: string, key: keyof Figures, amount: number) => {
    of(post)[key] = roundOre(of(post)[key] + amount)
  }
  const open = () => {
    byPost = new Map()
    for (const post of new Set([...pools.keys()].map((key) => postOf(key) ?? key))) of(post).opening = standsIn(post)
  }
  const interpret = (post: string, name: string) => {
    interpreted.set(post, [...(interpreted.get(post) ?? []), name])
    of(post).interpretedInYear = true
  }
  const leaveUnsettled = (account: string, at: number, name: string) => unsettled.set(account, [...(unsettled.get(account) ?? []), { at, name }])

  /** A debit against the result of a sale and nothing else, read when the year's sales are known. */
  interface AgainstSales {
    at: number
    post: string
    account: string
    amount: number
    name: string
    /** Whether the holding there then was bought after another was sold in full. */
    isAnother: boolean
    /** What was sold for payment between the sale that left the account empty and this. */
    soldSince: number
    /** What stood written down then: it takes back no nedskrivning that is booked later. */
    pool: number
    /** What is left of that after the återföringar and moves since. */
    left: number
    /** When the account was last left empty before it. */
    since: number
  }
  let againstSales: AgainstSales[] = []
  /** The last sale that left an account empty: what stood written down then and has not been moved since, what had been paid for, the balance without later purchases, the year's sales up to it, and whether a gain, a loss or an återföring is booked with it. */
  interface Emptied { at: number; pool: number; purchases: number; balance: number; sold: number; soldForPayment: number; sales: string[]; hasResult: boolean }
  let emptied = new Map<string, Emptied>()
  /** When all that was on an account last moved to another. */
  const movedAway = new Map<string, number>()
  const emptySince = (account: string) => Math.max(emptied.get(account)?.at ?? -1, movedAway.get(account) ?? -1)
  /** The balance that sale left, with the corrections booked after it: of what it took too much, then of the sales since, and else of the sale itself. */
  const balanceAfter = (account: string, was: Emptied, corrections: readonly AgainstSales[]) => {
    let { balance } = was
    let ofLaterSales = 0
    for (const { amount, soldSince } of corrections.filter((one) => one.account === account && one.at > was.at)) {
      const tooMuch = Math.min(amount, Math.max(0, -balance))
      const ofLater = Math.min(amount - tooMuch, Math.max(0, soldSince - ofLaterSales))
      ofLaterSales = roundOre(ofLaterSales + ofLater)
      balance = roundOre(balance + amount - ofLater)
    }
    return balance
  }
  /** Whether something was bought, or moved, to an account after the sale that left it empty. */
  const cameAfter = (account: string, was: Emptied) => paidOn(account).length > was.purchases || (partOf.get(account)?.at ?? -1) > was.at
  /**
   * The sale of all that was on an account, when what is there now came
   * after it. One of more than the redovisat värde, or one that a later
   * verifikat corrects, may have left a part: that is known at the year's end.
   */
  const soldBefore = (account: string) => {
    const was = emptied.get(account)
    return was && cameAfter(account, was) && near(balanceAfter(account, was, againstSales), 0) ? was : undefined
  }
  /** What is written down on an account, without what went with a holding sold before the one there now (closeYear). */
  const poolOf = (account: string) => roundOre(Math.max(0, get(pools, account) - (soldBefore(account)?.pool ?? 0)))
  /** The sale that left nothing on an account as far as is known by now, also one of more than the redovisat värde. */
  const soldOut = (account: string) => {
    const was = emptied.get(account)
    return was && balanceAfter(account, was, againstSales) < 0.005 ? was : undefined
  }
  /** What is written down on an account, for a verifikat on another: what went with a sale of all there is not that one's. */
  const poolBeside = (account: string) => roundOre(Math.max(0, get(pools, account) - (soldOut(account)?.pool ?? 0)))

  /**
   * Takes from what is written down: on the account itself, then, for an
   * återföring, on the post's accounts of nedskrivningar, then on the account
   * the holding is a part from, then on the post's other holdings. A move to those accounts after a full sale is of what was sold,
   * whose nedskrivning then did not go with it, unless what was bought since is
   * written down by as much. What is beyond that was written down before the books, when the holding is that
   * old. Returns what was taken.
   */
  const take = (post: string, account: string, amount: number, alsoOnImpairmentAccounts: boolean): number => {
    const was = alsoOnImpairmentAccounts ? undefined : emptied.get(account)
    const there = thereNow(account)
    const ofLater = there.was ? there.pool : 0
    if (was && (amount > ofLater || (near(amount, was.pool) && !near(amount, ofLater)))) was.pool = roundOre(was.pool - Math.min(amount, was.pool))
    const isOlder = fromBefore.has(account) && !soldBefore(account)
    const part = partOf.get(account)
    const source = part?.is === 'part' ? part.from : undefined
    const others = accountsIn(post).filter((key) => key !== account && key !== source && !isOlder)
    const beside = [...(source ? [[source, Math.max(0, get(pools, source))] as const] : []), ...others.map((key) => [key, poolBeside(key)] as const)]
    const holdings = roundOre(poolOf(account) + totalOf(beside))
    const known = Math.max(0, alsoOnImpairmentAccounts ? roundOre(holdings + get(pools, post) + onImpairmentAccounts(post)) : holdings)
    const beyond = roundOre(Math.max(0, amount - known))
    if (beyond > 0 && isOlder) {
      tally(post, 'assumed', beyond)
      tally(post, 'opening', beyond)
      add(pools, account, beyond)
    }
    const taken = isOlder ? amount : roundOre(amount - beyond)
    let rest = taken
    const takeFrom = (key: string, has: number) => {
      const its = Math.min(rest, Math.max(0, has))
      if (its <= 0) return
      add(pools, key, -its)
      rest = roundOre(rest - its)
      // It is no longer there for a debit against the result of a sale before it (closeYear).
      for (const one of againstSales) if (one.account === key && one.since === emptySince(key)) one.left = Math.min(one.left, poolOf(key))
    }
    takeFrom(account, poolOf(account))
    if (alsoOnImpairmentAccounts) takeFrom(post, onImpairmentAccounts(post) + get(pools, post))
    for (const [key, has] of beside) takeFrom(key, has)
    return taken
  }

  /**
   * How much of a verifikat's nedskrivning, or återföring, is on each account:
   * the total its result accounts say, given to the accounts on the other side.
   * When those have more than that, it is on the accounts of nedskrivningar,
   * on the holdings or on the one account with the same amount, and otherwise
   * only what no other account can have had is read. When they have less, it
   * is not theirs.
   */
  const shareOut = (total: number, side: ReadonlyMap<string, number>): Amounts => {
    const all = [...side].filter(([, amount]) => amount >= 0.005)
    const beyond = roundOre(totalOf(all) - total)
    if (total < 0.005 || beyond < -0.005) return new Map()
    if (near(beyond, 0)) return new Map(all)
    const others = all.filter(([account]) => !isCost(account))
    if (near(totalOf(others), total)) return new Map(others)
    const holdings = all.filter(([account]) => isHolding(account))
    if (near(totalOf(holdings), total)) return new Map(holdings)
    const same = all.filter(([, amount]) => near(amount, total))
    if (same.length === 1) return new Map(same)
    return new Map(all.map(([account, amount]) => [account, roundOre(amount - beyond)] as const).filter(([, amount]) => amount >= 0.005))
  }

  /** The year's sales on each account of holdings that were written down by then, what was written down at the last of them, and all sales with a payment. */
  let sold: Amounts = new Map()
  let poolWhenSold: Amounts = new Map()
  let soldForPayment: Amounts = new Map()
  /** The verifikat of the sales in `sold`. */
  let sales = new Map<string, string[]>()
  /** Posts where one of several holdings was sold at what was paid for it: told when any nedskrivning stands at the year's end, wherever it moved. */
  let soldAtCost = new Set<string>()

  /** Moves a nedskrivning from the post's accounts of them to a holding's own, first to where an återföring was booked instead. */
  const bringBack = (post: string, account: string, amount: number) => {
    const restored = Math.min(amount, Math.max(0, -get(pools, post)))
    add(pools, post, restored)
    add(pools, account, amount - restored)
    tally(post, 'movedIn', amount)
  }

  /** Takes back what was read as paid for a holding on an account. */
  const unpay = (account: string, cost: number) => {
    const costs = [...paidOn(account)]
    const its = costs.lastIndexOf(cost)
    if (its < 0) return
    costs.splice(its, 1)
    paid.set(account, costs)
    const was = emptied.get(account)
    if (was && its < was.purchases) was.purchases -= 1
  }
  const carry = (id: string, one: Carried) => {
    const { from, to, pool, costs } = one
    if (pool >= 0.005) {
      // How much of it went with a part that was sold before is not known on the other account either.
      const { was } = thereNow(from)
      if (partSold.has(from) || get(sold, from) - (was?.sold ?? 0) >= 0.005) partSold.add(to)
      if (!was && partSoldBefore.has(from)) partSoldBefore.add(to)
    }
    add(pools, from, -pool)
    add(pools, to, pool)
    for (const cost of costs) unpay(from, cost)
    paid.set(to, [...paidOn(to), ...costs])
    carried.set(id, [...(carried.get(id) ?? []), one])
  }
  /** The holdings on an account that can move: not what was sold in full before them, which leaves at the year's end. */
  const thereNow = (account: string) => {
    const sale = soldOut(account)
    const was = sale && cameAfter(account, sale) ? sale : undefined
    return { was, pool: roundOre(Math.max(0, get(pools, account) - (was?.pool ?? 0))), costs: paidOn(account).slice(was?.purchases ?? 0) }
  }
  /**
   * Notes what moved to an account. There is one record for each account: when
   * something from another one was there before, the two are not known apart
   * after this, and the user is told.
   */
  const cameTo = (voucher: HoldingVoucher, to: string, part: Part, at: number) => {
    const there = partOf.get(to)
    if (there?.from === part.from) return partOf.set(to, { ...part, amount: roundOre(there.amount + part.amount), is: there.is === 'part' ? 'part' : part.is })
    if (there && there.is !== 'unwritten') {
      if (part.is === 'unwritten') return
      leaveUnsettled(to, at, nameOf(voucher))
    }
    partOf.set(to, part)
  }
  /** A part comes back to the account it is from. When the rest there was sold since, the nedskrivning did not go with that: it can be the part's. */
  const cameHome = (to: string, part: Part) => {
    const was = emptied.get(to)
    if (part.is !== 'part' || !was || was.at < part.at) return
    was.pool = 0
    partSold.add(to)
  }
  /**
   * One of several holdings on an account moves. Its nedskrivning goes along
   * when the amount is what was paid for one of them less that, and stays when
   * it is what was paid for one. Otherwise it stays. The user is told when what
   * moved without it is sold: what was paid in several times can be one, and a
   * dotterföretag whose tillskott is written off stands at what it cost.
   */
  const carryOne = (voucher: HoldingVoucher, from: string, to: string, amount: number, at: number) => {
    const { id } = voucher
    const { pool, costs } = thereNow(from)
    const whole = costs.filter((cost) => near(cost, amount, 1))
    const less = pool < 0.005 ? [] : costs.filter((cost) => near(cost - pool, amount, 1))
    const move = (is: Part['is']) => cameTo(voucher, to, { at, from, amount, is }, at)
    const part = partOf.get(from)
    if (less.length === 1 && whole.length === 0) {
      if (part?.from === to) partOf.delete(from)
      else if (!isShare(from) && !partOf.has(to)) move('writtenDown')
      return carry(id, { from, to, pool, costs: [less[0]] })
    }
    const isAnother = whole.length > 0 && less.length === 0
    // One that came with its nedskrivning, beside others now, leaves without it: that is a part again.
    const isKnown = !isAnother && part && (part.is !== 'writtenDown' || pool < 0.005)
    if (isKnown && part.from === to) {
      cameHome(to, part)
      return lowerPart(from, amount)
    }
    if (isKnown && near(amount, part.amount)) {
      partOf.delete(from)
      return cameTo(voucher, to, part, at)
    }
    if (isAnother) carry(id, { from, to, pool: 0, costs: [whole[0]] })
    if (isAnother && part?.is === 'another' && near(amount, part.amount)) {
      // The same one moves on: the user is still told when it is sold.
      partOf.delete(from)
      if (part.from !== to) cameTo(voucher, to, part, at)
      return
    }
    if (pool < 0.005) {
      if (!isAnother && !partOf.has(to)) move('unwritten')
    } else move(isAnother ? 'another' : 'part')
  }

  /**
   * A holding that moves to another account of its post takes its nedskrivning
   * along when it leaves the first one empty. Taken up at more than it stood
   * at, the rest is its nedskrivning, moved to the accounts of them. The storno
   * brings back what the verifikat moved. From one account to several it is read
   * as a verifikat for each of them. From several to several the amounts say
   * what went where, and when they do not, the user is told.
   */
  const readTransfer = (voucher: HoldingVoucher, post: string, net: Amounts, at: number) => {
    const costs = [...net].filter(([account]) => isCost(account)).sort(([, a], [, b]) => b - a)
    const [to] = costs[0]
    const [last] = costs[costs.length - 1]
    const sources = costs.filter(([, amount]) => amount < 0)
    const destinations = costs.filter(([, amount]) => amount > 0)
    const soldBeforeIt = new Map(sources.map(([account]) => [account, emptied.has(account) ? undefined : oneSold(account)]))
    for (const [account, amount] of net) add(balances, account, amount)
    const came = carried.get(voucher.reverses_id ?? '') ?? []
    const isSeveral = sources.length > 1 && destinations.length > 1
    /** The one account that got what this one had, and no other had as much. */
    const sameAmount = (amount: number) => {
      const got = destinations.filter(([, its]) => near(its, -amount))
      return got.length === 1 && sources.filter(([, its]) => near(its, amount)).length === 1 ? got[0][0] : undefined
    }
    if (isSeveral && came.length === 0 && sources.some(([account, amount]) => poolOf(account) >= 0.005 && !sameAmount(amount))) {
      for (const [account] of destinations) leaveUnsettled(account, at, nameOf(voucher))
    }
    const toImpairments = Math.max(0, totalOf(costs))
    if (toImpairments >= 0.005) {
      // From what the accounts it moves have, and then from what else there is.
      let moved = 0
      for (const [account, amount] of [...costs].reverse()) {
        const its = amount < 0 ? Math.min(poolOf(account), roundOre(toImpairments - moved)) : 0
        if (its >= 0.005) moved = roundOre(moved + take(post, account, its, false))
      }
      if (toImpairments - moved >= 0.005) moved = roundOre(moved + take(post, last, roundOre(toImpairments - moved), false))
      tally(post, 'movedOut', moved)
      moves.set(voucher.id, moved)
    }
    const back = moves.get(voucher.reverses_id ?? '') ?? 0
    if (back > 0) bringBack(post, to, back)
    for (const [account, amount] of sources) {
      const one = soldBeforeIt.get(account)
      if (one?.pool === 0) leaveOne(account, one)
      const isOlder = fromBefore.has(account) && !soldBefore(account)
      const isEmpty = get(balances, account) < 0.005
      const cameHere = came.filter((one) => one.to === account)
      const own = isSeveral ? sameAmount(amount) : undefined
      if (cameHere.length > 0 && (!isEmpty || destinations.length > 1)) {
        for (const one of cameHere) {
          if (partOf.get(account)?.from === one.from) partOf.delete(account)
          carry(voucher.id, { from: account, to: one.from, pool: Math.min(one.pool, thereNow(account).pool), costs: one.costs })
        }
      } else if (sources.length === 1) {
        // The least first: what is left of an account that is empty now went with the most.
        for (const [other, its] of [...destinations].reverse()) if (!isEmpty || other !== to) carryOne(voucher, account, other, its, at)
      } else if (!isEmpty) carryOne(voucher, account, own ?? to, roundOre((account === last ? toImpairments : 0) - amount), at)
      if (isEmpty) {
        // Unless what moves can be the written down one as well (carryOne).
        if (one && one.pool > 0 && near(poolSold(account), one.pool)) leaveOne(account, one)
        follow(voucher, account, own ?? to, at)
      }
      if (isOlder) for (const other of own ? [own] : destinations.map(([its]) => its)) fromBefore.add(other)
    }
  }
  const follow = (voucher: HoldingVoucher, from: string, to: string, at: number) => {
    const { was, pool, costs } = thereNow(from)
    movedAway.set(from, at)
    carry(voucher.id, { from, to, pool, costs })
    const verifikat = unsettled.get(from) ?? []
    const isSold = (one: { at: number }) => was !== undefined && one.at <= was.at
    unsettled.set(to, [...(unsettled.get(to) ?? []), ...verifikat.filter((one) => !isSold(one)).map(({ name }) => ({ at, name }))])
    unsettled.set(from, verifikat.filter(isSold))
    if (!was) {
      if (fromBefore.delete(from)) fromBefore.add(to)
      // Nothing is left of what was sold in part: what comes to the account now is another holding.
      partSold.delete(from)
      partSoldBefore.delete(from)
    }
    const isOfThese = (part: Part) => part.from === from && (!was || part.at > was.at)
    const moved = [...partOf].filter(([account, part]) => account === from || isOfThese(part))
    for (const [account] of moved) partOf.delete(account)
    for (const [account, part] of moved) {
      const [its, stayedOn] = [account === from ? to : account, isOfThese(part) ? to : part.from]
      if (its !== stayedOn) cameTo(voucher, its, { ...part, from: stayedOn }, at)
      else if (account === from) cameHome(its, part)
    }
  }

  const read = (voucher: HoldingVoucher, at: number) => {
    const { lines } = voucher
    const net = netDebits(voucher, isHolding)
    const post = postOf([...net.keys()][0])!
    const amounts = [...net].filter(([account]) => isCost(account)).map(([, amount]) => amount)
    // Holdings on both sides of a verifikat within a post, taken up at no less than they stood at: it moves them, and its storno moves them back (holdingsMovedWithin).
    const more = voucher.reverses_id ? -sumOre(amounts) : sumOre(amounts)
    if (lines.every((line) => postOf(line.account_number) === post) && Math.min(...amounts) < 0 && Math.max(...amounts) > 0 && more > -0.005) return readTransfer(voucher, post, net, at)

    const debits: Amounts = new Map()
    const credits: Amounts = new Map()
    for (const { account_number: account, debit, credit } of lines) {
      if (!isHolding(account) && !isCurrentAsset(account)) continue
      add(debits, account, debit || 0)
      add(credits, account, credit || 0)
    }
    const isOnlyResult = lines.every(({ account_number: account }) => isHolding(account) || isHoldingResult(account))
    const isNamed = isOnlyResult && (NAMED_WRITE_DOWN.test(voucher.description ?? '') || named.has(voucher.reverses_id ?? ''))
    const results = [...netDebits(voucher, isNamed ? isHoldingResult : isWriteDownResult)]
    const share = (total: number, side: Amounts) => {
      const shares = shareOut(total, side)
      // More than the accounts surely had: the rest is on one of them, and stays as booked.
      if (totalOf(side) - total >= 0.005 && total - totalOf(shares) >= 0.005) {
        for (const [account, amount] of side) if (isCost(account) && amount >= 0.005) leaveUnsettled(account, at, nameOf(voucher))
      }
      return shares
    }
    const down = share(sumOre(results.map(([, amount]) => Math.max(0, amount))), credits)
    const back = share(sumOre(results.map(([, amount]) => Math.max(0, -amount))), debits)
    const onHoldingsOwn = [...down.keys(), ...back.keys()].filter(isCost)
    if (isNamed && results.some(([account, amount]) => !near(amount, 0) && !isWriteDownResult(account))) {
      named.add(voucher.id)
      for (const its of new Set(onHoldingsOwn.map((account) => postOf(account)!))) interpret(its, nameOf(voucher))
    }
    const isAgainstSales = onHoldingsOwn.length === 0
      && lines.every(({ account_number: account }) => (isCost(account) && postOf(account) === post) || isSaleResult(account))

    /** What the accounts of nedskrivningar have on a side beyond the verifikat's own nedskrivning or återföring. */
    const beyond = (its: string, side: Amounts, shares: Amounts) =>
      totalOf([...side].filter(([account]) => postOf(account) === its && isImpairment(account)).map(([account, amount]) => [account, amount - get(shares, account)]))
    const cameOn = (account: string) => roundOre(get(debits, account) - get(back, account))
    const toImpairments = new Set(
      [...new Set([...net.keys()].map((account) => postOf(account)!))].filter((its) => {
        const came = sumOre([...net.keys()].filter((account) => isCost(account) && postOf(account) === its).map(cameOn))
        return came >= 0.005 && near(came, beyond(its, credits, down))
      }),
    )

    // A written down holding that comes back with the storno of an earlier year's sale comes at its redovisat värde. So does one from another post, unless its nedskrivning is on an account of its own there.
    const isMove = lines.every((line) => isHolding(line.account_number))
    const movedFrom = [...net].filter(([account, amount]) => isMove && amount < 0 && isCost(account) && poolOf(account) >= 0.005).map(([account]) => postOf(account))
    for (const [account, amount] of net) {
      if (amount < 0.005 || !isCost(account)) continue
      const isFromAnother = movedFrom.some((from) => from !== postOf(account)) && beyond(postOf(account)!, credits, down) < 0.005
      if (tookAlong.has(voucher.reverses_id ?? '') || isFromAnother) leaveUnsettled(account, at, nameOf(voucher))
    }

    for (const [account, amount] of net) {
      const its = postOf(account)!
      if (isImpairment(account)) continue
      // The storno of an återföring that was larger than the nedskrivningar: beyond them it was read as paid.
      const over = Math.min(get(down, account), get(tooMuchBack, on(voucher.reverses_id, account)))
      const written = roundOre(get(down, account) - over)
      if (written > 0) {
        add(pools, account, written)
        tally(its, 'written', written)
      }
      const takenBack = get(back, account)
      if (takenBack > 0) {
        const was = emptied.get(account)
        const since = was ? Math.max(0, get(pools, account) - was.pool) : 0
        const isSold = soldBefore(account) !== undefined
        const taken = take(its, account, takenBack, true)
        tally(its, 'released', taken)
        tally(its, 'excess', takenBack - taken)
        add(tooMuchBack, on(voucher.id, account), takenBack - taken)
        // What was sold in full stays sold: the återföring is on what was bought since, and otherwise what is beyond the nedskrivningar since is on what was sold.
        if (was && !isSold) was.balance = roundOre(was.balance + Math.max(0, takenBack - since))
      }
      let came = cameOn(account)
      if (came >= 0.005 && toImpairments.has(its)) {
        const moved = take(its, account, came, false)
        tally(its, 'movedOut', moved)
        moves.set(voucher.id, roundOre((moves.get(voucher.id) ?? 0) + moved))
        came = roundOre(came - moved)
      }
      let out = roundOre(get(credits, account) - written - over)
      // Back from the accounts of nedskrivningar: an återföring that was booked here, or a move that is reversed.
      const undone = Math.min(out, beyond(its, debits, back), moves.get(voucher.reverses_id ?? '') ?? 0)
      const home = Math.max(undone, Math.min(out, beyond(its, debits, back), -get(pools, its)))
      if (home >= 0.005) {
        bringBack(its, account, home)
        out = roundOre(out - home)
      }
      add(balances, account, amount)
      if (isAgainstSales && amount > 0) {
        const soldSince = roundOre(get(soldForPayment, account) - (emptied.get(account)?.soldForPayment ?? 0))
        againstSales.push({ at, post: its, account, amount, name: nameOf(voucher), isAnother: soldBefore(account) !== undefined, soldSince, pool: poolOf(account), left: poolOf(account), since: emptySince(account) })
      } else if (came >= 0.005) {
        paid.set(account, [...paidOn(account), came])
        add(bought, on(voucher.id, account), came)
      }
      // The storno of a purchase is no sale, and takes no nedskrivning along unless a sale took the rest.
      const unpaid = Math.min(out, get(bought, on(voucher.reverses_id, account)))
      if (unpaid >= 0.005) {
        unpay(account, unpaid)
        out = roundOre(out - unpaid)
      }
      if (out >= 0.005) {
        const part = partOf.get(account)
        if ((part?.is === 'part' || part?.is === 'another') && get(pools, part.from) >= 0.005) partSold.add(part.from)
        // A kapitalförsäkring that was paid in several times is moved in part with the same amounts.
        if (part?.is === 'writtenDown' && get(balances, account) < 0.005) of(its).allSold = true
        lowerPart(account, out)
        const cost = paidOn(account).find((its) => near(its, out, 1))
        if (poolOf(account) >= 0.005) {
          add(sold, account, out)
          poolWhenSold.set(account, poolOf(account))
          sales.set(account, [...(sales.get(account) ?? []), voucher.id])
        } else if (cost !== undefined && isShare(account)) unpay(account, cost)
        if (!isOnlyResult) add(soldForPayment, account, out)
      } else if (unpaid < 0.005 || (get(sold, account) < 0.005 && !partSold.has(account))) continue
      const was = emptied.get(account)
      if (out < 0.005 && was) was.balance = roundOre(was.balance - unpaid)
      else if (get(balances, account) < 0.005) {
        partOf.delete(account)
        partSold.delete(account)
        emptied.set(account, { at, pool: get(pools, account), purchases: paidOn(account).length, balance: get(balances, account), sold: get(sold, account), soldForPayment: get(soldForPayment, account), sales: sales.get(account) ?? [], hasResult: lines.some((line) => isSaleResult(line.account_number) || isTakenBackResult(line.account_number)) })
      }
    }
    for (const [account, amount] of net) if (isImpairment(account)) add(balances, account, amount)
  }

  const leave = (account: string, amount: number, by: readonly string[]) => {
    add(pools, account, -amount)
    tally(postOf(account)!, 'left', amount)
    for (const id of by) tookAlong.add(id)
  }
  const poolSold = (account: string) => Math.min(get(pools, account), get(poolWhenSold, account))
  /**
   * One of several holdings, sold at what was paid for it and no other, took
   * nothing along, and sold at that less the nedskrivning it took that. It is
   * not known of two that cost the same, which can be one that was paid in
   * twice, nor when what was paid is not what is there: a part was sold before.
   */
  const oneSold = (account: string): OneSold | undefined => {
    const pool = poolSold(account)
    const amount = get(sold, account)
    const costs = paidOn(account)
    if (pool < 0.005 || amount < 0.005 || !isShare(account) || costs.length < 2 || sales.get(account)?.length !== 1) return undefined
    if (!near(sumOre(costs), get(balances, account) + get(pools, account) + amount, 1)) return undefined
    const less = costs.filter((cost) => near(cost - pool, amount, 1))
    const whole = costs.filter((cost) => near(cost, amount, 1))
    return less.length + whole.length === 1 ? { cost: [...less, ...whole][0], pool: less.length === 1 ? pool : 0 } : undefined
  }
  const leaveOne = (account: string, { cost, pool }: OneSold) => {
    // One sold at what was paid for it can be a part of them all, when they are one, or the written down one, when that is what a tillskott to it was written down by.
    if (pool === 0) {
      partSold.add(account)
      soldAtCost.add(postOf(account)!)
    } else {
      if (partSold.has(account)) of(postOf(account)!).partSold = true
      leave(account, pool, sales.get(account) ?? [])
    }
    unpay(account, cost)
    sold.delete(account)
  }
  const closeYear = () => {
    const reopening: AgainstSales[] = []
    /** What those before took back of the same nedskrivningar. */
    const takenBack: Amounts = new Map()
    for (const one of againstSales) {
      const { at, post, account, amount, name, isAnother } = one
      const holding = on(String(one.since), account)
      const left = Math.min(roundOre(one.left - get(takenBack, holding)), poolOf(account))
      if (get(soldForPayment, account) >= amount) {
        add(soldForPayment, account, -amount)
        // One of more than was sold since the nedskrivning is of a sale before it.
        if (get(sold, account) >= amount) add(sold, account, -amount)
        tally(post, 'corrected', amount)
        of(post).corrections.push(name)
        reopening.push(one)
      } else if (left >= amount) {
        add(pools, account, -amount)
        add(takenBack, holding, amount)
        tally(post, 'released', amount)
        interpret(post, name)
        if (!isAnother) reopening.push({ ...one, soldSince: 0 })
      } else {
        // More than was left of what it was written down by: a part of it can be an återföring.
        if (one.pool >= 0.005) leaveUnsettled(account, at, name)
        paid.set(account, [...paidOn(account), amount])
      }
    }
    // Sold in full, a holding took its nedskrivning along: what the account has now was bought since.
    for (const [account, was] of emptied) {
      was.balance = balanceAfter(account, was, reopening)
      if (was.balance >= 0.005) {
        if (partSoldBefore.has(account)) partSold.add(account)
        continue
      }
      const gone = Math.min(was.pool, get(pools, account))
      // What of it went with a part that was sold an earlier year is not known, also when the rest goes.
      if (gone >= 0.005 && partSoldBefore.has(account)) of(postOf(account)!).partSold = true
      // A part of what was sold was moved before it, and is still on another account.
      const parts = [...partOf].filter(([, one]) => one.from === account && one.at < was.at)
      const part = parts.find(([to, one]) => one.is === 'part' && get(balances, to) >= 0.005)?.[0]
      for (const [to] of parts) partOf.delete(to)
      if (gone > 0 && part) {
        add(pools, account, -gone)
        add(pools, part, gone)
        partSold.add(part)
      } else if (gone > 0) {
        leave(account, gone, was.sales)
        // One of several holdings can be written down to nothing, and a claim can stand after what was left of it is paid.
        const costs = paidOn(account).slice(0, was.purchases)
        const hasResult = was.hasResult || reopening.some((one) => one.account === account && one.at > was.at)
        if ((costs.length > 1 && costs.some((cost) => cost - was.pool < 0.005)) || (!isShare(account) && !hasResult)) of(postOf(account)!).allSold = true
      }
      paid.set(account, paidOn(account).slice(was.purchases))
      if (near(was.balance, 0)) fromBefore.delete(account)
      add(sold, account, -was.sold)
    }
    for (const account of [...sold.keys()]) {
      if (poolSold(account) < 0.005 || get(sold, account) < 0.005) continue
      const one = oneSold(account)
      if (one) leaveOne(account, one)
      else partSold.add(account)
    }
    for (const account of [...partSold]) if (get(pools, account) < 0.005) partSold.delete(account)
    for (const post of soldAtCost) if (standsIn(post) + onImpairmentAccounts(post) >= 0.005) of(post).partSold = true
    // An återföring on the holding's account of what an account of nedskrivningar held is gone when that account is empty.
    for (const post of [...pools.keys()].filter((key) => !isHolding(key))) {
      const below = roundOre(-(Math.max(0, onImpairmentAccounts(post)) + get(pools, post)))
      if (below < 0.005) continue
      add(pools, post, below)
      tally(post, 'left', -below)
    }
  }

  /** The ingående balans, which can differ from what the verifikat of the years before add up to: some are not in the books, or it was regrouped. */
  const readOpening = (voucher: HoldingVoucher, at: number) => {
    const before = balances
    balances = netDebits(voucher, isHolding)
    const change = (account: string) => roundOre(get(balances, account) - get(before, account))
    const changed = [...new Set([...before.keys(), ...balances.keys()])].filter((account) => !near(change(account), 0, 1))
    const costs = changed.filter(isCost)
    const regrouped = new Set<string>()
    for (const account of costs.filter((one) => change(one) < 0)) {
      const to = costs.find((other) => postOf(other) === postOf(account) && near(change(other), -change(account)))
      if (to && get(balances, account) < 0.005) {
        follow(voucher, account, to, at)
        regrouped.add(to)
        continue
      }
      // Less than the books had: what happened to it is not known.
      pools.delete(account)
      paid.set(account, [get(balances, account)])
      fromBefore.add(account)
    }
    for (const account of costs.filter((one) => change(one) > 0)) {
      const toImpairments = -sumOre(changed.filter((other) => isImpairment(other) && postOf(other) === postOf(account)).map(change))
      const pool = get(pools, account)
      if (near(toImpairments, change(account))) add(pools, account, -Math.min(toImpairments, Math.max(0, pool)))
      else if (pool >= 0.005 && !regrouped.has(account)) {
        // More than the books had: by the nedskrivning, it was made before that was booked, and the note follows it. By something else, what it has is not known.
        if (near(change(account), pool, 1)) pools.delete(account)
        leaveUnsettled(account, at, nameOf(voucher))
      }
      fromBefore.add(account)
      if (paidOn(account).length === 0) paid.set(account, [get(balances, account)])
    }
    open()
  }

  const ordered = inOrder(vouchers, yearOf)
  yearStarts.forEach((_, year) => {
    for (const post of [...interpreted.keys()]) if (near(standsIn(post), 0)) interpreted.delete(post)
    for (const [account, verifikat] of [...unsettled]) {
      // What was sold in full has nothing left to settle.
      const was = emptied.get(account)
      const soldAt = was && was.balance < 0.005 ? was.at : -1
      unsettled.set(account, near(get(balances, account), 0) ? [] : verifikat.filter(({ at }) => at > soldAt))
    }
    sold = new Map()
    poolWhenSold = new Map()
    soldForPayment = new Map()
    sales = new Map()
    soldAtCost = new Set()
    emptied = new Map()
    againstSales = []
    partSoldBefore = new Set(partSold)
    open()
    ordered.forEach((voucher, at) => {
      if (yearOf(voucher) !== year) return
      if (isOpening(voucher)) readOpening(voucher, at)
      else if (voucher.lines.some((line) => isHolding(line.account_number))) read(voucher, at)
    })
    closeYear()
  })

  for (const [account, verifikat] of unsettled) {
    if (verifikat.length === 0) continue
    const its = of(postOf(account)!)
    its.unsettled = [...new Set([...its.unsettled, ...verifikat.map(({ name }) => name)])]
  }
  for (const [post, figures] of byPost) {
    figures.interpreted = interpreted.get(post) ?? []
    figures.partSold ||= [...partSold].some((account) => postOf(account) === post)
  }
  return new Map(
    [...byPost].filter(([, { opening, written, released, left, movedOut, movedIn, corrected, excess, unsettled: names }]) =>
      names.length > 0 || [opening, written, released, left, movedOut, movedIn, corrected, excess].some((amount) => !near(amount, 0)),
    ),
  )
}
