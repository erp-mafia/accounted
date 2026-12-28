import type { ArticleType, CustomerType, VatTreatment } from '@/types'
import type { InvoiceVatOverride, InvoiceVatTreatmentOverride } from '@/lib/invoices/invoice-vat-override'
import {
  resolveRegistrationVatRules,
  type InvoiceVatRegistration,
  type RegistrationSale,
} from '@/lib/invoices/registration-vat-rules'
import {
  countryPermitsReverseCharge,
  isEuGoodsDestination,
  isAssignedCountryCode,
  isEuTradeVatPrefix,
  normalizeCountryCode,
  vatNumberCountryPrefix,
} from '@/lib/vat/country-codes'
import { isValidSwedishVatNumber, normalizeVatNumber } from '@/lib/vat/vat-number'
import { lineMayBeSuppliedAbroad, servicesSuppliedAbroadApply } from '@/lib/vat/services-supplied-abroad'
import { isZeroRatedInvoiceTreatment } from '@/lib/bookkeeping/invoice-line-vat-treatment'
import { isBasInterestIncomeAccount } from '@/lib/bookkeeping/result-account-ranges'

export interface VatRateOption {
  rate: number
  label: string
  treatment: VatTreatment
}

/**
 * Reverse charge (0%, ruta 39) needs all three: EU-business type, a VIES-
 * validated VAT number, and a country other than Sweden (a buyer
 * established here owes Swedish VAT whatever foreign number it holds).
 * `country` undefined means the caller did not have it, which keeps the
 * pre-2026-09 behaviour (type + validation only).
 */
export function isReverseChargeCustomer(
  customerType: CustomerType,
  vatNumberValidated: boolean = false,
  country?: string | null,
): boolean {
  return (
    customerType === 'eu_business' &&
    vatNumberValidated &&
    countryPermitsReverseCharge(country)
  )
}

/**
 * Get the DEFAULT VAT rates offered for invoice line items, per customer type.
 *
 * Swedish/EU-unvalidated customers can choose between 25%, 12%, 6%, and 0% (exempt).
 * Reverse charge and export customers default to a single 0% option, because
 * huvudregeln (ML 6 kap. 34 §, Article 44 VAT Directive) taxes a B2B service
 * where the buyer is established.
 *
 * This is the DEFAULT, not the full set of lawful rates: see
 * getPermittedVatRates() for the taxed-where-performed exceptions that carry
 * Swedish VAT even to a foreign business customer. Validation must gate on
 * getPermittedVatRates(); only the picker default should come from here.
 *
 * This helper does NOT gate on the seller's VAT registration status: it only
 * knows the customer side. The seller-side gate lives one level up: the invoice
 * form hides the Moms column entirely when company_settings.vat_registered is
 * false, and both the create route and the MCP commit force every line to 0%
 * (momsfri) server-side, so a non-momsregistrerad company never books output VAT.
 *
 * `country` is the customer's ISO 3166-1 alpha-2 country. Reverse charge is
 * refused when it is SE (see countryPermitsReverseCharge). An eu_business
 * row with a validated German VAT number but country SE used to get 0% here
 * and only be caught by the periodisk sammanställning after the invoice was
 * sent (#2025).
 */
export function getAvailableVatRates(
  customerType: CustomerType,
  vatNumberValidated: boolean = false,
  country?: string | null,
  /** customers.services_supplied_abroad: see servicesSuppliedAbroadApply. */
  servicesSuppliedAbroad?: boolean | null,
): VatRateOption[] {
  // EU business with validated VAT → reverse charge, locked to 0%
  if (isReverseChargeCustomer(customerType, vatNumberValidated, country)) {
    return [{ rate: 0, label: '0% (omvänd skattskyldighet)', treatment: 'reverse_charge' }]
  }

  // Non-EU → export, locked to 0%
  if (customerType === 'non_eu_business') {
    return [{ rate: 0, label: '0% (export)', treatment: 'export' }]
  }

  // A private customer outside the EU buying 6 kap. 59 § services: supplied
  // abroad (6 kap. 58 §), 0% by default like a business outside the EU.
  if (servicesSuppliedAbroadApply(customerType, country, servicesSuppliedAbroad)) {
    return [{ rate: 0, label: '0% (tjänst utomlands)', treatment: 'export' }]
  }

  // Swedish customers (or EU without validated VAT) can choose any rate
  return [
    { rate: 25, label: '25%', treatment: 'standard_25' },
    { rate: 12, label: '12%', treatment: 'reduced_12' },
    { rate: 6, label: '6%', treatment: 'reduced_6' },
    { rate: 0, label: '0% (momsfritt)', treatment: 'exempt' },
  ]
}

/**
 * The set of VAT rates an article's stored rate may be ADOPTED from when the
 * article prefills an invoice line (web line picker parity: the picker only
 * adopts a rate the customer could have picked themselves). Empty when the
 * customer is locked to a single rate (foreign business 0% reverse charge /
 * export): an article's stored rate is its DOMESTIC rate, and adopting it
 * there would silently put Swedish VAT on a reverse-charge or export invoice
 * even though the wider permitted set would accept it. This governs PREFILL
 * only; every validation gate keeps using getPermittedVatRates(). A recurring
 * schedule line's stored rate is such a prefill too (executeRecurringSchedule,
 * crm#1285).
 */
export function getArticleVatRateAdoptionSet(
  customerType: CustomerType,
  vatNumberValidated: boolean = false,
  country?: string | null,
  servicesSuppliedAbroad?: boolean | null,
): ReadonlySet<number> {
  const offered = getAvailableVatRates(customerType, vatNumberValidated, country, servicesSuppliedAbroad)
  return new Set(offered.length > 1 ? offered.map((r) => r.rate) : [])
}

