import type { CreateJournalEntryLineInput, VatJournalLine, VatTreatment } from '@/types'
import {
  defaultRateForVatTreatment,
  isAccountVatTreatment,
  resolveVatTreatmentRuta,
} from '@/lib/vat/account-vat-treatment'
import { rcBasisAccountRate } from '@/lib/reports/vat-filing-gate'
import { multiplyOre, roundOre } from '@/lib/money'
import { bookingVatRole, importBasisAccounts, reverseChargeBasisAccounts, vatBasisAccount } from '@/lib/vat/moms-box-mapping'
import { grossVat, netVat } from '@/lib/bookkeeping/gross-split'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { getOutputVatAccount } from '@/lib/bookkeeping/invoice-accounts'
import { isRateBearing } from '@/lib/bookkeeping/vat-registration'

/**
 * Generate VAT journal entry lines based on VAT treatment
 *
 * Swedish VAT scenarios:
 * - Domestic 25%: Credit 2611 (utgående moms)
 * - Domestic 12%: Credit 2621
 * - Domestic 6%: Credit 2631
 * - Input VAT deduction: Debit 2641 (ingående moms)
 * - EU reverse charge (fiktiv moms): Debit 2645, Credit 2614 (offsetting)
 * - Export (non-EU): No VAT lines
 */

/**
 * Get VAT rate from treatment
 */
export function getVatRate(treatment: VatTreatment): number {
  switch (treatment) {
    case 'standard_25':
      return 0.25
    case 'reduced_12':
      return 0.12
    case 'reduced_6':
      return 0.06
    case 'reverse_charge':
    case 'reverse_charge_domestic':
    case 'export':
    case 'exempt':
    case 'outside_scope':
    // No Swedish VAT: the other country's rate is on each line.
    case 'foreign_registration':
      return 0
    default:
      return 0.25
  }
}

/**
 * Expense/basis accounts that already populate momsdeklaration ruta 20-24
 * directly when debited (the basbelopp for a reverse-charge purchase). If an RC
 * item is booked straight to one of these, the engine must NOT add the parallel
 * basbeloppsrader: that would double-count ruta 20-24.
 *
 *   ruta 20  EU goods             4515/4516/4517
 *   ruta 21  EU services          4535/4536/4537
 *   ruta 22  non-EU services      4531/4532/4533
 *   ruta 23  domestic goods RC    4415/4416/4417
 *   ruta 24  domestic services RC 4425/4426/4427
 *
 * Derived from VAT_ACCOUNT_TABLE (lib/vat/moms-box-mapping.ts).
 */
export const RC_BASIS_ACCOUNTS: ReadonlySet<string> = new Set(reverseChargeBasisAccounts())

export function isReverseChargeBasisAccount(account: string): boolean {
  return RC_BASIS_ACCOUNTS.has(account)
}

/**
 * The offsetting credit of the basis pair: 45xx is debited for the statistic
 * (ruta 20-22) and 4598 credited with the same amount, so the income
 * statement nets to zero. Named here because a basis leg is never the
 * business line of a booking.
 */
export const RC_BASIS_OFFSET_ACCOUNT = '4598'

/** True for either leg of the reverse-charge basis pair (the 45xx statistic or its 4598 offset). */
export function isReverseChargeBasisLeg(account: string): boolean {
  return isReverseChargeBasisAccount(account) || account === RC_BASIS_OFFSET_ACCOUNT
}

/** The import basis accounts (4545-4547, ruta 50), derived from VAT_ACCOUNT_TABLE. */
const IMPORT_BASIS_ACCOUNTS: ReadonlySet<string> = new Set(importBasisAccounts())

/** True for an import basis account (4545-4547): import VAT in ruta 50, not a reverse-charge basis. */
export function isImportBasisAccount(account: string): boolean {
  return IMPORT_BASIS_ACCOUNTS.has(account)
}

