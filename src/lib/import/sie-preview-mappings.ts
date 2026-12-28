import { isAccountNumber } from '@/lib/invariants/account-number'
// The client-safe number list (this module reaches the import wizards), not
// the full BAS reference: the same answer without 315 KB in the bundle.
import { isStandardBASAccountNumber } from '@/lib/bookkeeping/bas-account-numbers'
import { isBasInternalAccount, isBasRevenueAccount, OBS_ACCOUNT } from '@/lib/bookkeeping/result-account-ranges'
import { roundOre } from '@/lib/money'
import { ACCOUNT_TO_BOX } from '@/lib/vat/moms-box-mapping'
import { isGroupHeaderRedirect, isSystemAccount, isValidBASRange, suggestMappings, type MappableAccount } from './account-mapper'
import { class9YearOf, onObsAccount, rememberedClass9Accounts, type Class9Year } from './sie-class9'
import { emptyRcBasisPairTally, rcBasisPairEvidence, tallyRcBasisPairs, type RcBasisPairTally } from './rc-basis-pairs'
import type { AccountMapping, ParsedSIEFile, SIEAccount, SIEAccountMappingRecord, SIEVoucher } from './types'

/**
 * The one mapping decision every SIE entry runs: the file upload
 * (/api/import/sie/parse), the provider fetch (arcim-migration /sie-data),
 * execute without supplied mappings, the v1 API and the MCP preflight.
 *
 * Stored mappings and the target list only suggest. The file's own usage then
 * decides, so a class 9 account carrying amounts lands on 2999 even when a
 * previous import stored a 9xxx target for it or the company's chart already
 * holds that 9xxx row. Only the upload ran this second half before (#3312):
 * every provider fetch rebuilt the 9xxx target the job's class check refuses.
 * One stored target stands: class 9 chosen by hand, in a year whose class 9
 * can be kept (sie-class9.ts).
 *
 * `accounts` narrows which source accounts get a mapping (a caller that
 * filters out system accounts); usage is always read from the whole parse.
 * `class9Years` goes with a `usage` of several years: one entry per file.
 */
export function suggestSIEMappings(parsed: ParsedSIEFile, targets: MappableAccount[],
  stored?: SIEAccountMappingRecord[], accounts: SIEAccount[] = parsed.accounts,
  usage: SIEVoucherUsage = tallySIEVoucherUsage(parsed.vouchers), class9Years: readonly Class9Year[] = class9YearsOf(parsed)) {
  return prepareSIEPreviewMappings(parsed, suggestMappings(accounts, targets, stored), usage, class9Years)
}

/** One file's class 9 years: its own, or none. */
export function class9YearsOf(parsed: ParsedSIEFile): Class9Year[] {
  const year = class9YearOf(parsed)
  return year ? [year] : []
}

/**
 * What the mapping decision reads from the vouchers. Counted voucher by
 * voucher, so a dataset of several fiscal years can be decided on one year's
 * parse at a time (#4545): the caller passes the tally of every year with a
 * merged parse that holds no vouchers, and gets the decision their vouchers in
 * one list would give.
 */
export interface SIEVoucherUsage {
  /** Every account on a voucher line, struck and added rättelse lines included. */
  referenced: Set<string>
  /** Every account on a voucher line with an amount. */
  financial: Set<string>
  rcBasisPairs: RcBasisPairTally
  /** Every class 3 account of a voucher that is one sale taxed in full. */
  soldWithOutputVat: Set<string>
}

/** The sats of the utgående moms each ruta for the company's own sales holds. */
const SALES_OUTPUT_VAT_RATES: Readonly<Record<string, number>> = { '10': 0.25, '11': 0.12, '12': 0.06 }

/** What rounding may move a voucher's moms by, in kronor, before it no longer fits its sales. */
const OUTPUT_VAT_TOLERANCE = 0.5

/**
 * Adds the class 3 accounts of a voucher whose utgående moms (rutor 10-12) is
 * the moms on all of its class 3 lines: a sale or a credit note taxed in
 * full. Moms that fits only part of them (a rent or a gain on sold equipment
 * beside a taxed sale) says nothing about which account it belongs to, so
 * such a voucher adds none.
 */
