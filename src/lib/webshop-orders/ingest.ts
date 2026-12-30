import { sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { chunk } from '@/lib/utils'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'
import { roundOre as round } from '@/lib/money'
import { addDaysIso } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import type { Currency, WebshopOrder } from '@/types'
import type {
  WebshopOrderRemovalResult,
  WebshopOrderRowOutcome,
  WebshopOrderUpsert,
  WebshopOrderUpsertOptions,
  WebshopOrderUpsertResult,
} from './types'

const log = createLogger('webshop-orders/ingest')

/**
 * Upsert service for webshop order rows: the single write path the platform
 * syncs (woocommerce/shopify/nyehandel extensions) use, mirroring how the transactions
 * feed goes through ingestTransactions().
 *
 * Unlike the append-only transactions feed, order rows are living mirrors:
 * status changes, date_paid arriving later, growing refund totals and billing
 * corrections all land as updates on (company_id, external_id). The boundary
 * is the financial freeze: once a row is booked (journal_entry_id) or
 * invoiced (invoice_id), financial fields are immutable (DB trigger). This
 * service respects that application-side: a frozen row whose incoming
 * financials differ gets remote_changed_after_freeze = true and only its
 * safe fields updated, so the sync never trips the trigger and divergence is
 * surfaced instead of silently dropped.
 *
 * Also owns:
 * - FX enrichment: non-SEK rows get exchange_rate/total_sek via Riksbanken
 *   (rate date = paid date, falling back to order date). Unresolved rates
 *   leave total_sek null; booking is blocked until a later sync resolves it.
 * - Legacy cross-marking: rows whose external_id already exists in the
 *   transactions feed (imported before the Orders switch-over) get
 *   legacy_transaction_id set, and the booking route refuses to double-book.
 * - Refund parenting: refund rows resolve parent_external_id to
 *   parent_order_id (parent in the same batch or already in the table).
 * - The answer per row (result.rows): what was done with each incoming row,
 *   for a caller that names every row in its own answer (the API import).
 *   With `dryRun` the same decisions are made and nothing is written.
 */

/** Batch size for selects/inserts; keeps PostgREST URLs and payloads sane. */
const CHUNK_SIZE = 200

/**
 * Stands in for the id of a row a dry run would insert, so a refund later in
 * the same call finds its order as it would after the insert. Never written.
 */
const DRY_RUN_ROW_ID = 'dry-run'

/** Financial fields the freeze protects; compared to detect remote drift. */
const FINANCIAL_FIELDS = [
  'total',
  'total_tax',
  'currency',
  'order_date',
  'paid_date',
  'is_paid',
  'payment_method',
] as const

type ExistingRow = Pick<
  WebshopOrder,
  | 'id'
  | 'external_id'
  | 'parent_order_id'
  | 'journal_entry_id'
  | 'invoice_id'
  | 'manually_booked_at'
  | 'legacy_transaction_id'
  | 'remote_changed_after_freeze'
  | 'total'
  | 'total_tax'
  | 'total_sek'
  | 'exchange_rate'
  | 'currency'
  | 'order_date'
  | 'paid_date'
  | 'is_paid'
  | 'payment_method'
  | 'payment_method_title'
  | 'gateway_reference'
  | 'order_number'
  | 'status'
  | 'refunded_total'
  | 'store_label'
  | 'connection_id'
  | 'customer_name'
  | 'customer_company'
  | 'customer_email'
  | 'customer_orgnr'
  | 'customer_country'
  | 'customer_country_taxed'
  | 'customer_address_country'
  | 'customer_address_line1'
  | 'customer_address_line2'
  | 'customer_postal_code'
  | 'customer_city'
  | 'customer_vat_number'
  | 'ships_nothing'
  | 'ships_everything'
  | 'vat_breakdown'
  | 'line_items'
>

/**
 * Rows whose financials must not be silently refreshed. Booked/invoiced rows
 * are frozen by the DB trigger; manually marked rows (#1879) are treated the
 * same APPLICATION-side: the user asserted "this row is covered by verifikat
 * X", so a remote financial delta must surface as remote_changed_after_freeze
 * (the same badge booked rows get) instead of mutating the row under that
 * assertion and hiding the incremental business event forever.
 */
function isFrozen(
  row: Pick<ExistingRow, 'journal_entry_id' | 'invoice_id' | 'manually_booked_at'>,
): boolean {
  return (
    row.journal_entry_id !== null ||
    row.invoice_id !== null ||
    row.manually_booked_at !== null
  )
}

/**
 * Field-wise jsonb array comparison. NEVER JSON.stringify: Postgres jsonb
 * does not preserve object key order, so a stringify of what PostgREST
 * returns differs from a stringify of what was inserted even when the
 * values are identical (that bug falsely flagged every booked row as
 * remote-changed on the first re-poll). Array ORDER is preserved by jsonb,
 * so element-by-element field comparison is exact.
 *
 * `ignoreNet`: a booked Shopify row compares the rate and tax per bucket
 * only. Shopify reports no net, the sync works it out from the total and the
 * tax, so with the total, the total tax and every rate's tax unchanged a
 * moved net is our reading of the same order changing (the one-rate net
 * became total less tax), not the store. Platforms that report their own
 * nets keep comparing them.
 */
function sameVatBreakdown(
  a: ExistingRow['vat_breakdown'],
  b: WebshopOrderUpsert['vat_breakdown'],
  { ignoreNet = false }: { ignoreNet?: boolean } = {},
): boolean {
  if (a.length !== b.length) return false
  return a.every(
    (bucket, i) =>
      bucket.rate === b[i].rate && (ignoreNet || bucket.net === b[i].net) && bucket.tax === b[i].tax,
  )
}

function sameLineItems(
  a: ExistingRow['line_items'],
  b: WebshopOrderUpsert['line_items'],
): boolean {
  if (a.length !== b.length) return false
  return a.every(
    (item, i) =>
      item.name === b[i].name &&
      item.quantity === b[i].quantity &&
      item.total === b[i].total &&
      item.total_tax === b[i].total_tax &&
      (item.vat_rate ?? null) === (b[i].vat_rate ?? null),
  )
}

/**
 * Whether a stored order or paid date is the UTC day of the instant the
 * incoming Swedish day was read from. Rows synced before the syncs read the
 * Swedish calendar day (#58) hold the UTC day, which lags it by exactly one
 * for an order placed between midnight and 01:00/02:00 Stockholm time. That
 * is our reading changing, not the store. (A store-side edit moving a date
 * exactly one day later passes too; the verifikat keeps its own date.)
 */
function isUtcDayOfSameInstant(stored: string | null, incoming: string | null): boolean {
  return stored !== null && incoming !== null && addDaysIso(stored, 1) === incoming
}

/**
 * Whether the row's sender states every figure itself: a row sent over the
 * API (platform 'api', lib/webshop-orders/api-import.ts). No reading of ours
 * stands between the sender and the row, so nothing it sends differently is
 * our reading changing: a booked api row is compared as it is.
 */
function senderStatesEveryFigure(incoming: Pick<WebshopOrderUpsert, 'platform'>): boolean {
  return incoming.platform === 'api'
}

/**
 * Whether one of two readings of a Shopify refund has no VAT split: its lines
 * could not be read, or did not tell it (the sync's refundPartsBreakdown). Its
 * total_tax is then an estimate, so neither figure says that the store changed
 * the refund. What was paid back is still compared.
 */
function refundVatUnread(existing: ExistingRow, incoming: WebshopOrderUpsert): boolean {
  return (
    incoming.platform === 'shopify' &&
    incoming.row_type === 'refund' &&
    (existing.vat_breakdown.length === 0) !== (incoming.vat_breakdown.length === 0)
  )
}

/**
 * `frozen`: a booked row compares its dates with isUtcDayOfSameInstant, so a
 * row booked on the UTC day is not flagged as changed in the store after
 * booking. Its verifikat keeps the date it was booked with. Not for a row
 * sent over the API, which was never stored on a UTC day: its sender states
 * the Swedish day, so a date one day later is a changed date (a sale moved
 * from 31 December to 1 January is another VAT period and another year). A
 * Shopify row's VAT buckets are compared without their nets
 * (sameVatBreakdown), and a Shopify refund's VAT not at all when one of the
 * two readings has no split (refundVatUnread).
 */
function financialsDiffer(
  existing: ExistingRow,
  incoming: WebshopOrderUpsert,
  { frozen = false }: { frozen?: boolean } = {},
): boolean {
  const vatUnread = frozen && refundVatUnread(existing, incoming)
  for (const field of FINANCIAL_FIELDS) {
    if (vatUnread && field === 'total_tax') continue
    const before = existing[field] ?? null
    const after = incoming[field] ?? null
    if (before === after) continue
    if (
      frozen &&
      !senderStatesEveryFigure(incoming) &&
      (field === 'order_date' || field === 'paid_date') &&
      isUtcDayOfSameInstant(before as string | null, after as string | null)
    ) {
      continue
    }
    return true
  }
  if (vatUnread) return false
  return !sameVatBreakdown(existing.vat_breakdown, incoming.vat_breakdown, {
    ignoreNet: frozen && incoming.platform === 'shopify',
  })
}

/** Non-financial fields that keep syncing on every row, frozen or not. */
function safeFields(incoming: WebshopOrderUpsert) {
  return {
    status: incoming.status,
    refunded_total: incoming.refunded_total,
    store_label: incoming.store_label,
    connection_id: incoming.connection_id,
  }
}

interface FxResolution {
  total_sek: number | null
  exchange_rate: number | null
}

/**
 * Resolve SEK amount for one row, with a per-run (currency, date) cache.
 * Unknown currencies and Riksbanken failures resolve to nulls: booking stays
 * blocked, never a fake 1:1 rate.
 */
async function resolveFx(
  supabase: SupabaseClient,
  row: WebshopOrderUpsert,
  cache: Map<string, number | null>,
): Promise<FxResolution> {
  const currency = row.currency.toUpperCase()
  if (currency === 'SEK') return { total_sek: round(row.total), exchange_rate: 1 }
  const rateDate = row.paid_date ?? row.order_date
  const cacheKey = `${currency}:${rateDate}`
  let rate = cache.get(cacheKey)
  if (rate === undefined) {
    try {
      const result = await fetchExchangeRate(
        currency as Currency,
        new Date(`${rateDate}T00:00:00Z`),
        supabase,
      )
      rate = result?.rate ?? null
    } catch (err) {
      log.warn('exchange rate fetch failed; row stays unbookable until resolved', {
        currency,
        rateDate,
        message: err instanceof Error ? err.message : String(err),
      })
      rate = null
    }
    cache.set(cacheKey, rate)
  }
  if (rate === null) return { total_sek: null, exchange_rate: null }
  return { total_sek: sekOfForeign(row.total, rate), exchange_rate: rate }
}

export async function upsertWebshopOrders(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  rows: WebshopOrderUpsert[],
  { dryRun = false }: WebshopOrderUpsertOptions = {},
): Promise<WebshopOrderUpsertResult> {
  // What was done with each row, answered as result.rows.
  const outcomes: WebshopOrderRowOutcome[] = []
  const result: WebshopOrderUpsertResult = {
    inserted: 0,
    updated: 0,
    unchanged: 0,
    frozenFlagged: 0,
    crossMarked: 0,
    errors: 0,
    rows: outcomes,
  }
  if (rows.length === 0) return result

  const recordError = (err: unknown) => {
    result.errors += 1
    if (!result.firstError) {
      const anyErr = err as { message?: string; code?: string | null }
      result.firstError = {
        message: anyErr?.message ?? String(err),
        code: anyErr?.code ?? null,
      }
    }
  }

  // Two phases: ALL order rows first, then refund rows. A refund's parent is
  // resolved from knownIds, which is only populated once the parent's insert
  // has actually executed; mixing both row types in one batch would leave
  // same-batch refunds unparented.
  const orderRows = rows.filter((r) => r.row_type === 'order')
  const refundRows = rows.filter((r) => r.row_type === 'refund')

  const fxCache = new Map<string, number | null>()
  // external_id -> row id, for refund parenting across chunks.
  const knownIds = new Map<string, string>()
  // external_id -> ships_nothing of the booked, invoiced or marked orders. A
  // refund takes the answer its order was booked with, whatever the store
  // says today, so that both land on the same accounts.
  const bookedShipsNothing = new Map<string, boolean>()

  for (const batch of [...chunk(orderRows, CHUNK_SIZE), ...chunk(refundRows, CHUNK_SIZE)]) {
    const externalIds = batch.map((r) => r.external_id)
    const parentIds = batch
      .map((r) => r.parent_external_id)
      .filter((id): id is string => id !== null && !knownIds.has(id))
    const lookupIds = Array.from(new Set([...externalIds, ...parentIds]))

    const { data: existingData, error: existingError } = await supabase
      .from('webshop_orders')
      .select(
        'id, external_id, parent_order_id, journal_entry_id, invoice_id, manually_booked_at, legacy_transaction_id, remote_changed_after_freeze, total, total_tax, total_sek, exchange_rate, currency, order_date, paid_date, is_paid, payment_method, payment_method_title, gateway_reference, order_number, status, refunded_total, store_label, connection_id, customer_name, customer_company, customer_email, customer_orgnr, customer_country, customer_country_taxed, customer_address_country, customer_address_line1, customer_address_line2, customer_postal_code, customer_city, customer_vat_number, ships_nothing, ships_everything, vat_breakdown, line_items',
      )
      .eq('company_id', companyId)
      .in('external_id', lookupIds)
    if (existingError) {
      recordError(existingError)
      continue
    }
    const existingByExternalId = new Map<string, ExistingRow>()
    for (const row of (existingData ?? []) as ExistingRow[]) {
      existingByExternalId.set(row.external_id, row)
      knownIds.set(row.external_id, row.id)
      if (isFrozen(row)) {
        bookedShipsNothing.set(row.external_id, row.ships_nothing === true)
      }
    }

    // Legacy feed overlap for this batch, one query.
    const { data: legacyData, error: legacyError } = await supabase
      .from('transactions')
      .select('id, external_id')
      .eq('company_id', companyId)
      .in('external_id', externalIds)
    if (legacyError) {
      recordError(legacyError)
      continue
    }
    const legacyByExternalId = new Map<string, string>()
    for (const row of (legacyData ?? []) as Array<{ id: string; external_id: string }>) {
      legacyByExternalId.set(row.external_id, row.id)
    }

    const inserts: Array<Record<string, unknown>> = []
    // external_ids of this batch's inserts stored without a SEK amount.
    const insertsWithoutSek = new Set<string>()

    for (const incoming of batch) {
      const existing = existingByExternalId.get(incoming.external_id)
      const legacyTransactionId = legacyByExternalId.get(incoming.external_id) ?? null
      const parentOrderId = incoming.parent_external_id
        ? (knownIds.get(incoming.parent_external_id) ?? null)
        : null
      const shipsNothing =
        (incoming.parent_external_id ? bookedShipsNothing.get(incoming.parent_external_id) : undefined) ??
        incoming.ships_nothing === true

      if (!existing) {
        if (dryRun) {
          knownIds.set(incoming.external_id, DRY_RUN_ROW_ID)
          result.inserted += 1
          if (legacyTransactionId) result.crossMarked += 1
          outcomes.push({ external_id: incoming.external_id, id: null, outcome: 'inserted' })
          continue
        }
        const fx = await resolveFx(supabase, incoming, fxCache)
        if (fx.total_sek === null) insertsWithoutSek.add(incoming.external_id)
        inserts.push({
          company_id: companyId,
          user_id: userId,
          platform: incoming.platform,
          store_scope: incoming.store_scope,
          store_label: incoming.store_label,
          connection_id: incoming.connection_id,
          row_type: incoming.row_type,
          parent_order_id: parentOrderId,
          external_id: incoming.external_id,
          platform_order_id: incoming.platform_order_id,
          order_number: incoming.order_number,
          status: incoming.status,
          is_paid: incoming.is_paid,
          order_date: incoming.order_date,
          paid_date: incoming.paid_date,
          currency: incoming.currency.toUpperCase(),
          total: incoming.total,
          total_tax: incoming.total_tax,
          total_sek: fx.total_sek,
          exchange_rate: fx.exchange_rate,
          vat_breakdown: incoming.vat_breakdown,
          line_items: incoming.line_items,
          customer_name: incoming.customer_name,
          customer_company: incoming.customer_company,
          customer_email: incoming.customer_email,
          customer_orgnr: incoming.customer_orgnr,
          customer_country: incoming.customer_country,
          customer_country_taxed: incoming.customer_country_taxed === true,
          customer_address_country: incoming.customer_address_country ?? null,
          customer_address_line1: incoming.customer_address_line1 ?? null,
          customer_address_line2: incoming.customer_address_line2 ?? null,
          customer_postal_code: incoming.customer_postal_code ?? null,
          customer_city: incoming.customer_city ?? null,
          customer_vat_number: incoming.customer_vat_number ?? null,
          ships_nothing: shipsNothing,
          ships_everything: incoming.ships_everything === true,
          payment_method: incoming.payment_method,
          payment_method_title: incoming.payment_method_title,
          gateway_reference: incoming.gateway_reference,
          refunded_total: incoming.refunded_total,
          legacy_transaction_id: legacyTransactionId,
        })
        if (legacyTransactionId) result.crossMarked += 1
        continue
      }

      if (isFrozen(existing)) {
        // A row sent over the API states the country its sale is taxed in,
        // and the accounts it was booked on follow that country: another
        // country, or one where there was none, is a change to what was
        // booked, flagged like a changed figure. The row keeps the country
        // it was booked with.
        const taxedCountryChanged =
          senderStatesEveryFigure(incoming) &&
          (existing.customer_country ?? null) !== (incoming.customer_country ?? null)
        const drifted = financialsDiffer(existing, incoming, { frozen: true }) || taxedCountryChanged
        const update: Record<string, unknown> = { ...safeFields(incoming) }
        if (drifted && !existing.remote_changed_after_freeze) {
          update.remote_changed_after_freeze = true
        }
        // A booked row gets its country filled in once, never changed or
        // cleared: rows booked before the sync read a country (Shopify,
        // crm#1032) get it on Hämta äldre ordrar, a known country stays the
        // one the order was booked with, and a store that later withholds
        // addresses cannot erase it. The reading the country was stored with
        // (customer_country_taxed) moves with it: a WooCommerce row booked on
        // its billing country keeps that country and says so. Not financial
        // fields, so the freeze trigger allows the write. Never a row sent
        // over the API: its country was stated when it was booked (above).
        const countryFilled =
          !senderStatesEveryFigure(incoming) &&
          existing.customer_country === null &&
          incoming.customer_country !== null
        if (countryFilled) {
          update.customer_country = incoming.customer_country
          update.customer_country_taxed = incoming.customer_country_taxed === true
        }
        // The store's statement that every line ships is filled in the same
        // way, once, for the OSS underlag (orderSupplyOf): the row was booked
        // before it was stored, or stored by a run that could not read it.
        // Not when the store changed the order after it was booked, whose
        // lines are then not the booked ones, and not over ships_nothing,
        // which chose the account. ships_nothing itself stays as booked: a
        // refund books by its order's.
        const goodsFilled =
          !drifted &&
          existing.remote_changed_after_freeze !== true &&
          existing.ships_nothing !== true &&
          existing.ships_everything !== true &&
          incoming.ships_everything === true
        if (goodsFilled) {
          update.ships_everything = true
        }
        const changedSafe =
          existing.status !== incoming.status ||
          existing.refunded_total !== incoming.refunded_total ||
          existing.store_label !== incoming.store_label ||
          existing.connection_id !== incoming.connection_id ||
          countryFilled ||
          goodsFilled ||
          update.remote_changed_after_freeze === true
        const frozenOutcome: WebshopOrderRowOutcome = {
          external_id: incoming.external_id,
          id: existing.id,
          outcome: 'frozen',
          remote_changed_after_freeze: drifted || existing.remote_changed_after_freeze === true,
        }
        if (!changedSafe) {
          result.unchanged += 1
          outcomes.push(frozenOutcome)
          continue
        }
        const { error } = dryRun
          ? { error: null }
          : await supabase
              .from('webshop_orders')
              .update(update)
              .eq('id', existing.id)
              .eq('company_id', companyId)
        if (error) {
          recordError(error)
        } else {
          result.updated += 1
          if (drifted) result.frozenFlagged += 1
          outcomes.push(frozenOutcome)
        }
        continue
      }

      // Unfrozen existing row: full refresh. Recompute FX only when the
      // money or dates moved; otherwise keep the stored resolution (or
      // retry a previously unresolved rate).
      const moneyMoved = financialsDiffer(existing, incoming)
      const needsFx = moneyMoved || existing.total_sek === null
      // A dry run fetches no rate: the row is decided as updated either way.
      const fx =
        needsFx && !dryRun
          ? await resolveFx(supabase, incoming, fxCache)
          : { total_sek: existing.total_sek, exchange_rate: existing.exchange_rate }
      const fxUnresolved = dryRun ? {} : { fx_unresolved: fx.total_sek === null }

      const update: Record<string, unknown> = {
        ...safeFields(incoming),
        order_number: incoming.order_number,
        is_paid: incoming.is_paid,
        order_date: incoming.order_date,
        paid_date: incoming.paid_date,
        currency: incoming.currency.toUpperCase(),
        total: incoming.total,
        total_tax: incoming.total_tax,
        total_sek: fx.total_sek,
        exchange_rate: fx.exchange_rate,
        vat_breakdown: incoming.vat_breakdown,
        line_items: incoming.line_items,
        customer_name: incoming.customer_name,
        customer_company: incoming.customer_company,
        customer_email: incoming.customer_email,
        customer_orgnr: incoming.customer_orgnr,
        customer_country: incoming.customer_country,
        customer_country_taxed: incoming.customer_country_taxed === true,
        customer_address_country: incoming.customer_address_country ?? null,
        customer_address_line1: incoming.customer_address_line1 ?? null,
        customer_address_line2: incoming.customer_address_line2 ?? null,
        customer_postal_code: incoming.customer_postal_code ?? null,
        customer_city: incoming.customer_city ?? null,
        customer_vat_number: incoming.customer_vat_number ?? null,
        ships_nothing: shipsNothing,
        ships_everything: incoming.ships_everything === true,
        payment_method: incoming.payment_method,
        payment_method_title: incoming.payment_method_title,
        gateway_reference: incoming.gateway_reference,
      }
      // Never null-out an already-resolved parent link (the parent may just
      // be absent from this batch's lookup).
      if (parentOrderId !== null) update.parent_order_id = parentOrderId
      // A refund stored before its order was is linked once the order is
      // found, even when nothing else changed: the refund's guards read the
      // order through this link.
      const newParentLink = parentOrderId !== null && existing.parent_order_id !== parentOrderId
      const newLegacyLink =
        existing.legacy_transaction_id === null && legacyTransactionId !== null
      if (newLegacyLink) {
        update.legacy_transaction_id = legacyTransactionId
        result.crossMarked += 1
      }

      // Every field the update payload writes must be compared here: a field
      // written but not compared makes its corrections silently drop as
      // "unchanged" (review finding: billing corrections).
      const unchanged =
        !moneyMoved &&
        !needsFx &&
        !newLegacyLink &&
        !newParentLink &&
        existing.status === incoming.status &&
        existing.refunded_total === incoming.refunded_total &&
        existing.store_label === incoming.store_label &&
        existing.connection_id === incoming.connection_id &&
        existing.order_number === incoming.order_number &&
        (existing.payment_method_title ?? null) === (incoming.payment_method_title ?? null) &&
        (existing.gateway_reference ?? null) === (incoming.gateway_reference ?? null) &&
        (existing.customer_name ?? null) === (incoming.customer_name ?? null) &&
        (existing.customer_company ?? null) === (incoming.customer_company ?? null) &&
        (existing.customer_email ?? null) === (incoming.customer_email ?? null) &&
        (existing.customer_orgnr ?? null) === (incoming.customer_orgnr ?? null) &&
        (existing.customer_country ?? null) === (incoming.customer_country ?? null) &&
        (existing.customer_country_taxed ?? false) === (incoming.customer_country_taxed === true) &&
        (existing.customer_address_country ?? null) === (incoming.customer_address_country ?? null) &&
        (existing.customer_address_line1 ?? null) === (incoming.customer_address_line1 ?? null) &&
        (existing.customer_address_line2 ?? null) === (incoming.customer_address_line2 ?? null) &&
        (existing.customer_postal_code ?? null) === (incoming.customer_postal_code ?? null) &&
        (existing.customer_city ?? null) === (incoming.customer_city ?? null) &&
        (existing.customer_vat_number ?? null) === (incoming.customer_vat_number ?? null) &&
        (existing.ships_nothing ?? false) === shipsNothing &&
        (existing.ships_everything ?? false) === (incoming.ships_everything === true) &&
        sameLineItems(existing.line_items, incoming.line_items)
      if (unchanged) {
        result.unchanged += 1
        outcomes.push({ external_id: incoming.external_id, id: existing.id, outcome: 'unchanged', ...fxUnresolved })
        continue
      }

      const { error } = dryRun
        ? { error: null }
        : await supabase
            .from('webshop_orders')
            .update(update)
            .eq('id', existing.id)
            .eq('company_id', companyId)
      if (error) {
        recordError(error)
      } else {
        result.updated += 1
        outcomes.push({ external_id: incoming.external_id, id: existing.id, outcome: 'updated', ...fxUnresolved })
      }
    }

    if (inserts.length > 0) {
      const { data: insertedRows, error: insertError } = await supabase
        .from('webshop_orders')
        .insert(inserts)
        .select('id, external_id')
      if (insertError) {
        recordError(insertError)
        log.warn('webshop order insert batch failed', {
          companyId,
          batchSize: inserts.length,
          code: (insertError as { code?: string }).code,
        })
      } else {
        result.inserted += insertedRows?.length ?? 0
        for (const row of (insertedRows ?? []) as Array<{ id: string; external_id: string }>) {
          knownIds.set(row.external_id, row.id)
          outcomes.push({
            external_id: row.external_id,
            id: row.id,
            outcome: 'inserted',
            fx_unresolved: insertsWithoutSek.has(row.external_id),
          })
        }
      }
    }
  }

  return result
}

/**
 * Delete rows the store no longer considers money events (WooCommerce
 * 'failed' payment attempts: user report, failed checkouts sat forever as
 * unbookable "Ej betald" rows). The freeze boundary applies to deletes as it
 * does to updates, application-side here because the table has no
 * delete-protection trigger:
 *
 * - a frozen row (booked / invoiced / manually marked) is never deleted;
 * - a paid row is never deleted: money moved at some point, and a paid row
 *   is also the only kind that can have refund children (parent_order_id
 *   cascades, so deleting one could take a booked refund row with it);
 * - a cross-marked row (legacy_transaction_id) is never deleted: the order
 *   may be booked via the retired transactions feed without any freeze
 *   column set on this row;
 * - every guard is repeated ON THE DELETE STATEMENT itself, not only on the
 *   candidate select (skeptic finding): a row booked between the select and
 *   the delete must survive, exactly like the conditional booking claim in
 *   book-order.ts. The frozen-child veto select below is defense in depth
 *   on top of the is_paid guard.
 */
export async function removeWebshopOrders(
  supabase: SupabaseClient,
  companyId: string,
  externalIds: string[],
): Promise<WebshopOrderRemovalResult> {
  const result: WebshopOrderRemovalResult = { removed: 0, errors: 0 }
  if (externalIds.length === 0) return result

  const recordError = (err: unknown) => {
    result.errors += 1
    if (!result.firstError) {
      const anyErr = err as { message?: string; code?: string | null }
      result.firstError = {
        message: anyErr?.message ?? String(err),
        code: anyErr?.code ?? null,
      }
    }
  }

  for (const batch of chunk(externalIds, CHUNK_SIZE)) {
    const { data: candidates, error: candidateError } = await supabase
      .from('webshop_orders')
      .select('id')
      .eq('company_id', companyId)
      .in('external_id', batch)
      .eq('is_paid', false)
      .is('journal_entry_id', null)
      .is('invoice_id', null)
      .is('manually_booked_at', null)
      .is('legacy_transaction_id', null)
    if (candidateError) {
      recordError(candidateError)
      continue
    }
    const candidateIds = ((candidates ?? []) as Array<{ id: string }>).map((r) => r.id)
    if (candidateIds.length === 0) continue

    const { data: frozenChildren, error: childError } = await supabase
      .from('webshop_orders')
      .select('parent_order_id')
      .eq('company_id', companyId)
      .in('parent_order_id', candidateIds)
      .or('journal_entry_id.not.is.null,invoice_id.not.is.null,manually_booked_at.not.is.null')
    if (childError) {
      recordError(childError)
      continue
    }
    const vetoedParents = new Set(
      ((frozenChildren ?? []) as Array<{ parent_order_id: string }>).map(
        (r) => r.parent_order_id,
      ),
    )
    const deletableIds = candidateIds.filter((id) => !vetoedParents.has(id))
    if (deletableIds.length === 0) continue

    const { data: deletedRows, error: deleteError } = await supabase
      .from('webshop_orders')
      .delete()
      .eq('company_id', companyId)
      .in('id', deletableIds)
      .eq('is_paid', false)
      .is('journal_entry_id', null)
      .is('invoice_id', null)
      .is('manually_booked_at', null)
      .is('legacy_transaction_id', null)
      .select('id')
    if (deleteError) {
      recordError(deleteError)
      log.warn('webshop order removal batch failed', {
        companyId,
        batchSize: deletableIds.length,
        code: (deleteError as { code?: string }).code,
      })
    } else {
      const deletedIds = ((deletedRows ?? []) as Array<{ id: string }>).map((r) => r.id)
      result.removed += deletedIds.length
      if (deletedIds.length > 0) {
        // Hard delete of financial staging rows: the log is the only record
        // of what was removed and by which process (compliance finding, ISO
        // A.8.10), since pre-bokföring rows carry no behandlingshistorik.
        log.info('webshop order rows removed (store reports order failed)', {
          companyId,
          deletedIds,
          requestedExternalIds: batch,
        })
      }
    }
  }

  return result
}
