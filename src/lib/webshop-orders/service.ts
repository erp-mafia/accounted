/**
 * Webshop orders for the machine doors (v1 and MCP, lib/operations/
 * webshop-orders.ts): list the synced order rows, read one with the booking
 * the dialog would prefill, and book one with the caller's own lines.
 *
 * The booking itself is bookWebshopOrder() (./book-order.ts), the dashboard
 * dialog's own write path: same guards, same race-free claim, same
 * orderunderlag on the verifikat. What this file adds is what an agent has
 * no dialog for: the defaults the dialog fills in (entry date, period,
 * description) and a dry run that refuses exactly what the commit would,
 * without writing, so a staged booking previews the verifikat it posts.
 */
import { createHash } from 'node:crypto'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { findUnresolvableAccounts } from '@/lib/bookkeeping/account-validation'
import { fiscalPeriodForPreview, withOpenedFiscalYear } from '@/lib/bookkeeping/booking-period'
import { assertLinesWellFormed, findFiscalPeriod, validateBalance } from '@/lib/bookkeeping/engine'
import { toEntryPreviewWithSeries } from '@/lib/bookkeeping/entry-preview'
import {
  AccountsNotInChartError,
  EntryDateOutsideFiscalPeriodError,
  FiscalPeriodNotFoundError,
  JournalEntryNotBalancedError,
  isBookkeepingError,
} from '@/lib/bookkeeping/errors'
import { dbError } from '@/lib/errors/db-error'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { checkOrderBankRow, type OrderBankRow } from '@/lib/webshop-orders/order-bank-row'
import type {
  CreateJournalEntryLineInput,
  WebshopOrder,
  WebshopPlatform,
  WebshopStoreSettings,
} from '@/types'
import {
  assertOrderBookable,
  bookWebshopOrder,
  loadWebshopOrder,
  placeOrderBooking,
  resolveOrderFx,
  type BookWebshopOrderOutcome,
  type OrderBookingPlacement,
} from './book-order'
import { whereWebshopOrderBooked } from './booking-status'
import { derivationFingerprint } from './derivation-fingerprint'
import { orderVatAbroad } from './order-vat-abroad'
import { readCompanyReleasedWebshopBookings, readReleasedWebshopBookings } from './released-booking'
import {
  WEBSHOP_PREFILL_ACCOUNTS,
  buildOrderBooking,
  defaultEntryDate,
  orderBookingDescription,
  resolveBookingWarnings,
  resolvePaymentAccount,
  routeOrder,
  type OrderBooking,
} from './booking-lines'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

function typedFailure(err: unknown): Failure {
  return { ok: false, code: (err as { code: string }).code, error: err }
}

// ---------------------------------------------------------------------------
// Advisories
// ---------------------------------------------------------------------------