function tallySoldWithOutputVat(voucher: SIEVoucher, accounts: Set<string>): void {
  const sales = new Map<string, number>()
  let salesTotal = 0
  const moms = new Map<number, number>()
  for (const line of voucher.lines) {
    const rate = SALES_OUTPUT_VAT_RATES[ACCOUNT_TO_BOX[line.account]]
    if (rate !== undefined) moms.set(rate, (moms.get(rate) ?? 0) + line.amount)
    else if (isBasRevenueAccount(line.account)) {
      sales.set(line.account, (sales.get(line.account) ?? 0) + line.amount)
      salesTotal += line.amount
    }
  }
  let taxedBase = 0
  let tolerance = 0
  for (const [rate, amount] of moms) {
    taxedBase += amount / rate
    tolerance += OUTPUT_VAT_TOLERANCE / rate
  }
  if (Math.abs(taxedBase) <= tolerance || Math.abs(taxedBase - salesTotal) > tolerance) return
  for (const [account, amount] of sales) if (roundOre(amount) !== 0) accounts.add(account)
}

/** Adds the vouchers to `usage` (a new tally when absent) and returns it. */
export function tallySIEVoucherUsage(vouchers: readonly SIEVoucher[], usage: SIEVoucherUsage = {
  referenced: new Set(), financial: new Set(), rcBasisPairs: emptyRcBasisPairTally(), soldWithOutputVat: new Set(),
}): SIEVoucherUsage {
  for (const voucher of vouchers) {
    tallySoldWithOutputVat(voucher, usage.soldWithOutputVat)
    for (const line of voucher.lines) {
      usage.referenced.add(line.account)
      if (line.amount !== 0) usage.financial.add(line.account)
    }
    for (const line of voucher.corrections?.struck ?? []) usage.referenced.add(line.account)
    for (const line of voucher.corrections?.added ?? []) usage.referenced.add(line.account)
  }
  tallyRcBasisPairs(vouchers, usage.rcBasisPairs)
  return usage
}

/**
 * The class 9 source accounts the rule below sent to 2999 OBS-konto. A flow
 * with a mapping page shows them there for review; a flow without one names
 * them. A 2999 target chosen by hand (matchType 'manual') is not listed.
 */
export function obsAccountsOf(
  mappings: ReadonlyArray<Pick<AccountMapping, 'sourceAccount' | 'targetAccount'> & { matchType: string }>,
): string[] {
  const accounts = new Set<string>()
  for (const mapping of mappings) {
    if (mapping.targetAccount === OBS_ACCOUNT && mapping.matchType === 'class' && isBasInternalAccount(mapping.sourceAccount)) {
      accounts.add(mapping.sourceAccount)
    }
  }
  return [...accounts].sort()
}

/**
 * The accounts the file uses that the import books on ANOTHER number than the
 * file's (crm#1684): a mapping remembered from an earlier import, one chosen
 * by hand, or one an agent passed to gnubok_import_sie. The mapper itself
 * never merges a valid account into a different one (#2212), so every entry
 * here is a choice somebody made, and a ledger migration that moves a #TRANS
 * row to another account changes the reports. The unattended doors list them
 * before the import runs instead of applying them silently. The BAS group
 * header redirect (2640 to 2641) is not listed: 2640 is not a posting account.
 */
export function remappedSIEAccounts(
  parsed: Parameters<typeof sieUsedAccounts>[0],
  mappings: ReadonlyArray<Pick<AccountMapping, 'sourceAccount' | 'targetAccount'>>,
): Array<{ source: string; target: string }> {
  const used = sieUsedAccounts(parsed)
  const remapped = new Map<string, string>()
  for (const { sourceAccount, targetAccount } of mappings) {
    if (!targetAccount || targetAccount === sourceAccount || !used.has(sourceAccount)) continue
    if (isGroupHeaderRedirect(sourceAccount, targetAccount)) continue
    remapped.set(sourceAccount, targetAccount)
  }
  return [...remapped].sort(([a], [b]) => a.localeCompare(b)).map(([source, target]) => ({ source, target }))
}

