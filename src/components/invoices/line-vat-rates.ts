import {
  getAvailableVatRates,
  getPermittedVatRates,
  lineLeavesServicesAbroad,
  resolveInvoiceVatRules,
  type InvoiceVatOverride,
  type LineSupplyFacts,
  type VatRateOption,
} from '@/lib/invoices/vat-rules'
import { lineMayBeSuppliedAbroad, servicesSuppliedAbroadApply } from '@/lib/vat/services-supplied-abroad'
import type { CustomerType } from '@/types'

/**
 * The invoice editor's per-line Moms picker derives FOUR different behaviours
 * from the customer's VAT rules, and they must not share one set of rates:
 *
 *   - which options are RENDERED   → getPermittedVatRates() (the lawful set)
 *   - what a new line STARTS on    → getAvailableVatRates() (the default)
 *   - whether an article's rate is ADOPTED → the default set
 *   - what a customer switch SNAPS to     → the default
 *
 * Under huvudregeln (ML 6 kap. 34 §, Article 44 VAT Directive) a B2B service is
 * taxed where the buyer is established, so 0% (reverse charge for a VAT-
 * validated EU business, export outside the EU) is the right DEFAULT for a
 * foreign business customer. It is not the only lawful rate: the ML 6 kap.
 * exceptions taxed where the supply is performed (fastighetstjänster 25%,
 * persontransporter 6%, korttidsuthyrning of transport vehicles 25%,
 * restaurang/catering 12%, admission to cultural and sports events 6%) carry
 * Swedish VAT even when the buyer is a German or a US company. A Stockholm
 * hotel night sold to a German company is such a supply, so the picker has to
 * OFFER 12% while still DEFAULTING to 0%.
 *
 * Kept in a plain module (no JSX, no hooks) so the rules are unit-testable:
 * the repo does not render components in tests.
 */

/** The minimum this module needs to know about the picked customer. */
export interface VatRateCustomer {
  customer_type: CustomerType
  /** Read only when the invoice states its own treatment (resolveInvoiceVatRules). */
  vat_number?: string | null
  vat_number_validated?: boolean | null
  /** ISO 3166-1 alpha-2; gates reverse charge together with the two above. */
  country?: string | null
  /** ML 6 kap. 58-59 §§: an individual outside the EU defaults to 0 % (customers.services_supplied_abroad). */
  services_supplied_abroad?: boolean | null
}

/** One invoice line as the editor's form holds it. */
export interface VatRateLine extends LineSupplyFacts {
  vat_rate?: number | null
  line_type?: 'product' | 'text' | null
}

export interface LineVatRatePlan {
  /** Rendered picker options: the PERMITTED set. 0% stays first. */
  options: VatRateOption[]
  /** The DEFAULT set. One locked 0% option for a foreign business customer. */
  defaultRates: VatRateOption[]
  /** The rate a new line starts on and a customer switch snaps to. */
  defaultRate: number
  /** True when the DEFAULT set holds exactly one rate (foreign business, 0%). */
  hasSingleDefault: boolean
  /** True only when there is genuinely nothing to choose between. */
  isPickerLocked: boolean
  /**
   * True when the 0 % default is services supplied abroad (ML 6 kap. 58-59
   * §§): a goods article's line or a ROT/RUT line follows the customer's
   * domestic plan instead (resolveLineVatRatesFor) and keeps its rate on a
   * snap to this plan.
   */
  servicesAbroad: boolean
}

/**
 * The rate the empty form's first line carries, before any customer is picked.
 * Mirrors the editor's defaultValues.
 */
export const FALLBACK_VAT_RATE = 25

/**
 * `override` is what the invoice states about its own supply (crm#1007: the
 * domestic reverse charge checkbox). When the stated facts hold for this
 * customer (resolveInvoiceVatRules), that treatment's permitted rates are
 * both the lawful set and the default: under omvänd betalningsskyldighet
 * that is 0 % alone. When they do not (no Swedish VAT number yet), the plan
 * stays the customer's, exactly as the server would book it.
 */
export function resolveLineVatRates(
  customer: VatRateCustomer | null | undefined,
  override?: InvoiceVatOverride | null,
): LineVatRatePlan {
  if (!customer) {
    return {
      options: [],
      defaultRates: [],
      defaultRate: FALLBACK_VAT_RATE,
      hasSingleDefault: false,
      isPickerLocked: false,
      servicesAbroad: false,
    }
  }
  if (override) {
    const resolved = resolveInvoiceVatRules(customer, override)
    if (resolved.ok && !resolved.explainFromCustomer) {
      const stated = resolved.permittedRates
      return {
        options: stated,
        defaultRates: stated,
        defaultRate: stated[0]?.rate ?? FALLBACK_VAT_RATE,
        hasSingleDefault: stated.length === 1,
        isPickerLocked: stated.length === 1,
        servicesAbroad: false,
      }
    }
  }
  const validated = customer.vat_number_validated ?? false
  const abroad = customer.services_supplied_abroad
  const defaultRates = getAvailableVatRates(customer.customer_type, validated, customer.country, abroad)
  const options = getPermittedVatRates(customer.customer_type, validated, customer.country, abroad)
  return {
    options,
    defaultRates,
    defaultRate: defaultRates[0]?.rate ?? FALLBACK_VAT_RATE,
    hasSingleDefault: defaultRates.length === 1,
    isPickerLocked: options.length === 1,
    servicesAbroad: servicesSuppliedAbroadApply(customer.customer_type, customer.country, abroad),
  }
}