/**
 * Fiktiv-moms VAT accounts: self-assessed output VAT for reverse charge
 * (2614/2624/2634) and import (2615/2625/2635), plus the offsetting calculated
 * input legs (2645 EU/non-EU, 2647 domestic RC). The foreign supplier charged
 * no VAT, so the transaction total IS the tax base (beskattningsunderlag), and
 * the amount booked on these accounts is the self-assessed VAT: total * rate
 * added on top, never rate/(1+rate) extracted out of the total. Mirrors the
 * private set in counterparty-templates.ts used to keep these legs out of
 * learned patterns.
 */
export const REVERSE_CHARGE_VAT_ACCOUNTS: ReadonlySet<string> = new Set([
  '2614', '2624', '2634', '2615', '2625', '2635', '2645', '2647',
])

export function isReverseChargeVatAccount(account: string): boolean {
  return REVERSE_CHARGE_VAT_ACCOUNTS.has(account)
}

/**
 * Every moms account a generated verifikat can carry: the output legs
 * (2611-2613 domestic, plus the fiktiv-moms and import legs above), the
 * deductible input leg 2641, and the clearing account 2650. Used to tell a
 * proposal's moms lines apart from the business line it books against.
 */
export const GENERATED_VAT_ACCOUNTS: ReadonlySet<string> = new Set([
  '2610', '2611', '2612', '2613', '2616', '2617', '2618',
  '2620', '2621', '2622', '2623', '2630', '2631', '2632', '2633',
  '2641', '2642', '2650',
  ...REVERSE_CHARGE_VAT_ACCOUNTS,
])

/** True for a moms leg of a generated verifikat (ingående, utgående, fiktiv or clearing). */
export function isGeneratedVatAccount(account: string): boolean {
  return GENERATED_VAT_ACCOUNTS.has(account)
}

/**
 * The self-assessed VAT rate to apply to a reverse-charge line.
 *
 * Under omvänd skattskyldighet the supplier charges no VAT, so the line's own
 * `vat_rate` is 0 (the v1 supplier-invoice API mandates this). The buyer must
 * still self-assess output + input VAT at the Swedish statutory rate that would
 * apply to the service domestically: 25% under huvudregeln for EU services
 * (ML 6 kap 34 §), 12%/6% for reduced-rated services. Resolution order:
 *
 *   1. explicit per-item `reverse_charge_rate` (the UI's self-assessment picker)
 *   2. a positive `vat_rate` on the line (legacy/API callers that encoded the
 *      self-assessment rate directly on vat_rate)
 *   3. 25% huvudregel default: never silently drop the fiktiv-moms lines.
 *
 * Keeping this in one place means the booking engine and the review-dialog
 * preview can never drift. The original bug was two independent copies of a
 * `rate > 0` assumption, each skipping the VAT entirely on a 0%-rate RC line.
 */
export function resolveReverseChargeRate(
  item: { vat_rate?: number | null; reverse_charge_rate?: number | null },
): number {
  const explicit = item.reverse_charge_rate
  if (explicit != null && explicit > 0) return explicit
  if (item.vat_rate != null && item.vat_rate > 0) return item.vat_rate
  return 0.25
}

/**
 * The supplier classification the reverse-charge producers already carry
 * (booking templates, suppliers, kontantmetod groups).
 */
export type ReverseChargeSupplierType = 'eu_business' | 'non_eu_business' | 'swedish_business'

/**
 * What kind of omvänd-skattskyldighet purchase this is. It decides the basis
 * account, and with it the momsdeklaration ruta, plus whether the fiktiv
 * ingående moms goes to 2645 or 2647 (BAS 2026, swedish-vat reference):
 *
 *   eu_goods          4515/4516/4517  ruta 20  2645  (unionsinternt förvärv)
 *   eu_services       4535/4536/4537  ruta 21  2645  (huvudregeln, ML 6 kap. 33 §)
 *   non_eu_services   4531/4532/4533  ruta 22  2645
 *   domestic_services 4425/4426/4427  ruta 24  2647  (ML 16 kap: byggtjänster m.m.)
 *
 * The output leg is 2614/2624/2634 (ruta 30/31/32) for every kind.
 */
export type ReverseChargeKind = 'eu_goods' | 'eu_services' | 'non_eu_services' | 'domestic_services'

export const REVERSE_CHARGE_KINDS: readonly ReverseChargeKind[] = [
  'eu_goods', 'eu_services', 'non_eu_services', 'domestic_services',
]

