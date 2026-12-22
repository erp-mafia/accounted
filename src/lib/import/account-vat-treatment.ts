import type { BASAccount } from '@/types'
import { RC_BASIS_BOXES, isReverseChargeBasisAccount } from '@/lib/bookkeeping/vat-entries'
import { isNotVatRegistered, isRateBearing, type VatRegistration } from '@/lib/bookkeeping/vat-registration'
import {
  defaultRateForVatTreatment,
  resolveVatTreatmentRuta,
  suggestVatTreatment,
  vatRateFromLabel,
  type AccountVatTreatment,
} from '@/lib/vat/account-vat-treatment'
import { revenueAccountNeedsVatCode } from '@/lib/reports/vat-revenue-accounts'
import { ACCOUNT_TO_BOX, createdVatRate, seededVatRate } from '@/lib/vat/moms-box-mapping'
import { rcBasisPairFinding, type RcBasisPairFinding } from './rc-basis-pairs'
import type { AccountMapping } from './types'

/**
 * Treatments whose box does not fix the sats, independently of account class.
 *
 * Momspliktiga uttag and an import basis both exist at 25, 12 and 6 %: ruta 06
 * and ruta 50 are one box each, and the rate rides on the account label or a
 * source chart code. Ruta 05 solved the same problem the other way, with three
 * treatments, which is why standard_25/reduced_12/reduced_6 are not here.
 */
const RATE_NOT_FIXED_BY_BOX: ReadonlySet<AccountVatTreatment> = new Set([
  'own_use',
  'import_goods',
])

/**
 * Whether the suggested rate is read off the account label rather than fixed by
 * the treatment.
 *
 * True for a reverse charge on a purchase account, where the acquisition rate
 * is a real number the treatment does not determine, and for the treatments
 * above, where the box covers three rates. Everywhere else
 * defaultRateForVatTreatment is authoritative, including where it deliberately
 * answers null: vmb has no single sats and oss carries a destination country's
 * rate that never drives ruta 05 arithmetic. Exported so a caller holding a
 * better source than the label knows exactly where it is allowed to win.
 */
export function vatRateComesFromLabel(
  treatment: AccountVatTreatment,
  accountClass: number,
): boolean {
  if (RATE_NOT_FIXED_BY_BOX.has(treatment)) return true
  return isReverseChargePurchase(treatment, accountClass)
}

/** Whether the buyer reports the moms on a purchase, at 25, 12 or 6 %. */
function isReverseChargePurchase(treatment: AccountVatTreatment, accountClass: number): boolean {
  return accountClass >= 4 && treatment.startsWith('reverse_charge')
}

/**
 * The momssats to suggest next to a provider-translated treatment. A
 * reverse-charge code names the ruta the basis feeds, never the acquisition
 * rate, and the label is the only place the 12%/6% purchase accounts say so
 * (Fortnox 4516 "Inköp varor EU 12%" and 4515 share IVEU). Every other
 * treatment fixes its own rate.
 */
function providerSuggestedRate(
  treatment: AccountVatTreatment,
  accountClass: number,
  sourceName: string,
): number | null {
  if (vatRateComesFromLabel(treatment, accountClass)) {
    return vatRateFromLabel(sourceName) ?? defaultRateForVatTreatment(treatment, accountClass)
  }
  return defaultRateForVatTreatment(treatment, accountClass)
}

/**
 * Whether a debit on `account` reports a reverse-charge basis in ruta 20-24
 * under `treatment`, its momskod: the momskod decides where there is one, and
 * an account without one reports only as a BAS basis account. The
 * declaration's own rule (fetchDynamicVatAccounts, costAccountRcBasisRate).
 */
function reportsRcBasis(account: string, treatment: AccountVatTreatment | null | undefined): boolean {
  if (!treatment) return isReverseChargeBasisAccount(account)
  const box = resolveVatTreatmentRuta(treatment, Number(account.charAt(0)), account)?.box
  return box !== undefined && RC_BASIS_BOXES.has(box)
}

/**
 * Whether `treatment` on a cost account counts twice the basis the file's
 * vouchers already report on a pair beside it (`finding`): a reverse-charge
 * purchase momskod reports each of those purchases in ruta 20-24 again
 * (crm#1096). The mapping step warns on it, whoever set the momskod.
 */