/** What one line falls back to when it states no rate of its own. */
export interface LineVatDefaults {
  /** The rate of a line that states none (getVatRules().rate). */
  defaultRate: number
  /** The rates an article's stored rate may be taken from (getArticleVatRateAdoptionSet). */
  adoptableRates: ReadonlySet<number>
}

/** The line facts that decide whether it can be a service supplied abroad (lineMayBeSuppliedAbroad). */
export interface LineSupplyFacts {
  /** The type of the line's article, vara or tjanst; null or absent for a line without one. */
  article_type?: ArticleType | string | null
  /** ROT, RUT or grön teknik on the line. */
  deduction_type?: string | null
}

/**
 * The rate defaults of one line to this customer. Services supplied abroad
 * (ML 6 kap. 58-59 §§) cover the services 59 § lists: a line of a goods
 * article or a ROT/RUT line (lineMayBeSuppliedAbroad) gets the customer's
 * domestic defaults, a service line the customer's own. Every other customer
 * gets the same defaults on every line.
 */
export function lineVatDefaults(
  customer: Pick<VatTreatmentCustomer, 'customer_type' | 'vat_number_validated' | 'country' | 'services_supplied_abroad'>,
  line: LineSupplyFacts,
): LineVatDefaults {
  const validated = customer.vat_number_validated ?? false
  const abroad = customer.services_supplied_abroad === true && lineMayBeSuppliedAbroad(line)
  return {
    defaultRate: getVatRules(customer.customer_type, validated, customer.country, abroad).rate,
    adoptableRates: getArticleVatRateAdoptionSet(customer.customer_type, validated, customer.country, abroad),
  }
}

/**
 * True when the customer's services are supplied abroad but this line cannot
 * be (a goods article's line, a ROT/RUT line): the door that defaults the
 * line's rate states lineVatDefaults().defaultRate on it, since the
 * invoice-level default (0 %) is the services' one.
 */
export function lineLeavesServicesAbroad(
  customer: Pick<VatTreatmentCustomer, 'customer_type' | 'country' | 'services_supplied_abroad'>,
  line: LineSupplyFacts,
): boolean {
  return (
    servicesSuppliedAbroadApply(customer.customer_type, customer.country, customer.services_supplied_abroad) &&
    !lineMayBeSuppliedAbroad(line)
  )
}

/**
 * Get the VAT rates that may LEGALLY appear on an invoice line for this
 * customer type. This is the set validation must gate on.
 *
 * Distinct from getAvailableVatRates(), which is only the DEFAULT offered in
 * the picker. Under huvudregeln (ML 6 kap. 34 §, Article 44 VAT Directive)
 * "B2B services taxed where buyer established", so 0% (reverse charge for a
 * VAT-validated EU business, export outside the EU) is the right DEFAULT for a
 * foreign business customer. It is not the only lawful rate.
 *
 * ML 6 kap. (plats för transaktioner) carries exceptions that are taxed where
 * the supply is performed, and therefore carry Swedish VAT even when the buyer
 * is a foreign business. Per the swedish-vat reference, the exceptions "(taxed
 * where performed)" are:
 *
 *   - Fastighetstjänster (property location)                        25%
 *   - Persontransporter (where transport occurs)                     6%
 *   - Korttidsuthyrning transport vehicles (pickup location)        25%
 *   - Restaurang/catering (where performed)                         12%
 *   - Admission to cultural/sports events (event location)           6%
 *
 * A Stockholm hotel night or a conference ticket sold to a German or a US
 * company is such a supply. Refusing every non-zero rate for these customers
 * makes those invoices impossible to issue at all. Because the exceptions span
 * 25%, 12% and 6%, no single non-zero rate can be whitelisted instead.
 *
 * Nothing on an invoice line distinguishes "consulting for a German company"
 * (0%, reverse charge) from "hotel night in Stockholm sold to a German company"
 * (12% Swedish VAT), so this set only widens what is ACCEPTED. The default stays
 * 0% via getAvailableVatRates() and getVatRules().rate, which is also the
 * fallback when a line omits vat_rate. A Swedish rate therefore lands on such an
 * invoice only when it was set explicitly on that line.
 */
export function getPermittedVatRates(
  customerType: CustomerType,
  vatNumberValidated: boolean = false,
  country?: string | null,
  servicesSuppliedAbroad?: boolean | null,
): VatRateOption[] {
  const offered = getAvailableVatRates(customerType, vatNumberValidated, country, servicesSuppliedAbroad)

  // A private customer whose services are supplied abroad keeps the Swedish
  // rates too: a service 6 kap. 59 § does not list, or one used in Sweden
  // (58 § andra stycket), carries Swedish VAT under the main rule (6 kap.
  // 35 §), so the line states it.
  const defaultsToZero =
    customerType === 'non_eu_business' ||
    isReverseChargeCustomer(customerType, vatNumberValidated, country) ||
    servicesSuppliedAbroadApply(customerType, country, servicesSuppliedAbroad)
  if (!defaultsToZero) {
    return offered
  }

  // The 0% reverse-charge / export option stays FIRST so any consumer that
  // treats element 0 as the default keeps defaulting to 0%.
  return [
    ...offered,
    { rate: 25, label: '25%', treatment: 'standard_25' },
    { rate: 12, label: '12%', treatment: 'reduced_12' },
    { rate: 6, label: '6%', treatment: 'reduced_6' },
  ]
}

export interface VatRule {
  treatment: VatTreatment
  rate: number
  /** null: no ruta at all (outside_scope and foreign_registration: not a supply made in Sweden). */
  momsRuta: string | null
  reverseChargeText?: string
}

/**
 * Statutory notices stamped on an invoice's reverse_charge_text at create
 * time. The stored value is a snapshot, so the PDF template matches against
 * these exact strings to render the notice in the recipient's language;
 * keep them byte-identical to what getVatRules() writes.
 */