/** Swedish sentence naming the remapped accounts, for warnings and notices. */
export function remappedSIEAccountsText(remapped: ReadonlyArray<{ source: string; target: string }>, limit = 20): string {
  const shown = remapped.slice(0, limit).map(({ source, target }) => `${source} → ${target}`).join(', ')
  const more = remapped.length > limit ? ` samt ytterligare ${remapped.length - limit}` : ''
  return `${remapped.length} av filens konton bokförs på ett annat kontonummer än i filen (${shown}${more}). ` +
    'Kontrollera att det är avsiktligt; annars ska kontot behålla sitt eget nummer.'
}

/**
 * The source accounts an SIE file uses (#63): every account on a voucher
 * line whatever its amount, struck and added rättelse lines included (a line
 * on an unmapped account would skip its whole voucher); every #IB, #UB, #RES,
 * #OIB and #OUB row with an amount; every account a parse issue names. A zero
 * balance books nothing: the IB voucher and the migration adjustment skip it.
 * A provider's full chart (Fortnox, Bokio) declares hundreds of #KONTO rows
 * that none of these touch.
 */
export function sieUsedAccounts(parsed: Pick<ParsedSIEFile, 'vouchers' | 'openingBalances' | 'closingBalances' |
  'resultBalances' | 'objectOpeningBalances' | 'objectClosingBalances' | 'issues'>): Set<string> {
  const used = new Set<string>()
  for (const voucher of parsed.vouchers) {
    for (const line of voucher.lines) used.add(line.account)
    for (const line of voucher.corrections?.struck ?? []) used.add(line.account)
    for (const line of voucher.corrections?.added ?? []) used.add(line.account)
  }
  for (const balance of [...parsed.openingBalances, ...parsed.closingBalances, ...parsed.resultBalances,
    ...parsed.objectOpeningBalances ?? [], ...parsed.objectClosingBalances ?? []]) {
    if (balance.amount !== 0) used.add(balance.account)
  }
  for (const issue of parsed.issues) if (issue.account) used.add(issue.account)
  return used
}

/**
 * Whether the import's "only the accounts the file uses" option (#63) leaves
 * a definition out: a BAS 2026 account the file does not use. The person can
 * add it from the BAS catalog whenever it is needed. An unused account
 * outside BAS is the company's own deviation from the standard chart (BFNAR
 * 2013:2 p. 9.2) that no catalog can restore, so it is still created.
 */
function leftOutWhenOnlyUsed(sourceAccount: string, used: ReadonlySet<string>): boolean {
  return !used.has(sourceAccount) && isStandardBASAccountNumber(sourceAccount)
}

/**
 * The import's "only the accounts the file uses" option (#63): the mappings
 * left once every unused BAS definition is dropped, so the job neither
 * creates nor renames those accounts. The archived original keeps the whole
 * source chart. Applied by submitSIEJob, the one gate every door passes.
 */
export function onlyUsedSIEMappings<T extends Pick<AccountMapping, 'sourceAccount'>>(
  parsed: Parameters<typeof sieUsedAccounts>[0], mappings: T[]): T[] {
  const used = sieUsedAccounts(parsed)
  return mappings.filter(mapping => !leftOutWhenOnlyUsed(mapping.sourceAccount, used))
}

