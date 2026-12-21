import { roundOre } from '@/lib/money'
import type { KassaflodesanalysDetailKey, KassaflodesanalysDetails } from './kassaflodesanalys-layout'
import type { VoucherMovements } from './kassaflodesanalys-statement'

/**
 * The parts of four kassaflödesanalys lines (KASSAFLODESANALYS_DETAILS), split
 * from the same per-account cash contributions the lines are summed from.
 *
 * An account is placed by the balance sheet post it is presented in, which
 * the caller answers (BalanceSheetPostOf), so a part moves with the post of
 * the same name in the balansräkning the kassaflödesanalys stands beside. A
 * result follows the asset in its verifikat, so what a sale brought in is one
 * part also when its result is on another holding's account; without an asset
 * it goes by the account's BAS name. A part is never guessed: when the asset
 * and the name contradict each other, when neither says, or when the parts do
 * not add up to the lines to the öre, the lines are not split at all.
 */

const ore = (value: number) => roundOre(value) || 0

/** The balance sheet post (taxonomy concept) an account is presented in, or null. */
export type BalanceSheetPostOf = (account: string) => string | null

type Contributions = ReadonlyMap<string, number>

const total = (contributions: Iterable<number>) => [...contributions].reduce((sum, amount) => sum + amount, 0)

// ─── Rörelsefordringar and rörelseskulder (K3 7.9 b) ────────────────────

/** Valutakursdifferenser på kortfristiga fordringar och placeringar: the one result account among the receivables. */
const RECEIVABLES_FX = '833'
/** Kortfristiga placeringar: 833x names them too, and they are no receivables. */
const SHORT_TERM_INVESTMENTS = '18'

/**
 * Kundfordringar and leverantörsskulder by their balance sheet posts, and the
 * rest of each line. Exchange differences (833x) follow the receivables of
 * their verifikat, so the rest holds the ones booked against no receivable.
 */
export function splitWorkingCapital(input: {
  postOf: BalanceSheetPostOf
  receivables: { total: number; accounts: Contributions }
  payables: { total: number; accounts: Contributions }
  vouchers: readonly VoucherMovements[] | null
}): KassaflodesanalysDetails {
  const { postOf, receivables, payables, vouchers } = input
  const inPost = (accounts: Contributions, post: string) =>
    total([...accounts].filter(([account]) => postOf(account) === post).map(([, amount]) => amount))

  const suppliers = inPost(payables.accounts, 'Leverantorsskulder')
  const customers = customerCash(inPost(receivables.accounts, 'Kundfordringar'), postOf, receivables.accounts, vouchers)
  return {
    ...(customers === null
      ? {}
      : {
          forandring_kundfordringar: ore(customers),
          forandring_ovriga_kortfristiga_fordringar: ore(receivables.total - ore(customers)),
        }),
    forandring_leverantorsskulder: ore(suppliers),
    forandring_ovriga_kortfristiga_skulder: ore(payables.total - ore(suppliers)),
  }
}

/**
 * The change of kundfordringar with their exchange differences. A verifikat
 * that revalues kundfordringar and other receivables brought no payment: what
 * it did to kundfordringar is taken out again. Null when it was paid, or holds
 * a kortfristig placering as well, and so does not say whose the difference is.
 */
function customerCash(
  change: number,
  postOf: BalanceSheetPostOf,
  accounts: Contributions,
  vouchers: readonly VoucherMovements[] | null,
): number | null {
  let cash = change
  for (const voucher of vouchers ?? []) {
    const lines = [...voucher].filter(([account, netDebit]) => accounts.has(account) && ore(netDebit) !== 0)
    const sum = (of: (account: string) => boolean) => lines.filter(([account]) => of(account)).map(([, netDebit]) => netDebit)
    const isFx = (account: string) => account.startsWith(RECEIVABLES_FX)
    const isCustomer = (account: string) => postOf(account) === 'Kundfordringar'
    const customers = sum(isCustomer)
    if (sum(isFx).length === 0 || customers.length === 0) continue
    if ([...voucher].some(([account, netDebit]) => account.startsWith(SHORT_TERM_INVESTMENTS) && ore(netDebit) !== 0)) return null
    if (customers.length + sum(isFx).length === lines.length) cash -= total(sum(isFx))
    else if (ore(total(lines.map(([, netDebit]) => netDebit))) === 0) cash += total(customers)
    else return null
  }
  return cash
}