const WARNING_TEXT: Record<string, { sv: string; en: string }> = {
  country_outside_sweden: {
    sv: 'Ordern har ett land utanför Sverige som butiken inte har valt konton för. Välj konton efter hur försäljningen beskattas (OSS, export eller VOEC); de föreslagna kontona är för svensk försäljning.',
    en: 'The order has a country outside Sweden that the store has not chosen accounts for. Choose accounts by how the sale is taxed (OSS, export or VOEC); the suggested accounts are for Swedish sales.',
  },
  // The booking dialog's own texts (messages webshop_orders.warning_*).
  country_unknown: {
    sv: 'Ordern saknar leveransland, och butiken har valt konton för försäljning utanför Sverige. Förslaget använder de svenska kontona; kontrollera vart ordern gick innan den bokförs.',
    en: 'The order has no destination country, and the store has chosen accounts for sales outside Sweden. The suggestion uses the Swedish accounts; check where the order went before booking it.',
  },
  zero_rate_foreign: {
    sv: 'Ordern har momsfri försäljning till en kund utanför Sverige. Förslaget använder 3004 (övrig momsfri); export- eller EU-försäljning ska normalt bokföras på 31xx- eller 33xx-konton. Justera raderna vid behov.',
    en: 'The order has VAT-free sales to a customer outside Sweden. The suggestion uses 3004 (other VAT-free); export or EU sales normally belong on 31xx/33xx accounts. Adjust the lines if needed.',
  },
  foreign_vat: {
    sv: 'Ordern är i utländsk valuta med moms. Kontrollera att svensk utgående moms är rätt: vid EU-försäljning över tröskelvärdet (OSS) ska momsen inte redovisas via 2611-serien.',
    en: 'The order is in a foreign currency with VAT. Verify that Swedish output VAT is correct: for EU sales above the threshold (OSS), VAT should not be reported through the 2611 series.',
  },
  unsupported_vat_rate: {
    sv: 'Ordern har en momssats som inte är svensk. Förslaget lägger den på 25 %-kontona och måste ändras.',
    en: 'The order has a VAT rate that is not Swedish. The suggestion puts it on the 25 % accounts and must be changed.',
  },
  vat_breakdown_missing: {
    sv: 'Butiken skickade ingen momsuppdelning. Förslaget tar momssatserna från orderraderna och måste kontrolleras; visar raderna ingen momssats tar förslaget inte med försäljning och moms.',
    en: 'The store sent no VAT breakdown. The suggestion takes the VAT rates from the order lines and must be checked; when the lines show no VAT rate, the suggestion leaves out sales and VAT.',
  },
  vat_breakdown_gap: {
    sv: 'Orderns belopp skiljer sig från momsuppdelningen med mer än öresavrundning, och skillnaden går inte att lägga på en enda momssats. Skillnaden är inte med i förslaget, så det balanserar inte. Lägg till rader för den innan ordern bokförs.',
    en: 'The order total differs from its VAT breakdown by more than öre rounding, and the difference cannot be put on a single VAT rate. The suggestion leaves the difference out and does not balance: add lines for it before booking the order.',
  },
  invoice_mode_method: {
    sv: 'Butiken är inställd på att fakturera det här betalsättet. Välj hellre Skapa faktura än att bokföra direkt.',
    en: 'This payment method is marked as invoice flow for the store. Consider Create invoice instead of booking directly.',
  },
  not_booked_here_method: {
    sv: 'Betalsättet är inställt på Bokförs inte här för butiken. Kontrollera att försäljningen inte redan är bokförd på annat sätt.',
    en: 'This payment method is set to Not booked here for the store. Check that the sale is not already booked some other way.',
  },
  not_booked_here_refund: {
    sv: 'Betalsättet är inställt på Bokförs inte här för butiken. Bokför återbetalningen bara om ordern är bokförd här, och på samma betalkonto som ordern.',
    en: 'This payment method is set to Not booked here for the store. Book the refund only if its order is booked here, and on the same payment account as the order.',
  },
}

function warning(code: keyof typeof WARNING_TEXT): OperationWarning {
  return { code, message_sv: WARNING_TEXT[code].sv, message_en: WARNING_TEXT[code].en }
}

/**
 * The advisories a person booking this order should read: never blocking,
 * the same hints the booking dialog shows plus the ones only an unattended
 * caller needs (a destination outside Sweden, a non-Swedish VAT rate, an
 * inferred VAT split).
 */
