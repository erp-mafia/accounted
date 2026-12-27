/**
 * Uppskrivningar of finansiella anläggningstillgångar, read from the
 * verifikat for the K3 note on them (ledger-fixed-asset-notes.ts). ÅRL 5 kap.
 * 8 § första stycket asks for the anskaffningsvärde (1), what came in and went
 * out (2) and årets uppskrivningar (6), each on its own, and the K3 taxonomy
 * has a block of uppskrivningar for the holdings. A K2 note has none: BFNAR
 * 2016:10 punkt 11.24 and 11.25 refuse the uppskrivning itself.
 *
 * BAS has no account for one, so it is booked on the holding's own account
 * and the balance there is anskaffningsvärde and uppskrivning together. The
 * uppskrivningsfond tells them apart, when one is made and when it goes: ÅRL
 * 4 kap. 6 § allows an uppskrivning only when the amount is set aside to the
 * fund or raises the aktiekapital, and 8 § transfers what stands for an asset
 * from the fund to free equity when the asset is sold.
 * One that raises the aktiekapital at once is not read here: the books show
 * it as they show an apportemission, holdings paid with new shares, and the
 * specification of changes in equity reads it as one too (Nyemission).
 */
import { allocateByWeight } from '@/lib/bokslut/assets/value-adjustment-service'
import { K2_BR_MAPPINGS, K2_RR_MAPPINGS } from '@/lib/bokslut/ixbrl/k2-mapper'
import { isZeroOre, roundOre, sumOre } from '@/lib/money'
import { K3_SPLITS } from './k3-presentation'

/** A verifikat with all its lines (loadEquityEntries). */
export interface HoldingVoucher {
  id: string
  /** Its number as printed ("A12"). */
  voucher: string | null
  entry_date: string
  /** 'opening_balance' marks a year's ingående balans. */
  source_type: string | null
  reverses_id: string | null
  /** Its text. */
  description?: string | null
  lines: ReadonlyArray<{ account_number: string; debit: number; credit: number }>
}

/** A change of the uppskrivningar: made on `to`, moved with a holding between two accounts, or gone from `from`. */
export interface RevaluationChange {
  from?: string
  to?: string
  /** Negative for what is back on `from` by a storno. */
  amount: number
}

/** A verifikat that took something from an account with an uppskrivning, where the books do not say for certain how much of it went along. */
export interface UnexplainedPart {
  /** Its number and date. */
  voucher: string
  account: string
  /** The uppskrivning on the account before it. */
  revalued: number
  /** How much of that is read as gone. */
  leaves: number
  /** Where the part went, when it only moved between accounts of finansiella anläggningstillgångar. */
  movedTo: string[]
}

export interface HoldingRevaluations {
  /** The uppskrivning on each account when the year opens. */
  opening: ReadonlyMap<string, number>
  /** The year's. */
  changes: readonly RevaluationChange[]
  /** Of the year, and of the years before while the account has an uppskrivning. */
  unexplained: UnexplainedPart[]
  /** Verifikat that write up an asset beside others without saying which, with the holdings it may be. */
  unread: Array<{ voucher: string; accounts: string[] }>
  /**
   * What the uppskrivningsfond still has of an ingående balans with finansiella
   * anläggningstillgångar that no verifikat in the books explains: an
   * uppskrivning from before them, on an asset they do not name.
   */
  reserveBroughtIn: number
}

/** The accounts of the K3 statements' posts. */
function accountsOfPosts(...concepts: string[]): (account: string) => boolean {
  const posts = [...K2_BR_MAPPINGS, ...K3_SPLITS, ...K2_RR_MAPPINGS].filter((post) => concepts.includes(post.concept))
  const ranges = posts.flatMap((post) => post.ranges)
  return (account) => ranges.some(({ start, end }) => account >= start && account <= end)
}
const isReserve = accountsOfPosts('Uppskrivningsfond')
const isShareCapital = accountsOfPosts('Aktiekapital', 'EjRegistreratAktiekapital')
const isRetained = accountsOfPosts('BalanseratResultat')
/** Uppskjuten skatt, which K3 29.22 books beside the uppskrivning it is the tax on. */
const isDeferredTax = accountsOfPosts('UppskjutenSkattefordran', 'UppskjutenSkatteskuld')
const isWriteDownCost = accountsOfPosts('NedskrivningarFinansiellaAnlaggningstillgangarKortfristigaPlaceringar')
/** Long-term claims: a holding does not become one, it is sold for one. */
const isClaim = accountsOfPosts(
  'FordringarKoncernforetagLangfristiga',
  'FordringarIntresseforetagGemensamtStyrdaForetagLangfristiga',
  'FordringarOvrigaForetagAgarintresseLangfristiga',
  'LanDelagareNarstaende',
  'AndraLangfristigaFordringar',
)
const isFixedAsset = (account: string) => account >= '1000' && account < '1400' && !isDeferredTax(account)
const isFinancialAsset = (account: string) => account >= '1300' && isFixedAsset(account)

