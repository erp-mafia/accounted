import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { decodeFileContent } from '@/lib/import/shared/encoding'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { createServiceClient } from '@/lib/supabase/server'
import { upsertWebshopOrders } from '@/lib/webshop-orders/ingest'
import {
  kustomImport,
  kustomOrderNumbers,
  kustomPayoutExternalId,
  kustomPayoutRecord,
  parseKustomSettlementReport,
  type KustomPayout,
} from '@/lib/webshop-orders/kustom-settlement'
import type { WebshopOrderUpsert } from '@/lib/webshop-orders/types'

/** A month's report holds a busy shop's every sale and return, and each of its payouts. */
export const maxDuration = 300

const MAX_BYTES = 10 * 1024 * 1024

/** The shop feeds a Kustom Checkout sale can also arrive through. */
const SHOP_FEEDS = ['woocommerce', 'shopify']

/** Order numbers per lookup: a short IN list, far below PostgREST's 1,000-row cap. */
const LOOKUP_CHUNK = 100

/**
 * POST /api/webshop-orders/kustom-settlement
 *
 * Reads a Kustom settlement report (FormData `file`) onto the Orders page:
 * one payout's report, or the portal's report for a date range with one block
 * per payout. Its sales become orders and its returns refunds, through the
 * same upsertWebshopOrders write the Zettle, Shopify and WooCommerce feeds
 * use. Books nothing. The same file read twice changes nothing: rows are
 * keyed by Kustom's capture and refund ids and a payout by its reference,
 * whichever of the two reports brought them. Each payout is stored (webshop_payouts), so its bank row is proposed as one
 * verifikat: the bank net, Kustom's fees and the clearing account gross.
 * Answers with the payouts as the report states them, in file order.
 *
 * A sale the shop's own feed (WooCommerce, Shopify) already has, by order
 * number, is held rather than imported bookable: booking both would double
 * the revenue and the VAT.
 *
 * Inserts into webshop_orders are service-role only (no member INSERT policy,
 * 20260811073315); the write is scoped to the caller's active company, which
 * the wrapper has checked they may write (requireWrite).
 */
export const POST = withRouteContext(
  'webshop_orders.kustom_settlement',
  async (request, ctx) => {
    const { supabase, companyId, user, log, requestId } = ctx

    const formData = await request.formData()
    const file = formData.get('file')
    if (!(file instanceof File)) {
      return errorResponseFromCode('KUSTOM_SETTLEMENT_NO_FILE', log, { requestId })
    }
    if (file.size > MAX_BYTES) {
      return errorResponseFromCode('KUSTOM_SETTLEMENT_TOO_LARGE', log, { requestId })
    }

    const opLog = log.child({ filename: file.name, sizeBytes: file.size })
    const outcome = parseKustomSettlementReport(decodeFileContent(await file.arrayBuffer()))
    if (!outcome.ok) return errorResponseFromCode(outcome.code, opLog, { requestId })

    const numbers = Array.from(new Set(outcome.files.flatMap(kustomOrderNumbers)))
    const knownElsewhere = new Set<string>()
    for (let i = 0; i < numbers.length; i += LOOKUP_CHUNK) {
      const { data, error } = await supabase
        .from('webshop_orders')
        .select('order_number')
        .eq('company_id', companyId)
        .in('platform', SHOP_FEEDS)
        .in('order_number', numbers.slice(i, i + LOOKUP_CHUNK))
      if (error) {
        opLog.error('kustom settlement shop-feed lookup failed', { error: error.message })
        return errorResponseFromCode('KUSTOM_SETTLEMENT_IMPORT_FAILED', opLog, { requestId })
      }
      for (const row of (data ?? []) as Array<{ order_number: string }>) knownElsewhere.add(row.order_number)
    }

    const payouts: KustomPayout[] = []
    const rows: WebshopOrderUpsert[] = []
    let salesHeld = 0
    let returnsHeld = 0
    // Per currency: a month's report holds payouts in each currency the shop sells in.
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
    const service = createServiceClient()
    const result = await upsertWebshopOrders(service, companyId, user.id, rows)
    if (result.errors > 0) {
      opLog.error('kustom settlement rows not saved', { errors: result.errors, firstError: result.firstError })
      return errorResponseFromCode('KUSTOM_SETTLEMENT_IMPORT_FAILED', opLog, { requestId })
    }

    let payoutsRecorded = 0
    for (const payout of payouts) {
      const stored = await storePayout(service, companyId, user.id, payout, opLog)
      if (stored === 'failed') return errorResponseFromCode('KUSTOM_SETTLEMENT_IMPORT_FAILED', opLog, { requestId })
      if (stored === 'recorded') payoutsRecorded += 1
    }

    return NextResponse.json({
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
    })
  },
  { requireWrite: true },
)

/**
 * A report's payout, once: a second upload finds it by its key. A payout no
 * bank row has claimed takes the report's figures again (a corrected report);
 * a claimed or booked one keeps what it was booked by.
 */
async function storePayout(
  service: ReturnType<typeof createServiceClient>,
  companyId: string,
  userId: string,
  payout: KustomPayout,
  log: Logger,
): Promise<'recorded' | 'none' | 'failed'> {
  const record = kustomPayoutRecord(payout)
  if (record) {
    const { error: payoutError } = await service
      .from('webshop_payouts')
      .upsert({ ...record, company_id: companyId, user_id: userId }, { onConflict: 'company_id,external_id', ignoreDuplicates: true })
    const { error: refreshError } = payoutError
      ? { error: null }
      : await service
          .from('webshop_payouts')
          .update({ reference: record.reference, payout_date: record.payout_date, currency: record.currency, amount: record.amount, lines: record.lines })
          .eq('company_id', companyId)
          .eq('external_id', record.external_id)
          .is('transaction_id', null)
          .is('journal_entry_id', null)
    if (payoutError || refreshError) {
      log.error('kustom payout not saved', { reference: payout.reference, error: (payoutError ?? refreshError)?.message })
      return 'failed'
    }
    return 'recorded'
  }
  if (!payout.reference) return 'none'
  // A corrected report whose payout reached no bank: the payout an earlier
  // upload stored under the same reference is not proposed any more, unless a
  // bank row already claimed or booked it.
  const { error: withdrawError } = await service
    .from('webshop_payouts')
    .delete()
    .eq('company_id', companyId)
    .eq('external_id', kustomPayoutExternalId(payout))
    .is('transaction_id', null)
    .is('journal_entry_id', null)
  if (withdrawError) {
    log.error('kustom payout not withdrawn', { reference: payout.reference, error: withdrawError.message })
    return 'failed'
  }
  return 'none'
}
