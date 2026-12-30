import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'

/** How far ahead the latest known rate stands in: as many days as the lookup itself goes back. */
const DAYS_AHEAD = 7

/**
 * The day an invoice's exchange rate is read for: the day of the supply, which
 * is the delivery date when the invoice states one and else the invoice date
 * (ML (2023:200) 8 kap. 21 §, 17 kap. 29 §).
 *
 * A day ahead has no rate yet. Up to a week ahead the latest known one stands
 * in, so today's is asked for: Skatteverket accepts it when an invoice is
 * issued "ett mindre antal dagar" before the supply (ställningstagande
 * 2013-02-27, dnr 131 148844-13/111). Asked for the day itself, the lookup
 * counts its week back from that day and not from today, so on the first
 * morning after a long holiday an invoice dated three days ahead had no rate.
 *
 * Further ahead the day itself is asked for, which has no rate until it comes
 * closer: Skatteverket gives no number of days, and a week is what the lookup
 * itself allows. The draft gets its rate when it is saved again or issued
 * (refreshDraftRate).
 *
 * Also for the invoices we receive, which pass their invoice date only. A
 * self-billed invoice is our sale, issued in our name. For a supplier invoice
 * the same statement (4.3) lets the buyer use the invoice date's rate when the
 * invoice is issued close to the delivery, and "den senaste noterade kursen"
 * on a day without one; it names no day ahead, which is read the same way
 * here. A bank row or a closing rate keeps asking for its own day. Client-safe.
 */
export function invoiceRateDay(invoice: { invoice_date: string; delivery_date?: string | null }): string {
  const day = invoice.delivery_date || invoice.invoice_date
  const today = todayIsoStockholm()
  return day > today && day <= addDaysIso(today, DAYS_AHEAD) ? today : day
}
