/**
 * A booking-time warning for typed lines booked on a linked underlag whose
 * seller is abroad: the cost carries no reverse charge, or the reverse charge
 * is declared in a box the seller's region cannot have. Only the door knows
 * the underlag (gnubok_create_voucher with an inbox item, at staging and at
 * approval, and the Inkorg's "Bokför direkt"), so the door asks it and hands
 * the answer to the confirm-before-posting guard as one of its own warnings
 * (runVoucherWarningsGuard options.extra), confirmed like every other.
 *
 * Where the seller is comes from the underlag's reading only, by the rule the
 * categorisation and the Inkorg's one click read it with (./seller-country.ts
 * sellerCountry: VAT number, IBAN, organisationsnummer, address); an unknown
 * seller, or one read as Swedish, is never warned about, and nothing is
 * guessed from a description or a currency. The boxes follow the
 * momsdeklaration (swedish-vat skill 7, Section C, and 2.2-2.5; ML 2023:200
 * 6 kap. 33 §, 16 kap. 9 §), the same split as the categorisation's
 * reverseChargeBoxFor (./reverse-charge-box.ts):
 *
 *   - a seller in another EU country: a service in ruta 21, goods in ruta 20
 *     (unionsinternt förvärv), both with the fiktiv moms in ruta 30-32 and
 *     the same amount of ingående moms in ruta 48;
 *   - a seller outside the EU: a service in ruta 22 with ruta 30-32 and 48;
 *     goods are an import, declared on the tullvärde in ruta 50 and 60-62.
 *
 *   - no_reverse_charge: a cost line (class 4-6) and no line in the boxes of
 *     a reverse charge or an import, on an underlag that shows no VAT from
 *     the seller. An underlag with the seller's VAT on it is left alone, as
 *     the one click leaves it to the editor (sellerChargedVat): foreign VAT
 *     can be lawful (a hotel abroad) or charged in error.
 *   - wrong_box: a seller in another EU country with the purchase in ruta 22,
 *     or a seller outside the EU with it in ruta 20 or 21: those boxes hold
 *     purchases from another EU country only.
 *
 * A warning, never a refusal: a service taxed where it is performed (a hotel,
 * a journey or a restaurant abroad, skill 2.2's exceptions), goods from
 * outside the EU (an import), or a purchase the person knows better about all
 * book lawfully without a reverse charge. A verifikat without a foreign underlag costs
 * no query, and a failed read answers no warning: it never stops a booking.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { PlausibilityLine, VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { accountClass } from '@/lib/invariants/account-number'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { fetchDynamicVatAccounts, type DynamicVatAccounts } from '@/lib/reports/vat-revenue-accounts'
import { getCountryName } from './country-codes'
import { VAT_ACCOUNT_TABLE } from './moms-box-mapping'
import { registeredVatAccountsAmong } from './registered-vat-accounts'
import { sellerChargedVat } from './reverse-charge-box'
import { sellerCountry } from './seller-country'

/**
 * What the reading of an underlag says, as far as this warning asks (the
 * extraction's InvoiceExtractionResult fits): the seller, and the VAT the
 * seller charged.
 */
export interface VoucherUnderlagReading {
  supplier?: {
    vatNumber?: string | null
    iban?: string | null
    orgNumber?: string | null
    address?: string | null
  } | null
  totals?: { vatAmount?: unknown } | null
  vatBreakdown?: unknown
}

export interface ForeignSeller {
  /** ISO 3166-1 alpha-2. */
  country: string
  region: 'eu' | 'non_eu'
  /** The VAT the seller charged on the underlag, as its reading states it; 0 when none. */
  chargedVat: number
}

/**
 * The seller abroad that the linked underlag name, or null: no reading, a
 * seller whose country cannot be read, a Swedish seller on any of them, or
 * underlag that disagree on the region.
 */
export function foreignSellerOfUnderlag(readings: readonly unknown[]): ForeignSeller | null {
  let found: ForeignSeller | null = null
  for (const value of readings) {
    if (!value || typeof value !== 'object') continue
    const reading = value as VoucherUnderlagReading
    const seller = sellerCountry(reading.supplier)
    if (!seller.region || !seller.country) continue
    if (seller.region === 'se') return null
    if (found && found.region !== seller.region) return null
    found ??= { country: seller.country, region: seller.region, chargedVat: 0 }
    found.chargedVat = roundOre(found.chargedVat + sellerChargedVat(reading))
  }
  return found
}

/** A box of the momsdeklaration a region's purchase is never declared in. */
export type ImpossibleBox = '20' | '21' | '22'

export type ForeignSellerVatFinding =
  | { kind: 'no_reverse_charge'; seller: ForeignSeller; costAccounts: string[] }
  | { kind: 'wrong_box'; seller: ForeignSeller; box: ImpossibleBox; accounts: string[] }