export function webshopOrderWarnings(
  order: WebshopOrder,
  settings: WebshopStoreSettings | null,
): OperationWarning[] {
  const out: OperationWarning[] = []
  // Whether to book it at all, before the hints on how.
  const { invoiceMode, notBookedHere } = resolvePaymentAccount(order, settings)
  if (notBookedHere) out.push(warning(order.row_type === 'order' ? 'not_booked_here_method' : 'not_booked_here_refund'))
  const country = order.customer_country?.toUpperCase()
  // The store's country rules answer the question for the buckets they
  // cover; the hint stays for the rest, and for platforms they do not apply to.
  const routing = routeOrder(order, settings)
  if (country && country !== 'SE' && (routing.country === null || routing.unroutedRates.length > 0)) {
    out.push(warning('country_outside_sweden'))
  }
  for (const code of resolveBookingWarnings(order, settings)) {
    // Same advisory as country_outside_sweden above, under the code agents
    // already know.
    if (code !== 'country_not_routed') out.push(warning(code))
  }
  if (order.vat_breakdown.length === 0) out.push(warning('vat_breakdown_missing'))
  // Never the advice to invoice an order that cannot become an invoice.
  if (order.row_type === 'order' && invoiceMode && !orderVatAbroad(order, settings)) out.push(warning('invoice_mode_method'))
  if (suggestedBooking(order, settings)?.gap?.booked === null) out.push(warning('vat_breakdown_gap'))
  return out
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

export interface ListWebshopOrdersInput {
  booked?: 'booked' | 'unbooked'
  platform?: WebshopPlatform
  row_type?: 'order' | 'refund'
  from?: string
  to?: string
  country?: string
  limit?: number
  offset?: number
}

const DEFAULT_LIMIT = 50

export async function listWebshopOrders(
  ctx: OperationContext,
  input: ListWebshopOrdersInput,
): Promise<
  OperationOutcome<{
    orders: WebshopOrder[]
    total: number
    /** The listed orders' verifikat that a storno released (isWebshopBookingReleased). */
    releasedEntryIds: string[]
  }>
> {
  const limit = input.limit ?? DEFAULT_LIMIT
  const offset = input.offset ?? 0
  // The booked split needs the company's released verifikat before the
  // query; without it, the page's own are read after.
  let companyReleased: string[] | null = null
  if (input.booked) {
    try {
      companyReleased = Array.from((await readCompanyReleasedWebshopBookings(ctx.supabase, ctx.companyId)).keys())
    } catch (err) {
      ctx.log.error('failed to read released webshop bookings', err as Error)
      return { ok: false, code: 'WEBSHOP_ORDER_READ_FAILED' }
    }
  }
  let query = ctx.supabase
    .from('webshop_orders')
    .select('*', { count: 'exact' })
    .eq('company_id', ctx.companyId)
    .order('order_date', { ascending: false })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1)
  if (input.platform) query = query.eq('platform', input.platform)
  if (input.row_type) query = query.eq('row_type', input.row_type)
  if (input.from) query = query.gte('order_date', input.from)
  if (input.to) query = query.lte('order_date', input.to)
  if (input.country) query = query.eq('customer_country', input.country.toUpperCase())
  // Same split as the Orders page: "booked" is every exit that books (booked
  // here or marked as booked outside, never a voided row), "unbooked" the
  // open set.
  if (input.booked && companyReleased) {
    query = whereWebshopOrderBooked(query, input.booked, companyReleased)
  }
  const { data, error, count } = await query
  if (error) {
    ctx.log.error('failed to list webshop orders', error)
    return { ok: false, code: 'WEBSHOP_ORDER_READ_FAILED' }
  }
  const orders = (data ?? []) as WebshopOrder[]
  let releasedEntryIds: string[]
  try {
    const named = orders.map((order) => order.journal_entry_id)
    releasedEntryIds = companyReleased
      ? companyReleased.filter((id) => named.includes(id))
      : Array.from((await readReleasedWebshopBookings(ctx.supabase, ctx.companyId, named)).keys())
  } catch (err) {
    ctx.log.error('failed to read released webshop bookings', err as Error)
    return { ok: false, code: 'WEBSHOP_ORDER_READ_FAILED' }
  }
  return { ok: true, data: { orders, total: count ?? 0, releasedEntryIds } }
}

// ---------------------------------------------------------------------------
// Get
// ---------------------------------------------------------------------------