export const EU_REVERSE_CHARGE_NOTICE =
  'Omvänd skattskyldighet / Reverse charge - VAT to be accounted for by the recipient as per Article 196, Council Directive 2006/112/EC'
/**
 * A service to a business outside the EU (treatment export, ruta 40): under
 * the main rule for services to a beskattningsbar person (ML 6 kap. 33 §) it is
 * supplied where the buyer is established, so it is supplied abroad and
 * carries no Swedish VAT. Not an exemption: 10 kap. does not apply.
 */
export const EXPORT_SERVICES_NOTICE_SV = 'Tjänst tillhandahållen utomlands, ej svensk moms, ML 6 kap. 33 §'
/**
 * A service ML 6 kap. 59 § lists, to a private customer outside the EU whose
 * card says so (customers.services_supplied_abroad, treatment export, ruta
 * 40): "De tjänster som anges i 59 § är tillhandahållna utomlands" when the
 * buyer is not a beskattningsbar person and lives outside the EU (6 kap.
 * 58 §). Not an exemption either: no ML 10 kap. reference. A private person
 * is owed no faktura under ML 17 kap. 10 §, so the notice is the seller's
 * statement of why the invoice carries no Swedish VAT.
 */
export const PRIVATE_SERVICES_ABROAD_NOTICE_SV = 'Tjänst tillhandahållen utomlands, ej svensk moms, ML 6 kap. 58-59 §§'
/**
 * Goods delivered to a place outside the EU (treatment export with a delivery
 * country, ruta 36): exempt under ML 10 kap. 64 §, the reference ML 17 kap.
 * 24 § p. 13 asks for on an exempt supply.
 */
export const EXPORT_GOODS_NOTICE_SV = 'Export, undantagen från skatteplikt, ML 10 kap. 64 §'
/**
 * The export notice invoices were stamped with before the two above. Stored
 * invoices keep it, so the PDF still renders it in the document language.
 */
export const LEGACY_EXPORT_NOTICE_SV = 'Omsättning utanför EU, ML 10 kap.'
/**
 * Unionsintern leverans av varor (ML 10 kap. 42 §): the exemption reference
 * ML 17 kap. 24 § requires, in the wording the swedish-invoice-compliance
 * skill gives ("Unionsintern leverans" or Article 138). Not the Article 196
 * notice above: that one is the services reverse charge. Bilingual in one
 * string like EU_REVERSE_CHARGE_NOTICE, so the PDF prints it as stored.
 */
export const EU_GOODS_SUPPLY_NOTICE =
  'Unionsintern leverans / Intra-Community supply - exempt under Article 138, Council Directive 2006/112/EC (ML 10 kap. 42 §)'
/**
 * Omvänd betalningsskyldighet for construction services: the notation
 * ML 17 kap. 24 § requires when the buyer accounts for the VAT, in the
 * wording Skatteverket accepts (dnr 8-724682), with the paragraph that puts
 * the liability on the buyer (ML 16 kap. 13 §). Stored in Swedish; the PDF
 * renders it in the document language (localizeVatNotice).
 */
export const DOMESTIC_REVERSE_CHARGE_NOTICE = 'Omvänd betalningsskyldighet, byggtjänster, ML 16 kap. 13 §'
/**
 * No Swedish VAT on an amount that is not a supply made in Sweden (treatment
 * outside_scope). Today that is dröjsmålsränta on a räntefaktura: interest
 * for a late payment is not consideration for a good or a service
 * (ML 8 kap. 2-3 §§; Skatteverket, Handledning för mervärdesskatt, avsnitt
 * 11: "Dröjsmålsränta ... ska inte inräknas i beskattningsunderlaget"), so it
 * is neither taxed nor exempt and the momsdeklaration has no ruta for it. Not
 * the exemption notice: nothing here is undantaget under ML 10 kap. Stored in
 * Swedish; the PDF renders it in the document language (localizeVatNotice).
 */
export const OUTSIDE_SCOPE_NOTICE_SV = 'Utanför svensk mervärdesskatt: ingen omsättning i Sverige'

/**
 * The small-business exemption (momsbefrielse, ML 18 kap.): a supply within
 * Sweden by a seller whose turnover stays within 18 kap. 4 § is exempt, and
 * its invoice states no VAT (18 kap. 41 §). The invoice refers to the
 * provision: ML 17 kap. 24 § p.13 for a full faktura, 28 § p.6 for a
 * förenklad one ("uppgift om att leveransen är undantagen från skatteplikt
 * enligt den bestämmelsen"). Stamped only on a sale to a buyer in Sweden
 * (smallBusinessExemptionApplies). Stored in Swedish; the PDF renders it in
 * the document language (localizeVatNotice).
 */
export const SMALL_BUSINESS_EXEMPTION_NOTICE_SV =
  'Undantagen från skatteplikt enligt 18 kap. 4 § mervärdesskattelagen (2023:200)'

/**
 * Services supplied abroad to a private customer outside the EU (ML 6 kap.
 * 58-59 §§): no Swedish VAT, booked as export on 3305, so the sale lands in
 * ruta 40, where Skatteverket asks for services "som ska beskattas
 * utomlands".
 */
const PRIVATE_SERVICES_ABROAD_RULE: VatRule = {
  treatment: 'export',
  rate: 0,
  momsRuta: '40',
  reverseChargeText: PRIVATE_SERVICES_ABROAD_NOTICE_SV,
}

/**
 * Determine VAT treatment based on customer type and VAT validation status.
 *
 * Rules:
 * - Swedish customers: 25% VAT, moms ruta 05
 * - EU business with validated VAT and a country other than SE: 0% reverse charge, moms ruta 39
 * - EU business without validated VAT, or with country SE: 25% VAT, moms ruta 05
 * - Non-EU business: 0% export, moms ruta 40
 * - Individual living outside the EU whose card states services supplied
 *   abroad (ML 6 kap. 58-59 §§): 0% export, moms ruta 40
 *
 * Independent of the seller's VAT registration status. A non-momsregistrerad
 * seller who charges VAT still owes it under ML 16 kap. 23 § (faktureringsmoms),
 * so the rule output must reflect the rate actually charged on the line.
 */