// ─── Finansiella anläggningstillgångar (K3 7.11) ────────────────────────

type Holding = 'koncern_andelar' | 'intresse_andelar' | 'agarintressen' | 'koncern_lan' | 'ovriga'

const HOLDING_KEYS: Readonly<Record<Holding, readonly [acquired: KassaflodesanalysDetailKey, disposed: KassaflodesanalysDetailKey]>> = {
  koncern_andelar: ['forvarv_andelar_koncernforetag', 'avyttring_andelar_koncernforetag'],
  intresse_andelar: ['forvarv_andelar_intresseforetag', 'avyttring_andelar_intresseforetag'],
  agarintressen: ['forvarv_agarintressen_ovriga', 'avyttring_agarintressen_ovriga'],
  koncern_lan: ['lamnade_lan_koncernforetag', 'amorteringar_koncernforetag'],
  ovriga: ['forvarv_ovriga_finansiella', 'avyttring_ovriga_finansiella'],
}
const HOLDINGS = Object.keys(HOLDING_KEYS) as Holding[]

/** The posts with a part of their own; every other post of the group is övriga finansiella anläggningstillgångar. */
const HOLDING_BY_POST: Readonly<Record<string, Holding>> = {
  AndelarKoncernforetag: 'koncern_andelar',
  AndelarIntresseforetagGemensamtStyrdaForetag: 'intresse_andelar',
  AgarintressenOvrigaForetag: 'agarintressen',
  FordringarKoncernforetagLangfristiga: 'koncern_lan',
}

interface ResultName {
  /** The holdings the BAS name covers: one, or several (8070 "andelar i och långfristiga fordringar hos koncernföretag"). */
  holdings: readonly Holding[]
  /** Whether it names andelar or lån; null when it names both, or neither. */
  of: 'andelar' | 'lan' | null
}

/**
 * Result accounts by their BAS 2026 name, first match wins: emissionsinsatser,
 * results on disposals, resultatandelar from handelsbolag, nedskrivningar and
 * their återföringar, valutakursdifferenser and fair value.
 */
const RESULT_ACCOUNTS: ReadonlyArray<readonly [RegExp, ResultName]> = [
  [/^80(1|2|3|72|82)/, { holdings: ['koncern_andelar'], of: 'andelar' }],
  [/^80(76|77|86|87)/, { holdings: ['koncern_lan'], of: 'lan' }],
  [/^80/, { holdings: ['koncern_andelar', 'koncern_lan'], of: null }],
  [/^81(16|17|21|22|31|32|71|73|81|83)/, { holdings: ['intresse_andelar'], of: 'andelar' }],
  [/^81(18|23|33|76|86)/, { holdings: ['agarintressen'], of: 'andelar' }],
  // Long-term receivables on intresseföretag and other ägarintressen.
  [/^81(72|74|77|82|84|87)/, { holdings: ['ovriga'], of: 'lan' }],
  [/^81(1|2|3)/, { holdings: ['intresse_andelar', 'agarintressen'], of: 'andelar' }],
  [/^81/, { holdings: ['intresse_andelar', 'agarintressen', 'ovriga'], of: null }],
  // 823x: on any long-term receivable.
  [/^823/, { holdings: ['koncern_lan', 'ovriga'], of: 'lan' }],
  // "Andra företag": 8216 to 8219, 822x, 824x, 827x, 828x.
  [/^82(22|72|82)/, { holdings: ['ovriga'], of: 'lan' }],
  [/^82(1|21|23|4|71|73|81|83)/, { holdings: ['ovriga'], of: 'andelar' }],
  [/^82(2|7|8)/, { holdings: ['ovriga'], of: null }],
]
/** 829x: fair value of any holding. */
const ANY_HOLDING: ResultName = { holdings: HOLDINGS, of: null }

const nameOf = (account: string): ResultName => RESULT_ACCOUNTS.find(([accounts]) => accounts.test(account))?.[1] ?? ANY_HOLDING

/** Långfristiga fordringar and lån: 132x, 134x, 136x, 138x. The other assets are andelar and värdepapper. */
const assetOf = (account: string): 'andelar' | 'lan' => (/^13[2468]/.test(account) ? 'lan' : 'andelar')

