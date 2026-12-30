import { isBasInternalAccount, OBS_ACCOUNT } from '@/lib/bookkeeping/result-account-ranges'
import { isZeroOre, roundOre, sumOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import type { AccountMapping, ParsedSIEFile, SIEAccountMappingRecord } from './types'

/**
 * When an SIE import may book amounts on class 9, internredovisning.
 *
 * WHY. Class 9 is on neither the balansräkning nor the resultaträkning. A
 * verifikat with lines on 9010 and 4010 balances as a whole, so what class 9
 * holds together is missing from classes 1-8. Internal accounts normally net
 * to zero over the year (a cost distributed on 9010 has its motkonto on
 * 9091), but not every source system asks for it, and a finished year is
 * imported as it was booked there.
 *
 * THE RULE. Class 9 accounts mapped to class 9 are kept as the source booked
 * them, whether the year's class 9 nets to zero or not. What it holds is then
 * shown on a line of its own (lib/reports/internal-accounting.ts), and a year
 * closed in Accounted has to bring it to zero first (uncarried-balance.ts).
 * Two things are refused. An ingående balans: a year opens on classes 1-2
 * only, and SIE has #IB for "balanskonto" (SIE 4C). And a part of the
 * source's class 9 that holds an amount the whole does not, as one half of a
 * pair with the other half on 2999: that amount is nowhere in the source.
 *
 * 2999 OBS-konto stays the suggestion: class 9 is kept only for accounts a
 * person chose it for. An account of another class never goes to class 9,
 * zero or not: its amounts would leave the reports.
 *
 * An append books class 9 where the year has it (class9AsTheYear). In a year
 * that has none yet, the file is judged as an import is.
 */

/**
 * What one fiscal year's file books on its class 9 accounts, debit-positive
 * per source account. Plain JSON: the wizards get it with the preview and ask
 * the rule for every file before the first is sent.
 */
export interface Class9Year {
  /** The fiscal year, YYYY-MM-DD. */
  start: string | null
  end: string | null
  vouchers: Record<string, number>
  /** The accounts with an ingående balans. */
  opening: string[]
}

export type Class9KeepRefusal =
  /** The accounts are a part of the source's class 9 and hold `net` (debit-positive), which the whole does not. */
  | { reason: 'partial'; net: number }
  /** `accounts`: the ones with an ingående balans. */
  | { reason: 'opening_balance'; accounts: string[] }

const kronor = (amount: number) => formatCurrency(amount, 'SEK', { minimumFractionDigits: 2 })

/** The amount as the import books it: rounded without its sign (prepareSIEVouchers). */
export const asBooked = (amount: number) => (amount < 0 ? -roundOre(-amount) : roundOre(amount))

/**
 * What a file's verifikat book on each class 9 account they use, the ones an
 * import leaves out included, debit-positive per source account. An account
 * the file only defines is not in it.
 */
export type Class9Movements = Readonly<Record<string, number>>

export function class9MovementsOf({ vouchers }: Pick<ParsedSIEFile, 'vouchers'>): Class9Movements {
  const nets: Record<string, number> = {}
  for (const voucher of vouchers) for (const { account, amount } of voucher.lines) {
    const booked = isBasInternalAccount(account) ? asBooked(amount) : 0
    if (!isZeroOre(booked)) nets[account] = roundOre((nets[account] ?? 0) + booked)
  }
  return nets
}

export const usesClass9 = (movements: Class9Movements) => Object.keys(movements).length > 0

/** The year of one file, or null when it uses no class 9 account. */
export function class9YearOf(parsed: Pick<ParsedSIEFile, 'vouchers' | 'openingBalances' | 'stats'>): Class9Year | null {
  const year: Class9Year = {
    start: parsed.stats.fiscalYearStart,
    end: parsed.stats.fiscalYearEnd,
    vouchers: class9MovementsOf(parsed),
    opening: parsed.openingBalances
      .filter((balance) => balance.yearIndex === 0 && isBasInternalAccount(balance.account) && !isZeroOre(balance.amount))
      .map((balance) => balance.account),
  }
  return usesClass9(year.vouchers) || year.opening.length > 0 ? year : null
}

const netOf = (year: Class9Year, counted: (sourceAccount: string) => boolean = () => true) =>
  sumOre(Object.entries(year.vouchers).filter(([account]) => counted(account)).map(([, amount]) => amount))

/** Why the source accounts `kept` takes cannot stay on class 9 in the year, or null when they can. */
export function class9KeepRefusal(kept: (sourceAccount: string) => boolean, year: Class9Year): Class9KeepRefusal | null {
  const opening = year.opening.filter(kept)
  if (opening.length > 0) return { reason: 'opening_balance', accounts: opening }
  const net = netOf(year, kept)
  return isZeroOre(net) || isZeroOre(net - netOf(year)) ? null : { reason: 'partial', net }
}

type Class9Mapping = Pick<AccountMapping, 'sourceAccount' | 'targetAccount'>

const isKeptOnClass9 = (mapping: Class9Mapping) =>
  isBasInternalAccount(mapping.sourceAccount) && isBasInternalAccount(mapping.targetAccount)

/** The target of every class 9 account the mappings keep on class 9. */
const keptTargets = (mappings: readonly Class9Mapping[]) =>
  new Map(mappings.filter(isKeptOnClass9).map((mapping) => [mapping.sourceAccount, mapping.targetAccount]))

/** The first year the mappings' class 9 accounts cannot be kept in, with why and which targets. */
export function class9RefusalOf(mappings: readonly Class9Mapping[], years: readonly Class9Year[]):
  { year: Class9Year; refusal: Class9KeepRefusal; targets: string[] } | null {
  const kept = keptTargets(mappings)
  if (kept.size === 0) return null
  for (const year of years) {
    const refusal = class9KeepRefusal((account) => kept.has(account), year)
    if (!refusal) continue
    const named = refusal.reason === 'opening_balance' ? refusal.accounts
      : Object.keys(year.vouchers).filter((account) => kept.has(account))
    return { year, refusal, targets: [...new Set(named.map((account) => kept.get(account)!))].sort() }
  }
  return null
}

/** The years the mappings keep on class 9 with an amount left on it, debit-positive. */
export function class9OffZero(mappings: readonly Class9Mapping[], years: readonly Class9Year[]): { year: Class9Year; net: number }[] {
  const kept = keptTargets(mappings)
  return years.map((year) => ({ year, net: netOf(year, (account) => kept.has(account)) })).filter(({ net }) => !isZeroOre(net))
}

/** What an import says about an amount it left on class 9, debit-positive, or null at zero. */
export function class9OffZeroNotice(net: number): string | null {
  if (isZeroOre(net)) return null
  return `Klass 9 är inte noll för räkenskapsåret: kontona har tillsammans saldot ${kronor(net)}. ` +
    'Beloppet visas för sig under resultatet i resultaträkningen och resultatrapporten. ' +
    'Ett år som ska stängas med bokslut här måste först få klass 9 till noll, och det behövs normalt för deklarationen också.'
}

/** The same before an import: what the file's verifikat leave on class 9 with these mappings. */
export function class9OffZeroNoticeOf(
  parsed: Pick<ParsedSIEFile, 'vouchers' | 'openingBalances' | 'stats'>,
  mappings: readonly Class9Mapping[],
): string | null {
  const year = class9YearOf(parsed)
  return year && class9OffZeroNotice(sumOre(class9OffZero(mappings, [year]).map(({ net }) => net)))
}

/**
 * A target a person chose in an account mapping, as it is remembered. A 9xxx
 * mapping an import stored on its own is not a choice: an unused definition
 * kept under its number is stored with confidence 0, a row of the company's
 * chart matched on its number as 'exact' (#3312).
 */
const isChosen = (mapping: Pick<AccountMapping, 'matchType' | 'confidence'>) =>
  mapping.matchType === 'manual' && mapping.confidence === 1

const isChosenOnClass9 = (mapping: AccountMapping) =>
  isKeptOnClass9(mapping) && mapping.isOverride && isChosen(mapping)

/** The class 9 accounts among the remembered mappings a person chose the target of, class 9 or not. */
export function chosenClass9Accounts(remembered: readonly SIEAccountMappingRecord[]): ReadonlySet<string> {
  return new Set(remembered.filter((row) => isBasInternalAccount(row.source_account) &&
    isChosen({ matchType: row.match_type, confidence: row.confidence })).map((row) => row.source_account))
}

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
 * The mappings an append books with: a class 9 account its file uses (`used`)
 * goes where the year has it (`booked`, the mappings the year's class 9 was
 * booked by). A verifikat booked on 9010 and sent again on 2999 is not the
 * same verifikat, so the file would be refused as changed when only our
 * suggestion had. An account the year does not have follows the rest of its
 * class 9. The same array when the year already agrees.
 */
export function class9AsTheYear(
  mappings: AccountMapping[], booked: readonly AccountMapping[], used: Class9Movements,
): AccountMapping[] {
  const ofYear = new Map(booked.map((mapping) => [mapping.sourceAccount, mapping]))
  const yearKeeps = booked.some(isKeptOnClass9)
  let changed = false
  const aligned = mappings.map((mapping) => {
    if (!Object.hasOwn(used, mapping.sourceAccount) || !mapping.targetAccount) return mapping
    const year = ofYear.get(mapping.sourceAccount)
    const now = year ? { ...mapping, targetAccount: year.targetAccount, targetName: year.targetName,
      confidence: year.confidence, matchType: year.matchType, isOverride: year.isOverride }
      : yearKeeps && !isKeptOnClass9(mapping)
        ? { ...mapping, targetAccount: mapping.sourceAccount, targetName: mapping.sourceName,
          confidence: 1, matchType: 'manual' as const, isOverride: true }
        : !yearKeeps && isKeptOnClass9(mapping) ? onObsAccount(mapping) : mapping
    if (now.targetAccount === mapping.targetAccount) return mapping
    changed = true
    return now
  })
  return changed ? aligned : mappings
}

/** How many accounts a sentence names before it counts the rest. */
export const CLASS_9_ACCOUNTS_NAMED = 8

/** The Swedish refusal: which target accounts, why they cannot be kept, and what to do instead. */
export function class9KeepRefusalSentence(accounts: readonly string[], refusal: Class9KeepRefusal): string {
  const one = accounts.length === 1
  const more = accounts.length > CLASS_9_ACCOUNTS_NAMED ? ` och ${accounts.length - CLASS_9_ACCOUNTS_NAMED} konton till` : ''
  const named = `${one ? 'Målkonto' : 'Målkontona'} ${accounts.slice(0, CLASS_9_ACCOUNTS_NAMED).join(', ')}${more}`
  const obs = `${OBS_ACCOUNT} OBS-konto`
  const those = one ? 'kontot' : 'kontona'
  if (refusal.reason === 'opening_balance') {
    return `${named} har ingående balans i SIE-filen, och klass 9 har ingen ingående balans i bokföringen. ` +
      `Välj ${obs} för ${those} i kontokopplingen och försök igen.`
  }
  return `${named} har ${one ? '' : 'tillsammans '}saldot ${kronor(refusal.net)} för räkenskapsåret, som klass 9 inte har i filen: ` +
    `resten av klass 9 är kopplad till andra konton. Låt alla konton i klass 9 behålla sina nummer, eller välj ${obs} för ${those} ` +
    'i kontokopplingen, och försök igen.'
}
