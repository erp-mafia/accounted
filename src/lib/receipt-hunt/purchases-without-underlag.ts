/**
 * Purchases that have no underlag.
 *
 * The receipt hunt has asked this question since it was built, privately, in
 * `fetchCandidates`. The Underlag page needs the same answer to show a purchase
 * that is still missing its paper, so the query lives here now.
 *
 * The hunt is NOT yet migrated onto this: its query is byte-identical apart
 * from the booked check below, but rewiring a nightly cron belongs in its own
 * change with its own tests. The thresholds are deliberately kept equal to the
 * hunt's so the two cannot drift in the meantime, and the hunt's constants are
 * the source of that equality.
 *
 * One thing differs between the two callers, and it matters. The hunt filters on
 * `journal_entry_id IS NULL` alone, which is not the same as "not booked": a
 * bulk-booked transaction (many transactions, one verifikat, joined through
 * transaction_voucher_links) and a payment split across several invoices both
 * leave that column null. The hunt tolerates the false candidate, since the
 * worst case is a proposal nobody accepts. A list shown to a person does not:
 * those rows would sit under "saknar underlag" forever, already booked, with
 * nothing the user could do to clear them.
 *
 * So the list reads public.open_bank_rows, which holds every anchor; nothing
 * here re-implements it.
 *
 * It sits in the inbox block, beside the hunt, so the agent's worklist can
 * read it too: the transactions block already uses inbox code, and inbox code
 * importing transactions would close a cycle (src/lib/modules).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { addMonthsIso, todayIsoStockholm } from '@/lib/dates/iso'

/**
 * Deliberately below the receipt hunt's own floor (MIN_AMOUNT_SEK = 100 in
 * lib/receipt-hunt/hunt.ts), and the two are not meant to match.
 *
 * The hunt has a floor because every candidate costs a mail search and a model
 * read, so chasing a 45 kr purchase is not worth the spend. This list costs a
 * query. Bokföringslagen wants an underlag for the 45 kr purchase exactly as
 * much as for the 4 500 kr one, and the person can always upload it by hand
 * even when the hunt will not go looking.
 *
 * Matching the hunt's floor hid 52 of one real company's 119 unreceipted
 * purchases: the page under-reported by 44% and looked tidier for it. The
 * agent's Kvittojakten worklist reads this list for the same reason: its mail
 * search runs in the user's own agent and costs Accounted nothing (crm#1785).
 */
export const MIN_PURCHASE_AMOUNT_SEK = 0
export const PURCHASE_LOOKBACK_MONTHS = 12

export interface PurchaseWithoutUnderlag {
  id: string
  company_id: string
  date: string
  description: string | null
  merchant_name: string | null
  amount: number
  currency: string | null
  amount_sek: number | null
  exchange_rate: number | null
  journal_entry_id: string | null
  /** The feed the row came from (transactions.import_source), e.g. 'stripe' for the Stripe balance. */
  import_source: string | null
  /** The company's own account the money left (cash_accounts.id); null on rows from before accounts were tracked. */
  cash_account_id: string | null
}

const COLUMNS =
  'id, company_id, date, description, merchant_name, amount, currency, amount_sek, exchange_rate, journal_entry_id, import_source, cash_account_id'

/**
 * Outflows with no document, not ignored, not privately flagged, and not booked
 * by any of the three routes a transaction can be booked through.
 *
 * Ordered newest first: a receipt for last week is findable, one from a year ago
 * usually is not.
 */
export async function fetchPurchasesWithoutUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  options?: { lookbackMonths?: number; minAmountSek?: number },
): Promise<PurchaseWithoutUnderlag[]> {
  const lookback = options?.lookbackMonths ?? PURCHASE_LOOKBACK_MONTHS
  const minAmount = options?.minAmountSek ?? MIN_PURCHASE_AMOUNT_SEK

  const sinceDate = addMonthsIso(todayIsoStockholm(), -lookback)

  return fetchAllRows<PurchaseWithoutUnderlag>((range) =>
    supabase
      .from('open_bank_rows')
      .select(COLUMNS)
      .eq('company_id', companyId)
      .is('document_id', null)
      // Outflows only. With no floor this is simply every negative row.
      .lt('amount', minAmount > 0 ? -minAmount : 0)
      .gte('date', sinceDate)
      .order('date', { ascending: false })
      // A total order, so a page boundary inside one day skips no row.
      .order('id', { ascending: true })
      .range(range.from, range.to),
  )
}