/** Preview evidence only. Execution revalidates the original file independently. */
export function prepareSIEPreviewMappings(parsed: ParsedSIEFile, suggested: AccountMapping[],
  usage: SIEVoucherUsage = tallySIEVoucherUsage(parsed.vouchers), class9Years: readonly Class9Year[] = class9YearsOf(parsed)) {
  const referenced = new Set(usage.referenced)
  const financial = new Set(usage.financial)
  for (const balance of [...parsed.openingBalances, ...parsed.closingBalances, ...parsed.resultBalances]) {
    referenced.add(balance.account)
    if (balance.amount !== 0) financial.add(balance.account)
  }
  for (const issue of parsed.issues) if (issue.account) referenced.add(issue.account)

  const archivedOnlyAccounts: SIEAccount[] = []
  const excludedSystemAccounts: SIEAccount[] = []
  for (const account of parsed.accounts) {
    if (referenced.has(account.number)) continue
    if (!isAccountNumber(account.number)) archivedOnlyAccounts.push(account)
    else if (isSystemAccount(account.number)) excludedSystemAccounts.push(account)
  }
  const excluded = new Set([...archivedOnlyAccounts, ...excludedSystemAccounts].map(a => a.number))
  const rcBasisPairs = rcBasisPairEvidence(usage.rcBasisPairs)
  const keptOnClass9 = rememberedClass9Accounts(suggested, class9Years)
  const momskodInDoubt = new Set(parsed.accounts.filter(account => account.momskodInDoubt).map(account => account.number))
  const mappings = suggested.filter(m => !excluded.has(m.sourceAccount)).map(mapping => {
    const used = financial.has(mapping.sourceAccount)
    if (isAccountNumber(mapping.targetAccount) &&
      (!used || isValidBASRange(mapping.targetAccount) || keptOnClass9.has(mapping.sourceAccount))) return mapping
    // Keep unused custom four-digit definitions, as in #2605. A source with
    // financial data must instead be explicitly mapped to a reportable target.
    if (!used && isAccountNumber(mapping.sourceAccount) && !mapping.targetAccount) {
      return { ...mapping, targetAccount: mapping.sourceAccount, targetName: mapping.sourceName }
    }
    // A class 9 account carrying amounts is the source system's OBS-konto or
    // internal account (Fortnox and Visma 9999, 9xxx). BAS keeps 2999
    // OBS-konto for exactly that: the postings follow, the vouchers balance,
    // and the balance stays visible for sorting out afterwards. Suggested at
    // low confidence so the mapping step shows it for review; the onboarding
    // books flow, which has no mapping page, applies it as is instead of
    // creating 9999 and failing at the job's class check (desk crm#63). The
    // mapping step also offers the account's own number (sie-class9.ts).
    if (used && isBasInternalAccount(mapping.sourceAccount)) {
      return onObsAccount(mapping)
    }
    return { ...mapping, targetAccount: '', targetName: '', confidence: 0, matchType: 'manual' as const }
  }).map(mapping => {
    // How the file reports the reverse-charge basis beside the account, which
    // decides whether a reverse-charge momskod may be prefilled (crm#1096).
    const rcBasisPair = rcBasisPairs.get(mapping.sourceAccount)
    return rcBasisPair ? { ...mapping, rcBasisPair } : mapping
  }).map(mapping =>
    // Whether the file sells on the account with moms, which decides whether
    // the bulk confirm may settle it without a momskod (needsMomskodChoice).
    usage.soldWithOutputVat.has(mapping.sourceAccount) ? { ...mapping, soldWithOutputVat: true as const } : mapping
  ).map(mapping => momskodInDoubt.has(mapping.sourceAccount) ? { ...mapping, momskodInDoubt: true as const } : mapping)
  // What the "only the accounts the file uses" option (#63) leaves out of the
  // chart (unused BAS definitions) and what it keeps although unused (the
  // company's own accounts): the wizard counts both beside the switch and
  // drops the first from the mapping step while it is on.
  // The vouchers' share of sieUsedAccounts is exactly `usage.referenced`:
  // added here for a merged parse whose vouchers were tallied instead.
  const used = sieUsedAccounts(parsed)
  for (const account of usage.referenced) used.add(account)
  const unusedAccounts: SIEAccount[] = []
  const unusedOwnAccounts: SIEAccount[] = []
  for (const mapping of mappings) {
    if (used.has(mapping.sourceAccount)) continue
    const account = { number: mapping.sourceAccount, name: mapping.sourceName }
    if (leftOutWhenOnlyUsed(mapping.sourceAccount, used)) unusedAccounts.push(account)
    else unusedOwnAccounts.push(account)
  }
  return { mappings, archivedOnlyAccounts, excludedSystemAccounts, unusedAccounts, unusedOwnAccounts }
}