/**
 * The kind a producer books when nothing tells it which one applies: EU
 * services, the most common reverse-charge purchase. The same default the
 * mapping rules, booking templates without a supplier type and the
 * rc-basis-gaps repair (4535) already use.
 */
export const DEFAULT_REVERSE_CHARGE_KIND: ReverseChargeKind = 'eu_services'

/**
 * vat_treatment spellings that name the basis box of a reverse-charge
 * purchase, in the vocabulary chart_of_accounts.default_vat_treatment already
 * uses. A booking surface that accepts one books vat_treatment
 * 'reverse_charge' with this kind; plain 'reverse_charge' keeps working and
 * takes DEFAULT_REVERSE_CHARGE_KIND.
 */
export const REVERSE_CHARGE_TREATMENT_KINDS = {
  reverse_charge_eu_goods: 'eu_goods',
  reverse_charge_eu_services: 'eu_services',
  reverse_charge_non_eu_services: 'non_eu_services',
} as const satisfies Record<string, ReverseChargeKind>

export function isReverseChargeKind(value: unknown): value is ReverseChargeKind {
  return typeof value === 'string' && (REVERSE_CHARGE_KINDS as readonly string[]).includes(value)
}

export function reverseChargeKindForSupplierType(supplierType: ReverseChargeSupplierType): ReverseChargeKind {
  if (supplierType === 'non_eu_business') return 'non_eu_services'
  if (supplierType === 'swedish_business') return 'domestic_services'
  return 'eu_services'
}

/**
 * The kind a supplier invoice's reverse charge books. An EU supplier's
 * invoice says goods (ruta 20) in reverse_charge_kind (crm#1323); NULL, and
 * every other supplier type, books what the type books. Every builder of a
 * supplier invoice's reverse-charge lines reads it here, so the registration,
 * the cash and cut-off entries and the credit note can never disagree.
 */
export function supplierInvoiceReverseChargeKind(
  supplierType: ReverseChargeSupplierType,
  invoiceKind: string | null | undefined,
): ReverseChargeKind {
  if (supplierType === 'eu_business' && invoiceKind === 'eu_goods') return 'eu_goods'
  return reverseChargeKindForSupplierType(supplierType)
}

/** The momsdeklaration box the basis pair of a kind lands in. */
export function reverseChargeKindRuta(kind: ReverseChargeKind): 'ruta20' | 'ruta21' | 'ruta22' | 'ruta24' {
  if (kind === 'eu_goods') return 'ruta20'
  if (kind === 'non_eu_services') return 'ruta22'
  if (kind === 'domestic_services') return 'ruta24'
  return 'ruta21'
}

/**
 * The kind and rate a basis account stands for: the inverse of the account
 * generateReverseChargePurchaseLines picks (4531 is non-EU services at 25 %).
 * Null for any other account, and for domestic goods (4415-4417), which have
 * no kind.
 */
export function reverseChargeKindForBasisAccount(account: string): { kind: ReverseChargeKind; rate: number } | null {
  for (const kind of REVERSE_CHARGE_KINDS) {
    for (const rate of [0.25, 0.12, 0.06]) {
      if (pickBasisAccount(rate, kind)?.account === account) return { kind, rate }
    }
  }
  return null
}

/** The momsdeklaration boxes of a reverse-charge purchase's basis (ruta 20-24). */
export const RC_BASIS_BOXES: ReadonlySet<string> = new Set(['ruta20', 'ruta21', 'ruta22', 'ruta23', 'ruta24'])

/**
 * An account's momskod and momssats in the company's kontoplan, as the
 * momsdeklaration reads them: chart_of_accounts.default_vat_treatment and
 * .default_vat_rate (fetchDynamicVatAccounts).
 */
export interface ChartVatCode {
  default_vat_treatment: string | null
  default_vat_rate: number | null
}

/**
 * The company's own momskoder and momssatser by account number, as the caller
 * loaded them (fetchChartVatTreatments on the server, the reference-data
 * accounts in the browser). An account the map does not hold has neither
 * configured.
 */
export type ChartVatTreatments = ReadonlyMap<string, ChartVatCode>