const isAsset = (account: string) => account.startsWith('1')

function assetHolding(account: string, postOf: BalanceSheetPostOf): Holding {
  return HOLDING_BY_POST[postOf(account) ?? ''] ?? 'ovriga'
}

/** Whether a result account moved: only its verifikat says which holding the result is on. */
export function needsDetailEvidence(financialAccounts: readonly string[]): boolean {
  return financialAccounts.some((account) => !isAsset(account))
}

export interface FinancialAssetSplitInput {
  postOf: BalanceSheetPostOf
  /** The two lines to split, as the statement shows them. */
  investering: number
  forsaljning: number
  /** The cash contribution of every account in the two lines. */
  accounts: Contributions
  /** An anskaffningsvärde account, whose growth is an acquisition. */
  isCost: (account: string) => boolean
  /** Period debits per account: the acquisitions when no vouchers were read. */
  periodDebits: ReadonlyMap<string, number>
  /** The year's verifikat; null only when no result was booked and the lines did not need them. */
  vouchers: readonly VoucherMovements[] | null
  /** The verifikat left out of the year as transactions without a payment: no amounts, but a holding fell in them too. */
  withoutPayment: readonly VoucherMovements[]
  /** The changes unpaidKoncernbidrag made, per account. */
  unpaid: ReadonlyMap<string, number>
}

/** A result account booked in a verifikat with an asset of the holding. */
interface ResultOnHolding {
  account: string
  holding: Holding
}

/**
 * Whether a result's account names another holding than the one asset in its
 * verifikat, and it can not be the result on that asset: the asset was only
 * bought (`rose`), or it was paid for and is a loan where the name says
 * andelar, or the reverse. Andelar sold with the result on another andelar
 * account are the everyday slip, and follow the asset.
 */
function contradicts(
  account: string,
  holding: Holding,
  assets: ReadonlyArray<{ account: string }>,
  { rose, isPayment }: { rose: boolean; isPayment: boolean },
): boolean {
  const name = nameOf(account)
  if (name.holdings.includes(holding)) return false
  return rose || (isPayment && name.of !== null && assets.every((asset) => assetOf(asset.account) !== name.of))
}

/**
 * The acquisitions and disposals of finansiella anläggningstillgångar by
 * kind of holding, each worked out as the two lines are: the growth of its
 * anskaffningsvärden is what was acquired, the rest of its net cash what
 * disposals and amortisation brought in. Empty when the books do not say.
 *
 * Verifikat by verifikat, by the holdings its assets are of:
 *   - one: a result in it is on that holding, unless its account contradicts
 *     it (contradicts);
 *   - several, and the financial lines add up to zero: a write-down of them, a
 *     loan made into shares or a trade of one for another is a transaction
 *     without a payment (K3 kapitel 7, kommentar "Transaktioner som inte
 *     medför betalningar"). The lines net it out; so does each part;
 *   - several, and they do not: a result in it may be on any of them, and the
 *     lines are not split;
 *   - none: a result is on the holding its account names. When another holding
 *     fell or had a result in the year it may belong to that one, and the
 *     lines are not split, unless the same account took out the cost of the
 *     named holding, once for every such verifikat.
 */
