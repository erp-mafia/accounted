import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { fiscalPeriodForBooking } from '@/lib/bookkeeping/booking-period'
import { resolveSekAmountOrNull, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { FiscalPeriodNotFoundError } from '@/lib/bookkeeping/errors'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'
import { dbError } from '@/lib/errors/db-error'
import type { LinkBasisColumns } from '@/lib/links/link-basis'
import { linkBasisColumns } from '@/lib/links/stamp'
import { postingPort } from '@/lib/posting/port'
import { mappingVersion } from '@/lib/posting/mapping-version'
import type { BusinessEventDraft } from '@/lib/posting/types'
import { derivationFingerprint } from '@/lib/webshop-orders/derivation-fingerprint'
import { ensureWebshopPrefillAccounts } from '@/lib/webshop-orders/ensure-accounts'
import { checkOrderBankRow, linkOrderBankRow, type OrderBankRowLink } from '@/lib/webshop-orders/order-bank-row'
import { releaseWebshopClaim } from '@/lib/webshop-orders/release-claim'
import { readReleasedWebshopBookings } from '@/lib/webshop-orders/released-booking'
import { resolvePaymentAccount } from '@/lib/webshop-orders/booking-lines'
import { sameOrderRefusalOf, type SameOrderRefusal } from '@/lib/webshop-orders/same-order'
import type {
  CreateJournalEntryLineInput,
  Currency,
  JournalEntry,
  WebshopOrder,
  WebshopStoreSettings,
} from '@/types'

/**
 * The server-side booking flow for one webshop order/refund row, extracted
 * from POST /api/webshop-orders/[id]/book so the bulk endpoint runs the exact
 * same code per order. Three composable steps, called in this order by both
 * routes:
 *
 *   1. assertOrderBookable(): state guards (already booked/invoiced, unpaid,
 *      refund-of-invoiced-parent, legacy transactions-feed overlap, the same
 *      order from Kustom and from the shop's feed).
 *   2. resolveOrderFx(): booking-time retry for a missing SEK conversion on
 *      non-SEK rows.
 *   3. bookOrderThroughEngine(): chart repair for our own prefill accounts,
 *      then the race-free draft -> atomic claim -> commit sequence through
 *      the posting port (lib/posting) to lib/bookkeeping/engine
 *      (source_type 'webshop_order').
 *
 * Anything added to the single-order path (e.g. underlag anchoring) belongs
 * in these functions, never inline in one route, so single and bulk booking
 * can not drift apart. bookWebshopOrder() chains the three for one order by
 * id: the dashboard's single-order route and the webshop-orders.book
 * operation (v1 and MCP, lib/webshop-orders/service.ts) both call it.
 */

/** Guard failure: a structured-error code plus optional envelope details. */
export interface OrderBookableFailure {
  code:
    | 'WEBSHOP_ORDER_ALREADY_BOOKED'
    | 'WEBSHOP_ORDER_ALREADY_INVOICED'
    | 'WEBSHOP_ORDER_MANUALLY_BOOKED'
    | 'WEBSHOP_ORDER_VOIDED'
    | 'WEBSHOP_ORDER_HIDDEN'
    | 'WEBSHOP_ORDER_REFUND_PARENT_INVOICED'
    | 'WEBSHOP_ORDER_REFUND_PARENT_VOIDED'
    | 'WEBSHOP_ORDER_NOT_PAID'
    | 'WEBSHOP_ORDER_LEGACY_TRANSACTION_BOOKED'
    | 'WEBSHOP_ORDER_LEGACY_TRANSACTION_OPEN'
    | SameOrderRefusal
    | 'WEBSHOP_ORDER_REBOOK_OTHER_SERIES_OR_YEAR'
    | 'WEBSHOP_ORDER_CHANGED'
    | 'WEBSHOP_ORDER_READ_FAILED'
  details?: Record<string, unknown>
}

/**
 * Re-check the order's state server-side (the client list can be stale).
 * Returns null when the row may be booked, otherwise the structured-error
 * code the route should answer with.
 */
export async function assertOrderBookable(
  supabase: SupabaseClient,
  companyId: string,
  order: WebshopOrder,
): Promise<OrderBookableFailure | null> {
  // An order whose verifikat a plain storno reversed is released and books
  // again (isWebshopBookingReleased); every other verifikat it names books it.
  if (order.journal_entry_id) {
    let released: boolean
    try {
      released = (await readReleasedWebshopBookings(supabase, companyId, [order.journal_entry_id])).has(
        order.journal_entry_id,
      )
    } catch {
      return { code: 'WEBSHOP_ORDER_READ_FAILED' }
    }
    if (!released) {
      return {
        code: 'WEBSHOP_ORDER_ALREADY_BOOKED',
        details: { journal_entry_id: order.journal_entry_id },
      }
    }
  }
  if (order.invoice_id) {
    return {
      code: 'WEBSHOP_ORDER_ALREADY_INVOICED',
      details: { invoice_id: order.invoice_id },
    }
  }
  // Marked as booked outside the integration: booking it here would post
  // the same business event twice. Voided (the store cancelled the order):
  // the user said nothing is booked. Both marks are user-reversible.
  if (order.manually_booked_at) {
    return {
      code: order.manually_voided ? 'WEBSHOP_ORDER_VOIDED' : 'WEBSHOP_ORDER_MANUALLY_BOOKED',
      details: { manually_booked_at: order.manually_booked_at },
    }
  }
  // Hidden on the Orders page (Dölj): a person said the row is never
  // booked. Visa igen undoes it.
  if (order.hidden_at) {
    return { code: 'WEBSHOP_ORDER_HIDDEN', details: { hidden_at: order.hidden_at } }
  }
  // Refunds of an invoiced order belong in the credit-note flow. A refund of
  // a voided order would book a return of a sale that was never booked: the
  // store refunded money after the void, so the void is undone and the order
  // and its refund book together.
  if (order.row_type === 'refund' && order.parent_order_id) {
    const { data: parent, error: parentError } = await supabase
      .from('webshop_orders')
      .select('invoice_id, manually_voided')
      .eq('id', order.parent_order_id)
      .eq('company_id', companyId)
      .maybeSingle()
    // A failed read must not let the refund through as if its parent were open.
    if (parentError) throw new Error(`refund parent lookup failed: ${parentError.message}`)
    if (parent?.invoice_id) {
      return {
        code: 'WEBSHOP_ORDER_REFUND_PARENT_INVOICED',
        details: { invoice_id: parent.invoice_id },
      }
    }
    if (parent?.manually_voided) {
      return { code: 'WEBSHOP_ORDER_REFUND_PARENT_VOIDED', details: { parent_order_id: order.parent_order_id } }
    }
  }
  if (!order.is_paid && order.row_type === 'order') {
    return { code: 'WEBSHOP_ORDER_NOT_PAID' }
  }

  // Double-booking lock against the legacy transactions feed: the same
  // money event may already sit in the inbox (imported before the Orders
  // switch-over). A booked feed row means this order IS booked via the
  // feed; an open one must be booked or IGNORED there first, and an
  // ignored row (is_ignored) unlocks order-side booking, exactly as the
  // error message instructs.
  if (order.legacy_transaction_id) {
    const { data: legacyTxn, error: legacyError } = await supabase
      .from('transactions')
      .select('id, journal_entry_id, is_ignored')
      .eq('id', order.legacy_transaction_id)
      .eq('company_id', companyId)
      .maybeSingle()
    // A failed read must not book the order beside its open or booked feed twin.
    if (legacyError) throw dbError(legacyError, 'legacy transaction lookup failed')
    if (legacyTxn) {
      if (legacyTxn.journal_entry_id) {
        return {
          code: 'WEBSHOP_ORDER_LEGACY_TRANSACTION_BOOKED',
          details: {
            transaction_id: legacyTxn.id,
            journal_entry_id: legacyTxn.journal_entry_id,
          },
        }
      }
      if (!legacyTxn.is_ignored) {
        return {
          code: 'WEBSHOP_ORDER_LEGACY_TRANSACTION_OPEN',
          details: { transaction_id: legacyTxn.id },
        }
      }
    }
  }

  // The same order from Kustom's settlement report and from the shop's own
  // feed books from one of them only (./same-order.ts).
  let sameOrder: SameOrderRefusal | null
  try {
    sameOrder = await sameOrderRefusalOf(supabase, companyId, order)
  } catch {
    return { code: 'WEBSHOP_ORDER_READ_FAILED' }
  }
  if (sameOrder) return { code: sameOrder, details: { order_number: order.order_number } }

  return null
}

export type OrderFxResolution =
  | { ok: true; order: WebshopOrder }
  | { ok: false; code: 'WEBSHOP_ORDER_FX_UNRESOLVED' | 'WEBSHOP_ORDER_CHANGED' }

/**
 * Non-SEK rows book in SEK; retry the rate once at booking time before
 * refusing (a sync-time Riksbanken hiccup should not strand the order).
 * Answers the order with total_sek/exchange_rate as the row now holds them,
 * WEBSHOP_ORDER_FX_UNRESOLVED when the rate still cannot be fetched, or
 * WEBSHOP_ORDER_CHANGED when the row no longer is the one that was read.
 * `persist: false` (a dry run) resolves the rate without storing it.
 */
export async function resolveOrderFx(
  supabase: SupabaseClient,
  companyId: string,
  order: WebshopOrder,
  log: Logger,
  options: { persist?: boolean } = {},
): Promise<OrderFxResolution> {
  if (order.currency.toUpperCase() === 'SEK' || order.total_sek !== null) {
    return { ok: true, order }
  }
  try {
    const rate = await fetchExchangeRate(
      order.currency.toUpperCase() as Currency,
      new Date(`${order.paid_date ?? order.order_date}T00:00:00Z`),
      supabase,
    )
    if (rate?.rate) {
      const totalSek = sekOfForeign(order.total, rate.rate)
      if (options.persist === false) {
        // Six decimals, as the column would keep it: a staged booking is
        // compared with the order as an approval reads it later.
        const exchangeRate = Math.round(rate.rate * 1e6) / 1e6
        return { ok: true, order: { ...order, total_sek: totalSek, exchange_rate: exchangeRate } }
      }
      // Only on the row the rate was worked out from: a sync may have moved
      // its day or its total since it was read, and stored that day's rate.
      const write = supabase
        .from('webshop_orders')
        .update({ total_sek: totalSek, exchange_rate: rate.rate })
        .eq('id', order.id)
        .eq('company_id', companyId)
        .is('total_sek', null)
        .eq('currency', order.currency)
        .eq('total', order.total)
        .eq('order_date', order.order_date)
      const { data: stored, error: fxError } = await (order.paid_date
        ? write.eq('paid_date', order.paid_date)
        : write.is('paid_date', null)
      ).select('total_sek, exchange_rate')
      if (!fxError) {
        // No row matched: it changed since it was read.
        if (!stored?.length) return { ok: false, code: 'WEBSHOP_ORDER_CHANGED' }
        // As stored, not as sent: the column keeps six decimals of the rate,
        // and the claimed row is compared with this one.
        const { total_sek, exchange_rate } = stored[0] as Pick<WebshopOrder, 'total_sek' | 'exchange_rate'>
        return { ok: true, order: { ...order, total_sek, exchange_rate } }
      }
      log.warn('booking-time FX rate could not be stored', fxError)
    }
  } catch (err) {
    log.warn('booking-time FX retry failed', err as Error)
  }
  return { ok: false, code: 'WEBSHOP_ORDER_FX_UNRESOLVED' }
}

export interface BookOrderEngineInput {
  /** '' when entry_date is in the year this booking opens (fiscalPeriodForPreview): it is opened as the order is drafted. */
  fiscal_period_id: string
  entry_date: string
  description: string
  lines: CreateJournalEntryLineInput[]
  voucher_series?: string
  notes?: string
}

export type BookOrderEngineOutcome =
  /** Committed; journalEntry is commitEntry's post-commit fetch (may be null). */
  | {
      ok: true
      journalEntry: JournalEntry | null
      journalEntryId: string
      /** Orderunderlag PDF archived on the verifikat (#1881); never fatal. */
      underlagArchived: boolean
    }
  /** Another request booked/invoiced the row between our read and the claim. */
  | { ok: false; kind: 'claimed_elsewhere' }
  /**
   * A released order asked to book outside its reversed verifikat's series or
   * year (placeOrderBooking), or, read again with the row claimed, a sync
   * changed the order or its other source booked it.
   */
  | { ok: false; kind: 'not_bookable'; failure: OrderBookableFailure }
  /** The conditional claim update itself errored (DB failure). */
  | { ok: false; kind: 'claim_error'; error: unknown }
  /** createDraftEntry/commitEntry threw; usually a typed bookkeeping error. */
  | { ok: false; kind: 'engine_error'; stage: 'draft' | 'commit'; error: unknown }

/**
 * The business event of a booked webbshop order or refund (kind
 * sale.webshop_order, a refund told apart by its direction), for the posting
 * port: recorded while POSTING_EVENTS is shadow or strict, never built while
 * it is off. Pure. The order row is named by the verifikat's source_id; the
 * customer has no party record (the order carries names, never copied here).
 */
export function webshopOrderBusinessEvent(order: WebshopOrder, linkBasis: LinkBasisColumns): BusinessEventDraft {
  const currency = order.currency.toUpperCase()
  const vatSek = resolveSekAmountOrNull(Math.abs(order.total_tax), null, currency, order.exchange_rate)
  return {
    kind: 'sale.webshop_order',
    category: 'income.sales',
    occurredOn: (order.paid_date ?? order.order_date).slice(0, 10),
    currency,
    amount: Math.abs(order.total),
    amountSek: order.total_sek === null ? null : Math.abs(order.total_sek),
    taxAmounts: vatSek !== null && vatSek > 0 ? [{ tax: 'vat', treatment: null, amount_sek: vatSek }] : [],
    evidence: {
      direction: order.row_type === 'refund' ? 'out' : 'in',
      link_basis: linkBasis.link_basis,
      link_evidence: linkBasis.link_evidence ?? undefined,
    },
    pendingOperationId: linkBasis.link_evidence?.pending_operation_id ?? null,
    mappingVersion: mappingVersion('webshopOrder'),
    jurisdiction: 'SE',
  }
}

export type OrderBookingPlacement =
  /**
   * claimFrom: the pointer the claim moves (null for an order never booked,
   * the reversed verifikat for a released one). voucherSeries: the series
   * the verifikat is drafted in, unset to take the default.
   */
  | { ok: true; claimFrom: string | null; voucherSeries: string | undefined }
  | { ok: false; failure: OrderBookableFailure }

/**
 * The series the order's store books its payment method in (the series on
 * the method's row under Bokföring per betalsätt), or undefined to take the
 * company's series for webshop orders. Reads the store's settings unless the
 * caller already has them; throws when the read fails.
 */
async function storeSeriesOf(
  supabase: SupabaseClient,
  companyId: string,
  order: Pick<WebshopOrder, 'platform' | 'store_scope' | 'payment_method'>,
  settings: Pick<WebshopStoreSettings, 'payment_method_account_map'> | null | undefined,
): Promise<string | undefined> {
  if (!order.payment_method) return undefined
  let storeSettings = settings
  if (storeSettings === undefined) {
    const { data, error } = await supabase
      .from('webshop_store_settings')
      .select('payment_method_account_map')
      .eq('company_id', companyId)
      .eq('platform', order.platform)
      .eq('store_scope', order.store_scope)
      .maybeSingle()
    if (error) throw new Error(`webshop_store_settings read failed: ${error.message}`)
    storeSettings = (data as Pick<WebshopStoreSettings, 'payment_method_account_map'> | null) ?? null
  }
  return resolvePaymentAccount(order, storeSettings).voucherSeries ?? undefined
}

/**
 * Where the order's verifikat may be booked. An order never booked takes the
 * caller's series, else the series its store books its payment method in,
 * else the company's series for webshop orders, and the caller's period. A
 * released order books again in the series and
 * fiscal year of the verifikat its storno reversed, which the storno shares:
 * the new verifikat is numbered after the storno, so Radera senaste verifikat
 * can never delete the storno and post the old verifikat again beside the new
 * one, and the new verifikat cannot be deleted while the order names it (the
 * pointer's foreign key has no delete action). A caller asking for another
 * series or year is refused; the store's series never is, since it is only
 * a default. Throws when the verifikat or the store's settings cannot be
 * read. `store_settings` saves the read when the caller holds the store's
 * settings already.
 */
export async function placeOrderBooking(
  supabase: SupabaseClient,
  companyId: string,
  order: Pick<WebshopOrder, 'journal_entry_id' | 'platform' | 'store_scope' | 'payment_method'>,
  placement: {
    fiscal_period_id: string
    voucher_series?: string
    store_settings?: Pick<WebshopStoreSettings, 'payment_method_account_map'> | null
  },
): Promise<OrderBookingPlacement> {
  if (!order.journal_entry_id) {
    const voucherSeries =
      placement.voucher_series ?? (await storeSeriesOf(supabase, companyId, order, placement.store_settings))
    return { ok: true, claimFrom: null, voucherSeries }
  }
  const released = (await readReleasedWebshopBookings(supabase, companyId, [order.journal_entry_id])).get(
    order.journal_entry_id,
  )
  if (!released) {
    return {
      ok: false,
      failure: { code: 'WEBSHOP_ORDER_ALREADY_BOOKED', details: { journal_entry_id: order.journal_entry_id } },
    }
  }
  if (
    placement.fiscal_period_id !== released.fiscal_period_id ||
    (placement.voucher_series !== undefined && placement.voucher_series !== released.voucher_series)
  ) {
    return {
      ok: false,
      failure: {
        code: 'WEBSHOP_ORDER_REBOOK_OTHER_SERIES_OR_YEAR',
        details: {
          journal_entry_id: released.id,
          voucher_series: released.voucher_series,
          fiscal_period_id: released.fiscal_period_id,
        },
      },
    }
  }
  return { ok: true, claimFrom: released.id, voucherSeries: released.voucher_series }
}

/**
 * Race-free booking: draft -> atomic claim -> commit. The read-then-book
 * pattern let two concurrent requests each post an immutable verifikat
 * for the same order (skeptic finding). Instead the order row is claimed
 * with a conditional update BEFORE anything gets a voucher number: the
 * loser's claim matches zero rows and its draft (no voucher yet, so no
 * series gap) is cancelled. The claim also answers the row as it froze it:
 * one a store sync changed since `order` was read is let go the same way.
 *
 * A released order is claimed from the reversed verifikat it names, and gets
 * that pointer back when the commit fails, so it never names nothing while
 * the reversed verifikat could be posted again (placeOrderBooking). Should
 * the storno be deleted between the read and the claim, the verifikat is
 * posted again and the freeze trigger refuses the claim.
 */
export async function bookOrderThroughEngine(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  /**
   * The order row the lines were made from, with FX already resolved
   * (resolveOrderFx): the claimed row must still say the same.
   */
  order: WebshopOrder,
  input: BookOrderEngineInput,
  log: Logger,
  /** The store's settings when the caller holds them (the bulk sweep): saves placeOrderBooking's read. */
  options: { storeSettings?: Pick<WebshopStoreSettings, 'payment_method_account_map'> | null } = {},
): Promise<BookOrderEngineOutcome> {
  const orderId = order.id
  let placed: OrderBookingPlacement
  try {
    placed = await placeOrderBooking(supabase, companyId, order, {
      fiscal_period_id: input.fiscal_period_id,
      voucher_series: input.voucher_series,
      store_settings: options.storeSettings,
    })
  } catch (err) {
    log.error('webshop order placement read failed', err as Error, { orderId })
    return { ok: false, kind: 'claim_error', error: err }
  }
  if (!placed.ok) return { ok: false, kind: 'not_bookable', failure: placed.failure }
  const { claimFrom } = placed

  // The prefill can legitimately reach 3004, 3740 and the 1686 clearing
  // account, none of which seed_chart_of_accounts() seeds. Without this the
  // first Bokför on a fresh company died on AccountsNotInChartError for an
  // account the user never chose. Only our own closed prefill set is added,
  // and failures here are swallowed so the engine's typed error still wins.
  await ensureWebshopPrefillAccounts(
    supabase,
    companyId,
    userId,
    input.lines.map((l) => l.account_number),
    log,
  )

  let draft: JournalEntry
  try {
    const fiscalPeriodId = input.fiscal_period_id || (await fiscalPeriodForBooking(supabase, companyId, input.entry_date))
    if (!fiscalPeriodId) throw new FiscalPeriodNotFoundError()
    // Posting port (step 2): the engine gets the input unchanged; while
    // POSTING_EVENTS is shadow or strict the sale.webshop_order event is
    // recorded first and linked to the draft, before the claim below and
    // before a voucher number is drawn.
    draft = await postingPort.draftJournalEntry({
      supabase,
      companyId,
      userId,
      // Built only while the port is on: off, the call is the one it was.
      event: () => webshopOrderBusinessEvent(order, linkBasisColumns('user_created')),
      input: {
        fiscal_period_id: fiscalPeriodId,
        entry_date: input.entry_date,
        description: input.description,
        source_type: 'webshop_order',
        source_id: orderId,
        voucher_series: placed.voucherSeries,
        notes: input.notes,
        lines: input.lines,
      },
    })
  } catch (err) {
    return { ok: false, kind: 'engine_error', stage: 'draft', error: err }
  }

  const cancelDraft = async () => {
    const { error: cancelError } = await supabase
      .from('journal_entries')
      .update({ status: 'cancelled' })
      .eq('id', draft.id)
      .eq('status', 'draft')
    if (cancelError) {
      log.error('draft cleanup failed after claim/commit failure', cancelError, {
        entryId: draft.id,
      })
    }
  }

  // The claim guards BOTH links plus the manual mark and the hide: a
  // concurrent create-invoice, mark-booked or Dölj between our read and this
  // update must lose too (mutual exclusivity, not just no-double-booking). A
  // released order is claimed from the verifikat it names: a concurrent
  // booking that moved the pointer first wins.
  const claim = supabase
    .from('webshop_orders')
    .update({ journal_entry_id: draft.id })
    .eq('id', orderId)
    .eq('company_id', companyId)
  const { data: claimed, error: claimError } = await (claimFrom
    ? claim.eq('journal_entry_id', claimFrom)
    : claim.is('journal_entry_id', null)
  )
    .is('invoice_id', null)
    .is('manually_booked_at', null)
    .is('hidden_at', null)
    .select('*')
  if (claimError || !claimed || claimed.length === 0) {
    await cancelDraft()
    if (claimError) {
      log.error('webshop order claim failed', claimError, { orderId })
      return { ok: false, kind: 'claim_error', error: claimError }
    }
    // Zero rows matched: someone else booked it between our read and claim.
    return { ok: false, kind: 'claimed_elsewhere' }
  }

  // Unlink so the row does not point at a cancelled draft, then cancel.
  const releaseClaim = async () => {
    const releaseError = await releaseWebshopClaim(supabase, companyId, {
      orderIds: [orderId],
      draftId: draft.id,
      claimedFrom: claimFrom,
    })
    if (releaseError) log.error('webshop order claim release failed', releaseError, { orderId, entryId: draft.id })
    await cancelDraft()
    return releaseError
  }
  // An order that could not be released reads as booked: an answer that asks
  // the person to book it again would be wrong.
  const letGo = async (failure: OrderBookableFailure): Promise<BookOrderEngineOutcome> => {
    const releaseError = await releaseClaim()
    return releaseError
      ? { ok: false, kind: 'claim_error', error: releaseError }
      : { ok: false, kind: 'not_bookable', failure }
  }

  // The claimed row is frozen now; check it still says what the lines were
  // derived from. The bulk sweep reads its rows once and books them one at a
  // time, so a store sync can have changed this one while it waited.
  const frozenOrder = claimed[0] as WebshopOrder
  if (derivationFingerprint(frozenOrder) !== derivationFingerprint(order)) {
    return letGo({ code: 'WEBSHOP_ORDER_CHANGED', details: { order_number: order.order_number } })
  }

  // The same order from Kustom and the shop's feed (./same-order.ts), read
  // again with this row claimed: a row of the other source posted since the
  // guard, or claimed at the same moment, makes this booking let go.
  let sameOrder: SameOrderRefusal | null
  try {
    sameOrder = await sameOrderRefusalOf(supabase, companyId, order)
  } catch (err) {
    log.error('webshop order same-order read failed after the claim', err as Error, { orderId })
    return letGo({ code: 'WEBSHOP_ORDER_READ_FAILED' })
  }
  if (sameOrder) {
    return letGo({ code: 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE', details: { order_number: order.order_number } })
  }

  let journalEntry: JournalEntry | null
  try {
    journalEntry = await postingPort.commitJournalEntry({ supabase, companyId, userId, entryId: draft.id })
  } catch (err) {
    await releaseClaim()
    return { ok: false, kind: 'engine_error', stage: 'commit', error: err }
  }

  // No extra event here: commitEntry() already emits
  // journal_entry.committed from inside the engine.

  // Archive the orderunderlag (lines, customer, payment method) on the
  // committed verifikat (#1881). Never fatal: the booking is immutable at
  // this point, and a verifikat left without underlag surfaces on the
  // "saknar underlag" worklist (webshop_order is a needs-doc source type),
  // where the user can attach a document by hand. Living here, not in a
  // route, so the single-order and bulk paths can never diverge on it.
  // Imported here so react-pdf loads only when an order is booked.
  const { archiveWebshopOrderUnderlag } = await import('@/lib/webshop-orders/order-underlag')
  const underlag = await archiveWebshopOrderUnderlag({
    supabase,
    companyId,
    userId,
    // As it was frozen, not as it was read: what the comparison leaves out
    // (the items, the buyer) may have changed in between.
    order: frozenOrder,
    journalEntryId: journalEntry?.id ?? draft.id,
    log,
  })

  return {
    ok: true,
    journalEntry,
    // commitEntry's post-commit fetch can theoretically return no row;
    // the entry still exists under draft.id.
    journalEntryId: journalEntry?.id ?? draft.id,
    underlagArchived: underlag.ok,
  }
}

/** One order row of the company, or null when it does not exist there. */
export async function loadWebshopOrder(
  supabase: SupabaseClient,
  companyId: string,
  orderId: string,
): Promise<WebshopOrder | null> {
  const { data, error } = await supabase
    .from('webshop_orders')
    .select('*')
    .eq('id', orderId)
    .eq('company_id', companyId)
    .single<WebshopOrder>()
  if (error || !data) return null
  return data
}

export type BookWebshopOrderOutcome =
  | (Extract<BookOrderEngineOutcome, { ok: true }> & {
      order: WebshopOrder
      /** Set when the caller named a bank row: whether it was linked to the posted verifikat. */
      transactionLink?: OrderBankRowLink
    })
  | { ok: false; kind: 'not_found' }
  | { ok: false; kind: 'not_bookable'; failure: OrderBookableFailure }
  | { ok: false; kind: 'fx_unresolved'; currency: string }
  /** The named bank row cannot be this order's payment (checkOrderBankRow); nothing was posted. */
  | { ok: false; kind: 'bank_row_refused'; code: string; details: Record<string, unknown> }
  | Exclude<BookOrderEngineOutcome, { ok: true }>

/**
 * Book one order row by id with the caller's lines: load, re-guard, resolve
 * FX, then draft -> claim -> commit with the orderunderlag archived. The one
 * write path for a single order, whoever asks (the dashboard dialog or an
 * agent through the operation registry); each door only translates the
 * outcome into its own envelope.
 *
 * `transactionId` names the bank row that paid the order (crm#1993): it is
 * checked before anything is posted (checkOrderBankRow) and linked to the
 * posted verifikat after it (linkOrderBankRow). A link that fails then
 * leaves the booking standing and is answered in transactionLink.
 */
export async function bookWebshopOrder(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  orderId: string,
  input: BookOrderEngineInput,
  log: Logger,
  options: {
    transactionId?: string
    /** The row the caller made `input` from (its lines, its date, its text), as its derivationFingerprint. */
    readAs?: string
  } = {},
): Promise<BookWebshopOrderOutcome> {
  const order = await loadWebshopOrder(supabase, companyId, orderId)
  if (!order) return { ok: false, kind: 'not_found' }
  const changed: BookWebshopOrderOutcome = {
    ok: false,
    kind: 'not_bookable',
    failure: { code: 'WEBSHOP_ORDER_CHANGED', details: { order_number: order.order_number } },
  }

  const guardFailure = await assertOrderBookable(supabase, companyId, order)
  if (guardFailure) return { ok: false, kind: 'not_bookable', failure: guardFailure }

  // After the guards, so an order booked in between still answers so.
  if (options.readAs !== undefined && options.readAs !== derivationFingerprint(order)) return changed

  // Also keeps the in-memory row in sync (total_sek/exchange_rate): the
  // claimed row is compared with it.
  const resolution = await resolveOrderFx(supabase, companyId, order, log)
  if (!resolution.ok) {
    return resolution.code === 'WEBSHOP_ORDER_CHANGED'
      ? changed
      : { ok: false, kind: 'fx_unresolved', currency: order.currency }
  }
  const resolvedOrder = resolution.order

  const { transactionId } = options
  if (transactionId) {
    const bankRow = await checkOrderBankRow(supabase, companyId, resolvedOrder, input.lines, transactionId, log)
    if (!bankRow.ok) return { ok: false, kind: 'bank_row_refused', code: bankRow.code, details: bankRow.details }
  }

  const outcome = await bookOrderThroughEngine(supabase, companyId, userId, resolvedOrder, input, log)
  if (!outcome.ok) return outcome
  if (!transactionId) return { ...outcome, order: resolvedOrder }
  const transactionLink = await linkOrderBankRow(supabase, companyId, userId, transactionId, outcome.journalEntryId, log)
  return { ...outcome, order: resolvedOrder, transactionLink }
}