export function getVatRules(
  customerType: CustomerType,
  vatNumberValidated: boolean = false,
  country?: string | null,
  /** customers.services_supplied_abroad: see servicesSuppliedAbroadApply. */
  servicesSuppliedAbroad?: boolean | null,
): VatRule {
  switch (customerType) {
    case 'individual':
      // Services 6 kap. 59 § lists, to a private person outside the EU, are
      // supplied abroad (6 kap. 58 §); every other service to a private
      // person is supplied in Sweden (6 kap. 35 §).
      if (servicesSuppliedAbroadApply(customerType, country, servicesSuppliedAbroad)) {
        return PRIVATE_SERVICES_ABROAD_RULE
      }
      return {
        treatment: 'standard_25',
        rate: 25,
        momsRuta: '05',
      }
    case 'swedish_business':
      return {
        treatment: 'standard_25',
        rate: 25,
        momsRuta: '05',
      }

    case 'eu_business':
      if (isReverseChargeCustomer(customerType, vatNumberValidated, country)) {
        return {
          treatment: 'reverse_charge',
          rate: 0,
          momsRuta: '39',
          reverseChargeText: EU_REVERSE_CHARGE_NOTICE,
        }
      }
      // EU business without validated VAT number, or one whose country is
      // Sweden, must be charged Swedish VAT
      return {
        treatment: 'standard_25',
        rate: 25,
        momsRuta: '05',
      }

    case 'non_eu_business':
      return {
        treatment: 'export',
        rate: 0,
        momsRuta: '40',
        reverseChargeText: EXPORT_SERVICES_NOTICE_SV,
      }

    default:
      return {
        treatment: 'standard_25',
        rate: 25,
        momsRuta: '05',
      }
  }
}

/** The invoice header columns that follow from the customer and the line rates. */
export interface InvoiceVatHeader {
  vat_treatment: VatTreatment
  moms_ruta: string | null
  reverse_charge_text: string | null
}

/**
 * The one derivation of an invoice's VAT header (treatment, ruta, statutory
 * notice) from the customer as it is now and the rates on the priced lines.
 * The invoice builder writes it on every create and draft edit, and an open
 * draft is re-derived with it when its customer changes (a VIES check that
 * finally passes), so the two paths can never disagree.
 *
 * Reverse charge / export notation must describe what the invoice actually
 * does. With a taxed-where-performed line permitted, an invoice to a foreign
 * business can carry only Swedish VAT: that supply is neither reverse-charged
 * nor exported, so the header must not claim it is. "Omvänd
 * betalningsskyldighet" (ML 17 kap 24 § p.11) next to charged Swedish VAT is
 * a false statement: it tells the buyer to self-assess tax the seller already
 * collected, and the buyer then cannot deduct it either.
 *
 * A mixed invoice (0% consulting + 12% hotel) keeps the notation: its
 * zero-rated lines genuinely ARE reverse-charged, and the notation is required
 * whenever the buyer is liable for any part. The per-rate booking splits them
 * correctly on its own (generatePerRateLines only applies the invoice-level
 * treatment to rate-0 lines), so 3308 and 3002/2621 both land in the right
 * ruta. No priced lines at all (text-only document) charges nothing either
 * way: keep the customer's treatment rather than restamping it as domestic.
 *
 * A non-momsregistrerad seller books every sale as momsfri ('exempt'). One
 * under the small-business exemption (ML 18 kap.) books the same, and its
 * invoice refers to the exemption where smallBusinessExemptionApplies says so.
 */
export function deriveInvoiceVatHeader(
  /** getVatRules() for the customer as it is now. */
  vatRules: VatRule,
  lineVatRates: number[],
  options: {
    vatRegistered: boolean
    /** smallBusinessExemptionApplies for this invoice; read only when not registered. */
    smallBusinessExemption?: boolean
  },
): InvoiceVatHeader {
  if (!options.vatRegistered) {
    const notice = options.smallBusinessExemption ? SMALL_BUSINESS_EXEMPTION_NOTICE_SV : null
    return { vat_treatment: 'exempt', moms_ruta: null, reverse_charge_text: notice }
  }
  const isSpecialTreatment = isZeroRatedInvoiceTreatment(vatRules.treatment)
  const hasZeroRatedLine = lineVatRates.length === 0 || lineVatRates.includes(0)
  const headerRules =
    !isSpecialTreatment || hasZeroRatedLine ? vatRules : getVatRules('swedish_business')
  return {
    vat_treatment: headerRules.treatment,
    moms_ruta: headerRules.momsRuta,
    reverse_charge_text: headerRules.reverseChargeText || null,
  }
}

// ---------------------------------------------------------------------------
// Why the treatment is what it is
// ---------------------------------------------------------------------------

export type InvoiceVatWarningCode =
  /** eu_business without any VAT number: nothing to validate, Swedish VAT applies. */
  | 'EU_BUSINESS_VAT_NUMBER_MISSING'
  /** eu_business whose VAT number has not passed a VIES check: Swedish VAT applies. */
  | 'EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED'
  /** eu_business with a validated number but country SE: Swedish VAT applies (#2025). */
  | 'EU_BUSINESS_COUNTRY_IS_SE'
  /** A Swedish rate on a line to a reverse-charge customer (lawful only taxed-where-performed). */
  | 'SWEDISH_VAT_TO_REVERSE_CHARGE_CUSTOMER'
  /** A Swedish rate on a line to a non-EU business (lawful only taxed-where-performed). */
  | 'SWEDISH_VAT_TO_EXPORT_CUSTOMER'
  /** Local VAT under a registration in another country to a buyer that likely owes it itself (explainRegistrationVat). */
  | 'LOCAL_VAT_TO_BUYER_REGISTERED_THERE'
  /** Local VAT under such a registration to a private person in another EU country than it (explainRegistrationVat). */
  | 'LOCAL_VAT_TO_CONSUMER_IN_OTHER_COUNTRY'

