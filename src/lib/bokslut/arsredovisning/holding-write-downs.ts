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
 * the books cannot tell, the figures stay as booked.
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
  /** A part of the holdings on a written down account was sold, and the books do not say how much of the nedskrivning went along. */
  partSold: boolean
}

const NAMED_WRITE_DOWN = /^\s*(?:rättelse:\s*)*(?:årets\s+)?(?:nedskrivning|återför(?:ing|d|t|a)\b.{0,40}\bnedskrivning)/i
const isIn = (...groups: string[]) => (account: string) => groups.includes(account.slice(0, 3))
/** BAS: nedskrivningar and återföringar of finansiella anläggningstillgångar. */
const isWriteDownResult = isIn('807', '808', '817', '818', '827', '828')
/** BAS: the result when they are sold. */
const isSaleResult = isIn('802', '812', '822')
/** BAS 80-82: every result of theirs. */
const isHoldingResult = (account: string) => account >= '8000' && account <= '8299'
/** Omsättningstillgångar but for the bank, which some write down on the same result accounts. */
const isCurrentAsset = (account: string) => account >= '1400' && account < '1900'
/** BAS: andelar and värdepapper, where each purchase can be a holding of its own. A kapitalförsäkring is one, however it was paid in. */
const isShare = isIn('131', '133', '135')

