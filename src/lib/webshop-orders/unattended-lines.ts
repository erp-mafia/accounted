import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import type { Logger } from '@/lib/logger'
import { ORE_ROUNDING_ACCOUNT } from '@/lib/money'
import type { MomsBox } from '@/lib/vat/moms-box-mapping'
import type {
  CreateJournalEntryLineInput,
  WebshopOrder,
  WebshopStoreSettings,
} from '@/types'
import { assertOrderBookable, resolveOrderFx } from './book-order'
import { isCancelledWithoutRefund } from './booking-status'
import {
  buildOrderBooking,
  resolvePaymentAccount,
  routeOrder,
  unsupportedSwedishRates,
  type OrderBooking,
} from './booking-lines'
import { usesRevenueTemplate } from './country-routing'

/**
 * The lines an order books with when no person reviews them: the bulk sweep
 * (one verifikat per order) and the day booking (one verifikat per day and
 * payment method) both derive each order's lines here, so the two can never
 * disagree on which orders a machine may book.
 *
 * An order the store cancelled without a refund is refused too
 * (WEBSHOP_ORDER_CANCELLED_IN_STORE): it is voided or booked by a person.
 *
 * Only DERIVED lines pass, never guessed ones: an empty vat_breakdown (the
 * order lines' split, or none), a destination outside Sweden the store's country
 * rules do not cover, a missing destination in a store with rules, a
 * non-Swedish rate on the Swedish accounts, an invoice-mode payment method,
 * one the store does not book here, an unresolved exchange rate, a gap
 * between the gross total and the VAT breakdown above MAX_RESIDUAL_SEK, or a
 * refund whose order's verifikat booked other revenue or VAT accounts is
 * refused per order and pointed at the single-order dialog, where a person
 * sees the lines.
 *
 * A refund takes back its order's sale the way the order was booked: the
 * original entry reversed, on the same revenue and VAT accounts
 * (swedish-daily-bookkeeping, payment-providers §10; an ändringsfaktura
 * states the VAT per rate of the original, swedish-invoice-compliance §5).
 * So it routes on the country its order was routed on, and books only on
 * accounts its order's verifikat carries (refundedOrderOf).
 */

export type UnattendedLinesOutcome =
  /** order is the row with its exchange rate resolved. */
  | { ok: true; order: WebshopOrder; lines: CreateJournalEntryLineInput[] }
  /** A refusal with a structured-error code. */
  | { ok: false; code: string; details?: Record<string, unknown> }
  /** A guard's read or buildOrderBooking threw; the caller maps the error. */
  | { ok: false; code: null; error: unknown }

export interface UnattendedLinesInput {
  supabase: SupabaseClient
  companyId: string
  order: WebshopOrder
  settings: WebshopStoreSettings | null
  log: Logger
  /** Override of the payment counter-account (the bulk dialog's choice). */
  paymentAccount?: string
  /** The bulk dialog's revenue template, per Swedish VAT rate. */
  revenueAccounts?: Partial<Record<number, string>>
  /**
   * The bulk template's 0 % account and whether the order's country
   * contradicts its momsdeklaration box (#1912). Only the bulk template
   * chooses a 0 % account; without it nothing is checked.
   */
  zeroRate?: {
    account: string
    box: MomsBox | null
    contradicted: (country: string) => boolean
  }
  /** false (a dry run) resolves a missing exchange rate without storing it. */
  persistFx?: boolean
}

/** The order a refund row takes back, as the refund's booking reads it. */
interface RefundedOrder {
  id: string
  /** The country fields the order was routed on; null when it carries no country. */
  routing: Pick<WebshopOrder, 'customer_country' | 'customer_country_taxed' | 'ships_nothing'> | null
  /** The order's live verifikat, and the accounts its lines book; null when it has none to read. */
  journalEntryId: string | null
  accounts: ReadonlySet<string> | null
  /** Hidden by the store's Bokförs inte här: the sale is not in these books. */
  notBookedHere: boolean
}

/**
 * The order a refund row takes back: the country it was routed on (a
 * WooCommerce refund row carries the shipping country, while its order,
 * booked before the sync read that, holds the billing country) and the
 * accounts its verifikat booked, read from a posted verifikat nobody
 * reversed. Null when the order row is not found. Throws on a failed read:
 * no refund books as if its order were unknown.
 */
