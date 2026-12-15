import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { upsertWebshopOrders } from './ingest'
import {
  kustomImport,
  kustomOrderNumbers,
  kustomPayoutExternalId,
  kustomPayoutRecord,
  parseKustomSettlementReport,
  type KustomPayout,
  type KustomSettlementRefusal,
} from './kustom-settlement'
import { storeWebshopPayouts, withdrawWebshopPayouts } from './payout-store'
import type { WebshopOrderUpsert } from './types'

/**
 * A Kustom settlement report onto the Orders page: the one import behind the
 * upload (POST /api/webshop-orders/kustom-settlement) and behind a payment
 * feed whose payout carries the report (payment-feeds/sync.ts). Its sales
 * become orders and its returns refunds, through the same upsertWebshopOrders
 * write the store feeds use; each payout is stored (webshop_payouts). Books
 * nothing. The same report read twice changes nothing: rows are keyed by
 * Kustom's capture and refund ids and a payout by its reference.
 *
 * A sale the shop's own feed (WooCommerce, Shopify, the API) already has, by
 * order number, is held rather than imported bookable: booking both would
 * double the revenue and the VAT.
 */

/**
 * The shop feeds a Kustom Checkout sale can also arrive through: the
 * WooCommerce and Shopify syncs, and the orders a shop's own system sends
 * over the API (platform api).
 */
const SHOP_FEEDS = ['woocommerce', 'shopify', 'api']

/**
 * Whether the company holds an order from one of the shop feeds: its sales
 * reach the Orders page that way, with or without a settlement report. Null
 * when the Orders page could not be asked.
 */
export async function companyHasShopFeedOrders(supabase: SupabaseClient, companyId: string, log: Logger): Promise<boolean | null> {
  const { data, error } = await supabase.from('webshop_orders').select('id').eq('company_id', companyId).in('platform', SHOP_FEEDS).limit(1)
  if (error) {
    log.error('shop-feed order lookup failed', { error: error.message })
    return null
  }
  return (data ?? []).length > 0
}

/** The write failed, or the shop feeds could not be asked: nothing is known to be complete. */
export const KUSTOM_SETTLEMENT_IMPORT_FAILED = 'KUSTOM_SETTLEMENT_IMPORT_FAILED'

/** The report names another merchant than the one the caller reads for. */
export const KUSTOM_SETTLEMENT_OTHER_MERCHANT = 'KUSTOM_SETTLEMENT_OTHER_MERCHANT'

export interface KustomSettlementImportResult {
  /** The payouts as the report states them, in file order. */
  payouts: KustomPayout[]
  sales: number
  refunds: number
  inserted: number
  updated: number
  unchanged: number
  frozen_flagged: number
  sales_held: number
  returns_held: number
  /** Per currency: a month's report holds payouts in each currency the shop sells in. */
  returns_left_out: Array<{ currency: string; count: number; total: number }>
  payouts_recorded: number
}

export type KustomSettlementImportOutcome =
  | { ok: true; data: KustomSettlementImportResult }
  | { ok: false; code: KustomSettlementRefusal | typeof KUSTOM_SETTLEMENT_IMPORT_FAILED | typeof KUSTOM_SETTLEMENT_OTHER_MERCHANT }

export interface KustomSettlementImportContext {
  /** Reads the Orders page for the company: the caller's own client, or the service role's. */
  supabase: SupabaseClient
  /** The service role client, asked for only once there is something to write: webshop_orders and webshop_payouts have no member write policy. */
  service: () => SupabaseClient
  companyId: string
  userId: string
  log: Logger
  /** When set, a report of any other merchant is refused before anything is read or written. */
  expectedMerchantId?: string
}

