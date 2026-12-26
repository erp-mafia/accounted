import { isBasInternalAccount, OBS_ACCOUNT } from '@/lib/bookkeeping/result-account-ranges'
import { isZeroOre, roundOre, sumOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import type { AccountMapping, ParsedSIEFile, SIEBalance, SIEVoucher } from './types'

/**
 * When an SIE import may book amounts on class 9, internredovisning.
 *
 * WHY. Class 9 is on neither the balansräkning nor the resultaträkning. A
 * verifikat with lines on 9010 and 4010 balances as a whole, so what class 9
 * holds is missing from classes 1-8, and the two reports, the INK2 and the
 * next year's ingående balans tie only when the class nets to zero over the
 * year. That is what a source system's internal accounts normally do: a cost
 * distributed on 9010 has its motkonto on 9091.
 *
 * THE RULE. Class 9 accounts mapped to class 9 are kept when, for the fiscal
 * year, their voucher lines net to zero together, and so do the balances the
 * file states for them (#RES, #UB). They may hold no ingående balans: a year
 * opens on classes 1-2 only, and SIE has #IB for "balanskonto" (SIE 4C).
 * Otherwise the amounts belong on 2999 OBS-konto, which stays the suggestion:
 * class 9 is kept only for accounts a person chose it for. An account of
 * another class never goes to class 9, zero or not: its amounts would leave
 * the reports.
 *
 * An append adds to a year that already has its answer (class9AsTheYear).
 */

/**
 * What one fiscal year's file says about its class 9 accounts, debit-positive
 * per source account. Plain JSON: the wizards get it with the preview and ask
 * the rule for every file before the first is sent.
 */
export interface Class9Year {
  /** The fiscal year, YYYY-MM-DD. */
  start: string | null
  end: string | null
  vouchers: Record<string, number>
  /** #RES and #UB of the year. */
  results: Record<string, number>
  closing: Record<string, number>
  /** The accounts with an ingående balans. */
  opening: string[]
}

export type Class9KeepRefusal =
  /**
   * The accounts do not net to zero over the year; `net` is debit-positive.
   * `keep_all`: the file's class 9 as a whole does, so some were left out.
   */
  | { reason: 'not_zero'; net: number; keep_all?: true }
  /** `accounts`: the ones with an ingående balans. */
  | { reason: 'opening_balance'; accounts: string[] }

/** The amount as the import books it: rounded without its sign (prepareSIEVouchers). */
const asBooked = (amount: number) => (amount < 0 ? -roundOre(-amount) : roundOre(amount))

function netsPerAccount(amounts: Iterable<Pick<SIEBalance, 'account' | 'amount'>>): Record<string, number> {
  const nets: Record<string, number> = {}
  for (const { account, amount } of amounts) {
    if (isBasInternalAccount(account)) nets[account] = roundOre((nets[account] ?? 0) + asBooked(amount))
  }
  return nets
}

function* linesOf(vouchers: readonly Pick<SIEVoucher, 'lines'>[]) {
  for (const voucher of vouchers) yield* voucher.lines
}

/** The year of one file, or null when it uses no class 9 account. */
export function class9YearOf(
  parsed: Pick<ParsedSIEFile, 'vouchers' | 'openingBalances' | 'closingBalances' | 'resultBalances' | 'stats'>,
): Class9Year | null {
  const currentYear = (balances: readonly SIEBalance[]) => balances.filter((balance) => balance.yearIndex === 0)
  const year: Class9Year = {
    start: parsed.stats.fiscalYearStart,
    end: parsed.stats.fiscalYearEnd,
    vouchers: netsPerAccount(linesOf(parsed.vouchers)),
    results: netsPerAccount(currentYear(parsed.resultBalances)),
    closing: netsPerAccount(currentYear(parsed.closingBalances)),
    opening: currentYear(parsed.openingBalances)
      .filter((balance) => isBasInternalAccount(balance.account) && !isZeroOre(balance.amount))
      .map((balance) => balance.account),
  }
  const used = [year.vouchers, year.results, year.closing].some((nets) => Object.keys(nets).length > 0)
  return used || year.opening.length > 0 ? year : null
}

/** Why the source accounts `kept` takes cannot stay on class 9 in the year, or null when they can. */
export function class9KeepRefusal(kept: (sourceAccount: string) => boolean, year: Class9Year): Class9KeepRefusal | null {
  const opening = year.opening.filter(kept)
  if (opening.length > 0) return { reason: 'opening_balance', accounts: opening }
  const net = [year.vouchers, year.results, year.closing]
    .map((nets) => sumOre(Object.entries(nets).filter(([account]) => kept(account)).map(([, amount]) => amount)))
    .find((amount) => !isZeroOre(amount))
  if (net === undefined) return null
  const someLeftOut = Object.keys({ ...year.vouchers, ...year.results, ...year.closing }).some((account) => !kept(account))
  return { reason: 'not_zero', net, ...(someLeftOut && !class9KeepRefusal(() => true, year) ? { keep_all: true as const } : {}) }
}

type Class9Mapping = Pick<AccountMapping, 'sourceAccount' | 'targetAccount'>

const isKeptOnClass9 = (mapping: Class9Mapping) =>
  isBasInternalAccount(mapping.sourceAccount) && isBasInternalAccount(mapping.targetAccount)

/** The first year the mappings' class 9 accounts cannot be kept in, with why and which targets. */
export function class9RefusalOf(mappings: readonly Class9Mapping[], years: readonly Class9Year[]):
  { year: Class9Year; refusal: Class9KeepRefusal; targets: string[] } | null {
  const kept = new Map(mappings.filter(isKeptOnClass9).map((mapping) => [mapping.sourceAccount, mapping.targetAccount]))
  if (kept.size === 0) return null
  for (const year of years) {
    const refusal = class9KeepRefusal((account) => kept.has(account), year)
    if (!refusal) continue
    const named = refusal.reason === 'opening_balance' ? refusal.accounts
      : Object.keys({ ...year.vouchers, ...year.results, ...year.closing }).filter((account) => kept.has(account))
    return { year, refusal, targets: [...new Set(named.map((account) => kept.get(account)!))].sort() }
  }
  return null
}

/**
 * Class 9 a person chose in an account mapping. A 9xxx mapping an import
 * stored on its own is not a choice: an unused definition kept under its
 * number is stored with confidence 0, a row of the company's chart matched on
 * its number as 'exact' (#3312).
 */
const isChosenOnClass9 = (mapping: AccountMapping) =>
  isKeptOnClass9(mapping) && mapping.isOverride && mapping.matchType === 'manual' && mapping.confidence === 1

/**
 * The source accounts a person mapped to class 9 in an earlier import and
 * that every year can keep there: all of them, or none.
 */
export function rememberedClass9Accounts(
  suggested: readonly AccountMapping[],
  years: readonly Class9Year[],
): ReadonlySet<string> {
  const chosen = suggested.filter(isChosenOnClass9)
  return new Set(class9RefusalOf(chosen, years) ? [] : chosen.map((mapping) => mapping.sourceAccount))
}

/** The mapping of a class 9 account carrying amounts nobody chose class 9 for. */
export function onObsAccount<Mapping extends AccountMapping>(mapping: Mapping): Mapping {
  return { ...mapping, targetAccount: OBS_ACCOUNT, targetName: 'OBS-konto', confidence: 0.5, matchType: 'class', isOverride: false }
}

/**
 * The mappings an append books with: a class 9 account goes where the year's
 * own import (`yearMappings`) put it. A verifikat booked on 9010 and sent
 * again on 2999 is not the same verifikat, so the file would be refused as
 * changed when only our suggestion had. An account the year's import did not
 * use follows the rest of the year's class 9. The same array when the year
 * already agrees.
 */
export function class9AsTheYear(mappings: AccountMapping[], yearMappings: readonly AccountMapping[]): AccountMapping[] {
  const booked = new Map(yearMappings
    .filter((mapping) => isBasInternalAccount(mapping.sourceAccount) && mapping.targetAccount &&
      (isChosenOnClass9(mapping) || !isBasInternalAccount(mapping.targetAccount)))
    .map((mapping) => [mapping.sourceAccount, mapping]))
  if (booked.size === 0) return mappings
  const yearKeeps = [...booked.values()].some(isChosenOnClass9)
  let changed = false
  const aligned = mappings.map((mapping) => {
    if (!isBasInternalAccount(mapping.sourceAccount) || !mapping.targetAccount) return mapping
    const year = booked.get(mapping.sourceAccount)
    const now = year ? { ...mapping, targetAccount: year.targetAccount, targetName: year.targetName,
      confidence: year.confidence, matchType: year.matchType, isOverride: year.isOverride }
      : yearKeeps && !isBasInternalAccount(mapping.targetAccount)
        ? { ...mapping, targetAccount: mapping.sourceAccount, targetName: mapping.sourceName,
          confidence: 1, matchType: 'manual' as const, isOverride: true }
        : !yearKeeps && isChosenOnClass9(mapping) ? onObsAccount(mapping) : mapping
    if (now.targetAccount === mapping.targetAccount) return mapping
    changed = true
    return now
  })
  return changed ? aligned : mappings
}

/** How many accounts a sentence names before it counts the rest. */
export const CLASS_9_ACCOUNTS_NAMED = 8

/** The Swedish refusal: which target accounts, why they cannot be kept, and what to do instead. */
export function class9KeepRefusalSentence(accounts: readonly string[], refusal: Class9KeepRefusal, appending = false): string {
  const one = accounts.length === 1
  const more = accounts.length > CLASS_9_ACCOUNTS_NAMED ? ` och ${accounts.length - CLASS_9_ACCOUNTS_NAMED} konton till` : ''
  const named = `${one ? 'Målkonto' : 'Målkontona'} ${accounts.slice(0, CLASS_9_ACCOUNTS_NAMED).join(', ')}${more}`
  const obs = `${OBS_ACCOUNT} OBS-konto`
  if (refusal.reason === 'opening_balance') {
    return `${named} har ingående balans i SIE-filen, och klass 9 har ingen ingående balans i bokföringen. ` +
      `Välj ${obs} för ${one ? 'kontot' : 'kontona'} i kontomappningen och försök igen.`
  }
  const net = `${named} har ${one ? '' : 'tillsammans '}saldot ${formatCurrency(refusal.net, 'SEK', { minimumFractionDigits: 2 })}`
  if (appending) {
    return `${net} i filen. Räkenskapsåret är bokfört med konton i klass 9, och de måste vara noll tillsammans även efter påfyllnaden. ` +
      `Lägg till verifikationerna när klass 9 är noll i källsystemet, eller ersätt räkenskapsårets import och välj ${obs} i kontomappningen.`
  }
  return `${net} för räkenskapsåret. Klass 9 kan bara behållas när den är noll för året, annars stämmer inte balansräkningen. ` +
    (refusal.keep_all ? `Låt alla konton i klass 9 behålla sina nummer, eller välj ${obs}` : `Välj ${obs}`) +
    ` för ${one ? 'kontot' : 'kontona'} i kontomappningen, och försök igen.`
}