/**
 * One structured, non-blocking warning about an invoice's VAT treatment.
 * Carries both languages so every surface (dashboard, MCP preview, v1 meta)
 * renders the same sentence without a lookup; `code` is stable forever once
 * shipped, agents dispatch on it.
 */
export interface InvoiceVatWarning {
  code: InvoiceVatWarningCode
  message_sv: string
  message_en: string
  /** What fixes it, for an agent. Same shape as StructuredErrorRemediation. */
  remediation?: {
    description: string
    tool?: string
    args?: Record<string, unknown>
  }
}

/** The customer fields the explanation reads. `id` only feeds remediation args. */
export interface VatTreatmentCustomer {
  id?: string | null
  customer_type: CustomerType
  vat_number?: string | null
  vat_number_validated?: boolean | null
  country?: string | null
  /** customers.services_supplied_abroad (ML 6 kap. 58-59 §§); absent reads as not chosen. */
  services_supplied_abroad?: boolean | null
}

const REVERSE_CHARGE_BLOCKED_CODES: ReadonlySet<InvoiceVatWarningCode> = new Set([
  'EU_BUSINESS_VAT_NUMBER_MISSING',
  'EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED',
  'EU_BUSINESS_COUNTRY_IS_SE',
])

const TAXED_WHERE_PERFORMED_SV =
  'tjänster som beskattas där de utförs (ML 6 kap.), till exempel hotell, restaurang, persontransport, fastighetstjänst eller entré till kultur- och sportevenemang'
const TAXED_WHERE_PERFORMED_EN =
  'supplies taxed where they are performed (ML 6 kap.), for example hotel, restaurant, passenger transport, property services or admission to cultural and sports events'

function formatRateList(rates: number[], conjunction: string): string {
  const unique = Array.from(new Set(rates)).sort((a, b) => a - b).map((r) => `${r} %`)
  if (unique.length <= 1) return unique[0] ?? ''
  return `${unique.slice(0, -1).join(', ')} ${conjunction} ${unique[unique.length - 1]}`
}

/**
 * Explain why an invoice to this customer gets the VAT treatment it gets,
 * when that treatment is not the one the customer type suggests.
 *
 * isReverseChargeCustomer() needs three things (eu_business, a VIES-validated
 * number, a country other than SE) and is silent about which one failed:
 * an EU customer whose number was never validated got 25 % with no
 * explanation, and the invoice went out wrong until someone noticed (#2749).
 * This is the single place that names the failed condition; every write
 * surface (dashboard draft, MCP staged preview, v1 meta) renders its output
 * instead of composing its own sentence.
 *
 * `lineVatRates` are the effective rates of the priced lines (text rows
 * excluded, absent rates already resolved to the customer default). A
 * Swedish rate to a reverse-charge or export customer is lawful only for the
 * ML 6 kap. supplies taxed where they are performed, so it earns a warning
 * too (#2558); 0 % on such a customer is the rule and stays silent.
 *
 * Returns an empty array when the treatment needs no commentary. Never
 * blocks: the permitted-rate gate (getPermittedVatRates) is the only refusal.
 * The seller-side VAT registration gate is the caller's: a non-momsregistrerad
 * company charges no VAT, so it does not ask.
 */