export function countsRcBasisTwice(
  account: string,
  treatment: AccountVatTreatment | null | undefined,
  finding: RcBasisPairFinding | null | undefined,
): boolean {
  return Boolean(finding && treatment) && reportsRcBasis(account, treatment)
}

/**
 * Each row's RcBasisPairFinding within `mappings`, every leg judged by the
 * momskod it lands with: a leg the file maps onto itself by its row's
 * (`treatmentOf`), any other by the account it lands on (`chartTreatmentOf`,
 * the company's kontoplan where the caller has it).
 */
function findingsIn(
  mappings: readonly AccountMapping[],
  treatmentOf: (mapping: AccountMapping) => AccountVatTreatment | null | undefined,
  chartTreatmentOf: (account: string) => AccountVatTreatment | null | undefined = () => null,
): (mapping: AccountMapping) => RcBasisPairFinding | null {
  const bySource = new Map(mappings.map((mapping) => [mapping.sourceAccount, mapping]))
  const legReports = (leg: string) => {
    const row = bySource.get(leg)
    if (row?.targetAccount === leg) return reportsRcBasis(leg, treatmentOf(row))
    const account = row?.targetAccount || leg
    return reportsRcBasis(account, chartTreatmentOf(account))
  }
  return (mapping) => rcBasisPairFinding(mapping.rcBasisPair, legReports)
}

/**
 * Each row's RcBasisPairFinding as the rows stand, keyed by source account:
 * every leg judged by the momskod its row carries now. What the mapping step
 * shows.
 */
export function rcBasisPairFindings(mappings: readonly AccountMapping[]): Map<string, RcBasisPairFinding> {
  const findingOf = findingsIn(mappings, (mapping) => mapping.defaultVatTreatment)
  const findings = new Map<string, RcBasisPairFinding>()
  for (const mapping of mappings) {
    const finding = findingOf(mapping)
    if (finding) findings.set(mapping.sourceAccount, finding)
  }
  return findings
}

/**
 * A reverse-charge momskod the file rules out as a suggestion: it would count
 * the basis twice and the file ends on the pair, so the periods still to be
 * declared report through the pair. Where the file ends on the account's own
 * basis instead, the momskod stays the suggestion and the row only carries
 * the warning.
 */
function ruledOutByRcBasisPair(
  mapping: AccountMapping,
  treatment: AccountVatTreatment | null | undefined,
  finding: RcBasisPairFinding | null,
): boolean {
  return Boolean(finding?.latest) && countsRcBasisTwice(mapping.sourceAccount, treatment, finding)
}

/**
 * The reverse-charge momskod the prefill set aside on a row that now carries
 * none, or null: the source system's code where it named one, else the label's
 * suggestion, the one enrichAccountMappingsWithVat would otherwise make. What
 * the mapping step explains in place of the source-code line.
 */
export function rcMomskodSetAside(
  mapping: AccountMapping,
  finding: RcBasisPairFinding | null | undefined,
): AccountVatTreatment | null {
  if (!finding?.latest || mapping.defaultVatTreatment) return null
  const candidate = mapping.providerVatTreatment
    || suggestVatTreatment(mapping.sourceAccount, mapping.sourceName)?.treatment
  return candidate && ruledOutByRcBasisPair(mapping, candidate, finding) ? candidate : null
}

/**
 * The row where a reverse-charge momskod was ruled out: no momskod suggested,
 * still for the user to confirm, so it stays in the review list where the
 * mapping step says why. `rate` is the booking rate the row already had.
 */
function withoutRcMomskod(mapping: AccountMapping, rate: number | null): AccountMapping {
  return {
    ...mapping,
    defaultVatTreatment: null,
    defaultVatRate: rate,
    vatTreatmentSuggested: false,
    vatTreatmentReviewed: false,
    requiresVatTreatmentReview: true,
  }
}

/**
 * Whether the source system's momskod re-opens a row whose momskod is already
 * settled (`settled`, from the company chart or an earlier confirm): only when
 * it names a different treatment the vouchers do not rule out. The one rule
 * for both orders the import runs in: applySourceVatCodes on a row the chart
 * already settled (a chart file added in the mapping step), and
 * enrichAccountMappingsWithVat on a row that already carries the code (the
 * Fortnox path, or a row the user re-points). DECISIONS.md 2026-09-15.
 *
 * Never on an account in a VAT registration abroad: the registration decides
 * its momskod (lib/vat/vat-registrations.ts), and the source system's code
 * says nothing about that country.
 */