/** A ChartVatTreatments from chart rows (a query result, the reference-data accounts). */
export function chartVatTreatmentsOf(
  rows: ReadonlyArray<{
    account_number: string
    default_vat_treatment?: string | null
    default_vat_rate?: number | string | null
  }>,
): ChartVatTreatments {
  return new Map(rows.map((row) => {
    // PostgREST can serialise the numeric column as a string.
    const rate = row.default_vat_rate == null ? null : Number(row.default_vat_rate)
    return [row.account_number, {
      default_vat_treatment: row.default_vat_treatment ?? null,
      default_vat_rate: rate !== null && Number.isFinite(rate) ? rate : null,
    }]
  }))
}

/** The momssatser the declaration buckets a reverse-charge basis at (ruta 30, 31, 32). */
const RC_BASIS_RATES: readonly number[] = [0.25, 0.12, 0.06]

/**
 * The momssats at which a debit on `account` reports a reverse-charge
 * purchase's basis in ruta 20-24 by itself, or null when it reports none, so a
 * producer books the 44xx/45xx / 4598 pair beside it. A pair on top of an
 * account that reports would count the purchase twice (crm#1096).
 *
 * This is the declaration's own rule, the one the filing gate buckets the
 * basis by (fetchDynamicVatAccounts' rcBasisRateByAccount, the static rates of
 * rcBasisTotalsByRate):
 *  - a configured momskod decides: a class 4-6 account whose momskod is a
 *    reverse-charge purchase reports its own box (resolveVatTreatmentRuta) at
 *    its momssats, the configured one or else the momskod's default (25 %).
 *    Only 25, 12 and 6 % count: the gate buckets a basis at no other sats,
 *    so an account at 0 % gets the pair like any other account. Its box
 *    still counts in the declaration, so that configuration double-counts
 *    ruta 20-24 whatever is booked; it is a configuration error the gate
 *    flags (RC_OUTPUT_MISSING), and the fix is to set the account's momssats;
 *  - an unconfigured account reports only when it is one of the static BAS
 *    basis accounts, at that account's sats (4536 is 12 %).
 *
 * `code` is the account's entry in the company's ChartVatTreatments
 * (`chart.get(account)`, undefined when it has none). It is required on
 * purpose: there is no answer without reading the chart. A 44xx/45xx stand-in
 * used to answer for callers that had no row, and it gave every configured
 * cost account outside that range (4056, 5420, 6540) a second basis pair.
 */
export function costAccountRcBasisRate(account: string, code: ChartVatCode | undefined): number | null {
  const treatment = code?.default_vat_treatment ?? null
  if (isAccountVatTreatment(treatment)) {
    const accountClass = Number(account.charAt(0))
    const mapping = resolveVatTreatmentRuta(treatment, accountClass, account)
    if (!mapping || !RC_BASIS_BOXES.has(mapping.box)) return null
    const rate = code?.default_vat_rate ?? defaultRateForVatTreatment(treatment, accountClass)
    return rate !== null && RC_BASIS_RATES.includes(rate) ? rate : null
  }
  return rcBasisAccountRate(account)
}

/**
 * How a reverse-charge purchase booked on `account` is self-assessed, by
 * costAccountRcBasisRate. On an account that reports ruta 20-24 itself: at
 * that account's momssats and without a basis pair, since the account carries
 * the basis and the per-rate identity the filing gate checks needs the fiktiv
 * moms at the sats the basis is bucketed at (the manual verifikat's fixed
 * momskod, vatCodeRuleForAccount, does the same). On any other account: at
 * the purchase's own rate, with the pair.
 */
export function reverseChargeOnAccount(
  account: string,
  purchaseRate: number,
  chart: ChartVatTreatments,
): { rate: number; basisPair: boolean } {
  const own = costAccountRcBasisRate(account, chart.get(account))
  return own === null ? { rate: purchaseRate, basisPair: true } : { rate: own, basisPair: false }
}

const KIND_BY_ACCOUNT_TREATMENT: Partial<Record<string, ReverseChargeKind>> = {
  reverse_charge_eu_goods: 'eu_goods',
  reverse_charge_eu_services: 'eu_services',
  reverse_charge_non_eu_services: 'non_eu_services',
  reverse_charge_domestic: 'domestic_services',
}