/** The boxes a reverse charge or an import declares: the basis (20-24, 50) and the fiktiv moms (30-32, 60-62). */
const FOREIGN_PURCHASE_BOXES = new Set(['20', '21', '22', '23', '24', '30', '31', '32', '50', '60', '61', '62'])

/**
 * The boxes a region's purchase is never declared in (skill 7, Section C):
 * ruta 22 holds services from outside the EU, rutor 20 and 21 goods and
 * services from another EU country.
 */
const IMPOSSIBLE_BOXES: Record<ForeignSeller['region'], readonly ImpossibleBox[]> = {
  eu: ['22'],
  non_eu: ['20', '21'],
}

/** A cost account, BAS classes 4-6 (goods, premises and other external costs). */
function isCostAccount(account: string): boolean {
  const cls = accountClass(account)
  return cls !== null && cls >= 4 && cls <= 6
}

function debitNet(line: PlausibilityLine): number {
  return (Number(line.debit_amount) || 0) - (Number(line.credit_amount) || 0)
}

/**
 * What the lines get wrong for a purchase from this seller, or null. boxOf:
 * the momsdeklaration box an account reports, by the declaration's own
 * account resolution (null when it reports none).
 */
export function foreignSellerVatFinding(
  lines: readonly PlausibilityLine[],
  seller: ForeignSeller,
  boxOf: (account: string) => string | null,
): ForeignSellerVatFinding | null {
  const impossible: readonly string[] = IMPOSSIBLE_BOXES[seller.region]
  const inImpossibleBox = new Set<string>()
  let reportedBox: ImpossibleBox | null = null
  const costAccounts = new Set<string>()
  let declaresForeignPurchase = false
  for (const line of lines) {
    const box = boxOf(line.account_number)
    if (box && FOREIGN_PURCHASE_BOXES.has(box)) declaresForeignPurchase = true
    if (box && impossible.includes(box) && debitNet(line) > 0) {
      inImpossibleBox.add(line.account_number)
      if (!reportedBox || box < reportedBox) reportedBox = box as ImpossibleBox
    }
    if (!box && isCostAccount(line.account_number) && debitNet(line) > 0) costAccounts.add(line.account_number)
  }
  if (reportedBox) {
    return { kind: 'wrong_box', seller, box: reportedBox, accounts: [...inImpossibleBox].sort() }
  }
  if (!declaresForeignPurchase && costAccounts.size > 0 && seller.chargedVat === 0) {
    return { kind: 'no_reverse_charge', seller, costAccounts: [...costAccounts].sort() }
  }
  return null
}

function accountsText(accounts: readonly string[], sv: boolean): string {
  const several = accounts.length > 1
  return `${sv ? (several ? 'kontona' : 'konto') : several ? 'accounts' : 'account'} ${accounts.join(', ')}`
}

/** What each box holds, in the words of the momsdeklaration (skill 7, Section C). */
const BOX_HOLDS: Record<ImpossibleBox, { sv: string; en: string }> = {
  '20': { sv: 'varor från ett annat EU-land', en: 'goods from another EU country' },
  '21': { sv: 'tjänster från ett annat EU-land', en: 'services from another EU country' },
  '22': { sv: 'tjänster från länder utanför EU', en: 'services from outside the EU' },
}

/** Where a region's purchase is declared, by service and by goods (skill 2.2, 2.3, 2.5). */
const REGION_BOXES: Record<ForeignSeller['region'], { sv: string; en: string }> = {
  eu: {
    sv: 'En tjänst från ett annat EU-land redovisas med omvänd moms i ruta 21 och varor från ett annat EU-land i ruta 20, båda med den beräknade momsen i ruta 30-32 och lika stor ingående moms i ruta 48.',
    en: 'A service from another EU country is declared with reverse charge in ruta 21 and goods from another EU country in ruta 20, both with the calculated VAT in ruta 30-32 and the same amount of input VAT in ruta 48.',
  },
  non_eu: {
    sv: 'En tjänst från ett land utanför EU redovisas med omvänd moms i ruta 22, med den beräknade momsen i ruta 30-32 och lika stor ingående moms i ruta 48. Varor från ett land utanför EU är import: momsen redovisas på tullvärdet i ruta 50 och 60-62.',
    en: 'A service from outside the EU is declared with reverse charge in ruta 22, with the calculated VAT in ruta 30-32 and the same amount of input VAT in ruta 48. Goods from outside the EU are an import: the VAT is declared on the customs value in ruta 50 and 60-62.',
  },
}