/** The accounts whose verifikat holdingRevaluations reads, from the first year in the books on. */
export const HOLDING_REVALUATION_ACCOUNTS: readonly string[] = Array.from({ length: 800 }, (_, n) => String(1300 + n)).filter(
  (account) => isFinancialAsset(account) || isReserve(account),
)

/** Net debit per account over the verifikat's lines the predicate names. */
export function netDebits(voucher: HoldingVoucher, isAccount: (account: string) => boolean): Map<string, number> {
  const net = new Map<string, number>()
  for (const line of voucher.lines) {
    if (!isAccount(line.account_number)) continue
    net.set(line.account_number, roundOre((net.get(line.account_number) ?? 0) + (line.debit || 0) - (line.credit || 0)))
  }
  return net
}

const netDebit = (voucher: HoldingVoucher, isAccount: (account: string) => boolean) => sumOre([...netDebits(voucher, isAccount).values()])
const credited = (voucher: HoldingVoucher, isAccount: (account: string) => boolean) =>
  sumOre(voucher.lines.filter((line) => isAccount(line.account_number)).map((line) => line.credit || 0))

export const isOpening = (voucher: HoldingVoucher) => voucher.source_type === 'opening_balance'
export const nameOf = (voucher: HoldingVoucher) => `${voucher.voucher ?? 'utan nummer'} (${voucher.entry_date})`

/** What a verifikat did to the uppskrivningsfond. */
interface OnReserve {
  /** Set aside for an asset, negative for what was taken back against one. */
  setAside: number
  /** Transferred to free equity (ÅRL 4 kap. 8 § andra stycket 2 and 3, or to cover a loss, 7 §). */
  freed: number
  /** The uppskjuten skatt set aside beside it, negative for what was let go. */
  tax: number
  /** Used for a fondemission (7 §): the asset is still written up. */
  forShares: number
}

function onReserve(voucher: HoldingVoucher): OnReserve {
  const added = credited(voucher, isReserve)
  const used = roundOre(netDebit(voucher, isReserve) + added)
  const forShares = Math.min(used, Math.max(0, -netDebit(voucher, isShareCapital)))
  const freed = Math.min(used - forShares, Math.max(0, -netDebit(voucher, isRetained)))
  return {
    // What a fondemission takes from the fund in the same verifikat was set aside to it first.
    setAside: roundOre(added - used + Math.min(added, forShares) + freed),
    freed: roundOre(freed),
    tax: -netDebit(voucher, isDeferredTax),
    forShares,
  }
}

/**
 * What a verifikat wrote up on each of its anläggningstillgångar, negative
 * for what it took back: the asset side of what was set aside to the fund and
 * to the deferred tax beside it. Beside something else (an asset bought in the
 * same verifikat) it is the only asset that moved with the fund, or the only
 * one that moved by its amount. Null when the books do not say which one was
 * written up.
 */
function writtenUpBy(voucher: HoldingVoucher, { setAside, tax }: OnReserve, isRevalued: (account: string) => boolean): Map<string, number> | null {
  if (isZeroOre(setAside)) return new Map()
  const amount = roundOre(setAside + tax)
  const assets = [...netDebits(voucher, isFixedAsset)].filter(
    ([account, net]) => !isZeroOre(net) && Math.sign(net) === Math.sign(amount) && (amount > 0 || isRevalued(account)),
  )
  if (Math.abs(sumOre(assets.map(([, net]) => net))) < Math.abs(amount) + 0.005) return new Map(assets)
  const byItself = assets.length === 1 ? assets : assets.filter(([, net]) => isZeroOre(roundOre(net - amount)))
  if (byItself.length === 1) return new Map([[byItself[0][0], amount]])
  return amount > 0 ? null : new Map()
}

