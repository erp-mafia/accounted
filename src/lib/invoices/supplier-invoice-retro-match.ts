import type { SupabaseClient } from '@supabase/supabase-js'
import { isMatchableSupplierInvoiceStatus, MATCHABLE_SUPPLIER_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import { addDaysIso } from '@/lib/dates/iso'
import { createLogger, type Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { readRejectedSupplierInvoices, type RejectedPairs } from '@/lib/reconciliation/rejected-pairs'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { SupplierInvoice, Transaction } from '@/types'
import { logMatchEvent } from './match-log'
import { findSupplierInvoiceMatch, type SupplierInvoiceMatch } from './supplier-invoice-matching'

const defaultLog = createLogger('supplier-invoice-retro-match')

/**
 * Retroactive match, the supplier side: look among a company's open bank
 * rows for the payment of supplier invoices that are already registered,
 * and propose it the way the bank feed proposes one
 * (potential_supplier_invoice_id and an auto_suggested row in the match
 * log). Never a booking and never a link: a person confirms the pair where
 * every proposed supplier payment is confirmed (the bank row's match dialog),
 * and that confirmation books the payment.
 *
 * The forward direction, a new bank row scanning the open invoices, is the
 * ingest matcher (supplier-invoice-ingest-matcher.ts). It runs once, when the
 * row arrives, so a row that came before its invoice was registered, or
 * while another open invoice tied with it, was never proposed again. Two
 * doors run this one:
 *   - registration and attest (supplier_invoice.registered and .approved,
 *     handleSupplierInvoiceRetroMatch in supplier-invoice-handler.ts);
 *   - an invoice past its due date, when the company's supplier invoice list
 *     or Att göra is read (lib/operations/supplier-invoice-payment-check.ts,
 *     a few invoices per company and read), which reaches the invoices that
 *     were overdue before this ran.
 *
 * Not a second matcher. A row is proposed for an invoice only when the
 * forward match (findSupplierInvoiceMatch) answers that invoice for the row
 * against every open invoice, as the bank feed would: a row that fits another
 * open invoice just as well names neither (a tie is the person's call), and
 * one that fits another better was never this invoice's. Among the rows it
 * answers the invoice for: the strongest, then the one nearest the invoice
 * date.
 *
 * The rows looked at are open (open_bank_rows: no verifikat, no payment, not
 * ignored, a business row), money out, linked to no supplier invoice and
 * suggested for none, from LOOKBACK_DAYS before the invoice date: the newest
 * CANDIDATE_LIMIT of them, as registration has always read, and also those
 * whose amount is what is left of an invoice to the öre (what the matcher's
 * giro and credit-period passes compare), so a payment does not drop out of
 * sight behind newer rows. A row booked on its own is not open and is never
 * proposed here: it may be the same purchase booked twice beside the
 * invoice's registration, which a proposal cannot answer.
 *
 * An invoice a person has turned down for a row
 * (dismissSupplierInvoiceSuggestion) is no candidate for that row: it is not
 * proposed there again, and no longer ties with the invoice the row did pay.
 *
 * Reads and writes on the client it is given, scoped by companyId on every
 * query. Reads throw; the callers log.
 */

/** How far before the invoice date a payment is looked for. */
export const LOOKBACK_DAYS = 90
/** The newest open rows read per run, and the most rows read by amount. */
export const CANDIDATE_LIMIT = 200

/** The bank row columns the matcher reads (amount, currency, conversion, reference, texts, counterparty, date). */
const ROW_COLUMNS =
  'id, date, amount, currency, amount_sek, exchange_rate, reference, description, original_description, merchant_name, counterparty_account'

export interface SupplierPaymentProposal {
  invoiceId: string
  transactionId: string
  confidence: number
  matchMethod: SupplierInvoiceMatch['matchMethod']
}

/** The day payments of the invoice are looked for from; null when it carries no date. */
function lookFrom(invoice: Pick<SupplierInvoice, 'invoice_date' | 'due_date'>): string | null {
  const anchor = invoice.invoice_date || invoice.due_date
  return anchor ? addDaysIso(anchor.slice(0, 10), -LOOKBACK_DAYS) : null
}

function dayDistance(a: string, b: string): number {
  return Math.abs(new Date(a).getTime() - new Date(b).getTime())
}

/** Whether the row could pay the invoice at all, scored against it alone. */
function fitsAlone(row: Transaction, invoice: SupplierInvoice): boolean {
  const from = lookFrom(invoice)
  return from !== null && row.date >= from && findSupplierInvoiceMatch(row, [invoice]) !== null
}

/**
 * Which open row each invoice gets, if any (see the file header). Pure.
 * `rows` are the candidate open rows, `openInvoices` every open invoice of
 * the company (the forward match's pool), `turnedDown` the invoices a person
 * has said a row did not pay. A row goes to one invoice at most.
 */
export function pickSupplierInvoicePayments(
  invoices: readonly SupplierInvoice[],
  rows: readonly Transaction[],
  openInvoices: SupplierInvoice[],
  turnedDown: RejectedPairs = new Map(),
): SupplierPaymentProposal[] {
  const taken = new Set<string>()
  const out: SupplierPaymentProposal[] = []
  for (const invoice of invoices) {
    const anchor = (invoice.invoice_date || invoice.due_date) as string
    let best: { row: Transaction; match: SupplierInvoiceMatch } | null = null
    for (const row of rows) {
      if (taken.has(row.id) || !fitsAlone(row, invoice)) continue
      const not = turnedDown.get(row.id)
      const match = findSupplierInvoiceMatch(row, not ? openInvoices.filter((inv) => !not.has(inv.id)) : openInvoices)
      if (!match || match.supplierInvoice.id !== invoice.id) continue
      const closer =
        best !== null &&
        match.confidence === best.match.confidence &&
        dayDistance(row.date, anchor) < dayDistance(best.row.date, anchor)
      if (!best || match.confidence > best.match.confidence || closer) best = { row, match }
    }
    if (!best) continue
    taken.add(best.row.id)
    out.push({
      invoiceId: invoice.id,
      transactionId: best.row.id,
      confidence: best.match.confidence,
      matchMethod: best.match.matchMethod,
    })
  }
  return out
}

/**
 * Look for the payment of each invoice and write the proposals (see the
 * file header). Returns the proposals written. An invoice that takes no
 * payment, has none left, is tied to a bank row already, or has an open row
 * proposed for it already is left alone.
 */
export async function proposeSupplierInvoicePayments(
  supabase: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
  { userId, log = defaultLog }: { userId: string; log?: Pick<Logger, 'warn'> },
): Promise<SupplierPaymentProposal[]> {
  const ids = [...new Set(invoiceIds)]
  if (ids.length === 0) return []

  // With the supplier relation: the matcher reads its name and giros.
  const read = await readInSlices<SupplierInvoice>(ids, (slice) =>
    supabase.from('supplier_invoices').select('*, supplier:suppliers(*)').eq('company_id', companyId).in('id', slice),
  )
  if (read.error) throw new Error(`supplier invoice read failed: ${read.error.message}`)
  const open = read.data.filter(
    (invoice) =>
      isMatchableSupplierInvoiceStatus(invoice.status) &&
      (invoice.remaining_amount ?? invoice.total) > 0 &&
      !invoice.transaction_id &&
      lookFrom(invoice) !== null,
  )
  if (open.length === 0) return []

  // A bank row linked to the invoice (an earlier match), or an open row
  // proposed for it already (the forward match, an earlier run): no
  // competing proposal. Two literal reads, so the schema guard checks both.
  const openIds = open.map((invoice) => invoice.id)
  const [linked, proposed] = await Promise.all([
    readInSlices<{ supplier_invoice_id: string }>(openIds, (slice) =>
      supabase.from('transactions').select('supplier_invoice_id').eq('company_id', companyId).in('supplier_invoice_id', slice),
    ),
    readInSlices<{ potential_supplier_invoice_id: string }>(openIds, (slice) =>
      supabase
        .from('open_bank_rows')
        .select('potential_supplier_invoice_id')
        .eq('company_id', companyId)
        .in('potential_supplier_invoice_id', slice),
    ),
  ])
  if (linked.error) throw new Error(`linked transaction read failed: ${linked.error.message}`)
  if (proposed.error) throw new Error(`proposed transaction read failed: ${proposed.error.message}`)
  const claimed = new Set([
    ...linked.data.map((row) => row.supplier_invoice_id),
    ...proposed.data.map((row) => row.potential_supplier_invoice_id),
  ])
  const invoices = open.filter((invoice) => !claimed.has(invoice.id))
  if (invoices.length === 0) return []

  const from = invoices.map((invoice) => lookFrom(invoice) as string).sort()[0]
  const candidates = () =>
    supabase
      .from('open_bank_rows')
      .select(ROW_COLUMNS)
      .eq('company_id', companyId)
      .is('supplier_invoice_id', null)
      .is('potential_supplier_invoice_id', null)
      .lt('amount', 0)
      .gte('date', from)
  const amounts = [...new Set(invoices.map((invoice) => roundOre(-(invoice.remaining_amount ?? invoice.total))))]
  const [newest, sameAmount] = await Promise.all([
    candidates().order('date', { ascending: false }).limit(CANDIDATE_LIMIT),
    candidates().in('amount', amounts).order('date', { ascending: false }).limit(CANDIDATE_LIMIT),
  ])
  if (newest.error) throw new Error(`candidate transactions read failed: ${newest.error.message}`)
  if (sameAmount.error) throw new Error(`candidate transactions read failed: ${sameAmount.error.message}`)
  const byId = new Map<string, Transaction>()
  for (const row of [...((newest.data ?? []) as unknown as Transaction[]), ...((sameAmount.data ?? []) as unknown as Transaction[])]) {
    byId.set(row.id, row)
  }
  const rows = [...byId.values()].sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))

  // The open invoices are read, as ingest reads its pool
  // (lib/transactions/ingest.ts), only when a row fits one of these alone.
  const fitting = rows.filter((row) => invoices.some((invoice) => fitsAlone(row, invoice)))
  if (fitting.length === 0) return []
  const turnedDown = await readRejectedSupplierInvoices(supabase, companyId, fitting.map((row) => row.id))
  const pool = await fetchAllRows<SupplierInvoice>(({ from: first, to }) =>
    supabase
      .from('supplier_invoices')
      .select('*, supplier:suppliers(*)')
      .eq('company_id', companyId)
      .in('status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES])
      .gt('remaining_amount', 0)
      .order('id', { ascending: true })
      .range(first, to),
  )

  const written: SupplierPaymentProposal[] = []
  for (const proposal of pickSupplierInvoicePayments(invoices, fitting, pool, turnedDown)) {
    // Guarded against a row linked or proposed between the read and this write.
    const { data, error } = await supabase
      .from('transactions')
      .update({ potential_supplier_invoice_id: proposal.invoiceId })
      .eq('id', proposal.transactionId)
      .eq('company_id', companyId)
      .is('supplier_invoice_id', null)
      .is('potential_supplier_invoice_id', null)
      .select('id')
    if (error) {
      log.warn('supplier payment proposal not written', { transactionId: proposal.transactionId, error: error.message })
      continue
    }
    // Claimed between the read and the write: nothing was proposed, nothing is logged.
    if (!data || data.length === 0) continue
    await logMatchEvent(supabase, userId, proposal.transactionId, 'auto_suggested', {
      supplierInvoiceId: proposal.invoiceId,
      matchConfidence: proposal.confidence,
      matchMethod: proposal.matchMethod,
    })
    written.push(proposal)
  }
  return written
}