/**
 * The kind and box of a reverse-charge purchase booked on `account` when the
 * account reports ruta 20-24 itself (costAccountRcBasisRate), or null when it
 * does not and the basis pair books the box (crm#1454). A configured momskod
 * decides, otherwise the BAS basis account's number (4531 is non-EU services,
 * ruta 22). Domestic goods (4415-4417, ruta 23) answer domestic_services, the
 * kind whose input leg (2647) they take.
 */
export function reverseChargeKindOnOwnAccount(
  account: string,
  code: ChartVatCode | undefined,
): { kind: ReverseChargeKind; ruta: string } | null {
  if (costAccountRcBasisRate(account, code) === null) return null
  const treatment = code?.default_vat_treatment ?? null
  if (isAccountVatTreatment(treatment)) {
    const kind = KIND_BY_ACCOUNT_TREATMENT[treatment]
    const box = resolveVatTreatmentRuta(treatment, Number(account.charAt(0)), account)?.box
    return kind && box ? { kind, ruta: box } : null
  }
  const basis = reverseChargeKindForBasisAccount(account)
  if (basis) return { kind: basis.kind, ruta: reverseChargeKindRuta(basis.kind) }
  return { kind: 'domestic_services', ruta: 'ruta23' }
}

/**
 * A reverse-charge purchase settled against the cost lines it is booked on
 * (crm#1096), as the purchases generateReverseChargePurchaseLines books. Each
 * cost line is assessed by reverseChargeOnAccount: a line on an account that
 * reports ruta 20-24 itself takes its share out of the basis pair and is
 * self-assessed at that account's momssats; the rest stays at the purchase's
 * rate with the pair. With no such line it is the purchase itself, pair whole.
 */
export function reverseChargePurchasesOn(
  purchase: { base: number; rate: number; kind: ReverseChargeKind },
  costLines: ReadonlyArray<{ account: string; amount: number }>,
  chart: ChartVatTreatments,
): ReverseChargePurchase[] {
  let reported = 0
  const reRated = new Map<number, number>()
  for (const line of costLines) {
    const { rate, basisPair } = reverseChargeOnAccount(line.account, purchase.rate, chart)
    if (basisPair) continue
    reported = roundOre(reported + line.amount)
    if (rate !== purchase.rate) reRated.set(rate, roundOre((reRated.get(rate) ?? 0) + line.amount))
  }
  const reRatedBase = roundOre([...reRated.values()].reduce((sum, base) => sum + base, 0))
  const ownRateBase = reRatedBase === 0 ? purchase.base : Math.max(0, roundOre(purchase.base - reRatedBase))
  const purchases: ReverseChargePurchase[] = []
  if (ownRateBase > 0) {
    purchases.push({ ...purchase, base: ownRateBase, basisBase: Math.max(0, roundOre(purchase.base - reported)) })
  }
  for (const [rate, base] of reRated) {
    if (base > 0) purchases.push({ base, rate, kind: purchase.kind, basisBase: 0 })
  }
  return purchases
}

/** One reverse-charge purchase (or one rate group of one). */
export interface ReverseChargePurchase {
  /** Beskattningsunderlag in SEK: the purchase amount, the seller charged no VAT. */
  base: number
  /** Self-assessed Swedish rate (resolveReverseChargeRate). Defaults to 25 %. */
  rate?: number
  kind: ReverseChargeKind
  /**
   * The part of `base` that still needs the basis pair. Defaults to all of
   * it. Pass 0, or the share booked elsewhere, when the cost line already sits
   * on an account that reports ruta 20-24 itself (reverseChargeOnAccount).
   */
  basisBase?: number
  /**
   * The part of the fiktiv moms the buyer may not deduct, in SEK: a limited
   * deduction under omvänd skattskyldighet (ML 2023:200 13 kap. 29 §, for
   * example blandad verksamhet). The output leg (26x4, ruta 30-32) stays the
   * whole fiktiv moms, which the buyer owes in full (16 kap.); the input leg
   * (2645|2647, ruta 48) takes the fiktiv moms less this part. The caller
   * books this part as cost on the purchase's cost account, so the set
   * returned is one debit short by exactly this amount. Defaults to 0; held
   * between 0 and the fiktiv moms.
   */
  nonDeductibleVat?: number
}