export function explainVatTreatment(
  customer: VatTreatmentCustomer,
  lineVatRates: number[],
): InvoiceVatWarning[] {
  const swedishRates = lineVatRates.filter((rate) => rate > 0)
  const customerArgs = customer.id ? { customer_id: customer.id } : {}

  if (customer.customer_type === 'eu_business') {
    const validated = customer.vat_number_validated ?? false
    const hasVatNumber = !!customer.vat_number?.trim()

    if (!countryPermitsReverseCharge(customer.country)) {
      return [
        {
          code: 'EU_BUSINESS_COUNTRY_IS_SE',
          message_sv:
            'Omvänd skattskyldighet tillämpas inte: kundens land är Sverige. En köpare etablerad i Sverige ska ha svensk moms oavsett utländskt momsnummer. Ändra land eller kundtyp på kundkortet om det är fel.',
          message_en:
            "Reverse charge is not applied: the customer's country is Sweden. A buyer established in Sweden owes Swedish VAT whatever foreign VAT number it holds. Change the country or the customer type on the customer card if that is wrong.",
          remediation: {
            description:
              'Set the customer country to where the buyer is established, or change customer_type to swedish_business.',
            tool: 'gnubok_update_customer',
            args: customerArgs,
          },
        },
      ]
    }

    // Everything below "reverse charge is not applied" must agree with
    // isReverseChargeCustomer(), which never reads vat_number: a validated
    // row IS reverse-charged even when the caller's projection left the
    // number out. So the missing-number case only exists under !validated,
    // where it picks the more useful of two sentences for the same outcome.
    if (!validated && !hasVatNumber) {
      return [
        {
          code: 'EU_BUSINESS_VAT_NUMBER_MISSING',
          message_sv:
            'Omvänd skattskyldighet tillämpas inte: kunden saknar momsnummer. Fakturan får svensk moms tills ett momsnummer har lagts till på kundkortet och validerats mot VIES (ML 6 kap. 34 §).',
          message_en:
            'Reverse charge is not applied: the customer has no VAT number. The invoice carries Swedish VAT until a VAT number is added on the customer card and validated against VIES (ML 6 kap. 34 §).',
          remediation: {
            description:
              'Add the customer EU VAT number (vat_number); it is validated against VIES when the customer is saved.',
            tool: 'gnubok_update_customer',
            args: customerArgs,
          },
        },
      ]
    }

    if (!validated) {
      return [
        {
          code: 'EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED',
          message_sv:
            'Omvänd skattskyldighet tillämpas inte: momsnumret är inte validerat. Fakturan får svensk moms tills momsnumret har kontrollerats mot VIES (ML 6 kap. 34 §).',
          message_en:
            'Reverse charge is not applied: the VAT number is not validated. The invoice carries Swedish VAT until the number has been checked against VIES (ML 6 kap. 34 §).',
          remediation: {
            description:
              'Validate the VAT number against VIES: "Kontrollera momsnumret" on the customer card or the draft, or save the customer with its vat_number again (re-validates on commit).',
            tool: 'gnubok_update_customer',
            args: { ...customerArgs, vat_number: customer.vat_number },
          },
        },
      ]
    }

    if (swedishRates.length > 0) {
      return [
        {
          code: 'SWEDISH_VAT_TO_REVERSE_CHARGE_CUSTOMER',
          message_sv: `Svensk moms (${formatRateList(swedishRates, 'och')}) till ett EU-företag med validerat momsnummer gäller bara ${TAXED_WHERE_PERFORMED_SV}. Annars ska raden ha 0 % (omvänd skattskyldighet).`,
          message_en: `Swedish VAT (${formatRateList(swedishRates, 'and')}) to an EU business with a validated VAT number applies only to ${TAXED_WHERE_PERFORMED_EN}. Otherwise the line should carry 0 % (reverse charge).`,
          remediation: {
            description: 'Set vat_rate 0 on every line that is not a taxed-where-performed supply.',
          },
        },
      ]
    }
    return []
  }

  if (customer.customer_type === 'non_eu_business' && swedishRates.length > 0) {
    return [
      {
        code: 'SWEDISH_VAT_TO_EXPORT_CUSTOMER',
        message_sv: `Svensk moms (${formatRateList(swedishRates, 'och')}) till ett företag utanför EU gäller bara ${TAXED_WHERE_PERFORMED_SV}. Annars ska raden ha 0 % (export).`,
        message_en: `Swedish VAT (${formatRateList(swedishRates, 'and')}) to a business outside the EU applies only to ${TAXED_WHERE_PERFORMED_EN}. Otherwise the line should carry 0 % (export).`,
        remediation: {
          description: 'Set vat_rate 0 on every line that is not a taxed-where-performed supply.',
        },
      },
    ]
  }

  return []
}

/**
 * True when the dashboard must ask for an explicit acknowledgement before the
 * invoice is created or sent: reverse charge is blocked for an eu_business
 * customer AND Swedish VAT is actually charged on a line. Nothing is charged
 * on an all-0 % invoice, so the warning alone is enough there.
 */
export function requiresSwedishVatAcknowledgement(
  warnings: InvoiceVatWarning[],
  lineVatRates: number[],
): boolean {
  return (
    warnings.some((warning) => REVERSE_CHARGE_BLOCKED_CODES.has(warning.code)) &&
    lineVatRates.some((rate) => rate > 0)
  )
}

// ---------------------------------------------------------------------------
// Per-invoice treatment (#2906)
// ---------------------------------------------------------------------------

// The vocabulary (standard / export / reverse_charge / reverse_charge_domestic) lives in
// ./invoice-vat-override so the request schemas share it without the rules.
export {
  type InvoiceVatOverride,
  type InvoiceVatTreatmentOverride,
} from '@/lib/invoices/invoice-vat-override'

/**
 * Why the lines of an outside_scope invoice cannot carry the treatment, or
 * null. It says no Swedish VAT and no ruta, which holds today only for
 * dröjsmålsränta: every priced line must book an interest-income account
 * (isBasInterestIncomeAccount, e.g. 8313). A line without one would fall to a
 * sales account that a ruta reads, and a sale of goods or services abroad is
 * a case of its own (its ruta is not settled). `rows` are 1-based; the 0 %
 * rate is the permitted-rate gate's.
 */
export function outsideScopeLineRefusal(
  items: ReadonlyArray<{ line_type?: string | null; revenue_account?: string | null }>,
): { rows: number[] } | null {
  const rows = items.flatMap((item, index) =>
    item.line_type === 'text' || (item.revenue_account && isBasInterestIncomeAccount(item.revenue_account)) ? [] : [index + 1],
  )
  return rows.length > 0 ? { rows } : null
}

export type InvoiceVatOverrideRefusalCode =
  /** export / reverse_charge without delivery_country, where the customer does not already get that treatment. */
  | 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_REQUIRED'
  /** The delivery country contradicts the treatment (export inside the EU, intra-EU supply outside it or to SE). */
  | 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_MISMATCH'
  /** Intra-EU supply of goods without the buyer's VIES-validated VAT number from another member state. */
  | 'INVOICE_VAT_TREATMENT_BUYER_VAT_NUMBER_REQUIRED'
  /** Domestic reverse charge (construction) to a buyer that is not a Swedish business with a Swedish VAT number. */
  | 'INVOICE_VAT_TREATMENT_DOMESTIC_BUYER_REQUIRED'
  /** The invoice names a VAT registration the caller did not find in the company. */
  | 'VAT_REGISTRATION_NOT_FOUND'
  /** A registration without the kind of sale, or one its country does not have. */
  | 'INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED'
  /** The delivery country is missing or contradicts the kind of sale, seen from the registration's country. */
  | 'INVOICE_VAT_REGISTRATION_DELIVERY_COUNTRY'
  /** No VAT under a registration without the buyer VAT number that supports it. */
  | 'INVOICE_VAT_REGISTRATION_BUYER_VAT_NUMBER'

