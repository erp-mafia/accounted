import {
  getAvailableVatRates,
  getPermittedVatRates,
  lineLeavesServicesAbroad,
  resolveInvoiceVatRules,
  type InvoiceVatOverride,
  type LineSupplyFacts,
  type VatRateOption,
} from '@/lib/invoices/vat-rules'
import { registrationRateOptions, type RegistrationSale } from '@/lib/invoices/registration-vat-rules'
import { lineMayBeSuppliedAbroad, servicesSuppliedAbroadApply } from '@/lib/vat/services-supplied-abroad'
import type { ArticleType, CustomerType } from '@/types'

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
  /** The line has an article the form's list does not hold, so article_type is a guess (lineArticleFacts). */
  article_unresolved?: boolean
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
   * domestic plan instead (resolveLineVatRatesFor).
   */
  servicesAbroad: boolean
  /**
   * The rate a goods article's line or a ROT/RUT line starts on under this
   * plan: the domestic default when servicesAbroad, else defaultRate
   * (lineDefaultRate).
   */
  nonServiceDefaultRate: number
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
      nonServiceDefaultRate: FALLBACK_VAT_RATE,
    }
  }
  if (override) {
    const resolved = resolveInvoiceVatRules(customer, override)
    if (resolved.ok && !resolved.explainFromCustomer) {
      const stated = resolved.permittedRates
      const statedDefault = stated[0]?.rate ?? FALLBACK_VAT_RATE
      return {
        options: stated,
        defaultRates: stated,
        defaultRate: statedDefault,
        hasSingleDefault: stated.length === 1,
        isPickerLocked: stated.length === 1,
        servicesAbroad: false,
        nonServiceDefaultRate: statedDefault,
      }
    }
  }
  const validated = customer.vat_number_validated ?? false
  const abroad = customer.services_supplied_abroad
  const defaultRates = getAvailableVatRates(customer.customer_type, validated, customer.country, abroad)
  const options = getPermittedVatRates(customer.customer_type, validated, customer.country, abroad)
  const defaultRate = defaultRates[0]?.rate ?? FALLBACK_VAT_RATE
  const servicesAbroad = servicesSuppliedAbroadApply(customer.customer_type, customer.country, abroad)
  return {
    options,
    defaultRates,
    defaultRate,
    hasSingleDefault: defaultRates.length === 1,
    isPickerLocked: options.length === 1,
    servicesAbroad,
    nonServiceDefaultRate: servicesAbroad
      ? (getAvailableVatRates(customer.customer_type, validated, customer.country, false)[0]?.rate ?? FALLBACK_VAT_RATE)
      : defaultRate,
  }
}

/**
 * The plan of an invoice made under a VAT registration in another country:
 * that country's rates, or 0 % alone for a sale without its VAT. The
 * customer's Swedish rules have no part in it.
 *
 * One default, the country's highest rate, however many rates it has: an
 * article's rate is a Swedish one, so no line adopts it, also where the
 * country happens to have the same figure (Belgium's 12 % is not Sweden's).
 */
export function registrationVatRatePlan(sale: RegistrationSale): LineVatRatePlan {
  const options = registrationRateOptions(sale.registration, sale.purpose)
  const defaultRate = options[0]?.rate ?? 0
  return {
    options,
    defaultRates: options.slice(0, 1),
    defaultRate,
    hasSingleDefault: true,
    isPickerLocked: options.length === 1,
    servicesAbroad: false,
    nonServiceDefaultRate: defaultRate,
  }
}