async function refundedOrderOf(
  supabase: SupabaseClient,
  companyId: string,
  parentOrderId: string,
): Promise<RefundedOrder | null> {
  const { data, error } = await supabase
    .from('webshop_orders')
    .select('id, customer_country, customer_country_taxed, ships_nothing, journal_entry_id, manually_booked_journal_entry_id, hidden_by_payment_method')
    .eq('id', parentOrderId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`refunded order read failed: ${error.message}`)
  if (!data) return null
  const parent = data as Pick<
    WebshopOrder,
    'id' | 'customer_country' | 'customer_country_taxed' | 'ships_nothing' | 'journal_entry_id' | 'manually_booked_journal_entry_id' | 'hidden_by_payment_method'
  >
  const entryId = parent.journal_entry_id ?? parent.manually_booked_journal_entry_id ?? null
  let accounts: Set<string> | null = null
  if (entryId) {
    const lines = await fetchEntryLines<{ account_number: string }>({
      supabase,
      lineColumns: 'account_number',
      filterEntries: (q) => q.eq('company_id', companyId).eq('id', entryId).eq('status', 'posted').is('reversed_by_id', null),
      attachEntriesAs: null,
    })
    if (lines.length > 0) accounts = new Set(lines.map((line) => line.account_number))
  }
  return {
    id: parent.id,
    routing: parent.customer_country
      ? {
          customer_country: parent.customer_country,
          customer_country_taxed: parent.customer_country_taxed,
          ships_nothing: parent.ships_nothing,
        }
      : null,
    journalEntryId: accounts ? entryId : null,
    accounts,
    notBookedHere: parent.hidden_by_payment_method === true,
  }
}