export type ResolvedInvoiceVatRules =
  | {
      ok: true
      rules: VatRule
      /** The lawful rates for this invoice's lines; element 0 is the default. */
      permittedRates: VatRateOption[]
      /**
       * Whether explainVatTreatment() (which reads only the customer) still
       * describes this invoice. False once the invoice states Swedish VAT or
       * a goods delivery: a customer-based sentence would then be wrong.
       */
      explainFromCustomer: boolean
      /** Set when the invoice is made under a VAT registration in another country. */
      sale?: RegistrationSale
    }
  | { ok: false; code: InvoiceVatOverrideRefusalCode; details: Record<string, unknown> }

const DOMESTIC_RULE: VatRule = { treatment: 'standard_25', rate: 25, momsRuta: '05' }
const EXPORT_GOODS_RULE: VatRule = {
  treatment: 'export',
  rate: 0,
  momsRuta: '36',
  reverseChargeText: EXPORT_GOODS_NOTICE_SV,
}
const EU_GOODS_RULE: VatRule = {
  treatment: 'reverse_charge',
  rate: 0,
  momsRuta: '35',
  reverseChargeText: EU_GOODS_SUPPLY_NOTICE,
}
const DOMESTIC_REVERSE_CHARGE_RULE: VatRule = {
  treatment: 'reverse_charge_domestic',
  rate: 0,
  momsRuta: '41',
  reverseChargeText: DOMESTIC_REVERSE_CHARGE_NOTICE,
}
const OUTSIDE_SCOPE_RULE: VatRule = {
  treatment: 'outside_scope',
  rate: 0,
  momsRuta: null,
  reverseChargeText: OUTSIDE_SCOPE_NOTICE_SV,
}

/**
 * The treatment the destination implies when the invoice names a delivery
 * country but no treatment: goods that stay in Sweden carry Swedish VAT,
 * goods to another member state are an intra-EU supply, goods leaving the
 * EU are an export.
 */
function impliedTreatmentForDelivery(country: string): InvoiceVatTreatmentOverride {
  if (country === 'SE') return 'standard'
  return isEuGoodsDestination(country) ? 'reverse_charge' : 'export'
}

/**
 * Decide an invoice's VAT rule from the customer AND what the invoice says
 * about its own supply (#2906). Fails closed: it never returns a 0 % rule
 * the stated facts do not support.
 *
 * The customer record is the right default for services: a B2B service is
 * taxed where the buyer is established (huvudregeln, ML 6 kap.), which is
 * what the customer row describes. It is the wrong source for goods, whose
 * exemptions (export, unionsintern leverans, ML 10 kap.) turn on where the
 * goods are transported: a Swedish company buying goods shipped to Norway
 * is an export (ruta 36) although the buyer is Swedish. So the one fact an
 * invoice can add is where the goods go, and a set delivery_country
 * declares the invoice a supply of goods:
 *
 *  - standard: Swedish VAT at the line rates (ruta 05), always allowed. The
 *    conservative choice, e.g. goods without export evidence, or a distance
 *    sale to a consumer in another member state under the OSS threshold.
 *  - export with delivery_country: export of goods (0 %, 3105, ruta 36),
 *    only when the country is outside the EU goods VAT area.
 *  - reverse_charge with delivery_country: unionsintern leverans (0 %, 3108,
 *    ruta 35), only to another member state and only with the buyer's VAT
 *    number from a member state other than Sweden, VIES-validated
 *    (ML 10 kap. 42-43 §§, a material condition). Printed on the invoice
 *    (ML 17 kap. 24 § p.4), so never for a private person, whose number the
 *    PDF withholds.
 *  - export / reverse_charge without delivery_country: the services
 *    treatment (3305 ruta 40 / 3308 ruta 39), accepted only where the
 *    customer already gets it. For anyone else the only lawful 0 % route is
 *    goods with a destination, so the caller is told to name it.
 *  - delivery_country alone: the treatment the destination implies, then
 *    the same checks.
 *  - reverse_charge_domestic: omvänd betalningsskyldighet for construction
 *    services (0 %, 3231, ruta 41, ML 16 kap. 13 §), only to a Swedish
 *    business with a Swedish VAT number, which the invoice prints
 *    (ML 17 kap. 24 §), and never with a delivery_country: it is a service
 *    on a property in Sweden. Whether the buyer is a construction business
 *    and the supply a construction service is the seller's statement; no
 *    customer field can show it, so it is never implied.
 *  - outside_scope: no Swedish VAT and no ruta, for an amount that is not a
 *    supply made in Sweden (0 %, the line's own account). Today only
 *    dröjsmålsränta on a räntefaktura, so never with a delivery_country and
 *    never implied; the builder holds its lines to interest-income accounts.
 *
 * The seller's VAT registration is the caller's gate, as for getVatRules().
 *
 * An invoice made under a VAT registration in another country
 * (override.vat_registration_id) follows that country's rules instead
 * (./registration-vat-rules). The caller passes the registration it read; a
 * caller that does not gets a refusal, never the Swedish rules.
 */