/**
 * The complete line set of a reverse-charge purchase: the fiktiv-moms pair
 * (2645|2647 D / 26x4 K, ruta 30-32 and 48) AND the basis pair (44xx|45xx D /
 * 4598 K, ruta 20-24). This is the only exported way to generate the fiktiv
 * pair, so no producer can post rutor 30-32 without the basis that
 * Skatteverket requires beside them (felkod FK004: "Eftersom det finns ett
 * belopp i någon momsuppgift som avser utgående moms på inköp (30-32) måste
 * det finnas ett belopp i någon av momsuppgifterna avseende momspliktiga
 * inköp vid omvänd betalningsskyldighet (20-24)"). Four producers used to pair
 * the two generators on their own; the category path forgot (#2919).
 *
 * The user's cost account (e.g. 6540) stays in the income statement: 45xx is
 * debited and 4598 credited with the same amount, so the pair nets to zero
 * there while the 45xx account feeds the declaration box.
 *
 * Domestic goods (ruta 23, 4415-4417) have no kind: no producer books them.
 *
 * A base below zero is a price reduction of such a purchase (a supplier's
 * credit note keyed in as an invoice whose rows net below zero): the same set
 * for the amount, every line on the other side. The buyer who reported the
 * fiktiv moms lowers it (ML 2023:200 7 kap. 43-44 §§) and takes back the
 * deduction to match (7 kap. 48 §), and the basis leaves ruta 20-24, as a
 * credit note of the purchase (Kreditera) books it. `basisBase` and
 * `nonDeductibleVat` carry the base's sign.
 */
export function generateReverseChargePurchaseLines(purchase: ReverseChargePurchase): CreateJournalEntryLineInput[] {
  if (purchase.base < 0) {
    return generateReverseChargePurchaseLines({
      ...purchase,
      base: -purchase.base,
      basisBase: purchase.basisBase === undefined ? undefined : -purchase.basisBase,
      nonDeductibleVat: purchase.nonDeductibleVat === undefined ? undefined : -purchase.nonDeductibleVat,
    }).map((line) => ({ ...line, debit_amount: line.credit_amount, credit_amount: line.debit_amount }))
  }
  if (!(purchase.base > 0)) return []
  const rate = purchase.rate ?? 0.25
  return [
    ...fiktivMomsLines(purchase.base, rate, purchase.kind === 'domestic_services', purchase.nonDeductibleVat ?? 0),
    ...basisPairLines(purchase.basisBase ?? purchase.base, rate, purchase.kind),
  ]
}

function basisPairLines(
  baseAmount: number,
  vatRate: number,
  kind: ReverseChargeKind,
): CreateJournalEntryLineInput[] {
  if (baseAmount <= 0) return []

  const basisAccount = pickBasisAccount(vatRate, kind)
  if (!basisAccount) return []

  const amount = roundOre(baseAmount)
  const rateLabel = `${Math.round(vatRate * 100)}%`

  return [
    {
      account_number: basisAccount.account,
      debit_amount: amount,
      credit_amount: 0,
      line_description: `${basisAccount.label} ${rateLabel} (basbelopp omvänd skattskyldighet)`,
    },
    {
      account_number: RC_BASIS_OFFSET_ACCOUNT,
      debit_amount: 0,
      credit_amount: amount,
      line_description: `Motkonto beräknad omvänd moms ${rateLabel}`,
    },
  ]
}

const BASIS_LABEL: Record<ReverseChargeKind, string> = {
  eu_goods: 'Inköp varor från annat EU-land',
  eu_services: 'Inköp tjänster annat EU-land',
  non_eu_services: 'Inköp tjänster land utanför EU',
  // domestic_services: domestic RC (byggtjänster m.m.)
  domestic_services: 'Inköp tjänster i Sverige omvänd skattskyldighet',
}

