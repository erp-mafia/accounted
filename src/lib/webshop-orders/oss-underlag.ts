import { sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { chunk as chunks } from '@/lib/utils'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntriesWithAccountLines, fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { netVat, VAT_CHECK_SEK_PER_LINE } from '@/lib/bookkeeping/gross-split'
import { MAX_CHAIN_WALK } from '@/lib/core/bookkeeping/correction-chain'
import { fetchEcbEuroRate, type EcbRateLookup } from '@/lib/currency/ecb'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { multiplyDivideOre, roundOre, sumOre } from '@/lib/money'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { fetchAllRows, PAGE_SIZE } from '@/lib/supabase/fetch-all'
import { isVatBoxAccount } from '@/lib/vat/account-vat-box'
import { EU_COUNTRIES, isOtherEuCountry } from '@/lib/vat/eu-countries'
import { OSS_ALL_EU_COUNTRIES, suggestOssAccount, type OssAccountKind } from '@/lib/vat/oss-accounts'
import { fetchRegisteredVatAccounts } from '@/lib/vat/vat-registrations'
import type { WebshopCountryAccountRule, WebshopOrder } from '@/types'
import { bookingBreakdown } from './booking-lines'
import { WEBSHOP_ORDER_HELD_STATUS } from './booking-status'
import {
  COUNTRY_RULE_PLATFORMS,
  COUNTRY_SWEDEN,
  OSS_VAT_ACCOUNT,
  SWEDISH_RULE_RATES,
  carriesTaxedCountry,
  isOssRule,
  orderSupplyOf,
  sameVatRate,
  type OrderSupply,
} from './country-routing'
import { isCancelledInStore } from './booking-status'
import { OSS_PAYMENT_DAY_FROM, ossCountsByPaymentDay, ossSaleDay } from './oss-sale-day'
import { readReleasedWebshopBookings } from './released-booking'

/**
 * Underlag for the OSS declaration (unionsordningen): per quarter, the sales
 * to consumers in other EU countries by country and VAT rate, in euro, plus
 * the corrections of earlier quarters, from what is booked on the OSS
 * accounts.
 *
 * The ledger decides WHICH verifikat count: every one with a line on an OSS
 * account. Through Q4 2026 its date also decides WHEN. From Q1 2027 a sale
 * that a webshop order places counts in the quarter it was paid, when that
 * came first (oss-sale-day.ts has the rule and its law):
 *
 *   - a return states the sales as the books stood on its last day to
 *     declare, so the underlag reads the verifikat of the month after the
 *     quarter too;
 *   - what the books changed since the last day of the return before (a sale
 *     booked late, reversed, or booked again on another day) is a correction
 *     of the sale's quarter (ML 22 kap. 38 §; art. 369g.4), as a refund is.
 *     The day the person filed is not in the books: a warning says to compare;
 *   - placed in one quarter and paid in a later one, or not paid: the goods
 *     can have been delivered in between, and no store sends that day. The
 *     order is listed (undecided_orders) in every quarter it can belong to.
 *
 * A verifikat that no order places, and a refund, stay with their date: a
 * price reduction is reported when it is booked (ML 22 kap. 45 §, 7 kap.
 * 44 §).
 *
 * The country and rate of a verifikat come from one of two places:
 *
 *   - The webshop order it books. The "Vi redovisar OSS" country rule books
 *     every EU country on one shared pair (3106/2670), so the ledger cannot
 *     say which country a krona belongs to; the order row can (the
 *     destination country and VAT split a Shopify, WooCommerce or Nyehandel
 *     row carries).
 *   - Its accounts, for a verifikat that books no order (an invoice, a sale
 *     booked by hand, an imported voucher), when the company keeps one sales
 *     account per country and rate and the account names both
 *     (lib/vat/oss-accounts.ts). The sale is placed by its sales account. The
 *     VAT follows the sales it is booked with: on the VAT account of a
 *     country it goes to that country's sales, and between several sales it
 *     is shared by what their rates make of them. Only the OSS output VAT
 *     account, and an account the country rules name for several countries,
 *     is shared.
 *
 * A verifikat with neither gets no row: its country and rate are not in the
 * ledger, and guessing them from the totals would put a figure in a
 * declaration. It is listed with a warning, and the quarter is then never
 * answered as a nil return.
 *
 * The declaration splits each country's figures into distance sales of goods
 * and supplies of services (ML 22 kap. 37 §; the return declares services
 * supplied from Sweden in part 2(a) and goods sent from Sweden in part 2(b),
 * Regulation (EU) 2020/194, annex III; the e-tjänst asks GOODS or SERVICES on
 * every line), so a row is also keyed by what it sells: what the order's
 * store states (orderSupplyOf: services when nothing on it ships, goods when
 * every line does). An order whose store did not say, an order that holds
 * both, and a verifikat placed by its accounts state neither, and their row
 * says so (supply null) rather than taking a side. Goods sent from another EU
 * country, and services supplied from a fixed establishment there, are
 * declared apart from these (ML 22 kap. 39-41 §§): the underlag does not know
 * them from the rest.
 *
 * What the law asks (Skatteverket, "Deklarera och betala moms i One Stop
 * Shop"; VAT Directive art. 369h; the Commission's OSS guide, part 3):
 *   - per country: the consideration without VAT and the VAT, per rate;
 *   - in euro, converted at the ECB rate for the last day of the quarter (the
 *     next day of publication when the ECB publishes none that day);
 *   - the VAT with two decimals, never rounded to whole euro;
 *   - a refund, credit or price reduction in the quarter it is booked, as a
 *     correction of the quarter the sale was declared in: country, quarter
 *     and VAT amount only.
 * Which ECB rate converts a correction neither source says. This uses the
 * rate of the quarter being corrected, so that a full refund takes back
 * exactly what was declared.
 *
 * A verifikat placed by its accounts corrects an earlier quarter when it is
 * the storno or the rättelse of a verifikat dated in that quarter: the link
 * names the quarter. A refund booked as a verifikat of its own has no link.
 * It is taken off the quarter it is booked in and listed (refund_vouchers),
 * so the reader can declare it as a correction when it belongs to an earlier
 * quarter.
 */

export interface OssQuarterRef {
  year: number
  quarter: number
}

export interface OssUnderlagRow {
  country: string
  /**
   * Goods or services, as the orders behind the row state it (orderSupplyOf).
   * Null when they do not say: an order whose store never said or that holds
   * both, or a verifikat placed by its accounts. The reader splits such a row
   * from the sales records.
   */
  supply: OrderSupply | null
  /** Percent, e.g. 19 or 25.5. */
  vat_rate: number
  /** Null while an ECB rate the row needs is missing. */
  net_eur: number | null
  vat_eur: number | null
  net_sek: number
  vat_sek: number
  /** Order and refund rows behind the figure. */
  order_count: number
  /** Verifikat behind the figure that book no order and were placed by their accounts. */
  voucher_count: number
  /**
   * The VAT those verifikat book is not the row's rate of the sales they
   * book: a wrong rate on the account, a wrong VAT amount, or VAT booked on
   * an account that is not an OSS VAT account. False for a row of orders only.
   */
  rate_mismatch: boolean
}

export interface OssUnderlagCorrection {
  country: string
  /** The quarter the corrected sale was declared in. */
  period: OssQuarterRef & { label: string }
  /** Negative for a refund. Null while an ECB rate is missing. */
  vat_eur: number | null
  vat_sek: number
  refund_count: number
  /**
   * Orders of that quarter booked, or reversed, after its last day to declare.
   * Only from Q1 2027, and only when there are any.
   */
  order_count?: number
  /** Stornos and rättelser of that quarter's verifikat, placed by their accounts. */
  voucher_count: number
}

export interface OssEuroRate {
  currency: string
  /** The day the rate is for: the last day of the quarter. */
  for_date: string
  /** Units of the currency per euro; null when the ECB has none (yet) or could not be reached. */
  rate: number | null
  /** The ECB publication day used (for_date, or its next day of publication). */
  rate_date: string | null
  unavailable: boolean
}

/** A verifikat on an OSS account, with what it books there. */
export interface OssUnaccountedVoucher {
  journal_entry_id: string
  voucher_series: string | null
  voucher_number: number
  entry_date: string
  description: string
  /** Credit minus debit on the OSS revenue accounts. */
  net_sek: number
  /** Credit minus debit on the OSS VAT accounts. */
  vat_sek: number
}

/**
 * An order placed in one quarter and paid in a later one, or not paid, or
 * booked in another quarter than those: which quarter it belongs to is a
 * matter of the day of delivery, and no store sends it. One per VAT rate on
 * the order.
 */
export interface OssUndecidedOrder {
  webshop_order_id: string
  order_number: string
  country: string
  supply: OrderSupply | null
  vat_rate: number
  order_date: string
  /** Null while the order is unpaid. */
  paid_date: string | null
  /** Whether `rows` holds it. */
  counted: boolean
  /** At this quarter's rates. Null while the ECB rate is missing. */
  net_eur: number | null
  vat_eur: number | null
}

/** An OSS account and the country it names, for the reader who sets it. */
export interface OssAccount {
  account_number: string
  account_name: string
  kind: OssAccountKind
  /** The country the account names, or null. A VAT account may name 'EU': every EU country. */
  country: string | null
  /** Percent. Sales accounts only. */
  vat_rate: number | null
  /** What the account's name states, for an account that names no country yet. */
  suggested_country: string | null
  suggested_vat_rate: number | null
  /** A verifikat of the quarter is outside the underlag because this account names no country. */
  blocks_vouchers: boolean
}

export interface OssUnderlagWarning extends OperationWarning {
  order_numbers: string[]
}

export interface OssUnderlag {
  period: OssQuarterRef & { start: string; end: string; label: string; deadline: string }
  rows: OssUnderlagRow[]
  corrections: OssUnderlagCorrection[]
  totals: {
    net_eur: number | null
    vat_eur: number | null
    corrections_vat_eur: number | null
    net_sek: number
    vat_sek: number
    corrections_vat_sek: number
  }
  rates: OssEuroRate[]
  /** The quarter's movement on the OSS VAT accounts, the figure the underlag reconciles to. */
  ledger_vat_sek: number
  /** Verifikat on OSS accounts in no row: no order behind them and no country on their accounts. */
  unaccounted: OssUnaccountedVoucher[]
  /**
   * Verifikat placed by their accounts that take sales off the quarter: a
   * refund booked as a verifikat of its own. They are in the rows. One that
   * belongs to an earlier quarter is a correction of that quarter instead.
   */
  refund_vouchers: OssUnaccountedVoucher[]
  /** Orders that can belong to this quarter or another: a person decides. Empty before Q1 2027. */
  undecided_orders: OssUndecidedOrder[]
  /**
   * The accounts that name a country, the sales accounts a verifikat in
   * `unaccounted` waits for, and the VAT accounts whose name states a country.
   */
  accounts: OssAccount[]
  warnings: OssUnderlagWarning[]
  /**
   * Nothing to declare: Skatteverket still wants a declaration (a nil
   * return). True only when nothing says otherwise: no row, no correction,
   * no entry in `unaccounted`, no order missing (`warnings`) and no VAT
   * movement on the OSS accounts. Empty rows with this false is an underlag
   * with a gap, not a quarter without sales. A verifikat without an order
   * posted late into an earlier quarter does not show here.
   */
  nil_return: boolean
}

// ---------------------------------------------------------------------------
// Quarters
// ---------------------------------------------------------------------------

function isoDay(year: number, monthIndex: number, day: number): string {
  return new Date(Date.UTC(year, monthIndex, day)).toISOString().slice(0, 10)
}

/** First and last day of a calendar quarter. */
export function ossQuarterBounds(year: number, quarter: number): { start: string; end: string } {
  return { start: isoDay(year, (quarter - 1) * 3, 1), end: isoDay(year, quarter * 3, 0) }
}

/** The calendar quarter a date falls in. */
export function ossQuarterOf(date: string): OssQuarterRef {
  return { year: Number(date.slice(0, 4)), quarter: Math.ceil(Number(date.slice(5, 7)) / 3) }
}

/**
 * The last day of the month after the quarter. An EU deadline: it does not
 * move to the next banking day (deadline-config.ts, oss_quarterly).
 */
export function ossDeadline(year: number, quarter: number): string {
  return isoDay(year, quarter * 3 + 1, 0)
}

function quarterLabel(ref: OssQuarterRef): string {
  return `Q${ref.quarter} ${ref.year}`
}

function quarterKey(ref: OssQuarterRef): string {
  return `${ref.year}-Q${ref.quarter}`
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** A verifikat with a line on an OSS account, with just those lines. */
export interface OssEntry {
  id: string
  voucher_series: string | null
  voucher_number: number
  entry_date: string
  description: string
  status: string
  reverses_id: string | null
  correction_of_id: string | null
  lines: Array<{ account_number: string; debit_amount: number | string | null; credit_amount: number | string | null }>
}

export type OssOrder = Pick<
  WebshopOrder,
  | 'id'
  | 'platform'
  | 'row_type'
  | 'parent_order_id'
  | 'order_number'
  | 'customer_country'
  | 'currency'
  | 'exchange_rate'
  | 'vat_breakdown'
  | 'total'
  | 'total_tax'
  | 'line_items'
  | 'journal_entry_id'
  | 'manually_booked_journal_entry_id'
  | 'manually_booked_at'
  | 'invoice_id'
  | 'legacy_transaction_id'
  | 'hidden_at'
  | 'status'
  | 'is_paid'
  | 'paid_date'
  | 'order_date'
  | 'ships_nothing'
  | 'ships_everything'
>

/** A verifikat's own date, and the day it was in the books: posting it can come later. */
interface BookedEntry {
  entryId: string
  date: string
  posted: string
}

/**
 * A verifikat on the OSS accounts that booked an order, and its storno. A
 * rättelse is another one, and so is booking a released order again.
 */
export interface OssBooking {
  /**
   * The date it books the order on. A rättelse in another period than its
   * original keeps the original's, one that moves the date has its own.
   */
  bookedOn: string
  booked: BookedEntry
  reversed: BookedEntry | null
}

/** The country an OSS account names, and the rate when it is a sales account. */
export interface OssAccountCountry {
  country: string
  vat_rate: number | null
}

export interface OssClassifyInput {
  quarter: OssQuarterRef
  /** Revenue accounts of OSS sales: VAT code 'oss', or named by an OSS country rule. */
  revenueAccounts: ReadonlySet<string>
  /** VAT accounts of OSS sales: the OSS output VAT account and those OSS country rules name. */
  vatAccounts: ReadonlySet<string>
  entries: readonly OssEntry[]
  /**
   * The orders whose verifikat (booked or marked as booked) is one of
   * `entries`. From Q1 2027 every order a verifikat of the quarter, or of the
   * month after it, books, reverses or corrects, or booked before the order
   * was booked again.
   */
  orders: readonly OssOrder[]
  /** From Q1 2027: each time each of `orders` was booked, the verifikat it names now first. */
  bookings?: ReadonlyMap<string, readonly OssBooking[]>
  /** From Q1 2027: the day's verifikat a storno released from their orders. */
  releasedVouchers?: readonly OssBooking[]
  /** From Q1 2027: the date each verifikat that a rättelse followed books on, by id. */
  bookedOn?: ReadonlyMap<string, string>
  /**
   * From Q1 2027: the orders on a verifikat changed inside itself (inline
   * rättelse) after the last day of the return it was in. Undefined when no
   * verifikat was, empty when none of them books an order.
   */
  changedInside?: readonly string[]
  /** From Q1 2027: verifikat dated outside the quarter and posted before its last day to declare. */
  entriesOutside?: readonly OssEntry[]
  /** For each refund's parent order not booked by one of `entries`: the day its sale counts on (ossSaleDay), or null when it is not on the OSS accounts. */
  parentBookingDates: ReadonlyMap<string, string | null>
  /** The country each OSS account names. Accounts that name none are absent. */
  accountCountries: ReadonlyMap<string, OssAccountCountry>
  /**
   * The date of each verifikat that a storno or rättelse in `entries` points
   * at and that is not itself in `entries`.
   */
  linkedEntryDates: ReadonlyMap<string, string>
  /**
   * Shopify, WooCommerce, Nyehandel and api rows to another EU country paid (or
   * ordered) in the quarter, booked or not, for the warnings about orders
   * missing from the underlag: rows that carry the country the sale is taxed
   * in (carriesTaxedCountry).
   */
  quarterOrders: readonly OssOrder[]
  /**
   * From Q1 2027: such rows placed by the end of the quarter and paid after
   * it, or placed before it and still unpaid.
   */
  openOrders?: readonly OssOrder[]
  /**
   * From Q1 2027: the dates of the OSS verifikat outside `entries` that
   * `quarterOrders` and `openOrders` are linked to.
   */
  otherEntryDates?: ReadonlyMap<string, string>
  /**
   * The verifikat of `quarterOrders` that a storno released them from
   * (isWebshopBookingReleased): such an order is unbooked unless the
   * verifikat still books it in this quarter.
   */
  releasedEntryIds?: ReadonlySet<string>
  /**
   * The countries whose VAT registration accounts each verifikat books on
   * (loadRegistrationCountries). A verifikat that books on none is absent.
   */
  registrationCountries?: ReadonlyMap<string, ReadonlySet<string>>
  /**
   * The verifikat that books an order of `quarterOrders` now, by the one it is
   * linked to, where a rättelse has replaced that one (loadReplacements).
   */
  replacedBy?: ReadonlyMap<string, string>
}

/** Sums in one currency, before the conversion to euro. */
interface CurrencyAmounts {
  currency: string
  net: number
  vat: number
  net_sek: number
  vat_sek: number
}

interface Aggregate {
  byCurrency: Map<string, CurrencyAmounts>
  /** The order and refund rows behind the figure. */
  orderIds: Set<string>
  /** The verifikat placed by their accounts behind the figure. */
  voucherIds: Set<string>
}

/** What the verifikat placed by their accounts book in a row, for the rate check. */
interface LedgerSums {
  net_sek: number
  vat_sek: number
  /** The sales lines behind the sums. */
  lines: number
}

export interface OssClassification {
  /** country|rate|supply → sums per currency. */
  rows: Map<string, Aggregate & { country: string; vat_rate: number; supply: OrderSupply | null; ledger: LedgerSums }>
  /** country|quarter → sums per currency. */
  corrections: Map<string, Aggregate & { country: string; period: OssQuarterRef; lateSaleIds: Set<string> }>
  unaccounted: OssUnaccountedVoucher[]
  refundVouchers: OssUnaccountedVoucher[]
  undecided: Array<Omit<OssUndecidedOrder, 'net_eur' | 'vat_eur'> & { currency: string; net: number; vat: number }>
  /** The numbers of the orders and refunds on a row that states neither goods nor services. */
  supplyNotStated: string[]
  /** The sales accounts on verifikat in `unaccounted` that name no country. */
  accountsWithoutCountry: string[]
  ledgerVatSek: number
  warnings: OssUnderlagWarning[]
}

// ---------------------------------------------------------------------------
// Advisories
// ---------------------------------------------------------------------------

const WARNING_TEXT: Record<string, { sv: string; en: string }> = {
  unbooked_orders: {
    sv: 'Ordrar till andra EU-länder som betalades under kvartalet är inte bokförda än och finns inte med i underlaget. Bokför dem på Ordrar först. En order vars betalsätt säger bokför manuellt bokför du som ett eget verifikat. Markera den sedan som bokförd på Ordrar och välj verifikatet där, annars saknas ordern här.',
    en: 'Orders to other EU countries paid during the quarter are not booked yet and are not in the report. Book them on Orders first. An order whose payment method says to book it by hand (bokför manuellt) you book as a voucher of its own. Then mark it as booked on Orders and choose the voucher there, or the order is missing here.',
  },
  // Hidden (Dölj, or the store's Bokförs inte här for the payment method): the
  // row may be booked some other way, so nothing here says to book it.
  hidden_orders: {
    sv: 'Dolda ordrar och återbetalningar till andra EU-länder från kvartalet finns inte med i underlaget. Kontrollera om de ska med i deklarationen.',
    en: 'Hidden orders and refunds to other EU countries from the quarter are not in the report. Check whether they belong in the return.',
  },
  foreign_vat_not_oss: {
    sv: 'Ordrar med utländsk moms är bokförda utan OSS-konton och finns inte med i underlaget. Välj OSS-konton under Konton per land och rätta verifikaten.',
    en: 'Orders with foreign VAT are booked without OSS accounts and are not in the report. Choose OSS accounts under Accounts per country and correct the vouchers.',
  },
  orders_not_placeable: {
    sv: 'Ordrar bokförda på OSS-konton saknar ett annat EU-land, en växelkurs eller en momsuppdelning och finns inte med i underlaget.',
    en: 'Orders booked on OSS accounts have no other EU country, exchange rate or VAT split and are not in the report.',
  },
  refund_parent_not_oss: {
    sv: 'Återbetalningar vars order inte är bokförd som OSS-försäljning finns inte med i underlaget. Redovisa dem som rättelse för det kvartal ordern deklarerades i.',
    en: 'Refunds whose order is not booked as an OSS sale are not in the report. Declare them as a correction of the quarter the order was declared in.',
  },
  vouchers_without_order: {
    sv: 'Verifikat på OSS-konton i kvartalet har ingen order med momsuppdelning bakom sig, och kontona anger inte vilket land och vilken momssats de gäller, så de finns inte med i beloppen. Bokför du försäljningen på ett konto per land och momssats anger du landet och satsen på kontot under Konton per land, så räknas verifikaten med. Annars lägger du till försäljningen, eller återbetalningen, i deklarationen själv: land, momssats och belopp tar du ur ditt eget försäljningsunderlag. Försäljning räknas om till euro med ECB:s kurs för kvartalets sista dag.',
    en: 'Vouchers on OSS accounts in the quarter have no order with a VAT split behind them, and the accounts do not say which country and VAT rate they are for, so they are left out of the amounts. If you book the sales on one account per country and VAT rate, set the country and the rate on the account under Accounts per country and the vouchers are counted. Otherwise add the sale, or the refund, to the return yourself: take the country, VAT rate and amounts from your own sales records. Sales are converted to euro at the ECB rate for the last day of the quarter.',
  },
  refund_vouchers_netted: {
    sv: 'Verifikat som minskar OSS-försäljningen är avräknade på raden Ej angivet för samma land och momssats, eftersom de inte säger om de gäller varor eller tjänster. Gäller ett av dem försäljning på raden Varor eller Tjänster drar du av det där i stället. Gäller ett av dem en försäljning i ett tidigare kvartal ska det i stället redovisas som rättelse av det kvartalet. Ett tidigare kvartals verifikat som rättas med storno redovisas redan som rättelse.',
    en: 'Vouchers that reduce the OSS sales are taken off the Not stated row for the same country and VAT rate, because they do not say whether they are for goods or services. If one of them is for sales on the Goods or Services row, take it off there instead. If one of them is for a sale in an earlier quarter, declare it as a correction of that quarter instead. A voucher of an earlier quarter corrected by reversal is already declared as a correction.',
  },
  booked_in_later_quarter: {
    sv: 'Ordrarna är bokförda, ändrade eller återförda i ett annat kvartal än det de hör till, eller efter sista dagen att deklarera det. Från 2027 räknas en order i kvartalet den betalades, eller bokfördes om det var tidigare. Det du bokför eller återför efter sista dagen räknas som rättelse, också när verifikatet har ett tidigare datum. Därför kan momsen i underlaget skilja sig från momsen på OSS-kontona. Accounted vet inte vilken dag du lämnade in en deklaration: jämför ordrarna med den, så att ingen saknas och ingen räknas två gånger. Har du inte lämnat in den än tar du med dem i den. Det här rättar du själv: en order utan växelkurs eller momsuppdelning och ett verifikat med datum före 2027. Har du ändrat inne i ett verifikat efter sista dagen vet underlaget inte vad du deklarerade: ett ändrat belopp rättas inte, och en flyttad order kan räknas två gånger. Ett återfört dagsverifikat vars ordrar är bokförda igen rättas på kvartalet för sitt datum när kontona anger land, annars står det bland verifikaten utan order.',
    en: 'The orders are booked, changed or reversed in another quarter than the one they belong to, or after the last day to declare it. From 2027 an order counts in the quarter it was paid, or booked if that was earlier. What you book or reverse after the last day counts as a correction, also when the voucher has an earlier date. So the VAT in the report can differ from the VAT on the OSS accounts. Accounted does not know which day you filed a return: compare the orders with it, so that none is missing and none is counted twice. If you have not filed it yet, include them in it. You correct these yourself: an order without an exchange rate or a VAT split, and a voucher dated before 2027. If you changed something inside a voucher after the last day, the report does not know what you declared: a changed amount is not corrected, and a moved order can count twice. A reversed voucher for a whole day, with its orders booked again, is corrected on the quarter of its date when the accounts name a country, and is otherwise listed among the vouchers without an order.',
  },
  delivery_day_unknown: {
    sv: 'Ordrarna lades, betalades eller bokfördes i olika kvartal, eller är inte betalda, och butiken anger inte när varan levererades. Levererades varan före betalningen hör försäljningen till kvartalet då den levererades (ML 22 kap. 32 a §). Levererades den före 2027 gäller äldre regler: fråga Skatteverket vilket kvartal den hör till. Kontrollera leveransdagen. Hör en order till ett annat kvartal än det den räknas i flyttar du den själv: dra av den i det ena och lägg till den i det andra. Är kvartalet redan deklarerat tar du med ändringen som rättelse av det i nästa deklaration, till ECB:s kurs för det kvartalets sista dag. En obokförd order räknas inte förrän den är bokförd. En order som inte blir av döljer du på Ordrar.',
    en: 'The orders were placed, paid or booked in different quarters, or are not paid, and the store does not say when the goods were delivered. If the goods were delivered before the payment, the sale belongs to the quarter of the delivery (ML 22 kap. 32 a §). If they were delivered before 2027 older rules apply: ask Skatteverket which quarter the sale belongs to. Check the day of delivery. If an order belongs to another quarter than the one it counts in, move it yourself: take it off the one and add it to the other. If a quarter is already declared, include the change as a correction of it in the next return, at the ECB rate for that quarter\'s last day. An unbooked order does not count until it is booked. Hide an order that will not go through on Orders.',
  },
  vat_rate_mismatch: {
    sv: 'Momsen stämmer inte med momssatsen på de markerade raderna. Kontrollera verifikaten på landets konton: fel momssats på kontot, fel momsbelopp, eller moms bokförd på ett konto som inte är angivet som OSS-momskonto.',
    en: 'The VAT does not match the VAT rate on the marked rows. Check the vouchers on that country\'s accounts: a wrong VAT rate on the account, a wrong VAT amount, or VAT booked on an account that is not set as an OSS VAT account.',
  },
  supply_not_stated: {
    sv: 'Raderna markerade Ej angivet kan vara varor, tjänster eller båda: deras ordrar och verifikat säger inte vilket. Deklarationen redovisar distansförsäljning av varor och tillhandahållande av tjänster var för sig (ML 22 kap. 37 §), så dela upp de raderna efter ditt eget försäljningsunderlag. Är beloppet negativt drar du av det från landets rad för varor eller tjänster med samma momssats, beroende på vad det gäller. En Shopify-order där allt skickas kan stå här för att den hämtades innan uppgiften började sparas. Hämta då äldre ordrar igen under Inställningar > Källor > Shopify, så kan den räknas som varor.',
    en: 'The rows marked Not stated can be goods, services or both: their orders and vouchers do not say which. The return declares distance sales of goods and supplies of services separately (ML 22 kap. 37 §), so split those rows using your own sales records. If the amount is negative, take it off the country\'s row for goods or services at the same VAT rate, depending on what it is for. A Shopify order where everything ships can be here because it was fetched before that was stored. Fetch older orders again under Settings > Sources > Shopify, and it can count as goods.',
  },
  rate_unavailable: {
    sv: 'ECB:s eurokurs för sista dagen i kvartalet finns inte ännu eller kunde inte hämtas, så eurobeloppen saknas. Beloppen i kronor stämmer.',
    en: 'The ECB euro rate for the last day of the quarter is not published yet or could not be fetched, so the euro amounts are missing. The krona amounts are right.',
  },
}

function warning(code: keyof typeof WARNING_TEXT, orderNumbers: string[] = []): OssUnderlagWarning {
  return {
    code,
    message_sv: WARNING_TEXT[code].sv,
    message_en: WARNING_TEXT[code].en,
    order_numbers: Array.from(new Set(orderNumbers)).sort(),
  }
}

// ---------------------------------------------------------------------------
// Classification (pure)
// ---------------------------------------------------------------------------

function amount(value: number | string | null): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

function linkedEntryId(order: Pick<OssOrder, 'journal_entry_id' | 'manually_booked_journal_entry_id'>): string | null {
  return order.journal_entry_id ?? order.manually_booked_journal_entry_id ?? null
}

function destinationOf(order: OssOrder): string | null {
  const country = order.customer_country?.trim().toUpperCase()
  // Sweden is the identification state: a sale to a Swedish consumer is a
  // domestic sale, never an OSS one.
  if (!country || !isOtherEuCountry(country)) return null
  return country
}

/**
 * The order's country is read and its sale is never on the OSS accounts
 * (routeOrderBuckets): a sale in Sweden, which only the Sverige row books,
 * on the Swedish accounts, or a VAT-free sale outside the EU (export). A sale
 * outside the EU with VAT (Norway's VOEC) books its VAT on an account the
 * company picks, which can be an OSS VAT account, so it is not one of them.
 */
function soldOutsideOss(order: OssOrder): boolean {
  const country = order.customer_country?.trim().toUpperCase()
  if (!country || destinationOf(order) !== null) return false
  return country === COUNTRY_SWEDEN || amount(order.total_tax) === 0
}

/** Rates are percentages with at most two decimals (25.5). */
function rateKey(rate: number): number {
  return roundOre(rate)
}

function addAmounts(
  aggregate: Aggregate,
  source: { orderId: string } | { voucherId: string },
  currency: string,
  sums: Omit<CurrencyAmounts, 'currency'>,
): void {
  const current = aggregate.byCurrency.get(currency) ?? { currency, net: 0, vat: 0, net_sek: 0, vat_sek: 0 }
  current.net += sums.net
  current.vat += sums.vat
  current.net_sek = roundOre(current.net_sek + sums.net_sek)
  current.vat_sek = roundOre(current.vat_sek + sums.vat_sek)
  aggregate.byCurrency.set(currency, current)
  if ('orderId' in source) aggregate.orderIds.add(source.orderId)
  else aggregate.voucherIds.add(source.voucherId)
}

/**
 * The buckets of an order that carry VAT, signed: a refund row takes the
 * amounts back. Platforms disagree on the sign of a refund's buckets
 * (Shopify stores them positive, Zettle negative), so for the store's own
 * split the row type decides. The split is the one the booking books from
 * (bookingBreakdown): the store's own, else the split of the order's lines,
 * which is already in the row's direction with a discount bucket against it
 * (negative), the way the booking books it on the opposite side. SEK per
 * bucket the way the booking builds its lines (booking-lines.ts:
 * round(|amount| × rate)).
 */
function signedBuckets(order: OssOrder, sekRate: number) {
  const sign = order.row_type === 'refund' ? -1 : 1
  const fromLines = order.vat_breakdown.length === 0
  const inDirection = (amount: number) => (fromLines && amount < 0 ? -1 : 1)
  return bookingBreakdown(order)
    .filter((bucket) => bucket.rate > 0)
    .map((bucket) => ({
      rate: rateKey(bucket.rate),
      net: sign * inDirection(bucket.net) * Math.abs(bucket.net),
      vat: sign * inDirection(bucket.tax) * Math.abs(bucket.tax),
      net_sek: sign * inDirection(bucket.net) * sekOfForeign(Math.abs(bucket.net), sekRate),
      vat_sek: sign * inDirection(bucket.tax) * sekOfForeign(Math.abs(bucket.tax), sekRate),
    }))
}

function isSwedishRate(rate: number): boolean {
  return SWEDISH_RULE_RATES.some((swedish) => sameVatRate(swedish, rate))
}

/** The ledger is kept in kronor: what a verifikat books is converted from SEK. */
const LEDGER_CURRENCY = 'SEK'

/** What one verifikat books for one country and rate, by its accounts. */
interface LedgerPlacement {
  country: string
  vat_rate: number
  net_sek: number
  vat_sek: number
  /** Sales lines behind the net. */
  lines: number
}

type LedgerPlacementResult =
  | { ok: true; placements: LedgerPlacement[] }
  | { ok: false; accountsWithoutCountry: string[] }

/**
 * A VAT line shared between the sales it is booked with, in proportion to
 * what their rates make of them, to the öre and summing to the line exactly.
 * One sale takes it whole. The proportions are not rounded, so a sale of a
 * few öre still carries its part. Sales that sum to nothing give no
 * proportion: the last one takes the line, and the rate check marks its row.
 */
function shareVatLine(placements: LedgerPlacement[], lineSek: number): void {
  // Net (öre) times rate (a percent to two decimals) has at most four
  // decimals, so taken ÷ 0,01 it is whole öre and multiplyDivideOre returns
  // it exactly: the weights and their sum are the decimal figures, not float
  // products that can tip a share across a half öre.
  const weights = placements.map((placement) => multiplyDivideOre(Math.abs(placement.net_sek), placement.vat_rate, 0.01))
  const total = sumOre(weights)
  let left = lineSek
  placements.forEach((placement, i) => {
    // The last one takes what is left, so the shares sum to the line.
    const last = i === placements.length - 1
    const share = last ? left : total === 0 ? 0 : multiplyDivideOre(lineSek, weights[i], total)
    placement.vat_sek = roundOre(placement.vat_sek + share)
    left = roundOre(left - share)
  })
}

/**
 * The country and rate of what a verifikat books, read from its accounts.
 *
 * Every sales line must sit on an account that names a country and a rate;
 * one that does not leaves the whole verifikat unplaced, and the account is
 * named so the reader can set it. A VAT line on the VAT account of a country
 * goes to that country's sales in the verifikat; on a shared VAT account it
 * goes to all of them. A VAT line with no sale to go to (the payment of last
 * quarter's OSS VAT, VAT for a country the verifikat sells nothing to) leaves
 * the verifikat unplaced: what it is the ledger does not say.
 */
function placeByAccounts(
  entry: OssEntry,
  revenueAccounts: ReadonlySet<string>,
  vatAccounts: ReadonlySet<string>,
  accountCountries: ReadonlyMap<string, OssAccountCountry>,
): LedgerPlacementResult {
  const byKey = new Map<string, LedgerPlacement>()
  const without = new Set<string>()
  const vatLines: Array<{ country: string | null; sek: number }> = []

  for (const line of entry.lines) {
    const movement = amount(line.credit_amount) - amount(line.debit_amount)
    const named = accountCountries.get(line.account_number)
    if (vatAccounts.has(line.account_number)) {
      vatLines.push({ country: named && named.country !== OSS_ALL_EU_COUNTRIES ? named.country : null, sek: movement })
    } else if (revenueAccounts.has(line.account_number)) {
      if (!named || named.vat_rate === null) {
        without.add(line.account_number)
        continue
      }
      const rate = rateKey(named.vat_rate)
      const key = `${named.country}|${rate}`
      const placement = byKey.get(key) ?? { country: named.country, vat_rate: rate, net_sek: 0, vat_sek: 0, lines: 0 }
      placement.net_sek = roundOre(placement.net_sek + movement)
      placement.lines += 1
      byKey.set(key, placement)
    }
  }
  if (without.size > 0) return { ok: false, accountsWithoutCountry: Array.from(without) }

  const placements = Array.from(byKey.values())
  if (placements.length === 0) return { ok: false, accountsWithoutCountry: [] }
  for (const line of vatLines) {
    const sales = line.country ? placements.filter((placement) => placement.country === line.country) : placements
    if (sales.length === 0) return { ok: false, accountsWithoutCountry: [] }
    shareVatLine(sales, line.sek)
  }
  return { ok: true, placements }
}

/** Whether the VAT the placed verifikat book in a row is the row's rate of their sales. */
function ledgerRateMismatch(vatRate: number, ledger: LedgerSums): boolean {
  if (ledger.lines === 0) return false
  const expected = Math.sign(ledger.net_sek) * netVat(Math.abs(ledger.net_sek), vatRate / 100)
  return Math.abs(ledger.vat_sek - expected) > VAT_CHECK_SEK_PER_LINE * ledger.lines
}

function byVoucher(a: OssUnaccountedVoucher, b: OssUnaccountedVoucher): number {
  return (
    a.entry_date.localeCompare(b.entry_date)
    || (a.voucher_series ?? '').localeCompare(b.voucher_series ?? '')
    || a.voucher_number - b.voucher_number
  )
}

/**
 * Which orders the quarter's OSS verifikat book, and what is left over.
 *
 * - A verifikat and its storno in the same quarter cancel: neither counts.
 * - From Q1 2027 a sale counts by ossSaleDay, as the books stood on the last
 *   day to declare: the return is that, less what stood on the last day of the
 *   return before. So the returns of a sale always sum to what the books say
 *   of it, however often it is reversed and booked again. A refund is counted
 *   the same way, by the quarters' own last days: it is reported when it is
 *   booked. What was booked before 2027 follows the points below.
 * - An order counts through the verifikat linked to it, or, when that one
 *   was reversed in the quarter, through the rättelse that replaced it, with
 *   the VAT split its booking was built from. An order with no split at
 *   all counts as no order: its verifikat is handled like one that books none.
 * - A verifikat reversed in a LATER quarter still counts here: in this
 *   quarter the books held it, and the storno is that later quarter's matter.
 * - An order its verifikat books on the accounts of a VAT registration in the
 *   country it is sent to is declared there: it is neither placed nor named,
 *   also on a day's verifikat that books OSS orders too.
 * - A verifikat that books no order counts through its accounts when they
 *   name a country (placeByAccounts): in this quarter, or as a correction of
 *   the quarter of the verifikat it is the storno or rättelse of.
 * - Every other verifikat on an OSS account books nothing the underlag can
 *   place and is listed in `unaccounted` with its amounts, under the warning
 *   `vouchers_without_order`: what it is (a sale, a refund, the payment of
 *   last quarter's OSS VAT) the ledger does not say.
 */
export function classifyOssBookings(input: OssClassifyInput): OssClassification {
  const { quarter, revenueAccounts, vatAccounts, entries, orders, parentBookingDates } = input
  const bounds = ossQuarterBounds(quarter.year, quarter.quarter)
  const byPayment = ossCountsByPaymentDay(bounds.start)
  const byId = new Map(entries.map((entry) => [entry.id, entry]))

  const cancelled = new Set<string>()
  for (const entry of entries) {
    if (entry.reverses_id && byId.has(entry.reverses_id)) {
      cancelled.add(entry.id)
      cancelled.add(entry.reverses_id)
    }
  }
  const correctionOf = new Map<string, OssEntry>()
  for (const entry of entries) {
    if (entry.correction_of_id) correctionOf.set(entry.correction_of_id, entry)
  }

  /** The verifikat that books an order in this quarter, following rättelser of cancelled ones. */
  const bookingEntryOf = (order: OssOrder): OssEntry | null => {
    let current = byId.get(linkedEntryId(order) ?? '') ?? null
    const seen = new Set<string>()
    while (current && cancelled.has(current.id) && !seen.has(current.id)) {
      seen.add(current.id)
      current = correctionOf.get(current.id) ?? null
    }
    return current && !cancelled.has(current.id) ? current : null
  }

  const declaredAbroad = (order: OssOrder, entryId: string): boolean => {
    const country = destinationOf(order)
    return country !== null && !!input.registrationCountries?.get(entryId)?.has(country)
  }

  /** The orders in the quarter's rows, and its refunds. bookedOn is the date of the verifikat that booked the order. */
  const booked = new Map<string, { order: OssOrder; entryId: string; bookedOn: string }>()

  const rows: OssClassification['rows'] = new Map()
  const corrections: OssClassification['corrections'] = new Map()
  const rowFor = (country: string, rate: number, supply: OrderSupply | null) => {
    const key = `${country}|${rate}|${supply ?? ''}`
    const row = rows.get(key) ?? {
      country,
      vat_rate: rate,
      supply,
      byCurrency: new Map(),
      orderIds: new Set<string>(),
      voucherIds: new Set<string>(),
      ledger: { net_sek: 0, vat_sek: 0, lines: 0 },
    }
    rows.set(key, row)
    return row
  }
  const correctionFor = (country: string, period: OssQuarterRef) => {
    const key = `${country}|${quarterKey(period)}`
    const correction = corrections.get(key) ?? {
      country,
      period,
      byCurrency: new Map(),
      orderIds: new Set<string>(),
      voucherIds: new Set<string>(),
      lateSaleIds: new Set<string>(),
    }
    corrections.set(key, correction)
    return correction
  }
  const notPlaceable: string[] = []
  const refundsWithoutOssParent: string[] = []
  const supplyNotStated: string[] = []
  const accounted = new Set<string>()
  const bookedLater: string[] = []
  // Orders with no VAT split at all: neither the store's split nor the
  // order's lines give one (bookingBreakdown is empty).
  const withoutSplit: Array<{ order: OssOrder; entryId: string }> = []
  // A day's verifikat (book-day.ts) books the store's Swedish and export
  // orders beside its OSS ones. Where an order to another EU country, or one
  // whose country cannot be read, is booked, the OSS lines are its: an order
  // sold outside the OSS beside it is not on them, and is neither placed nor
  // named.
  const booksOssOrder = new Set<string>()

  // The sales and refunds booked from 2027, by how the books stood on two days.
  const returnDay = ossDeadline(quarter.year, quarter.quarter)
  const previousEnd = isoDay(quarter.year, (quarter.quarter - 1) * 3, 0)
  const previousReturnDay = isoDay(quarter.year, (quarter.quarter - 1) * 3 + 1, 0)
  const inQuarter = (day: string) => day >= bounds.start && day <= bounds.end
  const sameQuarter = (a: string, b: string) => quarterKey(ossQuarterOf(a)) === quarterKey(ossQuarterOf(b))
  const bookingsOf = (order: OssOrder): OssBooking[] =>
    (input.bookings?.get(order.id) ?? []).filter((booking) => booking.bookedOn >= OSS_PAYMENT_DAY_FROM)
  /** The verifikat of the bookings: 1 books the order, -1 takes it back. */
  const movesOf = (bookings: readonly OssBooking[]): Array<BookedEntry & { sign: 1 | -1 }> =>
    bookings.flatMap(({ booked: entry, reversed }) => [{ ...entry, sign: 1 as const }, ...(reversed ? [{ ...reversed, sign: -1 as const }] : [])])
  // What the underlag cannot place by its order stays with its verifikat.
  const isPlaceable = (order: OssOrder): boolean =>
    destinationOf(order) !== null && !!order.exchange_rate && signedBuckets(order, order.exchange_rate).length > 0
  /** Whether it stood in the books on `day`, by the verifikat dated `lastDate` or before. */
  const stood = ({ booked: entry, reversed }: OssBooking, day: string, lastDate = day): boolean => {
    const had = ({ date, posted }: BookedEntry) => date <= lastDate && posted <= day
    return had(entry) && !(reversed && had(reversed))
  }
  /** Where the order stood booked on `day`, and the day it counts on. */
  const stoodOn = (order: OssOrder, day: string, lastDate = day) => {
    const booking = bookingsOf(order)
      .find((candidate) => stood(candidate, day, lastDate) && !declaredAbroad(order, candidate.booked.entryId))
    if (!booking) return null
    const { bookedOn, booked: { entryId } } = booking
    const saleDay = order.row_type === 'order' ? ossSaleDay(order, bookedOn) : bookedOn
    return { order, entryId, bookedOn, saleDay }
  }
  /** What the quarter's own verifikat book of the order. */
  const inLedger = (order: OssOrder): number =>
    movesOf(bookingsOf(order))
      .reduce((sum, move) => sum + (inQuarter(move.date) && !declaredAbroad(order, move.entryId) ? move.sign : 0), 0)
  const correct = (order: OssOrder, saleDay: string, sign: 1 | -1) => {
    const correction = correctionFor(destinationOf(order)!, ossQuarterOf(saleDay))
    if (order.row_type === 'order') correction.lateSaleIds.add(order.id)
    for (const { net, vat, net_sek, vat_sek } of signedBuckets(order, order.exchange_rate!)) {
      addAmounts(correction, { orderId: order.id }, order.currency.toUpperCase(), {
        net: sign * net, vat: sign * vat, net_sek: sign * net_sek, vat_sek: sign * vat_sek,
      })
    }
  }
  const byBooking = orders.filter((order) => bookingsOf(order).length > 0 && isPlaceable(order))
  const countedByBooking = new Set(byBooking.map((order) => order.id))
  /** The day each of the sales counts on, in this return or an earlier one. */
  const saleDays = new Map<string, string>()
  const saleDayOf = (orderId: string): string | null => {
    if (countedByBooking.has(orderId)) return saleDays.get(orderId) ?? null
    // Not placed by the order, it counts on the date of its verifikat.
    const sale = orders.find((order) => order.id === orderId)
    if (sale && bookingsOf(sale).length > 0) return stoodOn(sale, returnDay)?.bookedOn ?? null
    return parentBookingDates.get(orderId) ?? null
  }

  for (const order of byBooking) {
    for (const { entryId } of movesOf(bookingsOf(order))) {
      if (declaredAbroad(order, entryId)) continue
      accounted.add(entryId)
      booksOssOrder.add(entryId)
    }
    if (order.row_type === 'refund') continue
    const stands = stoodOn(order, returnDay)
    const now = stands && stands.saleDay <= bounds.end ? stands : null
    const declared = stoodOn(order, previousReturnDay)
    const before = declared && declared.saleDay < bounds.start ? declared : null
    const unchanged = !!now && !!before && sameQuarter(now.saleDay, before.saleDay)
    if (now && inQuarter(now.saleDay)) booked.set(order.id, now)
    else if (now && !unchanged) correct(order, now.saleDay, 1)
    if (before && !unchanged) correct(order, before.saleDay, -1)
    const counts = now ?? before
    if (counts) saleDays.set(order.id, counts.saleDay)

    const inRows = booked.has(order.id)
    const corrected = !unchanged && (!!before || (!!now && !inRows))
    if (corrected || inLedger(order) !== (inRows ? 1 : 0)) bookedLater.push(order.order_number)
  }
  for (const order of byBooking) {
    if (order.row_type !== 'refund') continue
    const now = stoodOn(order, returnDay, bounds.end)
    const before = stoodOn(order, previousReturnDay, previousEnd)
    if (inLedger(order) !== (now ? 1 : 0) - (before ? 1 : 0)) bookedLater.push(order.order_number)
    if (now && !before) booked.set(order.id, now)
    if (now || !before) continue
    // Taken back: the sale's quarter gets back what the refund took off it.
    const saleDay = saleDayOf(order.parent_order_id ?? '')
    if (saleDay && saleDay < bounds.start) correct(order, saleDay, -1)
    else refundsWithoutOssParent.push(order.order_number)
  }

  /** What a verifikat books on the OSS accounts, credit minus debit. */
  const voucherOf = (entry: OssEntry): OssUnaccountedVoucher => {
    let net = 0
    let vat = 0
    for (const line of entry.lines) {
      const movement = amount(line.credit_amount) - amount(line.debit_amount)
      if (vatAccounts.has(line.account_number)) vat += movement
      else if (revenueAccounts.has(line.account_number)) net += movement
    }
    return {
      journal_entry_id: entry.id,
      voucher_series: entry.voucher_series,
      voucher_number: entry.voucher_number,
      entry_date: entry.entry_date,
      description: entry.description,
      net_sek: roundOre(net),
      vat_sek: roundOre(vat),
    }
  }

  const accountsWithoutCountry = new Set<string>()
  const unaccounted: OssUnaccountedVoucher[] = []
  const carriesVat = (order: OssOrder) =>
    // The order's own total too: the split can be missing, or have lost its VAT.
    bookingBreakdown(order).some((bucket) => bucket.tax !== 0) || amount(order.total_tax) !== 0
  // Posted since the return before, with a date in a quarter it was due for:
  // an order the underlag does not take from one return to the next is named.
  for (const order of orders) {
    if (!destinationOf(order) || !carriesVat(order)) continue
    const outside = (input.bookings?.get(order.id) ?? [])
      .filter((booking) => booking.bookedOn < OSS_PAYMENT_DAY_FROM || !countedByBooking.has(order.id))
    const late = movesOf(outside)
      .filter(({ entryId, date, posted }) =>
        date < bounds.start && posted > previousReturnDay && posted <= returnDay && !declaredAbroad(order, entryId))
      .reduce((sum, move) => sum + move.sign, 0)
    if (late !== 0) bookedLater.push(order.order_number)
  }

  /** What a day's verifikat books beside the orders that still name it, on the quarter of its date. */
  let restPlaced = false
  const placeRest = (entry: OssEntry, held: OssOrder[], sign: 1 | -1, period: OssQuarterRef) => {
    const rest = new Map<string, { country: string; vat_rate: number; net: number; vat: number }>()
    const add = (country: string, rate: number, net: number, vat: number) => {
      const key = `${country}|${rate}`
      const sum = rest.get(key) ?? { country, vat_rate: rate, net: 0, vat: 0 }
      rest.set(key, { ...sum, net: roundOre(sum.net + net), vat: roundOre(sum.vat + vat) })
    }
    const placed = placeByAccounts(entry, revenueAccounts, vatAccounts, input.accountCountries)
    if (placed.ok) for (const { country, vat_rate, net_sek, vat_sek } of placed.placements) add(country, vat_rate, net_sek, vat_sek)
    else {
      for (const account of placed.accountsWithoutCountry) accountsWithoutCountry.add(account)
      const { net_sek, vat_sek } = voucherOf(entry)
      add('', 0, net_sek, vat_sek)
    }
    for (const order of held) {
      for (const { rate, net_sek, vat_sek } of signedBuckets(order, order.exchange_rate!)) {
        if (placed.ok) add(destinationOf(order)!, rate, -sign * net_sek, -sign * vat_sek)
        else add('', 0, -sign * net_sek, -sign * vat_sek)
      }
    }
    for (const { country, vat_rate, net, vat } of rest.values()) {
      // Within the rounding of the orders in kronor.
      if (Math.abs(net) < 1 && Math.abs(vat) < 1) continue
      const sums = { net, vat, net_sek: net, vat_sek: vat }
      if (placed.ok) restPlaced = true
      if (!placed.ok) unaccounted.push({ ...voucherOf(entry), net_sek: net, vat_sek: vat })
      else if (quarterKey(period) === quarterKey(quarter)) addAmounts(rowFor(country, vat_rate, null), { voucherId: entry.id }, LEDGER_CURRENCY, sums)
      else addAmounts(correctionFor(country, period), { voucherId: entry.id }, LEDGER_CURRENCY, sums)
    }
  }
  // A day's verifikat reversed with nothing in its place counts like an order:
  // as it stood on the last day to declare, less as it stood on the one before.
  const releasedIds = new Set<string>()
  for (const booking of input.releasedVouchers ?? []) {
    const { bookedOn, booked: { entryId }, reversed } = booking
    if (bookedOn < OSS_PAYMENT_DAY_FROM || !reversed) continue
    const held = byBooking.filter((order) =>
      !declaredAbroad(order, entryId) && bookingsOf(order).some((held) => held.booked.entryId === entryId))
    const find = (id: string) => byId.get(id) ?? input.entriesOutside?.find((entry) => entry.id === id)
    const now = bookedOn <= bounds.end && stood(booking, returnDay)
    const before = bookedOn < bounds.start && stood(booking, previousReturnDay)
    const entry = now === before ? undefined : find(now ? entryId : reversed.entryId)
    if (entry) placeRest(entry, held, now ? 1 : -1, ossQuarterOf(bookedOn))
    releasedIds.add(entryId)
    accounted.add(entryId)
    accounted.add(reversed.entryId)
  }

  bookedLater.push(...(input.changedInside ?? []))

  // Every other order counts on the date of its verifikat.
  for (const order of orders) {
    if (countedByBooking.has(order.id)) continue
    const linked = byId.get(linkedEntryId(order) ?? '')
    const entry = bookingEntryOf(order)
    if (!linked || !entry || releasedIds.has(linked.id) || declaredAbroad(order, entry.id)) continue
    booked.set(order.id, { order, entryId: entry.id, bookedOn: linked.entry_date })
    // Paid in an earlier quarter, and without what it takes to move it there.
    if (
      byPayment && order.row_type === 'order' && destinationOf(order) && carriesVat(order)
      && ossSaleDay(order, linked.entry_date) < bounds.start
    ) bookedLater.push(order.order_number)
  }
  for (const { order, entryId } of booked.values()) {
    if (!soldOutsideOss(order)) booksOssOrder.add(entryId)
  }

  for (const { order, entryId } of booked.values()) {
    if (soldOutsideOss(order) && booksOssOrder.has(entryId)) continue
    const country = destinationOf(order)
    const sekRate = order.exchange_rate
    if (!country || !sekRate) {
      accounted.add(entryId)
      notPlaceable.push(order.order_number)
      continue
    }
    const currency = order.currency.toUpperCase()

    // A refund of a sale declared in an earlier quarter corrects that
    // quarter; a refund of a sale in this quarter nets into it.
    let corrects: OssQuarterRef | null = null
    if (order.row_type === 'refund') {
      const parentId = order.parent_order_id ?? ''
      if (!booked.has(parentId)) {
        const parentDate = saleDayOf(parentId)
        if (!parentDate || parentDate >= bounds.start) {
          accounted.add(entryId)
          refundsWithoutOssParent.push(order.order_number)
          continue
        }
        corrects = ossQuarterOf(parentDate)
      }
    }

    // No split at all: the verifikat is never counted as if the order
    // explained it. A split at 0 % only is a split, with no VAT to declare.
    if (bookingBreakdown(order).length === 0) {
      withoutSplit.push({ order, entryId })
      continue
    }
    accounted.add(entryId)
    // A refund takes its order's answer, not its own row's, so it nets into
    // the row its sale is on: the two rows are stored at different times, and
    // one can hold an answer that the other does not. A sale without a split
    // is placed by its accounts (below), on the row that states neither.
    const sale = booked.get(order.parent_order_id ?? '')?.order ?? order
    const supply = bookingBreakdown(sale).length > 0 ? orderSupplyOf(sale) : null
    const buckets = signedBuckets(order, sekRate)
    for (const bucket of buckets) {
      if (!corrects) addAmounts(rowFor(country, bucket.rate, supply), { orderId: order.id }, currency, bucket)
      else addAmounts(correctionFor(country, corrects), { orderId: order.id }, currency, bucket)
    }
    if (!corrects && supply === null && buckets.length > 0) supplyNotStated.push(order.order_number)
  }
  // Never left out in silence: the verifikat of an order without a split
  // stays unaccounted, so it is placed by its accounts or listed under
  // vouchers_without_order. When another order already accounts for the
  // same verifikat, the order is named as not placeable instead.
  for (const { order, entryId } of withoutSplit) {
    if (accounted.has(entryId)) notPlaceable.push(order.order_number)
  }
  // The same when a verifikat of an earlier quarter is reversed: the orders
  // beside it are taken back one by one, and this one cannot be.
  for (const order of orders) {
    if (countedByBooking.has(order.id) || booked.has(order.id) || soldOutsideOss(order) || !carriesVat(order)) continue
    const moves = movesOf(bookingsOf(order).filter((booking) => booking.bookedOn < bounds.start))
    if (moves.some((move) => inQuarter(move.date) && accounted.has(move.entryId))) notPlaceable.push(order.order_number)
  }

  // A verifikat no order books is placed by the country its accounts name.
  const refundVouchers: OssUnaccountedVoucher[] = []
  for (const entry of entries) {
    if (cancelled.has(entry.id) || accounted.has(entry.id)) continue
    const placed = placeByAccounts(entry, revenueAccounts, vatAccounts, input.accountCountries)
    if (!placed.ok) {
      for (const account of placed.accountsWithoutCountry) accountsWithoutCountry.add(account)
      continue
    }

    // The storno or rättelse of a verifikat dated before the quarter corrects
    // the quarter that verifikat was declared in. One whose original cannot
    // be read stays outside: which quarter it belongs to is unknown.
    let corrects: OssQuarterRef | null = null
    const linkedId = entry.reverses_id ?? entry.correction_of_id
    if (linkedId && !byId.has(linkedId)) {
      const linkedDate = input.bookedOn?.get(entry.reverses_id ? linkedId : entry.id) ?? input.linkedEntryDates.get(linkedId)
      if (!linkedDate) continue
      if (linkedDate < bounds.start) corrects = ossQuarterOf(linkedDate)
    }

    accounted.add(entry.id)
    for (const placement of placed.placements) {
      const sums = {
        net: placement.net_sek,
        vat: placement.vat_sek,
        net_sek: placement.net_sek,
        vat_sek: placement.vat_sek,
      }
      if (corrects) {
        addAmounts(correctionFor(placement.country, corrects), { voucherId: entry.id }, LEDGER_CURRENCY, sums)
        continue
      }
      // An account names a country and a rate, not whether the sale is
      // goods or services.
      const row = rowFor(placement.country, placement.vat_rate, null)
      addAmounts(row, { voucherId: entry.id }, LEDGER_CURRENCY, sums)
      row.ledger.net_sek = roundOre(row.ledger.net_sek + placement.net_sek)
      row.ledger.vat_sek = roundOre(row.ledger.vat_sek + placement.vat_sek)
      row.ledger.lines += placement.lines
    }
    // A refund booked as a verifikat of its own: nothing links it to the sale.
    if (!corrects) {
      const voucher = voucherOf(entry)
      if (voucher.net_sek < 0) refundVouchers.push(voucher)
    }
  }

  let ledgerVatSek = 0
  for (const entry of entries) {
    const voucher = voucherOf(entry)
    ledgerVatSek += voucher.vat_sek
    if (cancelled.has(entry.id) || accounted.has(entry.id)) continue
    unaccounted.push(voucher)
  }
  unaccounted.sort(byVoucher)
  refundVouchers.sort(byVoucher)

  const warnings: OssUnderlagWarning[] = []
  const unbooked: string[] = []
  const hidden: string[] = []
  const foreignNotOss: string[] = []
  const handledElsewhere = (order: OssOrder) => !!order.manually_booked_at || !!order.invoice_id || !!order.legacy_transaction_id
  // A verifikat reversed in a later quarter still books the order here.
  const isUnbooked = (order: OssOrder) => {
    const linked = linkedEntryId(order)
    return !linked || (!!input.releasedEntryIds?.has(linked) && !booked.has(order.id))
  }
  for (const order of input.quarterOrders) {
    if (!destinationOf(order)) continue
    const linked = linkedEntryId(order)
    const vatBuckets = bookingBreakdown(order).filter((bucket) => bucket.tax !== 0)
    const otherDate = linked ? input.otherEntryDates?.get(linked) : undefined
    if (!linked || isUnbooked(order)) {
      // One held for booking by hand is stored as not paid, though it is.
      const paid = order.is_paid || order.status === WEBSHOP_ORDER_HELD_STATUS
      if (paid && !handledElsewhere(order) && carriesVat(order)) {
        ;(order.hidden_at ? hidden : unbooked).push(order.order_number)
      }
    } else if (otherDate) {
      // On the OSS accounts, in another quarter. Paid in this one and not in
      // its rows: a correction of it in the quarter it is booked, or an order
      // without what it takes to move it here.
      if (order.row_type === 'order' && order.paid_date && otherDate > bounds.end && !booked.has(order.id) && carriesVat(order)
        && !declaredAbroad(order, input.replacedBy?.get(linked) ?? linked)) {
        bookedLater.push(order.order_number)
      }
    } else if (
      !byId.has(linked)
      && !countedByBooking.has(order.id)
      && !declaredAbroad(order, input.replacedBy?.get(linked) ?? linked)
      && vatBuckets.some((bucket) => !isSwedishRate(bucket.rate))
    ) {
      foreignNotOss.push(order.order_number)
    }
  }

  const undecided: OssClassification['undecided'] = []
  const undecidedWithoutSplit: string[] = []
  const quarterIndex = (day: string) => {
    const { year, quarter: q } = ossQuarterOf(day)
    return year * 4 + q
  }
  const here = quarterIndex(bounds.start)
  // `orders` too: one the lists above do not hold (another store) is asked
  // about where it counts.
  const datedOrders: OssOrder[] = byPayment ? [...orders, ...input.quarterOrders, ...(input.openOrders ?? [])] : []
  for (const order of new Map(datedOrders.map((order) => [order.id, order])).values()) {
    if (!destinationOf(order) || order.row_type === 'refund') continue
    let bookedOn: string | null = null
    if (isUnbooked(order)) {
      if (handledElsewhere(order) || order.hidden_at) continue
      if (!order.paid_date && isCancelledInStore({ row_type: order.row_type, status: order.status })) continue
    } else {
      const linked = linkedEntryId(order)!
      bookedOn = booked.get(order.id)?.bookedOn
        ?? bookingsOf(order).find((booking) => !booking.reversed)?.bookedOn
        ?? input.otherEntryDates?.get(linked) ?? null
      // Not on the OSS accounts, or declared in the country it is sent to.
      if (!bookedOn || declaredAbroad(order, input.replacedBy?.get(linked) ?? linked)) continue
    }
    // Delivered no earlier than it was placed, and counted no later than it
    // was paid. One booked and not paid is taken as delivered by the end of
    // the next quarter: the row is frozen, so no payment will say.
    // Paid before 2027 it counts on the date of its verifikat, as before.
    const paidBefore = !!order.paid_date && order.paid_date < OSS_PAYMENT_DAY_FROM
    const first = quarterIndex(paidBefore && order.order_date < OSS_PAYMENT_DAY_FROM ? OSS_PAYMENT_DAY_FROM : order.order_date)
    const last = order.paid_date ? quarterIndex(order.paid_date) : bookedOn ? quarterIndex(bookedOn) + 1 : Infinity
    const counts = bookedOn ? quarterIndex(ossSaleDay(order, bookedOn)) : null
    const settled = counts === null ? first === last : first > last || (first === last && counts === first)
    if (settled || !((here >= first && here <= last) || here === counts)) continue
    const buckets = signedBuckets(order, order.exchange_rate ?? 0)
    if (buckets.length === 0 && carriesVat(order)) undecidedWithoutSplit.push(order.order_number)
    for (const bucket of buckets) {
      undecided.push({
        webshop_order_id: order.id,
        order_number: order.order_number,
        country: destinationOf(order)!,
        supply: orderSupplyOf(order),
        vat_rate: bucket.rate,
        order_date: order.order_date,
        paid_date: order.paid_date,
        counted: booked.has(order.id),
        currency: order.currency.toUpperCase(),
        net: bucket.net,
        vat: bucket.vat,
      })
    }
  }
  undecided.sort((a, b) =>
    a.order_date.localeCompare(b.order_date) || a.order_number.localeCompare(b.order_number) || a.vat_rate - b.vat_rate)

  if (unbooked.length > 0) warnings.push(warning('unbooked_orders', unbooked))
  if (hidden.length > 0) warnings.push(warning('hidden_orders', hidden))
  if (foreignNotOss.length > 0) warnings.push(warning('foreign_vat_not_oss', foreignNotOss))
  if (notPlaceable.length > 0) warnings.push(warning('orders_not_placeable', notPlaceable))
  if (refundsWithoutOssParent.length > 0) warnings.push(warning('refund_parent_not_oss', refundsWithoutOssParent))
  if (unaccounted.length > 0) warnings.push(warning('vouchers_without_order'))
  if (refundVouchers.length > 0) warnings.push(warning('refund_vouchers_netted'))
  if (bookedLater.length > 0 || restPlaced || input.changedInside) {
    warnings.push(warning('booked_in_later_quarter', Array.from(new Set(bookedLater))))
  }
  const asked = [...undecided.map((order) => order.order_number), ...undecidedWithoutSplit]
  if (asked.length > 0) warnings.push(warning('delivery_day_unknown', asked))

  return {
    rows,
    corrections,
    unaccounted,
    refundVouchers,
    undecided,
    supplyNotStated,
    accountsWithoutCountry: Array.from(accountsWithoutCountry).sort(),
    ledgerVatSek: roundOre(ledgerVatSek),
    warnings,
  }
}

/** The (currency, day) pairs whose ECB rate the classification needs. */
export function ossRateNeeds(classification: OssClassification, quarter: OssQuarterRef): Array<{ currency: string; date: string }> {
  const needs = new Map<string, { currency: string; date: string }>()
  const add = (currency: string, ref: OssQuarterRef) => {
    const date = ossQuarterBounds(ref.year, ref.quarter).end
    needs.set(`${currency}|${date}`, { currency, date })
  }
  for (const row of classification.rows.values()) for (const currency of row.byCurrency.keys()) add(currency, quarter)
  for (const order of classification.undecided) add(order.currency, quarter)
  for (const correction of classification.corrections.values()) {
    for (const currency of correction.byCurrency.keys()) add(currency, correction.period)
  }
  return Array.from(needs.values()).sort((a, b) => a.date.localeCompare(b.date) || a.currency.localeCompare(b.currency))
}

// ---------------------------------------------------------------------------
// Conversion to euro (pure)
// ---------------------------------------------------------------------------

function toEur(byCurrency: Map<string, CurrencyAmounts>, date: string, rates: ReadonlyMap<string, EcbRateLookup>) {
  let net = 0
  let vat = 0
  for (const sums of byCurrency.values()) {
    const lookup = rates.get(`${sums.currency}|${date}`)
    const rate = lookup?.ok ? lookup.rate?.rate : undefined
    if (!rate) return null
    net += sums.net / rate
    vat += sums.vat / rate
  }
  return { net: roundOre(net), vat: roundOre(vat) }
}

/**
 * The most orders `supply_not_stated` names. Above it the warning names none:
 * such a quarter (a store that never says) is split from the store's own
 * report, not order by order.
 */
const NAMED_ORDERS_MAX = 100

/** A country's rows: goods, then services, then the rows that state neither. */
const SUPPLY_ORDER: ReadonlyArray<OrderSupply | null> = ['goods', 'services', null]

function sumOf(values: Array<number | null>): number | null {
  if (values.some((value) => value === null)) return null
  return roundOre(values.reduce<number>((total, value) => total + (value ?? 0), 0))
}

/**
 * The underlag from a classification and the ECB rates it needs (keyed
 * currency|date). `accounts` is what the chart says about the OSS accounts
 * (ossAccountsOf); the amounts do not depend on it.
 */
export function finalizeOssUnderlag(
  quarter: OssQuarterRef,
  classification: OssClassification,
  rates: ReadonlyMap<string, EcbRateLookup>,
  accounts: OssAccount[] = [],
): OssUnderlag {
  const bounds = ossQuarterBounds(quarter.year, quarter.quarter)

  const rows: OssUnderlagRow[] = Array.from(classification.rows.values())
    .map((row) => {
      const eur = toEur(row.byCurrency, bounds.end, rates)
      const sums = Array.from(row.byCurrency.values())
      return {
        country: row.country,
        supply: row.supply,
        vat_rate: row.vat_rate,
        net_eur: eur?.net ?? null,
        vat_eur: eur?.vat ?? null,
        net_sek: roundOre(sums.reduce((total, s) => total + s.net_sek, 0)),
        vat_sek: roundOre(sums.reduce((total, s) => total + s.vat_sek, 0)),
        order_count: row.orderIds.size,
        voucher_count: row.voucherIds.size,
        rate_mismatch: ledgerRateMismatch(row.vat_rate, row.ledger),
      }
    })
    .sort(
      (a, b) =>
        a.country.localeCompare(b.country)
        || SUPPLY_ORDER.indexOf(a.supply) - SUPPLY_ORDER.indexOf(b.supply)
        || a.vat_rate - b.vat_rate,
    )

  const corrections: OssUnderlagCorrection[] = Array.from(classification.corrections.values())
    .map((correction) => {
      const { end } = ossQuarterBounds(correction.period.year, correction.period.quarter)
      const eur = toEur(correction.byCurrency, end, rates)
      const sums = Array.from(correction.byCurrency.values())
      return {
        country: correction.country,
        period: { ...correction.period, label: quarterLabel(correction.period) },
        vat_eur: eur?.vat ?? null,
        vat_sek: roundOre(sums.reduce((total, s) => total + s.vat_sek, 0)),
        refund_count: correction.orderIds.size - correction.lateSaleIds.size,
        ...(correction.lateSaleIds.size > 0 ? { order_count: correction.lateSaleIds.size } : {}),
        voucher_count: correction.voucherIds.size,
      }
    })
    .sort((a, b) => quarterKey(a.period).localeCompare(quarterKey(b.period)) || a.country.localeCompare(b.country))

  const undecidedOrders: OssUndecidedOrder[] = classification.undecided.map(({ currency, net, vat, ...order }) => {
    const eur = toEur(new Map([[currency, { currency, net, vat, net_sek: 0, vat_sek: 0 }]]), bounds.end, rates)
    return { ...order, net_eur: eur?.net ?? null, vat_eur: eur?.vat ?? null }
  })

  const rateList: OssEuroRate[] = ossRateNeeds(classification, quarter).map(({ currency, date }) => {
    const lookup = rates.get(`${currency}|${date}`)
    const rate = lookup?.ok ? lookup.rate : null
    return {
      currency,
      for_date: date,
      rate: rate?.rate ?? null,
      rate_date: rate?.date ?? null,
      unavailable: !rate,
    }
  })

  const warnings = [...classification.warnings]
  if (rows.some((row) => row.supply === null)) {
    const toSplit = new Set(classification.supplyNotStated)
    warnings.push(warning('supply_not_stated', toSplit.size <= NAMED_ORDERS_MAX ? Array.from(toSplit) : []))
  }
  if (rows.some((row) => row.rate_mismatch)) warnings.push(warning('vat_rate_mismatch'))
  if (rateList.some((rate) => rate.unavailable)) warnings.push(warning('rate_unavailable'))

  // A nil return only when nothing says otherwise. Empty rows are not enough:
  // a sale booked by hand on the OSS accounts has no order to take country
  // and rate from, so it reaches `unaccounted` and the ledger total but never
  // a row, and answering "nothing to declare" beside it invites a nil return
  // for a quarter with OSS VAT in the books (crm#1902). Every classification
  // warning names something left outside the underlag; the ledger total
  // catches what no warning names.
  const nilReturn =
    rows.length === 0
    && corrections.length === 0
    && classification.unaccounted.length === 0
    && classification.warnings.length === 0
    && classification.ledgerVatSek === 0

  return {
    period: { ...quarter, ...bounds, label: quarterLabel(quarter), deadline: ossDeadline(quarter.year, quarter.quarter) },
    rows,
    corrections,
    totals: {
      net_eur: sumOf(rows.map((row) => row.net_eur)),
      vat_eur: sumOf(rows.map((row) => row.vat_eur)),
      corrections_vat_eur: sumOf(corrections.map((correction) => correction.vat_eur)),
      net_sek: roundOre(rows.reduce((total, row) => total + row.net_sek, 0)),
      vat_sek: roundOre(rows.reduce((total, row) => total + row.vat_sek, 0)),
      corrections_vat_sek: roundOre(corrections.reduce((total, correction) => total + correction.vat_sek, 0)),
    },
    rates: rateList,
    ledger_vat_sek: classification.ledgerVatSek,
    unaccounted: classification.unaccounted,
    refund_vouchers: classification.refundVouchers,
    undecided_orders: undecidedOrders,
    accounts,
    warnings,
    nil_return: nilReturn,
  }
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

const EU_DESTINATIONS = EU_COUNTRIES.map((country) => country.code).filter((code) => code !== 'SE')

const ID_CHUNK = 100

/** A chart account as the underlag reads it. */
export interface OssChartAccount {
  account_number: string
  account_name: string
  /** The country the account names, or null. */
  country: string | null
  /** Percent, or null. */
  vat_rate: number | null
}

interface OssChartRow {
  account_number: string
  account_name: string | null
  oss_country: string | null
  oss_vat_rate: number | string | null
}

function chartAccount(row: OssChartRow): OssChartAccount {
  return {
    account_number: row.account_number,
    account_name: row.account_name ?? '',
    country: row.oss_country ?? null,
    // numeric(5,2) arrives as a number or, from some drivers, as text.
    vat_rate: row.oss_vat_rate == null ? null : Number(row.oss_vat_rate),
  }
}

/** A name that says the account holds VAT. */
const VAT_ACCOUNT_NAME = /moms|\bvat\b/i

/**
 * The OSS accounts a reader sets the country on. A company places sales by
 * account once a sales account names its country or a verifikat in
 * `unaccounted` waits for one. It then gets every sales account with VAT
 * code OSS, whatever quarter is open, so an account is set up once and not
 * only in a quarter it was used in, and the VAT accounts whose name states a
 * country (a VAT account that names none is not read as OSS VAT, so the
 * sales booked with it would show no VAT). A company that places every sale
 * by its order gets none of them.
 */
export function ossAccountsOf(input: {
  /** Class 3 accounts with VAT code OSS. */
  salesAccounts: readonly OssChartAccount[]
  /** 26xx accounts other than 2650. */
  vatAccounts: readonly OssChartAccount[]
  /** VAT accounts read as OSS VAT whatever they name: the OSS output VAT account and those country rules name. */
  ossVatAccounts: ReadonlySet<string>
  accountsWithoutCountry: readonly string[]
}): OssAccount[] {
  const waitedFor = new Set(input.accountsWithoutCountry)
  const namesCountry = (account: OssChartAccount) => account.country !== null && account.vat_rate !== null
  const placesByAccount = input.salesAccounts.some(
    (account) => namesCountry(account) || waitedFor.has(account.account_number),
  )
  const accounts: OssAccount[] = []

  for (const account of input.salesAccounts) {
    if (!placesByAccount) break
    const named = namesCountry(account)
    const suggested = named ? null : suggestOssAccount(account.account_name)
    accounts.push({
      account_number: account.account_number,
      account_name: account.account_name,
      kind: 'sales',
      country: named ? account.country : null,
      vat_rate: named ? account.vat_rate : null,
      suggested_country: suggested?.country ?? null,
      suggested_vat_rate: suggested?.vat_rate ?? null,
      blocks_vouchers: !named && waitedFor.has(account.account_number),
    })
  }

  for (const account of input.vatAccounts) {
    let suggestedCountry: string | null = null
    if (account.country === null) {
      if (!placesByAccount || input.ossVatAccounts.has(account.account_number)) continue
      if (!VAT_ACCOUNT_NAME.test(account.account_name)) continue
      suggestedCountry = suggestOssAccount(account.account_name).country
      if (!suggestedCountry) continue
    }
    accounts.push({
      account_number: account.account_number,
      account_name: account.account_name,
      kind: 'vat',
      country: account.country,
      vat_rate: null,
      suggested_country: suggestedCountry,
      suggested_vat_rate: null,
      blocks_vouchers: false,
    })
  }

  return accounts.sort((a, b) => a.account_number.localeCompare(b.account_number))
}

/**
 * The country of each VAT account that the OSS country rules name for one
 * country only: a rule "Germany books its VAT on this account" says whose VAT
 * the account holds, also for a verifikat that books no order. An account the
 * rules name for several countries, or for the EU catch-all, is shared and
 * absent here.
 */
export function ruleVatAccountCountries(ruleCountries: ReadonlyMap<string, ReadonlySet<string>>): Map<string, string> {
  const countries = new Map<string, string>()
  for (const [account, named] of ruleCountries) {
    if (named.size !== 1) continue
    const [country] = named
    if (isOtherEuCountry(country)) countries.set(account, country)
  }
  return countries
}

/**
 * The company's OSS accounts and the country each names. Revenue: VAT code
 * OSS, or named by an OSS country rule. VAT: the OSS output VAT account,
 * those OSS country rules name, and every 26xx account that names a country.
 * A VAT account takes its country from its own row, else from the country
 * rules when they name it for one country; with neither it is shared. An
 * account of a VAT registration in another country is never one of them, also
 * when a country rule books orders on it: its sales are declared there.
 */
async function loadOssAccounts(supabase: SupabaseClient, companyId: string) {
  const revenueAccounts = new Set<string>()
  const vatAccounts = new Set<string>([OSS_VAT_ACCOUNT])
  const accountCountries = new Map<string, OssAccountCountry>()

  const { data: treated, error: chartError } = await supabase
    .from('chart_of_accounts')
    .select('account_number, account_name, oss_country, oss_vat_rate')
    .eq('company_id', companyId)
    .eq('default_vat_treatment', 'oss')
  if (chartError) throw new Error(`chart_of_accounts read failed: ${chartError.message}`)
  const salesChart = ((treated ?? []) as OssChartRow[]).map(chartAccount)
  for (const account of salesChart) {
    revenueAccounts.add(account.account_number)
    if (account.country !== null && account.vat_rate !== null) {
      accountCountries.set(account.account_number, { country: account.country, vat_rate: account.vat_rate })
    }
  }

  // Class 26 is a few dozen rows per company; isVatBoxAccount picks the
  // ones that can hold OSS VAT.
  const { data: class26, error: vatChartError } = await supabase
    .from('chart_of_accounts')
    .select('account_number, account_name, oss_country, oss_vat_rate')
    .eq('company_id', companyId)
    .like('account_number', '26%')
  if (vatChartError) throw new Error(`chart_of_accounts read failed: ${vatChartError.message}`)
  const registeredAbroad = await fetchRegisteredVatAccounts(supabase, companyId)
  const vatChart = ((class26 ?? []) as OssChartRow[])
    .filter((row) => isVatBoxAccount(row.account_number) && !registeredAbroad.has(row.account_number))
    .map(chartAccount)
  for (const account of vatChart) {
    if (account.country === null) continue
    vatAccounts.add(account.account_number)
    accountCountries.set(account.account_number, { country: account.country, vat_rate: null })
  }

  const { data: stores, error: storeError } = await supabase
    .from('webshop_store_settings')
    .select('country_account_rules')
    .eq('company_id', companyId)
  if (storeError) throw new Error(`webshop_store_settings read failed: ${storeError.message}`)
  const ruleCountries = new Map<string, Set<string>>()
  for (const store of (stores ?? []) as Array<{ country_account_rules: WebshopCountryAccountRule[] | null }>) {
    for (const rule of store.country_account_rules ?? []) {
      if (rule.mode !== 'accounts' || !isOssRule(rule)) continue
      revenueAccounts.add(rule.revenue_account)
      if (!rule.vat_account) continue
      vatAccounts.add(rule.vat_account)
      const countries = ruleCountries.get(rule.vat_account) ?? new Set<string>()
      countries.add(rule.country.toUpperCase())
      ruleCountries.set(rule.vat_account, countries)
    }
  }
  for (const [account, country] of ruleVatAccountCountries(ruleCountries)) {
    // What the account itself names wins over what the rules say about it.
    if (!accountCountries.has(account)) accountCountries.set(account, { country, vat_rate: null })
  }
  for (const account of registeredAbroad.keys()) {
    revenueAccounts.delete(account)
    vatAccounts.delete(account)
  }
  return { revenueAccounts, vatAccounts, accountCountries, salesChart, vatChart, registeredAbroad }
}

/** The countries whose VAT registration accounts each of the verifikat books on. */
async function loadRegistrationCountries(
  supabase: SupabaseClient,
  registeredAbroad: ReadonlyMap<string, string>,
  entryIds: string[],
): Promise<Map<string, Set<string>>> {
  const countries = new Map<string, Set<string>>()
  if (registeredAbroad.size === 0) return countries
  const lines = await fetchLinesByEntryIds<{ id: string; journal_entry_id: string; account_number: string }>(
    supabase,
    entryIds,
    'id, journal_entry_id, account_number',
    (query) => query.in('account_number', Array.from(registeredAbroad.keys())),
  )
  for (const line of lines) {
    const booked = countries.get(line.journal_entry_id) ?? new Set<string>()
    booked.add(registeredAbroad.get(line.account_number)!)
    countries.set(line.journal_entry_id, booked)
  }
  return countries
}

/**
 * For each of the verifikat a rättelse has replaced: the one that stands now,
 * through rättelser of rättelser. An order keeps its link to the first one.
 */
async function loadReplacements(
  supabase: SupabaseClient,
  companyId: string,
  entryIds: string[],
): Promise<Map<string, string>> {
  const replacedBy = new Map<string, string>()
  let originals = new Map(entryIds.map((id) => [id, id]))
  for (let hop = 0; hop < MAX_CHAIN_WALK && originals.size > 0; hop++) {
    const next = new Map<string, string>()
    for (const chunk of chunks(Array.from(originals.keys()), ID_CHUNK)) {
      const { data, error } = await supabase
        .from('journal_entries')
        .select('id, correction_of_id')
        .eq('company_id', companyId)
        .in('status', ['posted', 'reversed'])
        .in('correction_of_id', chunk)
      if (error) throw new Error(`journal_entries read failed: ${error.message}`)
      for (const entry of (data ?? []) as Array<{ id: string; correction_of_id: string }>) {
        const original = originals.get(entry.correction_of_id)!
        replacedBy.set(original, entry.id)
        next.set(entry.id, original)
      }
    }
    originals = next
  }
  return replacedBy
}

/** The date of each of the verifikat, for the ones that exist. */
async function loadEntryDates(supabase: SupabaseClient, companyId: string, entryIds: string[]): Promise<Map<string, string>> {
  const dates = new Map<string, string>()
  for (const chunk of chunks(entryIds, ID_CHUNK)) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, entry_date')
      .eq('company_id', companyId)
      .in('status', ['posted', 'reversed'])
      .in('id', chunk)
    if (error) throw new Error(`journal_entries read failed: ${error.message}`)
    for (const entry of (data ?? []) as Array<{ id: string; entry_date: string }>) dates.set(entry.id, entry.entry_date)
  }
  return dates
}

type EntryWithEmbed = Omit<OssEntry, 'lines'> & { journal_entry_lines: OssEntry['lines'] }

/** The verifikat with their lines on `accounts`, also those of a verifikat the embed cut. */
async function withEveryLine(supabase: SupabaseClient, paged: EntryWithEmbed[], accounts: string[]): Promise<OssEntry[]> {
  const entries = paged.map(({ journal_entry_lines, ...entry }) => ({ ...entry, lines: journal_entry_lines }))
  // The embed holds at most PAGE_SIZE lines per verifikat and says nothing of the rest.
  const cut = entries.filter((entry) => entry.lines.length >= PAGE_SIZE).map((entry) => entry.id)
  if (cut.length === 0) return entries
  const lines = await fetchLinesByEntryIds<OssEntry['lines'][number] & { id: string; journal_entry_id: string }>(
    supabase,
    cut,
    'account_number, debit_amount, credit_amount',
    (query) => query.in('account_number', accounts),
  )
  const linesOf = new Map<string, OssEntry['lines']>(cut.map((id) => [id, []]))
  for (const line of lines) linesOf.get(line.journal_entry_id)!.push(line)
  return entries.map((entry) => ({ ...entry, lines: linesOf.get(entry.id) ?? entry.lines }))
}

/** The quarter's posted and reversed verifikat on the OSS accounts, with just those lines. */
async function loadOssEntries(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
  accounts: string[],
): Promise<OssEntry[]> {
  const rows = await fetchEntriesWithAccountLines(supabase, companyId, {
    start,
    end,
    accounts,
    statuses: ['posted', 'reversed'],
    allLines: false,
  })
  if (rows) return rows

  // A database without get_entries_with_account_lines yet (a self-hosted
  // instance not migrated): the same rows the paged way, driven from
  // journal_entries with the account condition as an inner embed.
  const paged = await fetchAllRows<EntryWithEmbed>(({ from, to }) =>
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date, description, status, reverses_id, correction_of_id, journal_entry_lines!inner(account_number, debit_amount, credit_amount)')
      .eq('company_id', companyId)
      .in('status', ['posted', 'reversed'])
      .gte('entry_date', start)
      .lte('entry_date', end)
      .in('journal_entry_lines.account_number', accounts)
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{
        data: EntryWithEmbed[] | null
        error: { message: string } | null
      }>,
  )
  return withEveryLine(supabase, paged, accounts)
}

/**
 * The orders linked (booked or marked as booked) to any of the verifikat.
 * Paged: a day's verifikat books hundreds of orders, so a chunk of verifikat
 * can hold more than the 1000 rows one read answers.
 */
async function loadLinkedOrders(supabase: SupabaseClient, companyId: string, entryIds: string[]): Promise<OssOrder[]> {
  type Page = PromiseLike<{ data: OssOrder[] | null; error: { message: string } | null }>
  const byId = new Map<string, OssOrder>()
  // Literal selects and columns, one query per link: the phantom-column
  // guard (tests/schema/no-phantom-columns.test.ts) checks only what it can read.
  for (const chunk of chunks(entryIds, ID_CHUNK)) {
    const booked = await fetchAllRows<OssOrder>(({ from, to }) =>
      supabase
        .from('webshop_orders')
        .select('id, platform, row_type, parent_order_id, order_number, customer_country, currency, exchange_rate, vat_breakdown, total, total_tax, line_items, journal_entry_id, manually_booked_journal_entry_id, manually_booked_at, invoice_id, legacy_transaction_id, hidden_at, status, is_paid, paid_date, order_date, ships_nothing, ships_everything')
        .eq('company_id', companyId)
        .in('journal_entry_id', chunk)
        .order('id', { ascending: true })
        .range(from, to) as unknown as Page,
    )
    const marked = await fetchAllRows<OssOrder>(({ from, to }) =>
      supabase
        .from('webshop_orders')
        .select('id, platform, row_type, parent_order_id, order_number, customer_country, currency, exchange_rate, vat_breakdown, total, total_tax, line_items, journal_entry_id, manually_booked_journal_entry_id, manually_booked_at, invoice_id, legacy_transaction_id, hidden_at, status, is_paid, paid_date, order_date, ships_nothing, ships_everything')
        .eq('company_id', companyId)
        .in('manually_booked_journal_entry_id', chunk)
        .order('id', { ascending: true })
        .range(from, to) as unknown as Page,
    )
    for (const order of [...booked, ...marked]) byId.set(order.id, order)
  }
  return Array.from(byId.values())
}

interface BookingRow {
  id: string
  entry_date: string
  committed_at: string | null
  reverses_id: string | null
  correction_of_id: string | null
}

function bookedEntry({ id, entry_date, committed_at }: BookingRow): BookedEntry {
  const posted = committed_at ? todayIsoStockholm(new Date(committed_at)) : entry_date
  return { entryId: id, date: entry_date, posted: posted > entry_date ? posted : entry_date }
}

/**
 * The verifikat on the OSS accounts dated before `before` and posted after
 * `since`: a late booking has the day of the payment, and a storno the date of
 * the verifikat it reverses.
 */
async function loadPostedLate(supabase: SupabaseClient, companyId: string, before: string, since: string, accounts: string[]): Promise<OssEntry[]> {
  const rows = await fetchAllRows<EntryWithEmbed>(({ from, to }) =>
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date, description, status, reverses_id, correction_of_id, journal_entry_lines!inner(account_number, debit_amount, credit_amount)')
      .eq('company_id', companyId)
      .in('status', ['posted', 'reversed'])
      .lt('entry_date', before)
      .gte('committed_at', since)
      .in('journal_entry_lines.account_number', accounts)
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{
        data: EntryWithEmbed[] | null
        error: { message: string } | null
      }>,
  )
  return withEveryLine(supabase, rows, accounts)
}

/**
 * The orders on a verifikat that an inline rättelse changed after
 * `previousReturnDay` and by `returnDay`, when it was in an earlier return:
 * what it books on the OSS accounts, or its date, to another quarter. The
 * verifikat holds what it books now, not what was declared, so the person
 * compares. Undefined when no verifikat was changed so.
 */
async function loadChangedInside(
  supabase: SupabaseClient,
  companyId: string,
  { start, previousReturnDay, returnDay, accounts }: { start: string; previousReturnDay: string; returnDay: string; accounts: string[] },
): Promise<string[] | undefined> {
  type Lines = OssEntry['lines'] | null
  interface Change {
    journal_entry_id: string
    old_entry_date: string | null
    new_entry_date: string | null
    struck_lines: Lines
    added_lines: Lines
    created_at: string
  }
  // Not the history a SIE import brings from the system before (source).
  const changes = (await fetchAllRows<Change>(({ from, to }) =>
    supabase
      .from('journal_entry_rattelse_log')
      .select('id, journal_entry_id, old_entry_date, new_entry_date, struck_lines, added_lines, created_at')
      .eq('company_id', companyId)
      .eq('source', 'user')
      .gte('created_at', previousReturnDay)
      .lte('created_at', `${returnDay}T23:59:59.999Z`)
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{ data: Change[] | null; error: { message: string } | null }>,
  )).filter(({ created_at }) => {
    const day = todayIsoStockholm(new Date(created_at))
    return day > previousReturnDay && day <= returnDay
  })

  const netOf = new Map<string, Map<string, number>>()
  const daysOf = new Map<string, string[]>()
  for (const { journal_entry_id, old_entry_date, new_entry_date, struck_lines, added_lines } of changes) {
    const net = netOf.get(journal_entry_id) ?? new Map<string, number>()
    netOf.set(journal_entry_id, net)
    for (const [lines, sign] of [[struck_lines, -1], [added_lines, 1]] as const) {
      for (const line of lines ?? []) {
        const amount = (Number(line.credit_amount) || 0) - (Number(line.debit_amount) || 0)
        net.set(line.account_number, roundOre((net.get(line.account_number) ?? 0) + sign * amount))
      }
    }
    if (old_entry_date && new_entry_date && old_entry_date !== new_entry_date) {
      daysOf.set(journal_entry_id, [...(daysOf.get(journal_entry_id) ?? []), old_entry_date, new_entry_date])
    }
  }
  const amountsChanged = new Set(
    Array.from(netOf).filter(([, net]) => accounts.some((account) => net.get(account))).map(([id]) => id),
  )
  const moved = Array.from(daysOf.keys())
  const onOssAccounts = moved.length > 0 ? await loadOssEntryDates(supabase, companyId, moved, accounts) : new Map<string, string>()
  const ids = Array.from(new Set([...amountsChanged, ...moved.filter((id) => onOssAccounts.has(id))]))
  if (ids.length === 0) return undefined

  const rows: BookingRow[] = []
  for (const chunk of chunks(ids, ID_CHUNK)) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, entry_date, committed_at, reverses_id, correction_of_id')
      .eq('company_id', companyId)
      .in('status', ['posted', 'reversed'])
      .in('id', chunk)
    if (error) throw new Error(`journal_entries read failed: ${error.message}`)
    rows.push(...((data ?? []) as BookingRow[]))
  }
  // One posted since the return before is read as it stands: no return held it.
  // Its posting day alone: the date it has now is what a rättelse can have moved.
  const declaredRows = rows.filter((row) => {
    const posted = row.committed_at ? todayIsoStockholm(new Date(row.committed_at)) : [row.entry_date, ...(daysOf.get(row.id) ?? [])].sort()[0]
    return posted <= previousReturnDay
  })
  if (declaredRows.length === 0) return undefined
  const { orders, bookedOn, verifikatOf } = await loadOrderBookings(supabase, companyId, declaredRows, accounts)

  const numbers: string[] = []
  let found = false
  for (const row of declaredRows) {
    const days = [bookedOn.get(row.id) ?? row.entry_date, ...(daysOf.get(row.id) ?? [])]
    // Moved past the last day to declare, or from after it: what the return held is another thing now.
    const crossed = days.some((day) => day <= previousReturnDay) && days.some((day) => day > previousReturnDay)
    const concerns = (saleDays: string[]) =>
      saleDays.some((day) => day < start) &&
      (amountsChanged.has(row.id) || crossed || new Set(saleDays.map((day) => JSON.stringify(ossQuarterOf(day)))).size > 1)
    const onIt = orders.filter((order) => destinationOf(order) !== null && verifikatOf.get(order.id)?.includes(row.id))
    const named = onIt.filter((order) =>
      concerns(order.row_type === 'refund' ? days : days.map((day) => ossSaleDay(order, day))))
    if (named.length === 0 && (onIt.length > 0 || !concerns(days))) continue
    found = true
    numbers.push(...named.map((order) => order.order_number))
  }
  return found ? numbers : undefined
}

/**
 * The orders that `entries` book, reverse or correct, and how each was booked
 * over time (OssBooking). A plain storno releases an order, and booking it
 * again moves its link to the new verifikat: the one it had is found by its
 * source_id. A day's verifikat (book-day.ts) names no order there, so an order
 * booked again after one is known by its new verifikat only: the first one is
 * read by what it books beside the orders that still name it.
 */
async function loadOrderBookings(
  supabase: SupabaseClient,
  companyId: string,
  entries: ReadonlyArray<Pick<OssEntry, 'id' | 'reverses_id' | 'correction_of_id'>>,
  accounts: string[],
): Promise<{
  orders: OssOrder[]
  bookings: Map<string, OssBooking[]>
  /** The date each verifikat books on: a rättelse's is its original's, unless the rättelse moved it. */
  bookedOn: Map<string, string>
  /** The day's verifikat (book-day.ts) that a plain storno released their orders from. */
  releasedVouchers: OssBooking[]
  /** The verifikat that books or booked each order, and its rättelser, on whatever accounts. */
  verifikatOf: Map<string, string[]>
}> {
  const read = async (
    ids: Iterable<string>,
    query: (chunk: string[]) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
  ): Promise<BookingRow[]> => {
    const rows: BookingRow[] = []
    for (const chunk of chunks(Array.from(new Set(ids)), ID_CHUNK)) {
      const { data, error } = await query(chunk)
      if (error) throw new Error(`journal_entries read failed: ${error.message}`)
      rows.push(...((data ?? []) as BookingRow[]))
    }
    return rows
  }
  const byIds = (chunk: string[]) =>
    supabase.from('journal_entries').select('id, entry_date, committed_at, reverses_id, correction_of_id')
      .eq('company_id', companyId).in('status', ['posted', 'reversed']).in('id', chunk)

  // Back to the verifikat that booked the order, through stornos and rättelser.
  const seen = new Set(entries.map((entry) => entry.id))
  let previous = entries.flatMap((entry) => [entry.reverses_id, entry.correction_of_id])
  for (let hop = 0; hop < MAX_CHAIN_WALK; hop++) {
    const ids = previous.filter((id): id is string => !!id && !seen.has(id))
    if (ids.length === 0) break
    for (const id of ids) seen.add(id)
    previous = (await read(ids, byIds)).flatMap((row) => [row.reverses_id, row.correction_of_id])
  }

  const releasedRows = await fetchAllRows<{ id: string; source_id: string | null }>(({ from, to }) =>
    supabase
      .from('journal_entries')
      .select('id, source_id')
      .eq('company_id', companyId)
      .eq('source_type', 'webshop_order')
      .eq('status', 'reversed')
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{
        data: Array<{ id: string; source_id: string | null }> | null
        error: { message: string } | null
      }>,
  )
  const reversedOf = new Map<string, string[]>()
  for (const { id, source_id } of releasedRows) {
    if (source_id) reversedOf.set(source_id, [...(reversedOf.get(source_id) ?? []), id])
  }

  const byOrder = new Map((await loadLinkedOrders(supabase, companyId, Array.from(seen))).map((order) => [order.id, order]))
  const bookedBefore = Array.from(reversedOf)
    .filter(([orderId, ids]) => !byOrder.has(orderId) && ids.some((id) => seen.has(id)))
    .map(([orderId]) => orderId)
  const addOrders = async (ids: string[]) => {
    for (const chunk of chunks(ids, ID_CHUNK)) {
      const { data, error } = await supabase
        .from('webshop_orders')
        .select('id, platform, row_type, parent_order_id, order_number, customer_country, currency, exchange_rate, vat_breakdown, total, total_tax, line_items, journal_entry_id, manually_booked_journal_entry_id, manually_booked_at, invoice_id, legacy_transaction_id, hidden_at, status, is_paid, paid_date, order_date, ships_nothing, ships_everything')
        .eq('company_id', companyId)
        .in('id', chunk)
      if (error) throw new Error(`webshop_orders read failed: ${error.message}`)
      for (const order of (data ?? []) as OssOrder[]) byOrder.set(order.id, order)
    }
  }
  await addOrders(bookedBefore)
  // The sale of each refund: the refund corrects the quarter it counts in.
  await addOrders(Array.from(new Set(
    Array.from(byOrder.values())
      .map((order) => (order.row_type === 'refund' ? order.parent_order_id : null))
      .filter((id): id is string => !!id && !byOrder.has(id)),
  )))
  const orders = Array.from(byOrder.values())
  const bookedBy = (order: OssOrder) =>
    Array.from(new Set([linkedEntryId(order), ...(reversedOf.get(order.id) ?? [])].filter((id): id is string => !!id)))

  // Forward from each: its storno, its rättelse, and theirs.
  const rows = new Map<string, BookingRow>()
  const stornoOf = new Map<string, BookingRow>()
  const rattelseOf = new Map<string, BookingRow>()
  let standing = await read([...seen, ...orders.flatMap(bookedBy)], byIds)
  for (let hop = 0; hop <= MAX_CHAIN_WALK && standing.length > 0; hop++) {
    for (const row of standing) rows.set(row.id, row)
    // All of them: one behind the lock date keeps the status posted.
    const ids = standing.map((row) => row.id)
    const stornos = await read(ids, (chunk) =>
      supabase.from('journal_entries').select('id, entry_date, committed_at, reverses_id, correction_of_id')
        .eq('company_id', companyId).in('status', ['posted', 'reversed']).in('reverses_id', chunk))
    for (const row of stornos) {
      rows.set(row.id, row)
      stornoOf.set(row.reverses_id!, row)
    }
    const rattelser = await read(ids, (chunk) =>
      supabase.from('journal_entries').select('id, entry_date, committed_at, reverses_id, correction_of_id')
        .eq('company_id', companyId).in('status', ['posted', 'reversed']).in('correction_of_id', chunk))
    for (const row of rattelser) rattelseOf.set(row.correction_of_id!, row)
    standing = rattelser.filter((row) => !rows.has(row.id))
  }
  const onOssAccounts = new Set(
    (await fetchLinesByEntryIds<{ id: string; journal_entry_id: string }>(
      supabase,
      Array.from(rows.keys()),
      'id, journal_entry_id',
      (query) => query.in('account_number', accounts),
    )).map((line) => line.journal_entry_id),
  )

  /** A verifikat and the rättelser after it, each with the date it books its orders on. */
  const chainFrom = (first: BookingRow): Array<{ row: BookingRow; bookedOn: string }> => {
    const chain = [{ row: first, bookedOn: first.entry_date }]
    const walked = new Set([first.id])
    for (let row = rattelseOf.get(first.id); row && !walked.has(row.id); row = rattelseOf.get(row.id)) {
      walked.add(row.id)
      const last = chain[chain.length - 1]
      const corrects = last.row
      // Its own date when the person moved it: the original was reversed where it stood.
      const moved = row.entry_date !== corrects.entry_date && stornoOf.get(corrects.id)?.entry_date === corrects.entry_date
      chain.push({ row, bookedOn: moved ? row.entry_date : last.bookedOn })
    }
    return chain
  }
  const bookingsFrom = (id: string): OssBooking[] => {
    const first = rows.get(id)
    if (!first) return []
    return chainFrom(first).filter(({ row }) => onOssAccounts.has(row.id)).map(({ row, bookedOn }) => {
      const storno = stornoOf.get(row.id)
      return { bookedOn, booked: bookedEntry(row), reversed: storno ? bookedEntry(storno) : null }
    })
  }
  const bookings = new Map<string, OssBooking[]>()
  for (const order of orders) {
    bookings.set(order.id, bookedBy(order).flatMap(bookingsFrom))
  }
  const bookedOn = new Map<string, string>()
  for (const row of rows.values()) {
    if (row.reverses_id || row.correction_of_id) continue
    for (const link of chainFrom(row)) bookedOn.set(link.row.id, link.bookedOn)
  }
  const releasedVouchers = releasedRows
    .filter(({ id, source_id }) => !source_id && seen.has(id) && !rattelseOf.has(id))
    .flatMap(({ id }) => bookingsFrom(id))
  const verifikatOf = new Map(orders.map((order) => [
    order.id,
    bookedBy(order).flatMap((id) => {
      const first = rows.get(id)
      return first ? chainFrom(first).map(({ row }) => row.id) : [id]
    }),
  ]))
  return { orders, bookings, bookedOn, releasedVouchers, verifikatOf }
}

/** The date of each of the verifikat that has a line on an OSS account. */
async function loadOssEntryDates(
  supabase: SupabaseClient,
  companyId: string,
  entryIds: string[],
  accounts: string[],
): Promise<Map<string, string>> {
  const dates = await loadEntryDates(supabase, companyId, entryIds)
  const lines = await fetchLinesByEntryIds<{ id: string; journal_entry_id: string }>(
    supabase,
    Array.from(dates.keys()),
    'id, journal_entry_id',
    (query) => query.in('account_number', accounts),
  )
  const onOssAccounts = new Set(lines.map((line) => line.journal_entry_id))
  return new Map(Array.from(dates).filter(([id]) => onOssAccounts.has(id)))
}

/**
 * For each parent order: the day its sale counts on (ossSaleDay), or null
 * when it is not on the OSS accounts (not booked, or booked without one).
 */
async function loadParentBookingDates(
  supabase: SupabaseClient,
  companyId: string,
  parentIds: string[],
  accounts: string[],
): Promise<Map<string, string | null>> {
  const dates = new Map<string, string | null>(parentIds.map((id) => [id, null]))
  if (parentIds.length === 0) return dates

  const parents: Array<Pick<OssOrder, 'id' | 'journal_entry_id' | 'manually_booked_journal_entry_id' | 'paid_date'>> = []
  for (const chunk of chunks(parentIds, ID_CHUNK)) {
    const { data, error } = await supabase
      .from('webshop_orders')
      .select('id, journal_entry_id, manually_booked_journal_entry_id, paid_date')
      .eq('company_id', companyId)
      .in('id', chunk)
    if (error) throw new Error(`webshop_orders read failed: ${error.message}`)
    parents.push(...((data ?? []) as typeof parents))
  }

  const entryIds = Array.from(new Set(parents.map(linkedEntryId).filter((id): id is string => !!id)))
  const entryDates = await loadOssEntryDates(supabase, companyId, entryIds, accounts)
  for (const parent of parents) {
    const entryDate = entryDates.get(linkedEntryId(parent) ?? '')
    if (entryDate) dates.set(parent.id, ossSaleDay(parent, entryDate))
  }
  return dates
}

type QuarterOrder = OssOrder & Pick<WebshopOrder, 'customer_country_taxed'>
type QuarterOrderPage = PromiseLike<{ data: QuarterOrder[] | null; error: { message: string } | null }>

/**
 * Rows to another EU country paid in the quarter (ordered, when unpaid), for
 * the warnings: the Shopify, WooCommerce, Nyehandel and api rows that carry the country
 * the sale is taxed in (carriesTaxedCountry). A WooCommerce row synced before
 * the sync read the shipping address holds the billing country and is left
 * out.
 */
async function loadQuarterOrders(supabase: SupabaseClient, companyId: string, start: string, end: string): Promise<OssOrder[]> {
  const [paid, unpaid] = await Promise.all([
    fetchAllRows<QuarterOrder>(({ from, to }) =>
      supabase
        .from('webshop_orders')
        .select('id, platform, row_type, parent_order_id, order_number, customer_country, customer_country_taxed, currency, exchange_rate, vat_breakdown, total, total_tax, line_items, journal_entry_id, manually_booked_journal_entry_id, manually_booked_at, invoice_id, legacy_transaction_id, hidden_at, status, is_paid, paid_date, order_date, ships_nothing, ships_everything')
        .eq('company_id', companyId)
        .in('platform', [...COUNTRY_RULE_PLATFORMS])
        .in('customer_country', EU_DESTINATIONS)
        .gte('paid_date', start)
        .lte('paid_date', end)
        .order('id', { ascending: true })
        .range(from, to) as unknown as QuarterOrderPage,
    ),
    fetchAllRows<QuarterOrder>(({ from, to }) =>
      supabase
        .from('webshop_orders')
        .select('id, platform, row_type, parent_order_id, order_number, customer_country, customer_country_taxed, currency, exchange_rate, vat_breakdown, total, total_tax, line_items, journal_entry_id, manually_booked_journal_entry_id, manually_booked_at, invoice_id, legacy_transaction_id, hidden_at, status, is_paid, paid_date, order_date, ships_nothing, ships_everything')
        .eq('company_id', companyId)
        .in('platform', [...COUNTRY_RULE_PLATFORMS])
        .in('customer_country', EU_DESTINATIONS)
        .is('paid_date', null)
        .gte('order_date', start)
        .lte('order_date', end)
        .order('id', { ascending: true })
        .range(from, to) as unknown as QuarterOrderPage,
    ),
  ])
  return [...paid, ...unpaid].filter(carriesTaxedCountry)
}

/**
 * The same rows (loadQuarterOrders) that the quarter's end leaves open: paid
 * after it, or placed before the quarter and still unpaid. The goods can have
 * been delivered in the quarter.
 */
async function loadOpenOrders(supabase: SupabaseClient, companyId: string, start: string, end: string): Promise<OssOrder[]> {
  const [paidLater, unpaid] = await Promise.all([
    fetchAllRows<QuarterOrder>(({ from, to }) =>
      supabase
        .from('webshop_orders')
        .select('id, platform, row_type, parent_order_id, order_number, customer_country, customer_country_taxed, currency, exchange_rate, vat_breakdown, total, total_tax, line_items, journal_entry_id, manually_booked_journal_entry_id, manually_booked_at, invoice_id, legacy_transaction_id, hidden_at, status, is_paid, paid_date, order_date, ships_nothing, ships_everything')
        .eq('company_id', companyId)
        .in('platform', [...COUNTRY_RULE_PLATFORMS])
        .in('customer_country', EU_DESTINATIONS)
        .lte('order_date', end)
        .gt('paid_date', end)
        .order('id', { ascending: true })
        .range(from, to) as unknown as QuarterOrderPage,
    ),
    fetchAllRows<QuarterOrder>(({ from, to }) =>
      supabase
        .from('webshop_orders')
        .select('id, platform, row_type, parent_order_id, order_number, customer_country, customer_country_taxed, currency, exchange_rate, vat_breakdown, total, total_tax, line_items, journal_entry_id, manually_booked_journal_entry_id, manually_booked_at, invoice_id, legacy_transaction_id, hidden_at, status, is_paid, paid_date, order_date, ships_nothing, ships_everything')
        .eq('company_id', companyId)
        .in('platform', [...COUNTRY_RULE_PLATFORMS])
        .in('customer_country', EU_DESTINATIONS)
        .is('paid_date', null)
        .lt('order_date', start)
        .order('id', { ascending: true })
        .range(from, to) as unknown as QuarterOrderPage,
    ),
  ])
  return [...paidLater, ...unpaid].filter(carriesTaxedCountry)
}

/** The OSS underlag for a calendar quarter. */
export async function generateOssUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  year: number,
  quarter: number,
): Promise<OssUnderlag> {
  const ref = { year, quarter }
  const { start, end } = ossQuarterBounds(year, quarter)
  const { revenueAccounts, vatAccounts, accountCountries, salesChart, vatChart, registeredAbroad } =
    await loadOssAccounts(supabase, companyId)
  const accounts = Array.from(new Set([...revenueAccounts, ...vatAccounts])).sort()

  const byPayment = ossCountsByPaymentDay(start)
  const previousReturnDay = isoDay(year, (quarter - 1) * 3 + 1, 0)
  const [entries, laterEntries, postedLate, changedInside, quarterOrders, openOrders] = await Promise.all([
    loadOssEntries(supabase, companyId, start, end, accounts),
    byPayment ? loadOssEntries(supabase, companyId, isoDay(year, quarter * 3, 1), ossDeadline(year, quarter), accounts) : [],
    // Since the last day of the return before.
    byPayment ? loadPostedLate(supabase, companyId, start, previousReturnDay, accounts) : [],
    byPayment
      ? loadChangedInside(supabase, companyId, { start, previousReturnDay, returnDay: ossDeadline(year, quarter), accounts })
      : undefined,
    loadQuarterOrders(supabase, companyId, start, end),
    byPayment ? loadOpenOrders(supabase, companyId, start, end) : [],
  ])
  const datedOrders = [...quarterOrders, ...openOrders]
  const { orders, bookings, bookedOn, releasedVouchers } = byPayment
    ? await loadOrderBookings(supabase, companyId, [...entries, ...laterEntries, ...postedLate], accounts)
    : { orders: await loadLinkedOrders(supabase, companyId, entries.map((entry) => entry.id)), bookings: undefined, bookedOn: undefined, releasedVouchers: undefined }
  const released = await readReleasedWebshopBookings(
    supabase,
    companyId,
    datedOrders.map((order) => order.journal_entry_id),
  )
  const orderIds = new Set(orders.map((order) => order.id))
  const parentIds = Array.from(
    new Set(
      orders
        // From 2027 the sale is among the orders, and one booked before 2027 has its day here.
        .filter((order) => order.row_type === 'refund' && order.parent_order_id && (byPayment || !orderIds.has(order.parent_order_id)))
        .map((order) => order.parent_order_id as string),
    ),
  )
  const parentBookingDates = await loadParentBookingDates(supabase, companyId, parentIds, accounts)

  // The verifikat a storno or rättelse of the quarter points at, when it is
  // dated outside the quarter: its date names the quarter being corrected.
  const entryIds = new Set(entries.map((entry) => entry.id))
  const linkedIds = Array.from(
    new Set(
      entries
        .flatMap((entry) => [entry.reverses_id, entry.correction_of_id])
        .filter((id): id is string => !!id && !entryIds.has(id)),
    ),
  )
  const linkedEntryDates = await loadEntryDates(supabase, companyId, linkedIds)

  const orderEntryIds = datedOrders.map(linkedEntryId).filter((id): id is string => !!id)
  const replacedBy =
    registeredAbroad.size > 0 ? await loadReplacements(supabase, companyId, orderEntryIds) : new Map<string, string>()
  const registrationCountries = await loadRegistrationCountries(
    supabase,
    registeredAbroad,
    Array.from(new Set([
      ...entryIds,
      ...orderEntryIds,
      ...replacedBy.values(),
      ...Array.from(bookings?.values() ?? []).flat().flatMap(({ booked, reversed }) => [booked.entryId, ...(reversed ? [reversed.entryId] : [])]),
    ])),
  )

  const otherEntryDates = byPayment
    ? await loadOssEntryDates(supabase, companyId, Array.from(new Set(orderEntryIds.filter((id) => !entryIds.has(id)))), accounts)
    : undefined

  const classification = classifyOssBookings({
    quarter: ref,
    revenueAccounts,
    vatAccounts,
    entries,
    orders,
    bookings,
    bookedOn,
    releasedVouchers,
    changedInside,
    entriesOutside: [...laterEntries, ...postedLate],
    parentBookingDates,
    accountCountries,
    linkedEntryDates,
    quarterOrders,
    openOrders,
    otherEntryDates,
    releasedEntryIds: new Set(released.keys()),
    registrationCountries,
    replacedBy,
  })

  const needs = ossRateNeeds(classification, ref)
  const lookups = await Promise.all(needs.map(({ currency, date }) => fetchEcbEuroRate(currency, date)))
  const rates = new Map(needs.map(({ currency, date }, i) => [`${currency}|${date}`, lookups[i]]))

  return finalizeOssUnderlag(
    ref,
    classification,
    rates,
    ossAccountsOf({
      salesAccounts: salesChart,
      vatAccounts: vatChart,
      ossVatAccounts: vatAccounts,
      accountsWithoutCountry: classification.accountsWithoutCountry,
    }),
  )
}

export interface OssUnderlagInput {
  year: number
  quarter: number
}

/** The underlag behind every door: the dashboard routes, v1 and MCP. A read: never a dry run. */
export async function getOssUnderlag(
  ctx: OperationContext,
  input: OssUnderlagInput,
): Promise<Exclude<OperationOutcome<OssUnderlag>, { dryRun: true }>> {
  try {
    return { ok: true, data: await generateOssUnderlag(ctx.supabase, ctx.companyId, input.year, input.quarter) }
  } catch (err) {
    ctx.log.error('OSS underlag failed', err as Error, { ...input })
    return {
      ok: false,
      code: 'OSS_UNDERLAG_FAILED',
      details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
    }
  }
}