export interface WebshopOrderSuggestion {
  entry_date: string
  fiscal_period_id: string | null
  description: string
  payment_account: string
  payment_account_mapped: boolean
  /** Null while a non-SEK order has no exchange rate: booking is blocked until it resolves. */
  lines: CreateJournalEntryLineInput[] | null
}

async function loadStoreSettings(
  ctx: OperationContext,
  order: Pick<WebshopOrder, 'platform' | 'store_scope'>,
): Promise<WebshopStoreSettings | null> {
  const { data, error } = await ctx.supabase
    .from('webshop_store_settings')
    .select('*')
    .eq('company_id', ctx.companyId)
    .eq('platform', order.platform)
    .eq('store_scope', order.store_scope)
    .maybeSingle()
  // Unread is not "no store settings": the prefill would name the default
  // payment account instead of the store's own.
  if (error) throw dbError(error, 'webshop store settings read failed')
  return (data as WebshopStoreSettings | null) ?? null
}

/**
 * The dialog's prefill, or null while a non-SEK order has no exchange rate
 * (the builder refuses to guess one, and the dialog shows no lines either).
 */
function suggestedLines(
  order: WebshopOrder,
  settings: WebshopStoreSettings | null,
): CreateJournalEntryLineInput[] | null {
  return suggestedBooking(order, settings)?.lines ?? null
}

function suggestedBooking(order: WebshopOrder, settings: WebshopStoreSettings | null): OrderBooking | null {
  try {
    return buildOrderBooking({ order, settings })
  } catch {
    // Only a non-SEK order without an exchange rate throws: no prefill yet.
    return null
  }
}

export async function getWebshopOrder(
  ctx: OperationContext,
  input: { webshop_order_id: string },
): Promise<
  OperationOutcome<{
    order: WebshopOrder
    /** A storno released the order from the verifikat it names (isWebshopBookingReleased). */
    released: boolean
    suggestion: WebshopOrderSuggestion
    warnings: OperationWarning[]
  }>
> {
  const order = await loadWebshopOrder(ctx.supabase, ctx.companyId, input.webshop_order_id)
  if (!order) return { ok: false, code: 'WEBSHOP_ORDER_NOT_FOUND', details: { webshop_order_id: input.webshop_order_id } }
  let released = false
  if (order.journal_entry_id) {
    try {
      released = (await readReleasedWebshopBookings(ctx.supabase, ctx.companyId, [order.journal_entry_id])).has(
        order.journal_entry_id,
      )
    } catch (err) {
      ctx.log.error('failed to read released webshop bookings', err as Error)
      return { ok: false, code: 'WEBSHOP_ORDER_READ_FAILED' }
    }
  }
  let settings: WebshopStoreSettings | null
  try {
    settings = await loadStoreSettings(ctx, order)
  } catch (err) {
    ctx.log.error('failed to read the webshop store settings', err as Error)
    return { ok: false, code: 'WEBSHOP_ORDER_READ_FAILED' }
  }
  const payment = resolvePaymentAccount(order, settings)
  const entryDate = defaultEntryDate(order)
  return {
    ok: true,
    data: {
      order,
      released,
      suggestion: {
        entry_date: entryDate,
        fiscal_period_id: await findFiscalPeriod(ctx.supabase, ctx.companyId, entryDate),
        description: orderBookingDescription(order),
        payment_account: payment.account,
        payment_account_mapped: payment.mapped,
        lines: suggestedLines(order, settings),
      },
      warnings: webshopOrderWarnings(order, settings),
    },
  }
}

// ---------------------------------------------------------------------------
// Book
// ---------------------------------------------------------------------------

export interface BookWebshopOrderOperationInput {
  webshop_order_id: string
  lines: CreateJournalEntryLineInput[]
  entry_date?: string
  fiscal_period_id?: string
  description?: string
  voucher_series?: string
  notes?: string
  /** The bank row that paid the order, linked to the verifikat once it is posted (crm#1993). */
  transaction_id?: string
  /** The order the approver saw (stagedFingerprint), pinned when the booking was staged. */
  order_fingerprint?: string
}