/** The basis account for a kind at a sats, from VAT_ACCOUNT_TABLE; null for any other sats. */
function pickBasisAccount(
  vatRate: number,
  kind: ReverseChargeKind,
): { account: string; label: string } | null {
  const account = vatBasisAccount(kind, vatRate)
  return account ? { account, label: BASIS_LABEL[kind] } : null
}

/**
 * The fiktiv-moms pair. Private on purpose: see
 * generateReverseChargePurchaseLines.
 * For EU/non-EU purchases: Debit 2645 + Credit 26x4 (offsetting entries)
 * For domestic reverse charge: Debit 2647 + Credit 26x4 (offsetting entries)
 * With a non-deductible part the input debit is the moms less that part, and
 * no input line at all when that part is the whole moms.
 */
function fiktivMomsLines(
  baseAmount: number,
  vatRate: number,
  isDomestic: boolean,
  nonDeductibleVat: number,
): CreateJournalEntryLineInput[] {
  const vatAmount = netVat(baseAmount, vatRate)
  // A base of a few öre has no moms (0,01 kr at 25 %): no pair, since a line
  // with nothing on either side is no line, and the basis pair still books.
  if (vatAmount === 0) return []
  const deductibleVat = roundOre(vatAmount - Math.min(Math.max(roundOre(nonDeductibleVat), 0), vatAmount))

  // Determine output account based on rate
  let outputAccount: string
  switch (vatRate) {
    case 0.25:
      outputAccount = '2614' // Utgående moms omvänd skattskyldighet 25%
      break
    case 0.12:
      outputAccount = '2624' // Utgående moms omvänd skattskyldighet 12%
      break
    case 0.06:
      outputAccount = '2634' // Utgående moms omvänd skattskyldighet 6%
      break
    default:
      outputAccount = '2614'
  }

  // Input VAT account: 2647 for domestic RC (ML 16 kap), 2645 for EU/non-EU
  const inputAccount = isDomestic ? '2647' : '2645'
  const context = isDomestic ? 'omvänd skattskyldighet i Sverige' : 'omvänd skattskyldighet'

  return [
    ...(deductibleVat > 0 || deductibleVat === vatAmount
      ? [{
          account_number: inputAccount,
          debit_amount: deductibleVat,
          credit_amount: 0,
          line_description: `Fiktiv ingående moms ${vatRate * 100}% (${context})`,
        }]
      : []),
    {
      account_number: outputAccount,
      debit_amount: 0,
      credit_amount: vatAmount,
      line_description: `Fiktiv utgående moms ${vatRate * 100}% (${context})`,
    },
  ]
}

/** What a bank row's business line is: a purchase or a sale. */
export type BankRowNature = 'expense' | 'income'

/**
 * The treatment of an utgående moms account (2611 is 25 %, 2621 12 %, 2631
 * 6 %, and their siblings), read off bookingVatRole, the declaration's own
 * classification. Null for any other account, reverse-charge legs included.
 */
export function outputVatTreatmentOfAccount(account: string): 'standard_25' | 'reduced_12' | 'reduced_6' | null {
  const role = bookingVatRole(account)
  return role === 'standard_25' || role === 'reduced_12' || role === 'reduced_6' ? role : null
}

// The same rule for a fiktiv-moms output account (2614 is 25 %, 2624 12 %),
// defined beside the ruta table it is read off, and the offset of a basis
// pair, beside the basis accounts.
export { fiktivOutputVatRate, isBasisOffsetAccount } from '@/lib/vat/moms-box-mapping'

/**
 * Which kind of booking a moms account belongs to: utgående moms is a sale's,
 * ingående moms (264x) and the reverse-charge legs a purchase's. Null for no
 * account or any other account.
 */
export function vatAccountNature(account: string | null | undefined): BankRowNature | null {
  if (!account) return null
  if (outputVatTreatmentOfAccount(account)) return 'income'
  const role = bookingVatRole(account)
  return role === 'input' || role === 'reverse_charge' ? 'expense' : null
}

