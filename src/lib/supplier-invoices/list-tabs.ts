/**
 * The supplier invoice list's status tabs that other surfaces link into, as
 * rules over a list row, so a link and the count behind it can be held to
 * the same definition: the byrå client list's Väntar på kund opens
 * Registrerade, its Redo att betala and the Att göra row "Betala N
 * leverantörsfakturor" open Att betala.
 */

import { canApproveSupplierInvoice } from './lifecycle'
import { isAttestedAwaitingPayment } from './reported-status'
import {
  openPaymentMarker,
  SETTLED_SUPPLIER_INVOICE_STATUSES,
  type OpenPaymentInstruction,
  type OpenPaymentMarker,
} from './stages'
import { waitsToBePaid } from './to-pay'

/** The list's views, as ?tab= names them. */
export const SUPPLIER_INVOICE_LIST_TABS = ['outstanding', 'all', 'registered', 'approved', 'to_pay', 'in_payment', 'paid'] as const
export type SupplierInvoiceListTab = (typeof SUPPLIER_INVOICE_LIST_TABS)[number]

/**
 * The view the list opens on: Att hantera, what is left to handle (crm#2249).
 * Paid and credited invoices stay one choice away, under Alla.
 */
export const DEFAULT_SUPPLIER_INVOICE_LIST_TAB: SupplierInvoiceListTab = 'outstanding'

/**
 * The view a ?tab= value opens: the tab it names, else the default. The links
 * into the list (Att göra, the byrå client list, the attest mails) name
 * registered and to_pay; a missing or unknown value opens Att hantera.
 */
export function listTabFromParam(param: string | null | undefined): SupplierInvoiceListTab {
  return (SUPPLIER_INVOICE_LIST_TABS as readonly string[]).includes(param ?? '')
    ? (param as SupplierInvoiceListTab)
    : DEFAULT_SUPPLIER_INVOICE_LIST_TAB
}

/**
 * The views that only mean something where attest is a step
 * (companyAttestsSupplierInvoices): what waits for it, and what has it.
 * Everywhere else Registrerade held nearly the same invoices as Att betala
 * and Attesterade next to none, so the list leaves both out. Nothing is lost
 * with them: every invoice they hold is in Att hantera too.
 */
const ATTEST_LIST_TABS: ReadonlySet<SupplierInvoiceListTab> = new Set(['registered', 'approved'])

/**
 * The views the list offers a company, and the one it shows of them.
 *
 * `attests` is undefined until the attest policy is read. The attest views
 * then wait, as almost no company has them, unless the address asked for one:
 * an attest mail's link must not leave its view and come back to it. A
 * company without the step that still follows such a link (an old mail, a
 * bookmark) gets Att hantera, where the same invoices are.
 */
export function listTabsForCompany(
  chosen: SupplierInvoiceListTab,
  attests: boolean | undefined,
): { tab: SupplierInvoiceListTab; tabs: SupplierInvoiceListTab[] } {
  const offersAttest = attests ?? ATTEST_LIST_TABS.has(chosen)
  const tabs = SUPPLIER_INVOICE_LIST_TABS.filter((tab) => offersAttest || !ATTEST_LIST_TABS.has(tab))
  return { tab: tabs.includes(chosen) ? chosen : DEFAULT_SUPPLIER_INVOICE_LIST_TAB, tabs }
}

export interface ListTabInvoice {
  status: string
  approved_at?: string | null
  auto_debit?: boolean | null
  is_credit_note?: boolean | null
  open_payment?: OpenPaymentInstruction | null
  /** The "Inlagd i banken" tick and what decides whether it still holds (bankEnteredHolds). */
  bank_entered_at?: string | null
  due_date?: string | null
  remaining_amount?: number | null
  /**
   * The attest policy requires attest for it and it has not been given
   * (paymentWaitsForAttest), as GET /api/supplier-invoices reads it; absent
   * reads as not held.
   */
  waits_for_attest?: boolean | null
}

/**
 * The markers that keep an invoice out of Att betala: a bank payment order
 * covers it (at the bank, or prepared and waiting for its signature on
 * Betalningar, where Att göra's Signera row leads), a payment provider holds
 * it to be paid there, or the tick holds. No new
 * payment is made of such an invoice.
 */
const AT_THE_BANK: ReadonlySet<OpenPaymentMarker> = new Set(['bank_payment', 'bank_payment_unsigned', 'payment_provider', 'bank_entered'])

/**
 * Att hantera: every invoice that is not settled, whatever step it waits at
 * (SETTLED_SUPPLIER_INVOICE_STATUSES: paid, credited and reversed are
 * settled). An invoice to attest, to pay, part paid, in dispute or at the
 * bank is still to handle, and so is a credit note that is not settled yet.
 * The same invoices GET /api/supplier-invoices?status=unsettled answers, so
 * the list paints this view from its first read.
 */
export function isOutstandingInList(invoice: ListTabInvoice): boolean {
  return !SETTLED_SUPPLIER_INVOICE_STATUSES.has(invoice.status)
}

/**
 * Registrerade: what can still be attested (canApproveSupplierInvoice: not
 * attested, registered or overdue). An unattested invoice past its due date
 * is stored as 'overdue' and still waits for its attest, so it belongs here.
 */
export function isAwaitingAttestInList(invoice: ListTabInvoice): boolean {
  return canApproveSupplierInvoice(invoice)
}

/**
 * Attesterade: attested and nothing paid yet (isAttestedAwaitingPayment). An
 * attested invoice past its due date is stored as 'overdue' and is still
 * attested, so it stays here; the tab used to read the stored status and lost
 * it the day after the due date (for #207).
 */
export function isAttestedInList(invoice: ListTabInvoice): boolean {
  return isAttestedAwaitingPayment(invoice)
}

/**
 * Att betala is what waits for someone to pay it (lib/supplier-invoices/to-pay.ts
 * waitsToBePaid), the same invoices the Att göra Betala row counts. At the bank
 * is an open bank payment, signed or not (crm#1243), or the "Inlagd i banken"
 * tick until the invoice falls due (crm#1824, bankEnteredHolds); an invoice in
 * a payment file stays, a generated file may never have reached the bank.
 */
export function isToPayInList(invoice: ListTabInvoice): boolean {
  const marker = openPaymentMarker(invoice)
  return waitsToBePaid(invoice, {
    atTheBank: marker !== null && AT_THE_BANK.has(marker),
    waitsForAttest: invoice.waits_for_attest === true,
  })
}

/**
 * A view's rows for the fiscal year the sidebar shows (by fakturadatum; null
 * is every year), and how many more the view holds outside that year. What is
 * owed does not depend on the year, so the segments' counts and the Att göra
 * row that opens Att betala cover every year: the list says how many the year
 * leaves out, or an unpaid invoice from the year before is counted and never
 * seen.
 */
export function rowsInYear<T extends { invoice_date: string }>(
  rows: readonly T[],
  year: { period_start: string; period_end: string } | null,
): { rows: T[]; outsideYear: number } {
  const inYear = rows.filter(
    (row) => !year || (row.invoice_date >= year.period_start && row.invoice_date <= year.period_end),
  )
  return { rows: inYear, outsideYear: rows.length - inYear.length }
}
