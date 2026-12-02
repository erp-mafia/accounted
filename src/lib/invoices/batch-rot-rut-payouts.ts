/**
 * Skatteverket's ROT/RUT payout in a samlingsinbetalning: one bank row (a
 * Bankgirot deposit) that carries the customers' payments of some invoices
 * and Skatteverket's payout of one or more begäran.
 *
 * Each begäran's part of the samlingsverifikat is exactly what its payout
 * verifikat books (buildRotRutPayoutLines, the settle flow's one builder)
 * without the bank leg, which match_batch_allocate books once for the whole
 * row (p_payout_lines, migration 20261201233000): Cr 1513 for the share on
 * 1513, Dr 3740 for the öre a fully paid begäran clears, and under
 * kontantmetodens two steps Cr försäljning and utgående moms for the share
 * the customer's payment left unbooked (getPayoutRecognition). The legs come
 * from planRotRutPayoutLegs, the composition the bundle settle uses, so a
 * begäran books the same lines whichever door settles it.
 *
 * Refused before anything is written, as the RPC refuses it again under its
 * row locks:
 *   - a begäran that is not there, already settled, cancelled or rejected;
 *   - an amount other than what Skatteverket decided (decided_total, else
 *     requested_total): a bundle is always booked at the decided sums, as
 *     the set path books one;
 *   - a begäran with an invoice the same batch allocates: the customer's
 *     payment and Skatteverket's payout of one invoice are two events, and
 *     the payout's second step reads the payment's verifikat;
 *   - a 1513 line beside the sale of an invoice with a deduction under
 *     kontantmetoden whose share the sale leaves unbooked: the two steps
 *     read a 1513 line on an invoice's payment verifikat as its share booked
 *     on 1513 (rot-rut-payout-recognition.ts), so that invoice's own payout
 *     would later credit 1513 instead of booking its försäljning and moms. A
 *     sale whose own lines already debit 1513 (no two-step split for its
 *     rows) reads so anyway, and the payout's line changes nothing for it;
 *   - more lines for one begäran than one samlingsverifikat takes
 *     (MAX_BATCH_ROT_RUT_PAYOUT_LINES, as the RPC refuses it);
 *   - a beslut over several invoices recorded as one total under
 *     kontantmetoden (ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN), as the settle
 *     flow refuses it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildRotRutPayoutLines } from '@/lib/bookkeeping/rot-rut-entries'
import { equalOre, roundOre, sumOre } from '@/lib/money'
import { ID_READ_CHUNK, MAX_BATCH_ROT_RUT_PAYOUT_LINES } from '@/lib/reconciliation/limits'
import { chunk } from '@/lib/utils'
import { isSettleable, planRotRutPayoutLegs, type PayoutRequestRow } from '@/lib/invoices/rot-rut-settle'
import { expectedRotRutPayoutAmount } from '@/lib/invoices/rot-rut-payout-matching'
import { ROT_RUT_RECEIVABLE_ACCOUNT } from '@/lib/invoices/apply-invoice-payment'
import { clearSettledInvoiceSuggestions } from '@/lib/invoices/clear-settled-invoice-suggestions'

/** One begäran the row pays, as the request names it (MatchBatchSchema.rot_rut_payouts). */
export interface BatchRotRutPayoutInput {
  request_id: string
  /** What Skatteverket paid on the begäran (kr). */
  amount: number
}

/** One line of a begäran's part of the samlingsverifikat, as p_payout_lines takes it. */
export interface BatchRotRutPayoutLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description?: string
  dimensions?: Record<string, string>
}

/** One begäran's part of the samlingsverifikat (p_payout_lines). */
export interface BatchRotRutPayout {
  request_id: string
  amount: number
  /** The payout verifikat's lines without its bank leg: credit net `amount`. */
  lines: BatchRotRutPayoutLine[]
}

export type BatchRotRutPayoutPlan =
  | {
      ok: true
      payouts: BatchRotRutPayout[]
      /** The utgående moms each begäran's second step books, by request id (the posting port's event). */
      recognisedVatSek: Record<string, number>
    }
  | { ok: false; code: string; details?: Record<string, unknown> }
  | { ok: false; error: unknown }