/**
 * The moms lines of a bank row booked by a category or a catalog template, so
 * the same row books the same moms whichever of the two decided it:
 *
 *                     purchase        refund of it      sale     refund of it
 *   25, 12, 6 %       D 2641          K 2641            K 26x1   D 26x1
 *   reverse charge    the whole set   the set reversed  none     none
 *   any other, none   none            none              none     none
 *
 * Rate-based moms sits inside the gross. A reversal takes it back on the
 * account it was booked on (swedish-daily-bookkeeping, payment-providers.md
 * §10: a refund of a sale reverses the original entry, debit 30xx and 26xx;
 * swedish-invoice-compliance, invoice-rules.md §5). Reverse charge is the
 * buyer's self-assessment, so the whole set (generateReverseChargePurchaseLines)
 * is added on top and a sale carries no Swedish moms in either direction.
 *
 * `nature` is what the booking is, which the row's sign alone does not say;
 * `reversal` is money running against it. `treatment` is the one the booking
 * resolved (vatTreatmentForRegistration has already run). `vatAmount` is the
 * underlag's moms in SEK, in place of the rate's. `reverseChargeKind` picks
 * the basis box of a reverse-charge purchase. `inputVatShare` is the share of
 * a purchase's rate-based moms that is ingående moms (a template's
 * input_vat_share); the rest stays in the cost, which takes the gross less
 * the moms line.
 */
export function bankRowVatLines({ treatment, absSek, nature, reversal, vatAmount, reverseChargeKind, inputVatShare }: {
  treatment: string | null | undefined
  /** The row's gross in SEK: journal lines are always SEK. */
  absSek: number
  nature: BankRowNature
  reversal: boolean
  vatAmount?: number
  reverseChargeKind?: ReverseChargeKind | null
  inputVatShare?: number
}): VatJournalLine[] {
  if (treatment === 'reverse_charge') {
    if (nature === 'income') return []
    return generateReverseChargePurchaseLines({
      base: absSek,
      kind: reverseChargeKind ?? DEFAULT_REVERSE_CHARGE_KIND,
    }).map((line) => ({
      account_number: line.account_number,
      debit_amount: reversal ? line.credit_amount : line.debit_amount,
      credit_amount: reversal ? line.debit_amount : line.credit_amount,
      description: line.line_description || '',
    }))
  }
  if (!isRateBearing(treatment)) return []

  const rate = getVatRate(treatment)
  const purchase = nature === 'expense'
  const share = purchase ? inputVatShare : undefined
  const amount = inputVatAtShare(vatAmount ?? grossVat(absSek, rate), share)
  if (!(amount > 0)) return []

  const onDebit = purchase !== reversal
  const label = purchase
    ? (reversal ? 'Återföring ingående moms' : 'Ingående moms')
    : (reversal ? 'Återföring utgående moms' : 'Utgående moms')
  return [{
    account_number: purchase ? resolveAccountRole(PINNED_JURISDICTION, 'input_vat') : getOutputVatAccount(treatment),
    debit_amount: onDebit ? amount : 0,
    credit_amount: onDebit ? 0 : amount,
    description: (vatAmount === undefined ? `${label} ${rate * 100}%` : `${label} (enligt underlag)`) + inputVatShareText(share),
  }]
}

/**
 * A purchase's moms at the share of it that is ingående moms (a template's
 * input_vat_share: half on a personbil's leasing or hire), in whole öre. The
 * moms itself when no share below 1 is given.
 */
export function inputVatAtShare(vat: number, share: number | undefined): number {
  return share === undefined || share >= 1 ? vat : multiplyOre(vat, share)
}

/** What a moms line booked at part of its moms says after its own text. */
export function inputVatShareText(share: number | undefined): string {
  return share === undefined || share >= 1 ? '' : `, ${share * 100} % avdragsgill`
}

/**
 * Generate input VAT deduction line for domestic purchases
 * Debit 2641 Ingående moms
 */
export function generateInputVatLine(
  totalAmount: number,
  vatRate: number = 0.25
): CreateJournalEntryLineInput | null {
  if (vatRate === 0) return null

  // Extract VAT from total amount (VAT-inclusive)
  const vatAmount = grossVat(totalAmount, vatRate)

  return {
    account_number: '2641', // Debiterad ingående moms
    debit_amount: vatAmount,
    credit_amount: 0,
    line_description: `Ingående moms ${vatRate * 100}%`,
  }
}
