import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { decodeFileContent } from '@/lib/import/shared/encoding'
import { createServiceClient } from '@/lib/supabase/server'
import { importKustomSettlementReport } from '@/lib/webshop-orders/kustom-settlement-import'

/** A month's report holds a busy shop's every sale and return, and each of its payouts. */
export const maxDuration = 300

const MAX_BYTES = 10 * 1024 * 1024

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
 * A sale the shop's own feed (WooCommerce, Shopify, the API) already has, by
 * order number, is held rather than imported bookable: booking both would
 * double the revenue and the VAT.
 *
 * Inserts into webshop_orders are service-role only (no member INSERT policy,
 * 20260811073315); the write is scoped to the caller's active company, which
 * the wrapper has checked they may write (requireWrite).
 */
export const POST = withRouteContext(
  'webshop_orders.kustom_settlement',
  async (request, ctx) => {
    const { supabase, companyId, user, log, requestId } = ctx

    const formData = await request.formData().catch(() => null) // unreadable multipart has no file: the 400 below
    const file = formData?.get('file')
    if (!(file instanceof File)) {
      return errorResponseFromCode('KUSTOM_SETTLEMENT_NO_FILE', log, { requestId })
    }
    if (file.size > MAX_BYTES) {
      return errorResponseFromCode('KUSTOM_SETTLEMENT_TOO_LARGE', log, { requestId })
    }

    const opLog = log.child({ filename: file.name, sizeBytes: file.size })
    const outcome = await importKustomSettlementReport(
      { supabase, companyId, userId: user.id, log: opLog, service: () => createServiceClient() },
      decodeFileContent(await file.arrayBuffer()),
    )
    if (!outcome.ok) return errorResponseFromCode(outcome.code, opLog, { requestId })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