/**
 * A placeholder account for the bank leg the builder adds first and this plan
 * drops (the RPC books the real one on the row's settlement account). Not a
 * BAS account, so it can never be mistaken for a payout line.
 */
const BANK_LEG_MARKER = 'BANK'

/** A sale booked here with a deduction share: deduction_total or a row marked with one. */
function hasDeduction(invoice: { deduction_total?: number | string | null; items?: Array<{ deduction_type?: string | null }> | null }) {
  return !equalOre(Number(invoice.deduction_total ?? 0), 0) || (invoice.items ?? []).some((item) => !!item.deduction_type)
}

export async function planBatchRotRutPayouts(
  supabase: SupabaseClient,
  companyId: string,
  params: {
    payouts: readonly BatchRotRutPayoutInput[]
    /** The bank row's date: the payout's payment date. */
    paymentDate: string
    /** Every customer invoice the batch allocates. */
    invoiceIds: readonly string[]
    /**
     * Kontantmetoden: the lines each invoice's sale books in the batch
     * (p_cash_lines), keyed by invoice id. Empty when the batch books none.
     */
    cashLines: Readonly<Record<string, readonly { account_number: string }[]>>
  },
): Promise<BatchRotRutPayoutPlan> {
  // Ids compared in lower case, as the RPC compares them.
  const requestIds = params.payouts.map((p) => p.request_id.toLowerCase())
  const duplicate = requestIds.find((id, i) => requestIds.indexOf(id) !== i)
  if (duplicate) return { ok: false, code: 'BATCH_ROT_RUT_INVALID', details: { request_id: duplicate, reason: 'duplicate_request' } }
  if (requestIds.length === 0) return { ok: true, payouts: [], recognisedVatSek: {} }

  const { data: rows, error: rowsError } = await supabase
    .from('rot_rut_payout_requests')
    .select('*')
    .eq('company_id', companyId)
    .in('id', requestIds)
  if (rowsError) return { ok: false, error: rowsError }
  const byId = new Map(((rows ?? []) as PayoutRequestRow[]).map((row) => [row.id, row] as const))
  const missing = requestIds.filter((id) => !byId.has(id))
  if (missing.length > 0) return { ok: false, code: 'BATCH_ROT_RUT_REQUEST_NOT_FOUND', details: { request_ids: missing } }
  const requests = requestIds.map((id) => byId.get(id)!)

  for (const request of requests) {
    if (!isSettleable(request)) {
      return {
        ok: false,
        code: 'BATCH_ROT_RUT_REQUEST_NOT_OPEN',
        details: { request_id: request.id, status: request.status, already_settled: !!request.settlement_journal_entry_id },
      }
    }
  }
  for (const [i, request] of requests.entries()) {
    const expected = expectedRotRutPayoutAmount(request)
    const amount = roundOre(params.payouts[i]!.amount)
    if (!equalOre(amount, expected)) {
      return {
        ok: false,
        code: 'BATCH_ROT_RUT_AMOUNT',
        details: { request_id: request.id, amount, expected_amount: expected },
      }
    }
  }

  // The begäran's invoices: none may be one the batch also allocates.
  const allocated = new Set(params.invoiceIds)
  if (allocated.size > 0) {
    const { data: items, error: itemsError } = await supabase
      .from('rot_rut_payout_request_items')
      .select('request_id, invoice_id')
      .in('request_id', requestIds)
    if (itemsError) return { ok: false, error: itemsError }
    const shared = ((items ?? []) as Array<{ request_id: string; invoice_id: string }>).find((item) =>
      allocated.has(item.invoice_id),
    )
    if (shared) {
      return {
        ok: false,
        code: 'BATCH_ROT_RUT_INVOICE_IN_BATCH',
        details: { request_id: shared.request_id, invoice_id: shared.invoice_id },
      }
    }
  }

  const planned = await planRotRutPayoutLegs(supabase, companyId, requests, params.paymentDate)
  if (!planned.ok) {
    if (planned.kind === 'code') return { ok: false, code: planned.code, details: planned.details }
    return { ok: false, error: planned.error }
  }

  const payouts: BatchRotRutPayout[] = []
  const recognisedVatSek: Record<string, number> = {}
  for (const { request, leg } of planned.legs) {
    const built = buildRotRutPayoutLines({ bankAccount: BANK_LEG_MARKER, legs: [leg] })
    const [bankLeg, ...rest] = built.lines
    // The builder's first line is the money in, exactly the leg's amount.
    if (bankLeg?.account_number !== BANK_LEG_MARKER || !equalOre(bankLeg.debit_amount, leg.amount)) {
      return { ok: false, error: new Error(`rot/rut payout lines for begäran ${request.id} have no bank leg to leave off`) }
    }
    const lines = rest.map((line) => ({
      account_number: line.account_number,
      debit_amount: roundOre(line.debit_amount),
      credit_amount: roundOre(line.credit_amount),
      ...(line.line_description ? { line_description: line.line_description } : {}),
      ...(line.dimensions && Object.keys(line.dimensions).length > 0 ? { dimensions: line.dimensions } : {}),
    }))
    if (lines.length > MAX_BATCH_ROT_RUT_PAYOUT_LINES) {
      return {
        ok: false,
        code: 'BATCH_ROT_RUT_TOO_MANY_LINES',
        details: { request_id: request.id, lines: lines.length, max: MAX_BATCH_ROT_RUT_PAYOUT_LINES },
      }
    }
    const net = sumOre(lines.map((line) => line.credit_amount - line.debit_amount))
    if (!equalOre(net, leg.amount)) {
      return { ok: false, error: new Error(`rot/rut payout lines for begäran ${request.id} credit ${net}, not ${leg.amount}`) }
    }
    payouts.push({ request_id: request.id, amount: leg.amount, lines })
    recognisedVatSek[request.id] = built.recognisedVatSek
  }

  // A 1513 line beside the sale of an invoice with a deduction share the sale
  // leaves unbooked. A sale whose own lines debit 1513 already reads as the
  // 1513 path, so only the sales without a 1513 line are read.
  const books1513 = payouts.some((payout) => payout.lines.some((line) => line.account_number === ROT_RUT_RECEIVABLE_ACCOUNT))
  const salesWithout1513 = Object.entries(params.cashLines)
    .filter(([, lines]) => !lines.some((line) => line.account_number === ROT_RUT_RECEIVABLE_ACCOUNT))
    .map(([invoiceId]) => invoiceId)
  if (books1513 && salesWithout1513.length > 0) {
    for (const part of chunk(salesWithout1513, ID_READ_CHUNK)) {
      const { data: invoices, error: invoicesError } = await supabase
        .from('invoices')
        .select('id, deduction_total, items:invoice_items(deduction_type)')
        .in('id', part)
        .eq('company_id', companyId)
      if (invoicesError) return { ok: false, error: invoicesError }
      const withDeduction = (
        (invoices ?? []) as Array<{
          id: string
          deduction_total: number | string | null
          items: Array<{ deduction_type: string | null }> | null
        }>
      ).find(hasDeduction)
      if (withDeduction) {
        return {
          ok: false,
          code: 'BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE',
          details: { invoice_id: withDeduction.id },
        }
      }
    }
  }

  return { ok: true, payouts, recognisedVatSek }
}

/**
 * Every begäran a samlingsverifikat settled is no longer matchable: every
 * other bank row's hint at it is retired, as after the settle flow. Never
 * throws (clearSettledInvoiceSuggestions logs a failure).
 */
export async function clearSettledRotRutPayoutHints(
  supabase: SupabaseClient,
  companyId: string,
  requestIds: readonly string[],
  exceptTransactionId: string,
): Promise<void> {
  for (const requestId of requestIds) {
    await clearSettledInvoiceSuggestions(supabase, companyId, 'rot_rut_payout_request', requestId, { exceptTransactionId })
  }
}

/**
 * The payout planner and its settled tail, as a batch match door hands them
 * to matchTransactionBatch (options.rotRutPayouts): the transactions block
 * books the samlingsverifikat, this block owns what a begäran books and
 * leaves behind.
 */
export const batchRotRutPayoutDoor = {
  plan: planBatchRotRutPayouts,
  settled: clearSettledRotRutPayoutHints,
}