export interface BookWebshopOrderTransactionLink {
  transaction_id: string
  linked: boolean
  /** Why the row was not linked: the link door's refusal. Null when it was. */
  refusal: { code: string; message_sv: string; message_en: string } | null
}

export interface BookWebshopOrderResult {
  webshop_order_id: string
  journal_entry_id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  underlag_archived: boolean
  /** Present when transaction_id was given. */
  transaction_link?: BookWebshopOrderTransactionLink
}

/** The derivationFingerprint a staged booking carries, hashed: a dry run answers it, and what it is made of is ours. */
function stagedFingerprint(order: WebshopOrder): string {
  return createHash('sha256').update(derivationFingerprint(order)).digest('hex')
}

/**
 * Everything the commit would refuse, checked without writing: the order's
 * state, its exchange rate, the lines, the period and its locks, and the
 * accounts. A prefill account the commit adds to the chart itself
 * (ensureWebshopPrefillAccounts) is not refused here, so the dry run and the
 * commit agree.
 */
async function prepareBooking(
  ctx: OperationContext,
  input: BookWebshopOrderOperationInput,
): Promise<
  | Failure
  | {
      ok: true
      order: WebshopOrder
      /** The row as it was read, before a missing exchange rate was worked out. */
      readAs: WebshopOrder
      fiscalPeriodId: string
      entryDate: string
      description: string
      /** The series the verifikat is drafted in; unset takes the default. */
      voucherSeries: string | undefined
    }
> {
  const { supabase, companyId } = ctx
  const order = await loadWebshopOrder(supabase, companyId, input.webshop_order_id)
  if (!order) return { ok: false, code: 'WEBSHOP_ORDER_NOT_FOUND', details: { webshop_order_id: input.webshop_order_id } }

  const guard = await assertOrderBookable(supabase, companyId, order)
  if (guard) return { ok: false, code: guard.code, ...(guard.details ? { details: guard.details } : {}) }

  const resolution = await resolveOrderFx(supabase, companyId, order, ctx.log, { persist: false })
  if (!resolution.ok) return { ok: false, code: resolution.code, details: { currency: order.currency } }
  const resolved = resolution.order

  // Staged lines wait for a person, and a store sync can change the order
  // meanwhile: the approval books the order the approver saw, or refuses.
  if (input.order_fingerprint !== undefined && input.order_fingerprint !== stagedFingerprint(resolved)) {
    return { ok: false, code: 'WEBSHOP_ORDER_CHANGED', details: { order_number: order.order_number } }
  }

  try {
    assertLinesWellFormed(input.lines)
  } catch (err) {
    return typedFailure(err)
  }
  const balance = validateBalance(input.lines)
  if (!balance.valid) {
    return typedFailure(new JournalEntryNotBalancedError(balance.totalDebit, balance.totalCredit, 'draft'))
  }

  const entryDate = input.entry_date ?? defaultEntryDate(resolved)
  let fiscalPeriodId = input.fiscal_period_id ?? null
  if (fiscalPeriodId) {
    const { data: period, error: periodError } = await supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end')
      .eq('id', fiscalPeriodId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (periodError) {
      ctx.log.error('webshop order fiscal period read failed', periodError)
      return { ok: false, code: 'WEBSHOP_ORDER_READ_FAILED' }
    }
    if (!period) return typedFailure(new FiscalPeriodNotFoundError())
    if (entryDate < period.period_start || entryDate > period.period_end) {
      return typedFailure(
        new EntryDateOutsideFiscalPeriodError(entryDate, period.name, period.period_start, period.period_end),
      )
    }
  } else {
    // A year this booking opens is opened as the order is drafted (bookOrderThroughEngine).
    fiscalPeriodId = await fiscalPeriodForPreview(supabase, companyId, entryDate)
    if (fiscalPeriodId === null) return typedFailure(new FiscalPeriodNotFoundError())
  }

  const lock = await checkPeriodLock(supabase, companyId, entryDate)
  if (lock.locked) {
    return {
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: lock.reason, fiscal_period_id: lock.fiscal_period_id, entry_date: entryDate },
    }
  }

  // A released order books again in its reversed verifikat's series and
  // fiscal year: the commit's own placement, so the dry run refuses it too.
  let placed: OrderBookingPlacement
  try {
    placed = await placeOrderBooking(supabase, companyId, resolved, {
      fiscal_period_id: fiscalPeriodId,
      voucher_series: input.voucher_series,
    })
  } catch (err) {
    ctx.log.error('webshop order placement read failed', err as Error)
    return { ok: false, code: 'WEBSHOP_ORDER_READ_FAILED' }
  }
  if (!placed.ok) {
    return { ok: false, code: placed.failure.code, ...(placed.failure.details ? { details: placed.failure.details } : {}) }
  }

  const unresolvable = (
    await findUnresolvableAccounts(
      supabase,
      companyId,
      input.lines.map((l) => l.account_number),
    )
  ).filter((n) => !WEBSHOP_PREFILL_ACCOUNTS.includes(n))
  if (unresolvable.length > 0) return typedFailure(new AccountsNotInChartError(unresolvable))

  return {
    ok: true,
    order: resolved,
    readAs: order,
    fiscalPeriodId,
    entryDate,
    description: input.description ?? orderBookingDescription(resolved),
    voucherSeries: placed.voucherSeries,
  }
}