function sourceCodeReopens(
  mapping: AccountMapping,
  settled: AccountVatTreatment | null | undefined,
  treatment: AccountVatTreatment | null | undefined,
  finding: RcBasisPairFinding | null,
): treatment is AccountVatTreatment {
  return (
    Boolean(treatment)
    && treatment !== settled
    && settled !== 'foreign_registration'
    && !ruledOutByRcBasisPair(mapping, treatment, finding)
  )
}

/**
 * The row with the source system's momskod as its suggestion, for the user to
 * confirm. One that replaces a momskod the company has brings its own sats,
 * whoever chose the row's.
 */
function suggestingSourceCode(mapping: AccountMapping, treatment: AccountVatTreatment): AccountMapping {
  const own = momskodVatRate(mapping, treatment)
  return {
    ...mapping,
    defaultVatTreatment: treatment,
    // Settled by the kontoplan: the company has a momskod on the account.
    ...(mapping.vatTreatmentReviewed ? { defaultVatRate: own, vatRateChosen: false } : rateBeside(mapping, treatment, own)),
    vatTreatmentSuggested: true,
    vatTreatmentReviewed: false,
    requiresVatTreatmentReview: true,
  }
}

/**
 * Attach the momskod the source system has on each account to its identity
 * mapping. SIE4 carries no VAT code, so this runs server-side after the
 * provider's chart was fetched next to the SIE export (Fortnox /accounts);
 * `codesByAccount` is source account number to the provider's verbatim code
 * and `translate` turns a code into a treatment for that account, or null
 * when the code has no equivalent there.
 *
 * Both are stored as facts about the source account (providerVatCode,
 * providerVatTreatment); the row's suggestion is derived from them by
 * enrichAccountMappingsWithVat, which every consumer runs. The translated
 * code is a SUGGESTION, not a reviewed value, because a reviewed row is
 * written onto an existing chart account by syncMappedAccounts and the
 * mapping step is skipped when nothing needs review. A code the user never
 * saw must not overwrite a treatment they cleared in Accounted on a later
 * re-sync. The mapping step takes the suggestion without asking only where
 * the company's chart holds no answer of its own (vatReviewToAsk); everywhere
 * else it needs the row's confirm (or "Bekräfta alla föreslagna").
 *
 * Only class 3-6 identity mappings are touched, the same rows the label
 * suggestion covers: a remapped account gets the target's treatment, and
 * classes 1-2 and 7-8 carry no treatment.
 *
 * Two kinds of already-answered row, and they are not the same:
 *
 *   The USER answered it in this step. Never touched. applyVatTreatmentReview
 *   leaves requiresVatTreatmentReview as it found it, so reviewed AND required
 *   is the signature of a human answer.
 *
 *   The COMPANY CHART answered it, which enrichAccountMappingsWithVat records
 *   by clearing requiresVatTreatmentReview. Here the file is the newer
 *   statement about the same account and may update it, because a source
 *   system does move a code between fiscal years: Spiris swapped the names AND
 *   the codes of 3541 and 3542 between 2022 and 2023, so last year's treatment
 *   on this year's account would file EU sales as export. Such a row is left
 *   as it is while the file agrees, and re-opened for review only when it does
 *   not, so a multi-year migration does not re-confirm dozens of unchanged
 *   rows every year.
 *
 * Every row it does not touch is returned BY REFERENCE, which is what lets a
 * caller tell what this file changed from what an earlier one did.
 */