export async function importKustomSettlementReport(
  context: KustomSettlementImportContext,
  content: string,
): Promise<KustomSettlementImportOutcome> {
  const { supabase, companyId, userId, log } = context
  const outcome = parseKustomSettlementReport(content)
  if (!outcome.ok) return outcome
  if (context.expectedMerchantId !== undefined && outcome.files.some((file) => file.payout.merchantId !== context.expectedMerchantId)) {
    return { ok: false, code: KUSTOM_SETTLEMENT_OTHER_MERCHANT }
  }

  const numbers = Array.from(new Set(outcome.files.flatMap(kustomOrderNumbers)))
  const knownElsewhere = new Set<string>()
  // A short IN list per lookup, far below PostgREST's 1,000-row cap.
  for (let i = 0; i < numbers.length; i += ID_READ_CHUNK) {
    const { data, error } = await supabase
      .from('webshop_orders')
      .select('order_number')
      .eq('company_id', companyId)
      .in('platform', SHOP_FEEDS)
      .in('order_number', numbers.slice(i, i + ID_READ_CHUNK))
    if (error) {
      log.error('kustom settlement shop-feed lookup failed', { error: error.message })
      return { ok: false, code: KUSTOM_SETTLEMENT_IMPORT_FAILED }
    }
    for (const row of (data ?? []) as Array<{ order_number: string }>) knownElsewhere.add(row.order_number)
  }

  const payouts: KustomPayout[] = []
  const rows: WebshopOrderUpsert[] = []
  let salesHeld = 0
  let returnsHeld = 0
  const returnsLeftOut = new Map<string, { count: number; total: number }>()
  for (const file of outcome.files) {
    const read = kustomImport(file, knownElsewhere)
    payouts.push(read.payout)
    rows.push(...read.rows)
    salesHeld += read.salesHeld
    returnsHeld += read.returnsHeld
    if (read.returnsLeftOut.count > 0) {
      const sum = returnsLeftOut.get(read.payout.currency) ?? { count: 0, total: 0 }
      returnsLeftOut.set(read.payout.currency, {
        count: sum.count + read.returnsLeftOut.count,
        total: roundOre(sum.total + read.returnsLeftOut.total),
      })
    }
  }
  const service = context.service()
  const result = await upsertWebshopOrders(service, companyId, userId, rows)
  if (result.errors > 0) {
    log.error('kustom settlement rows not saved', { errors: result.errors, firstError: result.firstError })
    return { ok: false, code: KUSTOM_SETTLEMENT_IMPORT_FAILED }
  }

  let payoutsRecorded = 0
  for (const payout of payouts) {
    const stored = await storePayout(service, companyId, userId, payout, log)
    if (stored === 'failed') return { ok: false, code: KUSTOM_SETTLEMENT_IMPORT_FAILED }
    if (stored === 'recorded') payoutsRecorded += 1
  }

  return {
    ok: true,
    data: {
      payouts,
      sales: rows.filter((r) => r.row_type === 'order').length,
      refunds: rows.filter((r) => r.row_type === 'refund').length,
      inserted: result.inserted,
      updated: result.updated,
      unchanged: result.unchanged,
      frozen_flagged: result.frozenFlagged,
      sales_held: salesHeld,
      returns_held: returnsHeld,
      returns_left_out: Array.from(returnsLeftOut, ([currency, sum]) => ({ currency, ...sum })),
      payouts_recorded: payoutsRecorded,
    },
  }
}

/**
 * A report's payout, once: a second read finds it by its key, and a payout
 * no bank row has claimed takes a corrected report's figures
 * (storeWebshopPayouts).
 */
async function storePayout(
  service: SupabaseClient,
  companyId: string,
  userId: string,
  payout: KustomPayout,
  log: Logger,
): Promise<'recorded' | 'none' | 'failed'> {
  const record = kustomPayoutRecord(payout)
  if (record) {
    try {
      await storeWebshopPayouts(service, companyId, userId, [record])
    } catch (err) {
      log.error('kustom payout not saved', { reference: payout.reference, error: err instanceof Error ? err.message : String(err) })
      return 'failed'
    }
    return 'recorded'
  }
  if (!payout.reference) return 'none'
  // A corrected report whose payout reached no bank: the payout an earlier
  // read stored under the same reference is not proposed any more, unless a
  // bank row already claimed or booked it.
  try {
    await withdrawWebshopPayouts(service, companyId, [kustomPayoutExternalId(payout)])
  } catch (err) {
    log.error('kustom payout not withdrawn', { reference: payout.reference, error: err instanceof Error ? err.message : String(err) })
    return 'failed'
  }
  return 'none'
}