/** What may lawfully book without a reverse charge, by region: the exceptions the person confirms. */
const NO_REVERSE_CHARGE_EXAMPLES: Record<ForeignSeller['region'], { sv: string; en: string }> = {
  eu: {
    sv: 'till exempel hotell, resor eller restaurang som beskattas i landet där de utförs',
    en: 'for example a hotel, travel or a restaurant taxed where it takes place',
  },
  non_eu: {
    sv: 'till exempel varor som är import, eller hotell, resor eller restaurang som beskattas i landet där de utförs',
    en: 'for example goods that are an import, or a hotel, travel or a restaurant taxed where it takes place',
  },
}

/** The warning for what foreignSellerVatFinding found. */
export function foreignSellerVatWarning(finding: ForeignSellerVatFinding): VoucherWarning {
  const { seller } = finding
  const countrySv = getCountryName(seller.country, 'sv') || seller.country
  const countryEn = getCountryName(seller.country, 'en') || seller.country
  const regionSv = seller.region === 'eu' ? 'ett EU-land' : 'utanför EU'
  const regionEn = seller.region === 'eu' ? 'an EU country' : 'outside the EU'
  const boxes = REGION_BOXES[seller.region]
  const details = { reason: finding.kind, seller_country: seller.country, seller_region: seller.region }
  if (finding.kind === 'wrong_box') {
    const holds = BOX_HOLDS[finding.box]
    return {
      code: 'FOREIGN_SELLER_REVERSE_CHARGE',
      message_sv:
        `Underlaget är från en säljare i ${countrySv}, ${regionSv}, men verifikationen redovisar köpet i ruta ${finding.box} ` +
        `(${accountsText(finding.accounts, true)}), som gäller ${holds.sv}. ${boxes.sv} ` +
        'Byt momskod på kostnadsraden, eller bekräfta om rutan stämmer.',
      message_en:
        `The underlag is from a seller in ${countryEn}, ${regionEn}, but the voucher declares the purchase in ruta ${finding.box} ` +
        `(${accountsText(finding.accounts, false)}), which is for ${holds.en}. ${boxes.en} ` +
        'Change the momskod on the cost line, or confirm if the box is right.',
      details: { ...details, reported_box: finding.box, accounts: finding.accounts },
    }
  }
  const examples = NO_REVERSE_CHARGE_EXAMPLES[seller.region]
  return {
    code: 'FOREIGN_SELLER_REVERSE_CHARGE',
    message_sv:
      `Underlaget är från en säljare i ${countrySv}, ${regionSv}, men verifikationen har ingen omvänd moms på ${accountsText(finding.costAccounts, true)}. ` +
      `${boxes.sv} Sätt momskod på kostnadsraden, eller bekräfta om köpet inte ska ha omvänd moms, ${examples.sv}.`,
    message_en:
      `The underlag is from a seller in ${countryEn}, ${regionEn}, but the voucher has no reverse charge on ${accountsText(finding.costAccounts, false)}. ` +
      `${boxes.en} Set a momskod on the cost line, or confirm if the purchase takes no reverse charge, ${examples.en}.`,
    // expected_box for a service, expected_box_goods for goods (ruta 50: an import's basis).
    details: {
      ...details,
      expected_box: seller.region === 'eu' ? '21' : '22',
      expected_box_goods: seller.region === 'eu' ? '20' : '50',
      cost_accounts: finding.costAccounts,
    },
  }
}

/** The box an account reports in the momsdeklaration: the company's own momskod or momsruta first, then the BAS table. */
function declarationBox(account: string, dynamic: DynamicVatAccounts): string | null {
  const mapping = dynamic.mappingByAccount.get(account)
  if (mapping) return mapping.box.replace(/^ruta/, '')
  if (dynamic.explicitAccounts.has(account)) return null
  return VAT_ACCOUNT_TABLE[account]?.box ?? null
}

/**
 * The warning for lines booked on these underlag readings (an inbox item's
 * extracted_data), as a list for the guard's options.extra: empty when there
 * is none, and when the company's accounts cannot be read (logged).
 */
export async function foreignSellerVoucherWarnings(
  supabase: SupabaseClient,
  companyId: string,
  lines: readonly PlausibilityLine[],
  underlag: readonly unknown[],
  log: Pick<Logger, 'warn'>,
): Promise<VoucherWarning[]> {
  const seller = foreignSellerOfUnderlag(underlag)
  if (!seller) return []
  try {
    const dynamic = await fetchDynamicVatAccounts(supabase, companyId)
    const finding = foreignSellerVatFinding(lines, seller, (account) => declarationBox(account, dynamic))
    if (!finding) return []
    // Bought under a registration in another country: the VAT the company owes itself is on that country's accounts.
    const abroad = await registeredVatAccountsAmong(supabase, companyId, lines.map((line) => line.account_number))
    return finding.kind === 'no_reverse_charge' && abroad.size > 0 ? [] : [foreignSellerVatWarning(finding)]
  } catch (err) {
    log.warn('foreign seller VAT warning skipped: the accounts could not be read (continuing)', err as Error)
    return []
  }
}