export function resolveInvoiceVatRules(
  customer: VatTreatmentCustomer,
  override?: InvoiceVatOverride | null,
  registration?: InvoiceVatRegistration | null,
): ResolvedInvoiceVatRules {
  if (override?.vat_registration_id) {
    if (registration?.vat_registration_id !== override.vat_registration_id) {
      return {
        ok: false,
        code: 'VAT_REGISTRATION_NOT_FOUND',
        details: { vat_registration_id: override.vat_registration_id },
      }
    }
    return resolveRegistrationVatRules(customer, override, registration)
  }

  const validated = customer.vat_number_validated ?? false
  const abroad = customer.services_supplied_abroad
  const customerRules = getVatRules(customer.customer_type, validated, customer.country, abroad)
  const customerRates = getPermittedVatRates(customer.customer_type, validated, customer.country, abroad)

  const deliveryCountry = normalizeCountryCode(override?.delivery_country)
  const requested = override?.vat_treatment ?? null
  if (!requested && !deliveryCountry) {
    return { ok: true, rules: customerRules, permittedRates: customerRates, explainFromCustomer: true }
  }

  // Fail closed on a code no country carries: outside the EU table it would
  // read as "outside the EU" and imply or permit export at 0 %. The wire
  // schema refuses it too; this covers every caller that skips the schema.
  if (deliveryCountry && !isAssignedCountryCode(deliveryCountry)) {
    return {
      ok: false,
      code: 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_MISMATCH',
      details: { vat_treatment: requested, delivery_country: deliveryCountry, required: 'assigned_iso_country' },
    }
  }

  const treatment = requested ?? impliedTreatmentForDelivery(deliveryCountry as string)
  const base = { vat_treatment: treatment, delivery_country: deliveryCountry }

  if (treatment === 'reverse_charge_domestic') {
    if (deliveryCountry) {
      return {
        ok: false,
        code: 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_MISMATCH',
        details: { ...base, required: 'no_delivery_country' },
      }
    }
    const domesticBuyerRefusal = (reason: string) => ({
      ok: false as const,
      code: 'INVOICE_VAT_TREATMENT_DOMESTIC_BUYER_REQUIRED' as const,
      details: { ...base, reason, customer_id: customer.id ?? null },
    })
    if (customer.customer_type === 'individual') return domesticBuyerRefusal('private_person')
    if (customer.customer_type !== 'swedish_business') return domesticBuyerRefusal('not_swedish_business')
    const buyerVatNumber = customer.vat_number ? normalizeVatNumber(customer.vat_number) : ''
    if (!buyerVatNumber) return domesticBuyerRefusal('missing')
    if (!isValidSwedishVatNumber(buyerVatNumber)) return domesticBuyerRefusal('not_swedish_vat_number')
    return {
      ok: true,
      rules: DOMESTIC_REVERSE_CHARGE_RULE,
      permittedRates: [{ rate: 0, label: '0% (omvänd betalningsskyldighet)', treatment: 'reverse_charge_domestic' }],
      explainFromCustomer: false,
    }
  }

  if (treatment === 'outside_scope') {
    // Goods sold abroad (a delivery from outside the EU to a customer in
    // another member state) would be the other case, but its ruta and who
    // imports are not settled, so a goods delivery is refused here. Which
    // lines may carry the treatment is the builder's check
    // (outsideScopeLineRefusal), which sees the lines.
    if (deliveryCountry) {
      return {
        ok: false,
        code: 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_MISMATCH',
        details: { ...base, required: 'no_delivery_country' },
      }
    }
    return {
      ok: true,
      rules: OUTSIDE_SCOPE_RULE,
      permittedRates: [{ rate: 0, label: '0% (utanför svensk moms)', treatment: 'outside_scope' }],
      explainFromCustomer: false,
    }
  }

  if (treatment === 'standard') {
    return {
      ok: true,
      rules: DOMESTIC_RULE,
      permittedRates: getAvailableVatRates('swedish_business'),
      explainFromCustomer: false,
    }
  }

  if (!deliveryCountry) {
    if (customerRules.treatment === treatment) {
      return { ok: true, rules: customerRules, permittedRates: customerRates, explainFromCustomer: true }
    }
    return {
      ok: false,
      code: 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_REQUIRED',
      details: { ...base, customer_vat_treatment: customerRules.treatment },
    }
  }

  if (treatment === 'export') {
    if (isEuGoodsDestination(deliveryCountry)) {
      return {
        ok: false,
        code: 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_MISMATCH',
        details: { ...base, required: 'outside_eu' },
      }
    }
    return {
      ok: true,
      rules: EXPORT_GOODS_RULE,
      permittedRates: [{ rate: 0, label: '0% (export)', treatment: 'export' }],
      explainFromCustomer: false,
    }
  }

  // Intra-EU supply of goods.
  if (deliveryCountry === 'SE' || !isEuGoodsDestination(deliveryCountry)) {
    return {
      ok: false,
      code: 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_MISMATCH',
      details: { ...base, required: 'other_eu_member_state' },
    }
  }
  const vatNumber = customer.vat_number?.trim() || null
  const buyerRefusal = (reason: string) => ({
    ok: false as const,
    code: 'INVOICE_VAT_TREATMENT_BUYER_VAT_NUMBER_REQUIRED' as const,
    details: { ...base, reason, customer_id: customer.id ?? null },
  })
  if (customer.customer_type === 'individual') return buyerRefusal('private_person')
  if (!vatNumber) return buyerRefusal('missing')
  if (!isEuTradeVatPrefix(vatNumberCountryPrefix(vatNumber))) return buyerRefusal('not_another_member_state')
  if (!validated) return buyerRefusal('not_validated')
  return {
    ok: true,
    rules: EU_GOODS_RULE,
    permittedRates: [{ rate: 0, label: '0% (unionsintern leverans)', treatment: 'reverse_charge' }],
    explainFromCustomer: false,
  }
}

/**
 * Get VAT treatment label in Swedish
 */
export function getVatTreatmentLabel(treatment: VatTreatment): string {
  const labels: Record<VatTreatment, string> = {
    standard_25: '25% moms',
    reduced_12: '12% moms',
    reduced_6: '6% moms',
    reverse_charge: 'Omvänd skattskyldighet (0%)',
    reverse_charge_domestic: 'Omvänd betalningsskyldighet, byggtjänster (0%)',
    export: 'Export (0%)',
    exempt: 'Momsfritt',
    outside_scope: 'Utanför svensk moms',
    foreign_registration: 'Momsregistrering i annat land',
  }
  return labels[treatment]
}