/**
 * The verifikat in the order they are read: by date, the ingående balans
 * first, then by number. One that was reversed in its own year is left out
 * with its storno, as if neither was booked; so is an ingående balans that
 * was replaced.
 */
export function inOrder(vouchers: readonly HoldingVoucher[], yearOf: (voucher: HoldingVoucher) => number): HoldingVoucher[] {
  const byId = new Map(vouchers.map((voucher) => [voucher.id, voucher]))
  const stornoOf = new Map(vouchers.map((voucher) => [voucher.reverses_id, voucher]))
  const cancels = (storno: HoldingVoucher, original: HoldingVoucher) => isOpening(original) || yearOf(original) === yearOf(storno)
  const isCancelled = (voucher: HoldingVoucher): boolean => {
    const storno = stornoOf.get(voucher.id)
    return storno !== undefined && cancels(storno, voucher) && !isCancelled(storno)
  }
  return vouchers
    .filter((voucher) => {
      const original = byId.get(voucher.reverses_id ?? '')
      return !isCancelled(voucher) && !(original && cancels(voucher, original))
    })
    .sort(
      (a, b) =>
        a.entry_date.localeCompare(b.entry_date)
        || Number(isOpening(b)) - Number(isOpening(a))
        || (a.voucher ?? '').localeCompare(b.voucher ?? '', 'sv', { numeric: true }),
    )
}

/** An uppskrivning as it was made, and what the fund got for each krona of it: the rest is uppskjuten skatt. No rate when the verifikat does not say. */
interface Made {
  amount: number
  rate?: number
}

type Freed = Pick<OnReserve, 'freed' | 'tax'>

interface Part extends Omit<UnexplainedPart, 'movedTo'> {
  id: string
  year: number
  /** What left, and how much of the account's balance that was. */
  amount: number
  share: number
  /** The uppskrivningar on the account before it. */
  made: readonly Made[]
  /** What the accounts it moved to got. */
  into: ReadonlyMap<string, number>
  /** Where what may have stayed of its uppskrivning moved since. */
  moves: Array<{ id: string; year: number; from: string; to: string }>
  /** The books do not say for certain what it had of the uppskrivning. */
  isOpen: boolean
  /** They do, but the fund has not been reduced for it yet. */
  isOwed?: boolean
  /** What the fund was reduced by is not what it can have had: another transfer may bring the rest. */
  isShort?: boolean
  /** The rest of the holdings moved in the same verifikat, and got a share. */
  isShared?: boolean
  /** It is a nedskrivning straight on the account. */
  isWrittenDown?: boolean
}

/** What the fund got for so much of the uppskrivningar made. */
function setAsideFor(amount: number, made: readonly Made[]): number {
  const all = sumOre(made.map((one) => one.amount))
  return all > 0 ? (amount * sumOre(made.map((one) => one.amount * (one.rate ?? 0)))) / all : 0
}

/**
 * The uppskrivning on each account of finansiella anläggningstillgångar, from
 * the verifikat of every year in the books up to the year's end. All of it
 * leaves with the account's whole balance, and moves with it to another
 * account of theirs. An uppskrivning leaves with the holding it was made on
 * when the amount is what that holding stood at, a purchase and the
 * uppskrivning together. With another part of the balance goes what the same
 * verifikat transfers from the fund to free equity, or what a verifikat of
 * its own transfers, that year or later, when it is an amount the part can
 * have had. Without it the uppskrivning stays and the part is unexplained,
 * unless what is left on the account shows that it went: it is what was paid
 * for the others there, or cannot hold the uppskrivning at the year's end.
 */