/**
 * The plan one line follows. To a customer whose services are supplied
 * abroad (ML 6 kap. 58-59 §§) a goods article's line or a ROT/RUT line is not
 * such a service (lineMayBeSuppliedAbroad): it follows the customer's
 * domestic plan, so it starts on 25 % and adopts its article's rate. Every
 * other line, and every line to any other customer, follows
 * resolveLineVatRates.
 */
export function resolveLineVatRatesFor(
  customer: VatRateCustomer | null | undefined,
  override: InvoiceVatOverride | null | undefined,
  line: LineSupplyFacts,
): LineVatRatePlan {
  if (customer && lineLeavesServicesAbroad(customer, line)) {
    return resolveLineVatRates({ ...customer, services_supplied_abroad: false }, override)
  }
  return resolveLineVatRates(customer, override)
}

/** Whether a snap to `next` may move this line: a goods or ROT/RUT line keeps its rate under services supplied abroad. */
function snapsTo(next: Pick<LineVatRatePlan, 'servicesAbroad'>, line: VatRateLine): boolean {
  return !next.servicesAbroad || lineMayBeSuppliedAbroad(line)
}

/**
 * Which lines a customer switch may move onto the new customer's default rate.
 *
 * Only lines still sitting on the PREVIOUS customer's default are moved: those
 * were never chosen, they were inherited, so leaving them behind is what
 * produced the two stale-rate bugs (25% surviving onto a reverse-charge
 * invoice, 0% surviving onto a domestic one).
 *
 * A line the user moved off that default is a deliberate choice and is left
 * alone. Snapping every line was the older behaviour and it destroyed the
 * lawful case this whole rule exists for: a 12% hotel night or a 6% event
 * ticket sold to a foreign business, taxed where the supply is performed.
 * Nothing on a line distinguishes those from ordinary consulting, so the
 * user's explicit rate is the only signal there is, and overwriting it would
 * be guessing.
 *
 * Free-text rows (line_type 'text') carry no amounts and never book; they are
 * left untouched so a switch cannot dirty the form with meaningless rates.
 */
export function planCustomerSwitchVatSnap(params: {
  items: VatRateLine[]
  previousDefaultRate: number
  nextDefaultRate: number
  /** The plan switched to, when its 0 % is services supplied abroad: goods and ROT/RUT lines stay. */
  next?: Pick<LineVatRatePlan, 'servicesAbroad'>
}): Array<{ index: number; rate: number }> {
  const { items, previousDefaultRate, nextDefaultRate, next } = params
  if (previousDefaultRate === nextDefaultRate) return []

  const snaps: Array<{ index: number; rate: number }> = []
  items.forEach((item, index) => {
    if (item?.line_type === 'text') return
    if (next && item && !snapsTo(next, item)) return
    // An absent rate falls back to the old default, exactly like the server
    // does (item.vat_rate ?? getVatRules().rate), so such a line still follows.
    const current = item?.vat_rate ?? previousDefaultRate
    if (current !== previousDefaultRate) return
    snaps.push({ index, rate: nextDefaultRate })
  })
  return snaps
}

/**
 * Which lines move when the rate plan changes: a customer switch, a customer
 * that gains its Swedish VAT number, or the invoice's own treatment ticked on
 * or off. A plan locked to one rate (omvänd betalningsskyldighet: 0 % only)
 * takes every priced line, since no other rate is lawful under it and the
 * server would refuse the invoice. Any other plan moves only the lines still
 * on the previous default (planCustomerSwitchVatSnap).
 */
export function planVatPlanSnap(params: {
  items: VatRateLine[]
  previousDefaultRate: number
  next: LineVatRatePlan
}): Array<{ index: number; rate: number }> {
  const { items, previousDefaultRate, next } = params
  if (!next.isPickerLocked) {
    return planCustomerSwitchVatSnap({ items, previousDefaultRate, nextDefaultRate: next.defaultRate, next })
  }
  const snaps: Array<{ index: number; rate: number }> = []
  items.forEach((item, index) => {
    if (item?.line_type === 'text') return
    const current = item?.vat_rate ?? previousDefaultRate
    if (current !== next.defaultRate) snaps.push({ index, rate: next.defaultRate })
  })
  return snaps
}

// The "Swedish VAT to a foreign business" sentence used to be derived here
// (hasSwedishVatToForeignBusiness). It now comes from explainVatTreatment()
// in lib/invoices/vat-rules.ts, the one source every surface renders.