/** An option as the picker shows it: another country's rate can have a decimal (France: 5.5 % and 2.1 %). */
export function vatRateLabel(option: VatRateOption, locale: string): string {
  return locale === 'sv' ? option.label.replace('.', ',') : option.label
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

/**
 * A line's article type for the rate plans, from the articles a form holds.
 * An article the list does not hold (inactive, or not loaded yet) counts as
 * goods, so its line follows the goods default rather than the 0 % of
 * services supplied abroad (lineMayBeSuppliedAbroad): that errs towards
 * Swedish VAT. A line without an article has no type.
 */
export function lineArticleType(
  articleId: string | null | undefined,
  articles: ReadonlyArray<{ id: string; type: ArticleType }>,
): ArticleType | null {
  if (!articleId) return null
  return articles.find((article) => article.id === articleId)?.type ?? 'vara'
}

/** What a customer switch reads of a line's article: its type, and whether that type is known. */
export function lineArticleFacts(
  articleId: string | null | undefined,
  articles: ReadonlyArray<{ id: string; type: ArticleType }>,
): Pick<VatRateLine, 'article_type' | 'article_unresolved'> {
  return {
    article_type: lineArticleType(articleId, articles),
    article_unresolved: Boolean(articleId) && !articles.some((article) => article.id === articleId),
  }
}

/** A plan's two defaults: a service line's and a goods or ROT/RUT line's. */
export type LineDefaults = Pick<LineVatRatePlan, 'defaultRate' | 'nonServiceDefaultRate'>

/** The rate one line starts on under a plan (lineMayBeSuppliedAbroad picks which default). */
export function lineDefaultRate(plan: LineDefaults, line: LineSupplyFacts): number {
  return lineMayBeSuppliedAbroad(line) ? plan.defaultRate : plan.nonServiceDefaultRate
}

/**
 * The rate a new line of this article starts on, by the line's own plan
 * (resolveLineVatRatesFor): the article's rate when the plan offers it among
 * its defaults, else the plan's default. To a customer whose services are
 * supplied abroad that is the article's own rate for a goods article and 0 %
 * for a service article.
 */
export function articleLineRate(
  customer: VatRateCustomer | null | undefined,
  override: InvoiceVatOverride | null | undefined,
  article: LineSupplyFacts & { vat_rate?: number | null },
): number {
  const plan = resolveLineVatRatesFor(customer, override, article)
  return article.vat_rate != null && !plan.hasSingleDefault && plan.defaultRates.some((rate) => rate.rate === article.vat_rate)
    ? article.vat_rate
    : plan.defaultRate
}

/**
 * The rate a line takes when an article is picked onto it, or null to leave
 * the line's rate. The article's own rate when the line's plan (by the
 * article's type and deduction, resolveLineVatRatesFor) offers it among its
 * defaults; else, when the line still sits on the default of what it was
 * before the pick (`before`: the replaced article's type and deduction, and
 * the line's rate), the default of what it becomes: a goods line on 25 %
 * swapped to a service goes to the 0 % of services supplied abroad, and back.
 * A rate the user chose stays.
 */
export function rateForArticlePick(params: {
  customer: VatRateCustomer | null | undefined
  override: InvoiceVatOverride | null | undefined
  before: LineSupplyFacts & { vat_rate?: number | null }
  article: LineSupplyFacts & { vat_rate?: number | null }
}): number | null {
  const { customer, override, before, article } = params
  const linePlan = resolveLineVatRatesFor(customer, override, article)
  if (
    article.vat_rate != null &&
    !linePlan.hasSingleDefault &&
    linePlan.defaultRates.some((rate) => rate.rate === article.vat_rate)
  ) {
    return article.vat_rate
  }
  return rateForLineFactsChange({ customer, override, before, after: article })
}

/**
 * The rate a line takes when what it is changes (its article or its ROT/RUT
 * deduction), or null to leave its rate: when the line still sits on the
 * default of what it was (`before`, with the line's rate), the default of
 * what it becomes (`after`). To a customer whose services are supplied
 * abroad a service line on 0 % that gets a ROT/RUT deduction goes to 25 %,
 * and back to 0 % when the deduction is removed; a rate the user chose
 * stays. To any other customer the two defaults are the same and nothing
 * moves.
 */
export function rateForLineFactsChange(params: {
  customer: VatRateCustomer | null | undefined
  override: InvoiceVatOverride | null | undefined
  before: LineSupplyFacts & { vat_rate?: number | null }
  after: LineSupplyFacts
}): number | null {
  const { customer, override, before, after } = params
  const previousPlan = resolveLineVatRatesFor(customer, override, before)
  const nextPlan = resolveLineVatRatesFor(customer, override, after)
  const inherited = (before.vat_rate ?? previousPlan.defaultRate) === previousPlan.defaultRate
  return inherited && nextPlan.defaultRate !== previousPlan.defaultRate ? nextPlan.defaultRate : null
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
  /**
   * The two plans' defaults per kind of line (lineDefaultRate), when either
   * is services supplied abroad: a goods or ROT/RUT line is judged on its
   * own default, so it moves from 0 % to 25 % on a switch from a business
   * outside the EU to a private customer abroad, though the service default
   * stays 0 %. Absent: every line has the plan's one default.
   */
  previous?: LineDefaults
  next?: LineDefaults
}): Array<{ index: number; rate: number }> {
  const { items, previousDefaultRate, nextDefaultRate } = params
  const previous = params.previous ?? { defaultRate: previousDefaultRate, nonServiceDefaultRate: previousDefaultRate }
  const next = params.next ?? { defaultRate: nextDefaultRate, nonServiceDefaultRate: nextDefaultRate }

  const snaps: Array<{ index: number; rate: number }> = []
  items.forEach((item, index) => {
    if (item?.line_type === 'text') return
    const from = lineDefaultRate(previous, item ?? {})
    const to = lineDefaultRate(next, item ?? {})
    // An absent rate falls back to the old default, exactly like the server
    // does (item.vat_rate ?? getVatRules().rate), so such a line still follows.
    const current = item?.vat_rate ?? from
    // A line counted as goods only because the list does not hold its article
    // may be a service on the 0 % of services supplied abroad: it leaves that
    // default with the customer, so 0 % never follows it to a Swedish buyer. On
    // a known goods line the same 0 % was chosen, and stays.
    const onLeftDefault =
      item?.article_unresolved === true && previous.defaultRate !== next.defaultRate && current === previous.defaultRate
    if (current === to || (current !== from && !onLeftDefault)) return
    snaps.push({ index, rate: to })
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
  /** The previous plan's defaults per kind of line; absent, previousDefaultRate for every line. */
  previous?: LineDefaults
  next: LineVatRatePlan
}): Array<{ index: number; rate: number }> {
  const { items, previousDefaultRate, previous, next } = params
  if (!next.isPickerLocked) {
    return planCustomerSwitchVatSnap({ items, previousDefaultRate, nextDefaultRate: next.defaultRate, previous, next })
  }
  const snaps: Array<{ index: number; rate: number }> = []
  items.forEach((item, index) => {
    if (item?.line_type === 'text') return
    const current = item?.vat_rate ?? previousDefaultRate
    if (current !== next.defaultRate) snaps.push({ index, rate: next.defaultRate })
  })
  return snaps
}

/**
 * Which lines move when the invoice goes under a VAT registration in another
 * country, to another one, or back to the Swedish number: the lines on the
 * old default as on a customer switch, and every line on a rate the new plan
 * does not have. 12 % is no Dutch rate and 21 % no Swedish one, so there a
 * rate somebody chose cannot stay either.
 */
export function planRegistrationSnap(params: {
  items: VatRateLine[]
  previous: LineVatRatePlan
  next: LineVatRatePlan
}): Array<{ index: number; rate: number }> {
  const { items, previous, next } = params
  const moved = new Map(
    planVatPlanSnap({ items, previousDefaultRate: previous.defaultRate, previous, next }).map(
      ({ index, rate }) => [index, rate] as const,
    ),
  )
  items.forEach((item, index) => {
    if (item?.line_type === 'text') return
    const rate = moved.get(index) ?? item?.vat_rate ?? previous.defaultRate
    if (!next.options.some((option) => option.rate === rate)) moved.set(index, lineDefaultRate(next, item ?? {}))
  })
  return [...moved].map(([index, rate]) => ({ index, rate }))
}

// The "Swedish VAT to a foreign business" sentence used to be derived here
// (hasSwedishVatToForeignBusiness). It now comes from explainVatTreatment()
// in lib/invoices/vat-rules.ts, the one source every surface renders.