export function applySourceVatCodes(
  mappings: AccountMapping[],
  codesByAccount: ReadonlyMap<string, string>,
  translate: (code: string, accountNumber: string) => AccountVatTreatment | null,
): AccountMapping[] {
  // The code each row this file speaks for, translated: also what a leg of a
  // pair beside another row is judged by, before the rule below.
  const codedByAccount = new Map(mappings.map((mapping) => {
    if (!mapping.targetAccount || mapping.sourceAccount !== mapping.targetAccount) return [mapping.sourceAccount, null]
    const accountClass = Number(mapping.sourceAccount.charAt(0))
    if (accountClass < 3 || accountClass > 6) return [mapping.sourceAccount, null]
    if (mapping.vatTreatmentReviewed && mapping.requiresVatTreatmentReview) return [mapping.sourceAccount, null]
    const code = codesByAccount.get(mapping.sourceAccount)?.trim()
    return [mapping.sourceAccount, code ? { code, treatment: translate(code, mapping.sourceAccount) } : null]
  }))
  const findingOf = findingsIn(
    mappings,
    (mapping) => codedByAccount.get(mapping.sourceAccount)?.treatment || mapping.defaultVatTreatment,
  )

  return mappings.map((mapping) => {
    const coded = codedByAccount.get(mapping.sourceAccount)
    if (!coded) return mapping
    const { code, treatment } = coded
    const withFacts = { ...mapping, providerVatCode: code, providerVatTreatment: treatment }
    if (!treatment) return withFacts
    const finding = findingOf(mapping)
    // A settled row: the file records that it spoke and re-opens the row only
    // when it disagrees, so a re-read chart does not ask again.
    if (mapping.vatTreatmentReviewed && !sourceCodeReopens(mapping, mapping.defaultVatTreatment, treatment, finding)) {
      return withFacts
    }
    // A reverse-charge code on a cost account does not say where the source
    // reported the basis; the vouchers do, and a pair beside the account that
    // reports ruta 20-24 means the code would count it twice (crm#1096). The
    // code then says nothing usable: the row is left without a momskod to
    // confirm (a settled row kept its answer above).
    if (ruledOutByRcBasisPair(mapping, treatment, finding)) {
      return withoutRcMomskod(withFacts, mapping.defaultVatRate ?? null)
    }

    return suggestingSourceCode(withFacts, treatment)
  })
}

/** The momssats `treatment` brings to the row's account, or null for one without a sats of its own. */
function momskodVatRate(row: AccountMapping, treatment: AccountVatTreatment | null | undefined): number | null {
  return treatment ? providerSuggestedRate(treatment, Number(row.sourceAccount.charAt(0)), row.sourceName) : null
}

/**
 * The momssats the kontoplan has on the row's account, and whether the company
 * chose it: it is neither the one the account was created with (seededVatRate)
 * nor the own one of the momskod it has there. Undefined where the kontoplan
 * lacks the account.
 */
function vatRateInChart(row: AccountMapping, account: BASAccount | undefined): AccountMapping['vatRateInChart'] {
  if (!account) return undefined
  const rate = account.default_vat_rate ?? null
  if (rate === null) return null
  const own = momskodVatRate(row, account.default_vat_treatment)
  return { rate, chosen: rate !== seededVatRate(row.targetAccount) && rate !== own }
}

/**
 * The momssats of a row without a momskod: the kontoplan's, or for an account
 * the kontoplan lacks the one the database creates it with. The import creates
 * the account and then writes what the row says, so "none" would erase it.
 */
function vatRateWithoutMomskod(row: AccountMapping): AccountMapping['vatRateInChart'] {
  if (row.vatRateInChart !== undefined) return row.vatRateInChart
  const rate = createdVatRate(row.targetAccount)
  return rate === null ? null : { rate, chosen: false }
}

/** 0 % on a reverse-charge purchase says that the supplier charges no moms, not at which sats the buyer reports it. */
function isSuppliersZero(row: AccountMapping, treatment: AccountVatTreatment, rate: number): boolean {
  return rate === 0 && isReverseChargePurchase(treatment, Number(row.sourceAccount.charAt(0)))
}

/**
 * The momssats beside a momskod the import suggests for an account that has
 * none: the one the company chose stands (but isSuppliersZero), any other
 * gives way to `brought`, the momskod's.
 */
function rateBeside(row: AccountMapping, treatment: AccountVatTreatment, brought: number | null) {
  const inChart = row.vatRateInChart
  return inChart?.chosen && !isSuppliersZero(row, treatment, inChart.rate)
    ? { defaultVatRate: inChart.rate, vatRateChosen: true }
    : { defaultVatRate: brought, vatRateChosen: false }
}

/**
 * Whether the row's momskod says another momssats than the one the company
 * chose on an account that has no momskod: 25 % where it keeps 12 %. VMB, OSS
 * and a momskod whose box does not fix the sats say none.
 */
function contradictsCompanyVatRate(row: AccountMapping): boolean {
  const { defaultVatTreatment: treatment, vatRateInChart: inChart } = row
  if (!treatment || !inChart?.chosen) return false
  if (isSuppliersZero(row, treatment, inChart.rate)) return true
  const own = momskodVatRate(row, treatment)
  return own !== null
    && own !== inChart.rate
    && !vatRateComesFromLabel(treatment, Number(row.sourceAccount.charAt(0)))
}