export function holdingRevaluations(
  vouchers: readonly HoldingVoucher[],
  /** The first day of each year in the books, in order, the last of them that of the note's year. */
  yearStarts: readonly string[],
): HoldingRevaluations {
  const yearOf = (voucher: HoldingVoucher) => Math.max(0, yearStarts.findLastIndex((start) => start <= voucher.entry_date))
  const changes: Array<RevaluationChange & { id?: string; year: number }> = []
  const standsOn = (account: string, before = Infinity) =>
    sumOre(changes.filter((change) => change.year < before).map(({ from, to, amount }) => (to === account ? amount : 0) - (from === account ? amount : 0)))
  const isWrittenUp = (account: string) => standsOn(account) >= 0.005
  /** The uppskrivningar made on an account since it was last empty, or that came to it with a holding. */
  const made = new Map<string, Made[]>()
  const madeOn = (account: string) => made.get(account) ?? []
  /** What was paid for the holdings on each account since it was last empty, a sum for each verifikat. */
  const paid = new Map<string, number[]>()
  /** What was made and paid on the accounts a verifikat emptied, for its storno in a later year. */
  const emptied = new Map<string, Array<{ account: string; made: Made[]; paid: number[] }>>()
  /** Whether some other anläggningstillgång was written up too, so that the fund is not only for the holdings. */
  let othersWrittenUp = false
  /** Those of the last verifikat that wrote something up, while it has no uppskjuten skatt. */
  let untaxed: Made[] = []
  let unread: Array<HoldingRevaluations['unread'][number] & { id: string }> = []
  const isRead = new Set<string>()
  let balances = new Map<string, number>()
  const balanceOf = (account: string) => balances.get(account) ?? 0
  let parts: Part[] = []
  let reserve = 0
  let reserveBroughtIn = 0
  let usedForShares = 0
  let year = 0
  /** What the year's verifikat without a fixed asset transferred from the fund to free equity, while nothing that left fits it. */
  let alone: Freed[] = []

  /** Reads more of an uppskrivning as gone with a part: it left the account it stood on then, and did not move on from there. */
  const leave = (part: Part, amount: number) => {
    changes.push({ id: part.id, year: part.year, from: part.moves[0]?.from ?? part.account, amount })
    for (const { id, year: in_, from, to } of part.moves) changes.push({ id, year: in_, from, to, amount: -amount })
    part.leaves = roundOre(part.leaves + amount)
  }
  /** Moves what stands on an account, or some of it, to those its holdings moved to; with all of it go the parts that may have had some, to the one that got the most. */
  const move = (id: string, from: string, into: ReadonlyMap<string, number>, all = standsOn(from)) => {
    const came = madeOn(from)
    if (isZeroOre(roundOre(standsOn(from) - all))) {
      const [most] = [...into].sort(([a, gotA], [b, gotB]) => gotB - gotA || a.localeCompare(b))
      for (const part of parts) {
        if (!most || part.account !== from || part.into.size > 0) continue
        part.moves.push({ id, year, from, to: most[0] })
        part.account = most[0]
      }
    }
    for (const [to, amount] of allocateByWeight(all, [...into].map(([key, got]) => ({ key, weight: got, cap: got })))) {
      if (amount < 0.005) continue
      made.set(to, [...madeOn(to), ...came])
      changes.push({ id, year, from, to, amount })
    }
  }
  /** What parts of an account that only moved came to, on the accounts that still hold something. */
  const movedFrom = (account: string) => {
    const into = new Map<string, number>()
    for (const [to, got] of parts.flatMap((part) => (part.account === account ? [...part.into] : []))) {
      if (balanceOf(to) >= 0.005) into.set(to, (into.get(to) ?? 0) + got)
    }
    return into
  }
  /** An account cannot be written up by more than it holds: beyond that, the uppskrivning went with the last part that left. */
  const fit = (account: string, holds: number) => {
    const tooMuch = () => roundOre(standsOn(account) - Math.max(0, holds))
    const left = parts.filter((part) => part.account === account && part.into.size === 0).reverse()
    for (const part of [...left.filter(({ isOpen }) => isOpen), ...left.filter(({ isOpen }) => !isOpen)]) {
      const had = roundOre(Math.min(standsOn(account), part.amount - part.leaves, part.revalued - part.leaves))
      if (tooMuch() < 0.005 || had < 0.005) continue
      leave(part, had)
      part.isOpen = true
    }
    if (tooMuch() >= 0.005) changes.push({ year, from: account, amount: tooMuch() })
  }
  /** The uppskrivning a transfer from the fund can be for: the uppskjuten skatt let go beside it says it, or the rates the account's were made at. */
  const amountsOf = ({ freed, tax }: Freed, part: Part) => {
    // With nothing let go it was made without uppskjuten skatt, if one was: the highest rate first.
    const rates = [...new Set(part.made.flatMap(({ rate }) => (rate ? [rate] : [])))].sort((a, b) => b - a)
    return tax < 0 ? [freed - tax] : rates.map((rate) => freed / rate)
  }
  /** Whether a part can have had as much of what stood on the account: all of it, its share, or one of the uppskrivningar made there. */
  const canHaveHad = (part: Part, amount: number) =>
    amount <= part.amount + 2
    && [Math.min(part.revalued, standsOn(part.account) + part.leaves), part.revalued * part.share, ...part.made.map((one) => one.amount)].some((one) => Math.abs(one - amount) <= 1)
  /** What a transfer from the fund says that the part had. */
  const standsFor = (fund: Freed, part: Part) => {
    const stood = Math.min(part.revalued, roundOre(standsOn(part.account) + part.leaves))
    const amounts = amountsOf(fund, part)
    const fitting = amounts.find((amount) => canHaveHad(part, amount))
    const amount = fitting ?? amounts[0] ?? fund.freed
    return {
      stood,
      amount: roundOre(Math.min(amount, stood, part.amount)),
      fits: fitting !== undefined,
      isOnly: amounts.length === 1 && amount <= part.amount + 1,
      // Without a rate the uppskjuten skatt may come on top of it.
      isAll: amounts.length > 0,
    }
  }

  /**
   * The uppskrivning that went with a holding at what it stood at: a purchase
   * and an uppskrivning made on the account, together. Undefined when the
   * amount is no such sum, or is another purchase too.
   */
  const wentWith = (account: string, amount: number): number | undefined => {
    const isPaid = (value: number) => (paid.get(account) ?? []).some((cost) => Math.abs(cost - value) <= 1)
    const stood = standsOn(account)
    const fitting = [...new Set([stood, ...madeOn(account).map((one) => one.amount)])].filter((one) => one > 1 && one <= stood + 1 && isPaid(amount - one))
    return fitting.length === 1 && !isPaid(amount) ? Math.min(fitting[0], stood) : undefined
  }

  /** Whether what a part leaves on an account is what was paid for the others there: the written up holding is gone, sold in parts or all at once. */
  const leavesOthers = (account: string, left: number) => {
    const costs = paid.get(account) ?? []
    const others = costs.map((one) => sumOre(costs) - one)
    const isLeft = (value: number) => Math.abs(value - left) <= 1
    const ups = [standsOn(account), ...madeOn(account).map((one) => one.amount)]
    return costs.length > 1 && others.some(isLeft) && ![...costs, ...others].some((value) => ups.some((up) => isLeft(value + up)))
  }
  /** Gives the parts sold of it before their shares by amount, where the books do not say, and says what is left for the last one. */
  const lastOf = (account: string, amount: number): number => {
    const before = parts.filter((part) => part.account === account && part.isOpen && part.into.size === 0 && part.amount < Infinity)
    const stood = sumOre([standsOn(account), ...before.map((part) => part.leaves)])
    const all = sumOre([amount, ...before.map((part) => part.amount)])
    for (const part of before) leave(part, roundOre(Math.min(part.amount, (stood * part.amount) / all) - part.leaves))
    return Math.min(amount, standsOn(account))
  }

  const read = (voucher: HoldingVoucher) => {
    const { id } = voucher
    const fund = onReserve(voucher)
    // Used for something else before, the fund has less for what leaves than ÅRL 4 kap. 8 § takes from it.
    const isShort = reserve < sumOre([...made].map(([account, on]) => setAsideFor(standsOn(account), on))) - 1
    const net = netDebits(voucher, isFinancialAsset)
    // Beside an avskrivning it is for that asset only if it is written up.
    if (fund.freed > 0 && !voucher.lines.some((line) => (othersWrittenUp ? isFixedAsset : isFinancialAsset)(line.account_number))) alone.push(fund)

    const writtenUp = writtenUpBy(voucher, fund, (account) => !isFinancialAsset(account) || isWrittenUp(account))
    const raised = [...net].filter(([, amount]) => amount > 0)
    if (writtenUp === null && raised.length > 0) unread.push({ id, voucher: nameOf(voucher), accounts: raised.map(([account]) => account) })
    const takenBack = new Map<string, number>()
    const written: Made[] = []
    for (const [account, amount] of writtenUp ?? []) {
      if (amount > 0) written.push({ amount, rate: writtenUp!.size === 1 ? fund.setAside / amount : isZeroOre(fund.tax) ? 1 : undefined })
      if (!isFinancialAsset(account)) {
        othersWrittenUp = true
        continue
      }
      if (amount < 0) {
        takenBack.set(account, Math.min(-amount, standsOn(account)))
        changes.push({ id, year, from: account, amount: Math.min(-amount, standsOn(account)) })
        continue
      }
      made.set(account, [...madeOn(account), written[written.length - 1]])
      changes.push({ id, year, to: account, amount })
    }
    if (written.length > 0) untaxed = isZeroOre(fund.tax) ? written : []
    if (fund.tax > 0 && isZeroOre(fund.setAside + fund.tax)) {
      // Booked by itself, from the fund, the uppskjuten skatt is on the uppskrivningar before it.
      const all = sumOre(untaxed.map((one) => one.amount))
      for (const one of untaxed) one.rate = Math.max(0, 1 - fund.tax / all)
      untaxed = []
    }
    // What left an account is on a line of its own; with none, the fund alone says that something did.
    const onlyMoved = voucher.lines.every((line) => isFinancialAsset(line.account_number) && (isZeroOre(line.debit || 0) || !isClaim(line.account_number)))
    const writtenDown = netDebit(voucher, isWriteDownCost)
    const touched = [...net.keys()]
      .map((account) => ({
        account,
        // The uppskrivning of a holding moved here with a part of an account may stand where it came from.
        holder: isWrittenUp(account) ? account : (parts.findLast((part) => part.into.has(account))?.account ?? account),
        amount: roundOre(credited(voucher, (other) => other === account) - (takenBack.get(account) ?? 0)),
      }))
      .filter(({ holder }) => isWrittenUp(holder) || onlyMoved)
    const credits = touched.filter(({ amount }) => amount >= 0.005)
    const leaving = credits.length > 0 || fund.freed === 0 ? credits : touched
    const isSaid = fund.freed > 0 && leaving.length === 1
    for (const { account, holder, amount } of leaving) {
      const balance = balanceOf(account)
      const taken = takenBack.get(account) ?? 0
      // To the accounts that hold it now: a nedskrivning moved along only leaves its own account.
      const into = new Map(raised.filter(([other, got]) => other !== account && !isClaim(other) && balanceOf(other) + got > 0))
      const isWhole = account === holder && amount >= balance - 0.005 && movedFrom(account).size === 0
      const revalued = roundOre(standsOn(holder) + taken)
      const isLast = !isWhole && account === holder && standsOn(account) >= 0.005 && leavesOthers(account, roundOre(balance - amount - taken))
      const part: Part = {
        id,
        voucher: nameOf(voucher),
        account: holder,
        revalued,
        leaves: taken,
        year,
        // Netted with a purchase on one line, the books do not say how much left.
        amount: amount >= 0.005 ? roundOre(amount + taken) : Infinity,
        share: Math.min(1, (amount + taken) / balance),
        made: madeOn(holder),
        into: onlyMoved ? into : new Map(),
        moves: [],
        isOpen: true,
      }
      if (onlyMoved) {
        for (const other of unread) if (other.accounts.includes(account)) other.accounts.push(...into.keys())
        // One of the accounts may have got all of what the written up holding stood at.
        const itself = [...into].filter(([, got]) => isZeroOre(roundOre(standsOn(account) - (wentWith(account, got) ?? 0))))
        if (isWhole) {
          fit(account, amount)
          move(id, account, itself.length === 1 ? new Map(itself) : into)
        } else if (revalued >= 0.005 && account === holder && itself.length === 1) move(id, account, new Map(itself))
        else if (revalued >= 0.005) {
          if (isLast) {
            part.leaves = lastOf(account, amount)
            move(id, account, into, part.leaves)
          }
          parts.push(part)
        }
        continue
      }
      const says = standsFor(fund, part)
      // What of it moved, at the amount it stood at, in the verifikat that sold the rest.
      const kept = new Map([...into].filter(([, got]) => voucher.lines.some((line) => line.account_number === account && isZeroOre(roundOre((line.credit || 0) - got)))))
      const moved = sumOre([...kept.values()])
      const itself = isWhole || account !== holder ? undefined : wentWith(account, amount)
      const went = isWhole ? standsOn(account) : itself
      if (isSaid && (says.fits || (isWhole && into.size > 0) || itself === undefined) && !(isWhole && into.size === 0)) {
        leave(part, says.amount)
        if (isWhole) move(id, account, into)
        if (isLast) lastOf(account, 0)
        part.isOpen = !(says.fits || (says.isOnly && !isShort))
        part.isShort = !says.fits
      } else if (went !== undefined) {
        const along = moved > 0 ? (wentWith(account, moved) ?? Math.min(went, ((went + taken) * moved) / part.amount)) : 0
        leave(part, roundOre(went - along))
        if (along > 0) move(id, account, kept, roundOre(along))
        // One holding is as much written up in every share; several may not be.
        const isOne = madeOn(account).length <= 1 && (paid.get(account)?.length ?? 0) <= 1
        part.isShared = along > 0 && !(isOne && !changes.some((change) => change.year === year && change.from === account && change.id !== id))
        part.isOpen = part.isShared
        part.isOwed = along === 0 && part.leaves > 0 && fund.freed === 0
      } else if (isLast) {
        leave(part, lastOf(account, amount))
      } else if (writtenDown > 0 && isZeroOre(roundOre(writtenDown - amount))) {
        // What is written down is written up no more (ÅRL 4 kap. 8 §), whatever the fund is reduced by.
        leave(part, Math.min(amount, standsOn(holder)))
        part.isWrittenDown = true
      }
      // Taken back against the fund on a line of the same verifikat, it says what went along.
      if (taken > 0 && canHaveHad(part, taken)) part.isOpen = false
      parts.push(part)
    }
  }

  /** Lets a transfer from the fund in a verifikat of its own say what left with a part that is still open, when there is one account it can be about. */
  const settle = (fund: Freed, isCertain: boolean): boolean => {
    // What is known to have left comes first: nothing more goes for it.
    const owed = parts.filter((part) => part.isOwed)
    const paidFor = owed.find((part) => amountsOf(fund, part).some((amount) => Math.abs(amount - part.leaves) <= 1))
    if (paidFor) {
      paidFor.isOwed = false
      return true
    }
    const short = parts.flatMap((part) => {
      const more = amountsOf(fund, part).find((amount) => canHaveHad(part, part.leaves + amount) && amount <= standsOn(part.account) + 1)
      return part.isShort && more !== undefined ? [{ part, more }] : []
    })
    if (new Set(short.map(({ part }) => part.account)).size > 1) {
      for (const { part } of short) part.isOpen = true
    } else if (short.length > 0) {
      const { part, more } = short[short.length - 1]
      leave(part, Math.min(more, standsOn(part.account)))
      part.isShort = false
      part.isOpen = false
      return true
    }
    if (owed.length > 0 && !isCertain) return false
    const open = parts.flatMap((part) => {
      const { stood, amount, fits, isAll } = standsFor(fund, part)
      return part.isOpen && part.into.size === 0 && stood >= 0.005 && (fits || !isCertain) ? [{ part, amount, isAll }] : []
    })
    if (new Set(open.map(({ part }) => part.account)).size !== 1) return false
    const { part, amount, isAll } = open[open.length - 1]
    // Less than what is read as gone was all of it if it fits, or if the fund still has what stands for the rest, but not of what was written down.
    const isBacked = isAll && reserve >= setAsideFor(standsOn(part.account) + part.leaves - amount, part.made) - 1
    const isTaken = amount > part.leaves - 1 || (!part.isWrittenDown && (isCertain || isBacked))
    if (isTaken) leave(part, roundOre(amount - part.leaves))
    part.isOpen = !(isCertain && isTaken)
    return true
  }
  const closeYear = () => {
    const rest = { freed: sumOre(alone.map(({ freed }) => freed)), tax: sumOre(alone.map(({ tax }) => tax)) }
    if (rest.freed > 0 && !settle(rest, true)) settle(rest, false)
    alone = []
    for (const account of new Set(changes.flatMap(({ to }) => to ?? []))) {
      // The fund would say that it was sold: it went where a holding moved from the account, if one did.
      const into = movedFrom(account)
      if (standsOn(account) - Math.max(0, balanceOf(account)) >= 0.005 && into.size > 0) {
        const part = parts.findLast((other) => other.account === account && other.into.size > 0)!
        const stood = standsOn(account)
        move(part.id, account, into)
        part.leaves = roundOre(part.leaves + stood - standsOn(account))
      }
      fit(account, balanceOf(account))
    }
  }
  const openYear = () => {
    closeYear()
    year += 1
    // An open part is moot once its accounts are empty, or had no uppskrivning left to give.
    parts = parts.filter(({ isOpen, isOwed, isShort }) => isOpen || isOwed || isShort)
    const couldStandOn = (account: string) => standsOn(account) + sumOre(parts.map((part) => (part.account === account ? part.leaves : 0)))
    parts = parts.filter((part) => part.isOwed || (couldStandOn(part.account) >= 0.005 && [part.account, ...part.into.keys()].some((account) => balanceOf(account) >= 0.005)))
    // As what stands for an asset leaves the fund with it.
    reserveBroughtIn = Math.min(reserveBroughtIn, Math.max(0, roundOre(reserve + usedForShares)))
  }

  for (const voucher of inOrder(vouchers, yearOf)) {
    while (year < yearOf(voucher)) openYear()
    if (isOpening(voucher)) {
      balances = netDebits(voucher, isFinancialAsset)
      for (const [account, balance] of balances) if (!paid.has(account) && !isWrittenUp(account)) paid.set(account, [balance])
      const opened = -netDebit(voucher, isReserve)
      if ([...balances.values()].some((balance) => balance > 0)) reserveBroughtIn = roundOre(reserveBroughtIn + Math.max(0, opened - reserve))
      reserve = opened
      continue
    }
    const { id, reverses_id: original } = voucher
    const before = changes.length
    const isStorno = original !== null && isRead.has(original)
    if (isStorno) {
      // A storno in a later year takes back what its verifikat did.
      parts = parts.filter((part) => part.id !== original)
      unread = unread.filter((other) => other.id !== original)
      for (const { from, to, amount } of changes.filter((change) => change.id === original).reverse()) {
        if (to === undefined) changes.push({ id, year, from, amount: -amount })
        else changes.push({ id, year, from: to, to: from, amount: Math.min(amount, standsOn(to)) })
      }
    } else {
      read(voucher)
    }
    isRead.add(id)
    for (const [account, net] of netDebits(voucher, isFinancialAsset)) {
      const came = sumOre(changes.slice(before).filter((change) => change.to === account).map(({ amount }) => amount))
      if (!isStorno && net - came >= 0.005) paid.set(account, [...(paid.get(account) ?? []), roundOre(net - came)])
      balances.set(account, roundOre(balanceOf(account) + net))
      if (balanceOf(account) < 0.005) {
        emptied.set(id, [...(emptied.get(id) ?? []), { account, made: madeOn(account), paid: paid.get(account) ?? [] }])
        made.delete(account)
        paid.delete(account)
      }
    }
    for (const had of (isStorno && emptied.get(original)) || []) {
      made.set(had.account, [...had.made, ...madeOn(had.account)])
      paid.set(had.account, [...had.paid, ...(paid.get(had.account) ?? [])])
    }
    reserve = roundOre(reserve - netDebit(voucher, isReserve))
    usedForShares = roundOre(usedForShares + onReserve(voucher).forShares)
    alone = alone.filter((fund) => !settle(fund, true))
  }
  while (year < yearStarts.length - 1) openYear()
  closeYear()
  return {
    opening: new Map([...new Set(changes.flatMap(({ to }) => to ?? []))].map((account) => [account, standsOn(account, year)])),
    changes: changes.filter((change) => change.year === year).map(({ from, to, amount }) => ({ from, to, amount })),
    unexplained: parts
      // When the rest of the account left in the same year too, all of its uppskrivning did.
      .filter((part) => part.isOpen && (part.year < year || part.into.size > 0 || part.isShared || balanceOf(part.account) >= 0.005))
      .map(({ voucher, account, revalued, leaves, into }) => ({ voucher, account, revalued, leaves, movedTo: [...into.keys()] })),
    unread: unread.map(({ voucher, accounts }) => ({ voucher, accounts })),
    reserveBroughtIn,
  }
}