function bookFailure(outcome: Extract<BookWebshopOrderOutcome, { ok: false }>, ctx: OperationContext): Failure {
  switch (outcome.kind) {
    case 'not_found':
      return { ok: false, code: 'WEBSHOP_ORDER_NOT_FOUND' }
    case 'not_bookable':
      return {
        ok: false,
        code: outcome.failure.code,
        ...(outcome.failure.details ? { details: outcome.failure.details } : {}),
      }
    case 'fx_unresolved':
      return { ok: false, code: 'WEBSHOP_ORDER_FX_UNRESOLVED', details: { currency: outcome.currency } }
    case 'bank_row_refused':
      return { ok: false, code: outcome.code, details: outcome.details }
    case 'claimed_elsewhere':
      return { ok: false, code: 'WEBSHOP_ORDER_ALREADY_BOOKED' }
    case 'claim_error':
      return { ok: false, code: 'WEBSHOP_ORDER_BOOKING_FAILED' }
    case 'engine_error':
      if (isBookkeepingError(outcome.error)) return typedFailure(outcome.error)
      ctx.log.error(`webshop order ${outcome.stage} failed`, outcome.error as Error)
      return {
        ok: false,
        code: 'WEBSHOP_ORDER_BOOKING_FAILED',
        messageSv: getErrorMessage(outcome.error, { context: 'transaction' }),
      }
  }
}