/**
 * The row's momssats, and whether somebody chose it, when the user picks
 * another momskod for it, or none ("Använd BAS-standard"). One that somebody
 * chose stands, except where the pick replaces a suggested momskod: that one
 * leaves together with its sats. Any other gives way to the momskod's own, or
 * the kontoplan's where it has none, whatever was picked before. Without a
 * momskod the kontoplan's comes back.
 */
function vatRateAfterPick(row: AccountMapping, treatment: AccountVatTreatment | null) {
  const shown = { rate: row.defaultVatRate ?? null, chosen: Boolean(row.vatRateChosen) }
  const stands = shown.chosen && !row.vatTreatmentSuggested
  if (!treatment) return stands ? shown : vatRateWithoutMomskod(row) ?? shown
  const own = momskodVatRate(row, treatment)
  // "None" stands only beside a momskod without a sats of its own.
  const givesWay = shown.rate === null ? own !== null : isSuppliersZero(row, treatment, shown.rate)
  return stands && !givesWay ? shown : { rate: own ?? row.vatRateInChart?.rate ?? null, chosen: false }
}

/** What the mapping step shows beside a momskod the user picks. */
export function vatRateForPickedMomskod(row: AccountMapping, treatment: AccountVatTreatment | null): number | null {
  return vatRateAfterPick(row, treatment).rate
}

/**
 * Whether somebody chose the momssats of a row the user has answered: the user
 * did where it is another than the one that came with their momskod. `shown`
 * is the row as the step showed it.
 */
function vatRateChosenAfter(shown: AccountMapping, treatment: AccountVatTreatment | null, rate: number | null): boolean {
  const came = treatment === (shown.defaultVatTreatment ?? null)
    ? { rate: shown.defaultVatRate ?? null, chosen: Boolean(shown.vatRateChosen) }
    : vatRateAfterPick(shown, treatment)
  return came.chosen || rate !== came.rate
}

/**
 * Whether the company's chart holds an answer of its own about the account's
 * momskod: the account carries one, or it was changed after it was created,
 * where a momskod cleared in the kontoplan and an earlier import both leave
 * their mark. A chart account that was never changed since it was created (a
 * company's seeded accounts, one the import has just created) holds none, and
 * neither does an account the chart does not have. Without both timestamps the
 * account counts as decided, so a caller that does not read them still asks.
 */
export function vatDecidedInChart(
  account: Pick<BASAccount, 'default_vat_treatment' | 'created_at' | 'updated_at'> | undefined,
): boolean {
  if (!account) return false
  if (account.default_vat_treatment) return true
  if (!account.created_at || !account.updated_at) return true
  return account.updated_at !== account.created_at
}

/**
 * Add reviewable VAT suggestions to identity mappings. SIE itself has no VAT
 * treatment record, so a suggestion comes from the source system's momskod
 * when the provider reported one (applySourceVatCodes), else from the
 * account label; either way it is not reviewed until the user confirms the
 * row or continues from the mapping step. A treatment the company already
 * set on the account in its chart outranks the label and needs no review; a
 * source momskod that names a different one puts the row back in review with
 * that code, by the same rule applySourceVatCodes uses (sourceCodeReopens),
 * so the order the two run in does not change the answer.
 *
 * On an account the file ends up booking beside a separate basis pair that
 * reports ruta 20-24 (ruledOutByRcBasisPair), a reverse-charge momskod is not
 * suggested from the source code or the label. One the chart already has
 * stays, with the mapping step's warning: Accounted's own bookings on such an
 * account report their basis through that momskod alone, and the file may be
 * an older year.
 *
 * `context` is the whole mapping set when `mappings` is part of it: the legs
 * of a pair beside a row are judged by their own rows.
 */