type Amounts = Map<string, number>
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
  const interpreted = new Map<string, string[]>()
  const partSold = new Set<string>()

  const accountsIn = (post: string) => [...pools.keys()].filter((key) => postOf(key) === post)
  const onHoldings = (post: string) => sumOre(accountsIn(post).map((key) => get(pools, key)))
  const standsIn = (post: string) => roundOre(onHoldings(post) + get(pools, post))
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

  /**
   * Takes from what is written down: on the account itself, then on the post's
   * others, then, for an återföring, on its accounts of nedskrivningar. What is
   * beyond that was written down before the books, when the holding is that
   * old. Returns what was taken.
   */
  const take = (post: string, account: string, amount: number, alsoOnImpairmentAccounts: boolean): number => {
    const known = Math.max(0, alsoOnImpairmentAccounts ? roundOre(standsIn(post) + onImpairmentAccounts(post)) : onHoldings(post))
    const beyond = roundOre(Math.max(0, amount - known))
    if (beyond > 0 && fromBefore.has(account)) {
      tally(post, 'assumed', beyond)
      tally(post, 'opening', beyond)
      add(pools, account, beyond)
    }
    const taken = fromBefore.has(account) ? amount : roundOre(amount - beyond)
    let rest = taken
    for (const key of [account, ...accountsIn(post).filter((other) => other !== account)]) {
      const part = Math.min(rest, Math.max(0, get(pools, key)))
      if (part > 0) add(pools, key, -part)
      rest = roundOre(rest - part)
    }
    if (rest > 0) add(pools, post, -rest)
    return taken
  }

  /**
   * How much of a verifikat's nedskrivning, or återföring, is on each account:
   * the total its result accounts say, given to the accounts on the other side.
   * When those have more than that, it is on the accounts of nedskrivningar or
   * on the one account with the same amount, and otherwise only what no other
   * account can have had is read. When they have less, it is not theirs.
   */
  const shareOut = (total: number, side: ReadonlyMap<string, number>): Amounts => {
    const all = [...side].filter(([, amount]) => amount >= 0.005)
    const beyond = roundOre(totalOf(all) - total)
    if (total < 0.005 || beyond < -0.005) return new Map()
    if (near(beyond, 0)) return new Map(all)
    const others = all.filter(([account]) => !isCost(account))
    if (near(totalOf(others), total)) return new Map(others)
    const same = all.filter(([, amount]) => near(amount, total))
    if (same.length === 1) return new Map(same)
    return new Map(all.map(([account, amount]) => [account, roundOre(amount - beyond)] as const).filter(([, amount]) => amount >= 0.005))
  }

  /** The year's sales on each account, and those of them with a payment. */
  let sold: Amounts = new Map()
  let soldForPayment: Amounts = new Map()
  /** The last sale that left an account empty: what stood written down then, what had been paid for, and the balance without later purchases. */
  let emptied = new Map<string, { at: number; pool: number; purchases: number; balance: number }>()
  /** Debits against the result of a sale and nothing else, read when the year's sales are known. */
  let againstSales: Array<{ at: number; post: string; account: string; amount: number; name: string }> = []

  /** A holding that moves to another account of its post takes its nedskrivning along when it leaves the first one empty. */
  const readTransfer = (net: Amounts) => {
    for (const [account, amount] of net) add(balances, account, amount)
    const costs = [...net].filter(([account]) => isCost(account)).sort(([, a], [, b]) => b - a)
    for (const [account, amount] of costs) if (amount < 0 && get(balances, account) < 0.005) follow(account, costs[0][0])
  }
  const follow = (from: string, to: string) => {
    add(pools, to, get(pools, from))
    paid.set(to, [...paidOn(to), ...paidOn(from)])
    pools.delete(from)
    paid.delete(from)
  }

  const read = (voucher: HoldingVoucher, at: number) => {
    const { lines } = voucher
    const net = netDebits(voucher, isHolding)
    const post = postOf([...net.keys()][0])!
    const amounts = [...net].filter(([account]) => isCost(account)).map(([, amount]) => amount)
    // Holdings on both sides of a verifikat within a post: it moves them (holdingsMovedWithin).
    if (lines.every((line) => postOf(line.account_number) === post) && Math.max(...amounts) > 0 && Math.min(...amounts) < 0) return readTransfer(net)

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
    const down = shareOut(sumOre(results.map(([, amount]) => Math.max(0, amount))), credits)
    const back = shareOut(sumOre(results.map(([, amount]) => Math.max(0, -amount))), debits)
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

    for (const [account, amount] of net) {
      const its = postOf(account)!
      if (isImpairment(account)) continue
      const written = get(down, account)
      if (written > 0) {
        add(pools, account, written)
        tally(its, 'written', written)
      }
      const takenBack = get(back, account)
      if (takenBack > 0) {
        const taken = take(its, account, takenBack, true)
        tally(its, 'released', taken)
        tally(its, 'excess', takenBack - taken)
        const was = emptied.get(account)
        if (was) was.balance = roundOre(was.balance + takenBack)
      }
      let came = cameOn(account)
      if (came >= 0.005 && toImpairments.has(its)) {
        const moved = take(its, account, came, false)
        tally(its, 'movedOut', moved)
        moves.set(voucher.id, roundOre((moves.get(voucher.id) ?? 0) + moved))
        came = roundOre(came - moved)
      }
      let out = roundOre(get(credits, account) - written)
      // Back from the accounts of nedskrivningar: an återföring that was booked here, or a move that is reversed.
      const undone = Math.min(out, beyond(its, debits, back), moves.get(voucher.reverses_id ?? '') ?? 0)
      const home = Math.max(undone, Math.min(out, beyond(its, debits, back), -get(pools, its)))
      if (home >= 0.005) {
        const restored = Math.min(home, Math.max(0, -get(pools, its)))
        add(pools, its, restored)
        add(pools, account, home - restored)
        tally(its, 'movedIn', home)
        out = roundOre(out - home)
      }
      add(balances, account, amount)
      if (isAgainstSales && amount > 0) againstSales.push({ at, post: its, account, amount, name: nameOf(voucher) })
      else if (came >= 0.005) paid.set(account, [...paidOn(account), came])
      if (out < 0.005) continue
      add(sold, account, out)
      if (!isOnlyResult) add(soldForPayment, account, out)
      if (get(balances, account) < 0.005) {
        emptied.set(account, { at, pool: get(pools, account), purchases: paidOn(account).length, balance: get(balances, account) })
      }
    }
    for (const [account, amount] of net) if (isImpairment(account)) add(balances, account, amount)
  }

  const leave = (account: string, amount: number) => {
    add(pools, account, -amount)
    tally(postOf(account)!, 'left', amount)
  }
  const closeYear = () => {
    for (const { at, post, account, amount, name } of againstSales) {
      if (get(soldForPayment, account) >= amount) {
        add(soldForPayment, account, -amount)
        add(sold, account, -amount)
        tally(post, 'corrected', amount)
        of(post).corrections.push(name)
      } else if (get(pools, account) >= amount) {
        add(pools, account, -amount)
        tally(post, 'released', amount)
        interpret(post, name)
      } else {
        paid.set(account, [...paidOn(account), amount])
        continue
      }
      const was = emptied.get(account)
      if (was && at > was.at) was.balance = roundOre(was.balance + amount)
    }
    // Sold in full, a holding took its nedskrivning along: what the account has now was bought since.
    for (const [account, { pool, purchases, balance }] of emptied) {
      if (balance >= 0.005) continue
      // One of several holdings is written down to nothing: it is still there when the others are sold.
      if (purchases > 1 && paidOn(account).slice(0, purchases).some((cost) => near(cost, pool))) {
        paid.set(account, [pool, ...paidOn(account).slice(purchases)])
        continue
      }
      const gone = Math.min(pool, get(pools, account))
      if (gone > 0) leave(account, gone)
      paid.set(account, paidOn(account).slice(purchases))
      sold.delete(account)
    }
    for (const [account, amount] of sold) {
      const pool = get(pools, account)
      if (pool < 0.005 || amount < 0.005) continue
      // One of several holdings, sold at what was paid for it and no other, less the nedskrivning.
      const costs = paidOn(account)
      const less = costs.filter((cost) => near(cost - pool, amount, 1))
      if (isShare(account) && costs.length > 1 && less.length === 1 && !costs.some((cost) => near(cost, amount, 1))) {
        leave(account, pool)
        paid.set(account, costs.filter((cost) => cost !== less[0]))
      } else partSold.add(account)
    }
    for (const account of [...partSold]) if (get(pools, account) < 0.005) partSold.delete(account)
    // An återföring on the holding's account of what an account of nedskrivningar held is gone when that account is empty.
    for (const post of [...pools.keys()].filter((key) => !isHolding(key))) {
      const below = roundOre(-(Math.max(0, onImpairmentAccounts(post)) + get(pools, post)))
      if (below < 0.005) continue
      add(pools, post, below)
      tally(post, 'left', -below)
    }
  }

  /** The ingående balans, which can differ from what the verifikat of the years before add up to: some are not in the books, or it was regrouped. */
  const readOpening = (voucher: HoldingVoucher) => {
    const before = balances
    balances = netDebits(voucher, isHolding)
    const change = (account: string) => roundOre(get(balances, account) - get(before, account))
    const changed = [...new Set([...before.keys(), ...balances.keys()])].filter((account) => !near(change(account), 0, 1))
    const costs = changed.filter(isCost)
    for (const account of costs.filter((one) => change(one) < 0)) {
      const to = costs.find((other) => postOf(other) === postOf(account) && near(change(other), -change(account)))
      if (to && get(balances, account) < 0.005) {
        follow(account, to)
        continue
      }
      // Less than the books had: what happened to it is not known.
      pools.delete(account)
      paid.set(account, [get(balances, account)])
      fromBefore.add(account)
    }
    for (const account of costs.filter((one) => change(one) > 0)) {
      const toImpairments = -sumOre(changed.filter((other) => isImpairment(other) && postOf(other) === postOf(account)).map(change))
      if (near(toImpairments, change(account))) add(pools, account, -Math.min(toImpairments, Math.max(0, get(pools, account))))
      fromBefore.add(account)
      if (paidOn(account).length === 0) paid.set(account, [get(balances, account)])
    }
    open()
  }

  const ordered = inOrder(vouchers, yearOf)
  yearStarts.forEach((_, year) => {
    for (const post of [...interpreted.keys()]) if (near(standsIn(post), 0)) interpreted.delete(post)
    sold = new Map()
    soldForPayment = new Map()
    emptied = new Map()
    againstSales = []
    open()
    ordered.forEach((voucher, at) => {
      if (yearOf(voucher) !== year) return
      if (isOpening(voucher)) readOpening(voucher)
      else if (voucher.lines.some((line) => isHolding(line.account_number))) read(voucher, at)
    })
    closeYear()
  })

  for (const [post, figures] of byPost) {
    figures.interpreted = interpreted.get(post) ?? []
    figures.partSold = [...partSold].some((account) => postOf(account) === post)
  }
  return new Map(
    [...byPost].filter(([, { opening, written, released, left, movedOut, movedIn, corrected, excess }]) =>
      [opening, written, released, left, movedOut, movedIn, corrected, excess].some((amount) => !near(amount, 0)),
    ),
  )
}
