/**
 * A supplier's open credits beside a payment of the same supplier's invoices.
 *
 * A credit registered on its own (a supplier invoice below zero that is not
 * Kreditera's own credit note: lib/invoices/supplier-credit-setoff/plan.ts
 * isStandaloneSupplierCredit) is money the supplier owes back. Paid in full
 * beside it, an invoice sends that money out again. The payment previews (the
 * payment file and Betala via banken) name such a credit, with the way to set
 * it off first. Nothing is held back: whether the credit goes against this
 * invoice is the person's call.
 *
 * Read by the preview routes, not by lib/payments: payments sits below the
 * supplier invoices and knows nothing of their credits.
 *
 * Reads only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { MATCHABLE_SUPPLIER_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import { FULLY_PAID_EPSILON } from '@/lib/bookkeeping/supplier-invoice-rest-status'
import type { Logger } from '@/lib/logger'
import { readInSlices } from '@/lib/supabase/read-in-slices'

export interface OpenSupplierCredit {
  supplier_invoice_id: string
  supplier_id: string
  supplier_name: string | null
  /** The supplier's printed number, or null. */
  number: string | null
  arrival_number: number | null
  currency: string
  /** What the credit has left to set off, above zero. */
  remaining_amount: number
}

/** More than a person reads in a payment dialog; the oldest come first. */
const OPEN_CREDITS_MAX = 20

interface CreditRow {
  id: string
  supplier_id: string
  supplier_invoice_number: string | null
  arrival_number: number | null
  currency: string
  remaining_amount: number | string
  invoice_date: string
  supplier: { name: string | null } | Array<{ name: string | null }> | null
}

/**
 * The open credits of the suppliers of these invoices, oldest first. Throws
 * when a read fails.
 */
export async function openSupplierCreditsBeside(
  supabase: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
): Promise<OpenSupplierCredit[]> {
  const ids = [...new Set(invoiceIds)]
  if (ids.length === 0) return []
  const paid = await readInSlices<{ supplier_id: string | null }>(ids, (slice) =>
    supabase.from('supplier_invoices').select('supplier_id').eq('company_id', companyId).in('id', slice),
  )
  if (paid.error) throw paid.error
  const supplierIds = [...new Set(paid.data.map((row) => row.supplier_id).filter((id): id is string => !!id))]
  if (supplierIds.length === 0) return []

  // A standalone credit (isStandaloneSupplierCredit) with more than öre-dust
  // left, in kronor (set-off takes kronor only), in a status that still takes
  // a settlement. Filtered before the limit, so the oldest that qualify are
  // the ones read.
  const credits = await readInSlices<CreditRow>(supplierIds, (slice) =>
    supabase
      .from('supplier_invoices')
      .select('id, supplier_id, supplier_invoice_number, arrival_number, currency, remaining_amount, invoice_date, supplier:suppliers(name)')
      .eq('company_id', companyId)
      .in('supplier_id', slice)
      .in('status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES])
      .eq('is_credit_note', false)
      .eq('currency', 'SEK')
      .lt('total', 0)
      .lt('remaining_amount', -FULLY_PAID_EPSILON)
      .order('invoice_date', { ascending: true })
      .limit(OPEN_CREDITS_MAX),
  )
  if (credits.error) throw credits.error
  return credits.data
    // Set-off takes kronor only: a credit in another currency is not one the notice's button can set off.
    .filter((row) => isLedgerCurrency(row.currency) && -Number(row.remaining_amount) > FULLY_PAID_EPSILON)
    .sort((a, b) => a.invoice_date.localeCompare(b.invoice_date))
    .slice(0, OPEN_CREDITS_MAX)
    .map((row) => {
      const supplier = Array.isArray(row.supplier) ? row.supplier[0] : row.supplier
      return {
        supplier_invoice_id: row.id,
        supplier_id: row.supplier_id,
        supplier_name: supplier?.name ?? null,
        number: row.supplier_invoice_number,
        arrival_number: row.arrival_number,
        currency: row.currency,
        remaining_amount: Math.abs(Number(row.remaining_amount)),
      }
    })
}

/**
 * The same, for a preview: a failed read leaves the notice out and is
 * logged, and the payment is previewed as before. The credit is advice
 * beside the payment, never a rule of it.
 */
export async function openSupplierCreditsOrNone(
  supabase: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
  log: Pick<Logger, 'warn'>,
): Promise<OpenSupplierCredit[]> {
  try {
    return await openSupplierCreditsBeside(supabase, companyId, invoiceIds)
  } catch (err) {
    log.warn('open supplier credits not read', { reason: (err as { message?: string })?.message })
    return []
  }
}