export function enrichAccountMappingsWithVat(
  mappings: AccountMapping[],
  existingAccounts: BASAccount[],
  context: readonly AccountMapping[] = mappings,
): AccountMapping[] {
  const existingByNumber = new Map(
    existingAccounts.map((account) => [account.account_number, account]),
  )
  // A leg is judged by the user's answer where its row has one, else by the
  // momskod the row is about to get here, before the rule.
  const findingOf = findingsIn(
    context,
    (mapping) => mapping.vatTreatmentReviewed && mapping.requiresVatTreatmentReview
      ? mapping.defaultVatTreatment
      : existingByNumber.get(mapping.targetAccount)?.default_vat_treatment
        || mapping.providerVatTreatment
        || suggestVatTreatment(mapping.sourceAccount, mapping.sourceName)?.treatment,
    (account) => existingByNumber.get(account)?.default_vat_treatment,
  )

  return mappings.map((mapping) => {
    if (!mapping.targetAccount || mapping.sourceAccount !== mapping.targetAccount) {
      return {
        ...mapping,
        defaultVatTreatment: null,
        defaultVatRate: null,
        vatTreatmentSuggested: false,
        vatTreatmentReviewed: true,
        requiresVatTreatmentReview: false,
      }
    }
    const accountClass = Number(mapping.sourceAccount.charAt(0))
    if (accountClass < 3 || accountClass > 6) return mapping

    const existing = existingByNumber.get(mapping.targetAccount)
    // What the chart says about the account travels with the row, so the step
    // knows where a momskod would replace an answer of the company's own.
    const inChart = vatRateInChart(mapping, existing)
    const rate = inChart?.rate ?? null
    const row: AccountMapping = {
      ...mapping,
      defaultVatRate: rate,
      vatRateInChart: inChart,
      vatRateChosen: inChart?.chosen ?? false,
      vatDecidedInChart: vatDecidedInChart(existing),
    }
    const finding = findingOf(mapping)
    if (existing?.default_vat_treatment) {
      const settled: AccountMapping = {
        ...row,
        defaultVatTreatment: existing.default_vat_treatment,
        vatTreatmentReviewed: true,
        vatTreatmentSuggested: false,
        requiresVatTreatmentReview: false,
      }
      return sourceCodeReopens(row, existing.default_vat_treatment, row.providerVatTreatment, finding)
        ? suggestingSourceCode(settled, row.providerVatTreatment)
        : settled
    }

    if (ruledOutByRcBasisPair(row, row.providerVatTreatment, finding)) {
      return withoutRcMomskod(row, rate)
    }
    // A completed import remembers an explicit BAS-standard answer even
    // though the chart stores it as null. A current chart override still wins.
    if (row.vatTreatmentReviewed && row.requiresVatTreatmentReview
      && row.defaultVatTreatment === null && !row.providerVatTreatment) {
      // Its remembered rate too: an explicit 0 is an answer.
      return { ...row, defaultVatRate: mapping.defaultVatRate ?? rate }
    }

    // The sats the account was created with does not stand: 3001 has 25 %, and
    // an account that the source sells at 12 % on was booked at 25.
    if (row.providerVatTreatment) {
      return {
        ...row,
        defaultVatTreatment: row.providerVatTreatment,
        ...rateBeside(row, row.providerVatTreatment, momskodVatRate(row, row.providerVatTreatment) ?? rate),
        vatTreatmentSuggested: true,
        vatTreatmentReviewed: false,
        requiresVatTreatmentReview: true,
      }
    }

    const suggestion = suggestVatTreatment(row.sourceAccount, row.sourceName)
    if (ruledOutByRcBasisPair(row, suggestion?.treatment, finding)) {
      return withoutRcMomskod(row, rate)
    }
    return {
      ...row,
      defaultVatTreatment: suggestion?.treatment ?? null,
      ...(suggestion
        ? rateBeside(row, suggestion.treatment, suggestion.rate ?? rate)
        : { defaultVatRate: vatRateWithoutMomskod(row)?.rate ?? null }),
      vatTreatmentSuggested: Boolean(suggestion),
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: accountClass === 3 || accountClass === 4 || Boolean(suggestion) || mapping.momskodInDoubt === true,
    }
  })
}

/**
 * The user's own answer for one row.
 *
 * Sets requiresVatTreatmentReview as well as clearing the suggestion, so the
 * pair applySourceVatCodes reads as "a human answered this" is established
 * here rather than inherited from whatever the row happened to carry. It used
 * to be inherited, which held only while every row reaching a review had the
 * flag up already; a row the company chart settled does not, and its answer
 * was then overwritable by the next chart file. The counter and the filter
 * both ask for required AND NOT reviewed, so a row answered here still leaves
 * the review list.
 *
 * `vatRegistered` as in vatReviewToAsk: the answer changes the row the step
 * showed, which for a company outside the VAT register has no momskod where
 * the stored one has a suggestion.
 */