export async function bookWebshopOrderWithLines(
  ctx: OperationContext,
  input: BookWebshopOrderOperationInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<BookWebshopOrderResult>> {
  const prepared = await prepareBooking(ctx, input)
  if (!prepared.ok) return prepared
  const { order, readAs, fiscalPeriodId, entryDate, description, voucherSeries } = prepared

  if (options.dryRun) {
    // The bank row the approval links: the same check the commit runs
    // before it posts (bookWebshopOrder), so the dry run refuses what the
    // approval would.
    let bankRow: OrderBankRow | null = null
    if (input.transaction_id) {
      const checked = await checkOrderBankRow(ctx.supabase, ctx.companyId, order, input.lines, input.transaction_id, ctx.log)
      if (!checked.ok) return { ok: false, code: checked.code, details: checked.details }
      bankRow = checked.row
    }
    let settings: WebshopStoreSettings | null
    try {
      settings = await loadStoreSettings(ctx, order)
    } catch (err) {
      ctx.log.error('failed to read the webshop store settings', err as Error)
      return { ok: false, code: 'WEBSHOP_ORDER_READ_FAILED' }
    }
    return {
      ok: true,
      dryRun: true,
      preview: {
        webshop_order_id: order.id,
        order_number: order.order_number,
        platform: order.platform,
        row_type: order.row_type,
        customer_country: order.customer_country,
        currency: order.currency,
        total: order.total,
        total_sek: order.total_sek,
        order_fingerprint: stagedFingerprint(order),
        ...(bankRow
          ? {
              transaction_id: bankRow.transactionId,
              transaction_date: bankRow.date,
              transaction_amount: bankRow.amount,
              transaction_currency: bankRow.currency,
              transaction_description: bankRow.description,
              bank_account: bankRow.accountNumber,
            }
          : {}),
        journal_entry: await withOpenedFiscalYear(
          ctx.supabase,
          ctx.companyId,
          await toEntryPreviewWithSeries(ctx.supabase, ctx.companyId, {
            fiscal_period_id: fiscalPeriodId,
            entry_date: entryDate,
            description,
            source_type: 'webshop_order',
            source_id: order.id,
            voucher_series: voucherSeries,
            notes: input.notes,
            lines: input.lines,
          }),
        ),
        warnings: webshopOrderWarnings(order, settings).map((w) => w.code),
        will: bankRow
          ? 'post this verifikat (source_type webshop_order) linked to the order, archive the orderunderlag on it, and link the bank transaction to it'
          : 'post this verifikat (source_type webshop_order) linked to the order, and archive the orderunderlag on it',
      },
    }
  }

  const outcome = await bookWebshopOrder(
    ctx.supabase,
    ctx.companyId,
    ctx.userId,
    order.id,
    {
      fiscal_period_id: fiscalPeriodId,
      entry_date: entryDate,
      description,
      lines: input.lines,
      voucher_series: input.voucher_series,
      notes: input.notes,
    },
    ctx.log,
    { transactionId: input.transaction_id, readAs: derivationFingerprint(readAs) },
  )
  if (!outcome.ok) return bookFailure(outcome, ctx)

  const warnings: OperationWarning[] = []
  if (!outcome.underlagArchived) {
    warnings.push({
      code: 'WEBSHOP_ORDER_UNDERLAG_NOT_ARCHIVED',
      message_sv: 'Verifikatet bokfördes men orderunderlaget kunde inte arkiveras. Bifoga ett underlag från listan Saknar underlag.',
      message_en: 'The voucher was booked but the order underlag could not be archived. Attach one from the missing-underlag list.',
    })
  }
  // The booking stands whatever the link answers: a refused link is said in
  // the answer (data and warning), and the row is linked by hand afterwards.
  const link = outcome.transactionLink
  if (link && !link.linked) {
    warnings.push({
      code: 'WEBSHOP_ORDER_TRANSACTION_NOT_LINKED',
      message_sv: `Verifikatet bokfördes, men banktransaktionen kopplades inte till det: ${link.messageSv} Koppla transaktionen till verifikatet när det är åtgärdat.`,
      message_en: `The voucher was booked, but the bank transaction was not linked to it: ${link.messageEn} Link it with gnubok_link_transaction_to_journal_entry once that is resolved.`,
    })
  }

  return {
    ok: true,
    created: true,
    data: {
      webshop_order_id: order.id,
      journal_entry_id: outcome.journalEntryId,
      voucher_series: outcome.journalEntry?.voucher_series ?? null,
      voucher_number: outcome.journalEntry?.voucher_number ?? null,
      entry_date: entryDate,
      underlag_archived: outcome.underlagArchived,
      ...(link
        ? {
            transaction_link: {
              transaction_id: link.transactionId,
              linked: link.linked,
              refusal: link.linked ? null : { code: link.code, message_sv: link.messageSv, message_en: link.messageEn },
            },
          }
        : {}),
    },
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}