export function splitFinancialAssets(input: FinancialAssetSplitInput): KassaflodesanalysDetails {
  const { accounts, isCost, vouchers, postOf } = input
  const net = new Map<Holding, number>()
  const acquired = new Map<Holding, number>()
  const add = <Key>(to: Map<Key, number>, of: Key, amount: number) => to.set(of, (to.get(of) ?? 0) + amount)

  // Assets by their own holding, results verifikat by verifikat.
  const unplaced = new Map<string, number>()
  for (const [account, contribution] of accounts) {
    if (isAsset(account)) add(net, assetHolding(account, postOf), contribution)
    else unplaced.set(account, contribution)
  }

  if (vouchers) {
    const withoutAsset = new Map<string, number[]>()
    const disposedOrRevalued = new Set(
      input.withoutPayment
        .flatMap((voucher) => [...voucher])
        .filter(([account, netDebit]) => accounts.has(account) && isAsset(account) && ore(netDebit) < 0)
        .map(([account]) => assetHolding(account, postOf)),
    )
    // Results that brought in money, or paid for what the verifikat bought.
    const broughtIn: ResultOnHolding[] = []
    // An anskaffningsvärde taken out against a result without a payment: what
    // was paid for it is in another verifikat.
    const takenOut: ResultOnHolding[] = []
    for (const voucher of vouchers) {
      const own = [...voucher].filter(([account, netDebit]) => accounts.has(account) && ore(netDebit) !== 0)
      const results = own.filter(([account]) => !isAsset(account))
      const assets = own
        .filter(([account]) => isAsset(account))
        .map(([account, netDebit]) => ({ account, netDebit, holding: assetHolding(account, postOf) }))
      const holdings = new Set(assets.map(({ holding }) => holding))
      const isPayment = ore(total(own.map(([, netDebit]) => netDebit))) !== 0
      for (const [account, netDebit] of results) {
        add(unplaced, account, netDebit)
        if (holdings.size === 0) withoutAsset.set(account, [...(withoutAsset.get(account) ?? []), netDebit])
        // Once per holding: its cost may stand on several accounts.
        const costs = isPayment ? [] : assets.filter((asset) => isCost(asset.account) && asset.netDebit < 0)
        for (const holding of new Set(costs.map((cost) => cost.holding))) takenOut.push({ account, holding })
      }
      for (const { netDebit, holding } of assets) if (netDebit < 0 || results.length > 0) disposedOrRevalued.add(holding)

      if (holdings.size > 1) {
        if (!isPayment) {
          for (const { netDebit, holding } of assets) add(net, holding, netDebit)
          continue
        }
        if (results.length > 0) return {}
      }
      const rose = assets.some(({ account, netDebit }) => isCost(account) && netDebit > 0)
      for (const holding of holdings) {
        for (const [account, netDebit] of results) {
          if (contradicts(account, holding, assets, { rose, isPayment })) return {}
          if (isPayment || rose) broughtIn.push({ account, holding })
          add(net, holding, -netDebit)
        }
      }
      const cost = new Map<Holding, number>()
      for (const { account, netDebit, holding } of assets) if (isCost(account)) add(cost, holding, netDebit)
      for (const [holding, netDebit] of cost) if (netDebit > 0) add(acquired, holding, netDebit)
    }
    // The payment for a cost taken out may be on another holding's verifikat.
    const mayPayFor = (of: ResultOnHolding, out: ResultOnHolding) =>
      out.holding !== of.holding && (out.account === of.account || !nameOf(of.account).holdings.includes(of.holding))
    if (broughtIn.some((result) => takenOut.some((out) => mayPayFor(result, out)))) return {}
    for (const [account, amounts] of withoutAsset) {
      if (ore(total(amounts)) === 0) continue
      const [named, ...others] = nameOf(account).holdings
      const costs = takenOut.filter((out) => out.account === account)
      const isPaidFor = costs.length === amounts.length && costs.every(({ holding }) => holding === named)
      if (others.length > 0 || (!isPaidFor && [...disposedOrRevalued].some((holding) => holding !== named))) return {}
      add(net, named, -total(amounts))
    }
    for (const [account, amount] of input.unpaid) {
      if (amount <= 0 || !accounts.has(account) || !isCost(account)) continue
      const holding = assetHolding(account, postOf)
      acquired.set(holding, Math.max(0, (acquired.get(holding) ?? 0) - amount))
    }
  } else {
    for (const account of accounts.keys()) {
      if (isCost(account)) add(acquired, assetHolding(account, postOf), input.periodDebits.get(account) ?? 0)
    }
  }
  // The verifikat read do not hold all of a result.
  if ([...unplaced.values()].some((amount) => ore(amount) !== 0)) return {}

  const details: KassaflodesanalysDetails = {}
  let investering = 0
  let forsaljning = 0
  for (const asset of HOLDINGS) {
    const disposed = ore(Math.max(0, (net.get(asset) ?? 0) + (acquired.get(asset) ?? 0)))
    const invested = ore((net.get(asset) ?? 0) - disposed)
    const [acquiredKey, disposedKey] = HOLDING_KEYS[asset]
    details[acquiredKey] = invested
    details[disposedKey] = disposed
    investering += invested
    forsaljning += disposed
  }
  // Not the lines' own amounts: a verifikat trades one holding for another.
  // The lines stand alone.
  return ore(investering) === input.investering && ore(forsaljning) === input.forsaljning ? details : {}
}