export function applyVatTreatmentReview(
  mappings: AccountMapping[],
  sourceAccount: string,
  treatment: AccountVatTreatment | null,
  rate: number | null,
  vatRegistered: VatRegistration,
): AccountMapping[] {
  return mappings.map((mapping) =>
    mapping.sourceAccount === sourceAccount
      ? {
          ...mapping,
          defaultVatTreatment: treatment,
          defaultVatRate: rate,
          vatRateChosen: vatRateChosenAfter(vatReviewForRegistration([mapping], vatRegistered)[0], treatment, rate),
          vatTreatmentSuggested: false,
          vatTreatmentReviewed: true,
          requiresVatTreatmentReview: true,
        }
      : mapping
  )
}

export function enrichChangedAccountMappingWithVat(
  mappings: AccountMapping[],
  sourceAccount: string,
  existingAccounts: BASAccount[],
): AccountMapping[] {
  return mappings.map((mapping) =>
    mapping.sourceAccount === sourceAccount
      ? enrichAccountMappingsWithVat([mapping], existingAccounts, mappings)[0]
      : mapping
  )
}

/**
 * Whether the row is a sales account the file books with utgående moms while
 * it stands without a momskod the momsdeklaration could read it by. Imported
 * like that, its sales reach no ruta although their moms reaches rutor 10-12,
 * so ruta 05 comes out too low. The declaration's own rule
 * (revenueAccountNeedsVatCode), read on the account the import creates. The
 * file says that the account sells with moms, not which momskod it has: that
 * answer, a deliberate "ingen momskod" included, is the user's.
 */
export function needsMomskodChoice(mapping: AccountMapping): boolean {
  return mapping.soldWithOutputVat === true
    && mapping.targetAccount === mapping.sourceAccount
    && revenueAccountNeedsVatCode({
      account_number: mapping.targetAccount,
      account_name: mapping.sourceName,
      default_vat_rate: mapping.defaultVatRate ?? null,
      default_vat_treatment: mapping.defaultVatTreatment ?? null,
    })
}

/**
 * Whether "Bekräfta alla" settles the row: it awaits review and is not a
 * sales account whose momskod only the user can name (needsMomskodChoice).
 */
export function confirmedByReviewAll(mapping: AccountMapping): boolean {
  return Boolean(mapping.requiresVatTreatmentReview) && !mapping.vatTreatmentReviewed && !needsMomskodChoice(mapping)
}

/**
 * Accept the suggested VAT treatment for every mapping still awaiting review,
 * in one action. The per-row "Bekräfta" semantics batched: each row keeps its
 * current suggested default (or null when there is none) and is marked
 * reviewed. Added because a Fortnox chart routinely puts 70+ class 3/4
 * accounts behind the review gate, and clicking them one by one across
 * paginated pages was an observed migration dead end (2026-08-18).
 *
 * A sales account the file books with moms and nothing suggests a momskod for
 * stays in review: nobody has looked at it, and confirmed here it was stored
 * as "ingen momskod" and left its sales out of ruta 05.
 *
 * Only a row the company was asked about (vatReviewForRegistration) is
 * confirmed. The others are returned as they are, so a registration that
 * changes afterwards still asks about them.
 */
export function applyVatTreatmentReviewAll(
  mappings: AccountMapping[],
  vatRegistered?: VatRegistration,
): AccountMapping[] {
  const asked = vatReviewForRegistration(mappings, vatRegistered)
  return mappings.map((mapping, index) =>
    confirmedByReviewAll(asked[index])
      ? {
          ...mapping,
          vatTreatmentSuggested: false,
          vatTreatmentReviewed: true,
        }
      : mapping
  )
}

/**
 * The mappings as a company outside the VAT register has to review them.
 *
 * A momskod says which ruta of the momsdeklaration an account reaches, and
 * every booking resolves a rate-bearing momskod to exempt for a company that
 * is not registered (vatTreatmentForRegistration). A row whose suggestion is
 * such a momskod, or none at all, therefore has no question to answer: it
 * leaves the review with no momskod and unreviewed, so buildSIEVatDefaults
 * writes nothing for it onto the kontoplan.
 *
 * Still asked: a momskod the registration does not settle. That is reverse
 * charge, which a buyer outside the register can owe too (ML 16 kap. 9 §),
 * momsfri, which fits the company and would be read by its BAS number into
 * ruta 05 if it was lost and the company registers later, and the others that
 * pass through the same rule. So is an account the file itself books with
 * utgående moms (soldWithOutputVat), where the file contradicts the setting,
 * and one whose names in the file do not give the same momskod
 * (momskodInDoubt), where the name not used may be the one that says reverse
 * charge. A row the user answered keeps its answer.
 *
 * Apply it where the rows are read, not where they are stored: a setting that
 * loads or changes after the file then still counts.
 */