export async function deriveUnattendedOrderLines(
  input: UnattendedLinesInput,
): Promise<UnattendedLinesOutcome> {
  const { supabase, companyId, order, settings, log } = input

  // A guard whose read failed refuses this order alone: a bulk run or a day
  // goes on with the rest.
  let guardFailure: Awaited<ReturnType<typeof assertOrderBookable>>
  try {
    guardFailure = await assertOrderBookable(supabase, companyId, order)
  } catch (err) {
    return { ok: false, code: null, error: err }
  }
  if (guardFailure) {
    return {
      ok: false,
      code: guardFailure.code,
      ...(guardFailure.details ? { details: guardFailure.details } : {}),
    }
  }

  // The store books this payment method some other way (Bokförs inte här), so
  // its orders are hidden. One that stands here anyway was shown again by a
  // person, had its verifikat reversed, or refunds an order booked here: it
  // may be booked already, or belong on the account its order was booked on.
  // Before the rules below: they point to the single dialog as the way on,
  // and whether the sale is to be booked at all comes first.
  if (resolvePaymentAccount(order, settings).notBookedHere) {
    return { ok: false, code: 'WEBSHOP_ORDER_NOT_BOOKED_HERE_METHOD' }
  }

  // The store cancelled the order and refunded nothing on it: a machine
  // cannot tell a payment that was never taken from money the shop kept, so
  // the order never books as a sale here. A person voids it on the Orders
  // page or books it in the single-order dialog.
  if (isCancelledWithoutRefund(order)) {
    return { ok: false, code: 'WEBSHOP_ORDER_CANCELLED_IN_STORE' }
  }

  // No VAT breakdown from the store: buildOrderBookingLines would fall
  // back to the order lines' split, or leave revenue and VAT out, which the
  // single-order dialog shows for the user to check. There is no
  // reviewing user here, so an unchecked rate split must never become an
  // immutable verifikat (skeptic finding: a 25%+6% mixed sale classified as
  // 12% books wrong revenue/VAT accounts and rutor, and an amount-only
  // refund would reverse zero moms via 3004).
  if (order.vat_breakdown.length === 0) {
    return { ok: false, code: 'WEBSHOP_ORDER_VAT_BREAKDOWN_MISSING' }
  }

  // A refund routes on the country its order was routed on (see the file
  // header); its accounts are checked against the order's verifikat below.
  let refunded: RefundedOrder | null = null
  if (order.row_type === 'refund' && order.parent_order_id) {
    try {
      refunded = await refundedOrderOf(supabase, companyId, order.parent_order_id)
    } catch (err) {
      return { ok: false, code: null, error: err }
    }
  }
  // Paid back by another method than the order was paid with (cash for a card
  // sale), so the refund itself is not hidden: a return of a sale these books
  // do not hold.
  if (refunded?.notBookedHere) {
    return { ok: false, code: 'WEBSHOP_ORDER_NOT_BOOKED_HERE_METHOD' }
  }
  const asRouted = <T extends WebshopOrder>(row: T): T => (refunded?.routing ? { ...row, ...refunded.routing } : row)
  const routed = asRouted(order)

  // Destination outside Sweden (crm#1032): the store's country rules must
  // cover every VAT bucket. A Danish or Norwegian order at 25 % used to pass
  // the rate guard below and book as Swedish sales on 3001 and Swedish output
  // VAT on 2611 (rutor 05 and 10); now it waits for a rule or the single
  // dialog, where the user sees the lines.
  const routing = routeOrder(routed, settings)
  if (routing.unroutedRates.length > 0) {
    return {
      ok: false,
      code: 'WEBSHOP_ORDER_COUNTRY_NOT_ROUTED',
      details: { customer_country: routing.country, rates: routing.unroutedRates },
    }
  }

  // No known destination on an order whose store has country rules for
  // abroad (withheld addresses, local pickup, rows synced before the country
  // was stored, a WooCommerce row synced before the sync read the shipping
  // address). The store sells abroad, so the missing country is unknown, not
  // Sweden: booking it on 3001/2611 would be a guess. Not for a refund whose
  // order's verifikat can be read: it books only on that verifikat's
  // accounts (checked below), so nothing is guessed.
  if (routing.destinationUnknown && !refunded?.accounts) {
    return { ok: false, code: 'WEBSHOP_ORDER_COUNTRY_UNKNOWN' }
  }

  // A bucket on the Swedish accounts with a non-Swedish rate (e.g. a German
  // 19% OSS bucket no country rule books) would silently fall back to the
  // 25% accounts and book foreign VAT as Swedish utgaende moms. Only the
  // single dialog may show that as an editable prefill (skeptic finding). A
  // bucket a country rule books may carry any rate.
  const badRates = unsupportedSwedishRates(routing)
  if (badRates.length > 0) {
    return { ok: false, code: 'WEBSHOP_ORDER_UNSUPPORTED_VAT_RATE', details: { rates: badRates } }
  }

  if (input.zeroRate && routed.customer_country) {
    const country = routed.customer_country.toUpperCase()
    // Only the buckets the template books: a 0 % bucket a country rule
    // routes (export on 3105) never reaches the 0 % template account.
    const hasZeroRateAmount = routing.buckets
      .filter(usesRevenueTemplate)
      .some(({ bucket }) => bucket.rate === 0 && bucket.net !== 0)
    if (hasZeroRateAmount && input.zeroRate.contradicted(country)) {
      return {
        ok: false,
        code: 'WEBSHOP_ORDER_ZERO_RATE_CONTEXT_MISMATCH',
        details: { account: input.zeroRate.account, box: input.zeroRate.box, customer_country: country },
      }
    }
  }

  // The store's own mapping routes this payment method through the invoice
  // flow. Booking it directly would both post a wrong clearing leg and
  // permanently foreclose Skapa faktura for the order (the claim sets
  // journal_entry_id). An account override does not bypass this: it changes
  // the account, not the flow the merchant configured.
  if (resolvePaymentAccount(order, settings).invoiceMode) {
    return { ok: false, code: 'WEBSHOP_ORDER_INVOICE_MODE_METHOD' }
  }

  const resolution = await resolveOrderFx(supabase, companyId, order, log, {
    persist: input.persistFx ?? true,
  })
  if (!resolution.ok) return { ok: false, code: resolution.code }
  const resolvedOrder = resolution.order

  let booking: OrderBooking
  try {
    booking = buildOrderBooking({
      order: asRouted(resolvedOrder),
      settings,
      paymentAccount: input.paymentAccount,
      revenueAccounts: input.revenueAccounts,
    })
  } catch (err) {
    // buildOrderBooking throws only on an unresolved SEK amount, which
    // resolveOrderFx already excluded; belt-and-braces per order.
    return { ok: false, code: null, error: err }
  }

  // A gap above MAX_RESIDUAL_SEK means the gross total and the VAT breakdown
  // disagree (missing shipping tax, gift cards, mangled orders). The builder
  // either splits it at the order's one rate or leaves it out; both need a
  // person, so an unattended booking refuses instead.
  if (booking.gap) {
    return { ok: false, code: 'WEBSHOP_ORDER_RESIDUAL_TOO_LARGE', details: { residual: Math.abs(booking.gap.amount) } }
  }
  const { lines } = booking

  // A refund books on the revenue and VAT accounts its order's verifikat
  // booked. Where today's rules give it another one (rules saved after the
  // order was booked, an order booked by hand on its own accounts), a
  // machine cannot tell which reverses the sale: a person books it.
  if (refunded?.accounts) {
    const paymentAccount = input.paymentAccount ?? resolvePaymentAccount(order, settings).account
    const orderAccounts = refunded.accounts
    const elsewhere = [...new Set(lines.map((line) => line.account_number))]
      .filter((account) => account !== paymentAccount && account !== ORE_ROUNDING_ACCOUNT && !orderAccounts.has(account))
      .sort()
    if (elsewhere.length > 0) {
      return {
        ok: false,
        code: 'WEBSHOP_ORDER_REFUND_ACCOUNTS_DIFFER',
        details: { parent_order_id: refunded.id, journal_entry_id: refunded.journalEntryId, accounts: elsewhere },
      }
    }
  }

  return { ok: true, order: resolvedOrder, lines }
}