export function vatReviewForRegistration(
  mappings: AccountMapping[],
  vatRegistered: VatRegistration,
): AccountMapping[] {
  if (!isNotVatRegistered(vatRegistered)) return mappings
  return mappings.map((mapping) => {
    if (!mapping.requiresVatTreatmentReview || mapping.vatTreatmentReviewed) return mapping
    if (mapping.soldWithOutputVat || mapping.momskodInDoubt) return mapping
    if (mapping.defaultVatTreatment && !isRateBearing(mapping.defaultVatTreatment)) return mapping
    return {
      ...mapping,
      defaultVatTreatment: null,
      defaultVatRate: null,
      vatRateChosen: false,
      vatTreatmentSuggested: false,
      requiresVatTreatmentReview: false,
    }
  })
}

/**
 * Whether the mapping step takes the row's momskod as it stands, without a
 * question.
 *
 * The step asks because a momskod decides which ruta of the momsdeklaration an
 * account reaches. A row whose answer nothing puts in doubt is not a question:
 * the momskod the source system states for the account (translated ruta to
 * ruta), the one the account's name states, or none where nothing names one
 * and the file sells nothing on the account with utgående moms. It is taken
 * only where the company's chart holds no answer of its own that it would
 * replace (vatDecidedInChart). That is why the source system's code was made a
 * suggestion to confirm: taken unseen on a later re-sync, it would overwrite a
 * momskod the user had cleared in the kontoplan. An account nobody changed
 * since it was created holds no such answer, so a company's first move takes
 * its momskoder in one go and a re-sync still asks.
 *
 * Still asked: a sales account the file books with utgående moms that nothing
 * names a momskod for (needsMomskodChoice), a source code that could not be
 * read on an account no BAS number routes, a reverse-charge momskod a basis
 * pair beside the account rules out (rcMomskodSetAside), a momskod that says
 * another sats than the one the company chose (contradictsCompanyVatRate), an
 * account whose names in the file do not give the same momskod
 * (momskodInDoubt), also with a source code, which leaves the sats of a
 * reverse-charge purchase to the name, and for a company outside the VAT
 * register an account the file books with utgående moms.
 */
function takenWithoutAsking(
  mapping: AccountMapping,
  finding: RcBasisPairFinding | undefined,
  vatRegistered: VatRegistration,
): boolean {
  if (!confirmedByReviewAll(mapping) || mapping.vatDecidedInChart !== false) return false
  if (isNotVatRegistered(vatRegistered) && mapping.soldWithOutputVat) return false
  if (rcMomskodSetAside(mapping, finding) || contradictsCompanyVatRate(mapping)) return false
  if (mapping.momskodInDoubt) return false
  return !(mapping.providerVatCode && !mapping.providerVatTreatment && !ACCOUNT_TO_BOX[mapping.targetAccount])
}

/**
 * The mappings as the mapping step asks them, and as both import wizards
 * submit them: vatReviewForRegistration, then every row the step takes without
 * asking (takenWithoutAsking) settled, so it reaches the kontoplan with its
 * momskod and the step opens on the rows that are real questions, or not at
 * all. A settled row reads like one the chart settled: reviewed, not required.
 * The rows as stored stay suggestions, so a source chart read later, and the
 * user's own answer, still reach them.
 *
 * Apply it where the rows are read, like vatReviewForRegistration.
 */
export function vatReviewToAsk(
  mappings: AccountMapping[],
  vatRegistered: VatRegistration,
): AccountMapping[] {
  const asked = vatReviewForRegistration(mappings, vatRegistered)
  const findings = rcBasisPairFindings(asked)
  return asked.map((mapping) =>
    takenWithoutAsking(mapping, findings.get(mapping.sourceAccount), vatRegistered)
      ? { ...mapping, vatTreatmentReviewed: true, requiresVatTreatmentReview: false }
      : mapping
  )
}
