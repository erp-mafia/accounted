import { supplierInvoiceBooksOnRegistration } from '@/lib/bookkeeping/booking-mode'
import type { InkorgBooked } from '@/lib/operations/inkorg-book'
import type { OneClickPlan } from '@/lib/operations/inkorg-one-click'
import { supplierTypeForRegion } from '@/lib/vat/seller-country'

/**
 * What the Inkorg's one click is said to have done, in the toast that holds
 * it (Ångra) and the one that answers it. A registration posts its verifikat
 * only where the company books supplier invoices when they are registered
 * (lib/bookkeeping/booking-mode.ts, the rule the convert door registers by).
 * A company that registers first and books in its own Bokför step
 * (defer_invoice_booking) gets the supplier invoice and no verifikat, and is
 * told that, never "Bokförd".
 */

/** The company's settings as the booking moment reads them; null while they load. */
type BookingSettings = Parameters<typeof supplierInvoiceBooksOnRegistration>[0]

/**
 * Whether one click on this plan registers the supplier invoice without
 * booking it. Only the register form can: a direct booking is its verifikat,
 * and register-and-settle books the registration first. Settings not read
 * yet count as the historical default (booked at registration); the answer's
 * own words follow what was written (oneClickDoneWords).
 */
export function registersWithoutBooking(plan: Pick<OneClickPlan, 'form' | 'invoice' | 'seller'>, settings: BookingSettings): boolean {
  if (plan.form !== 'register') return false
  // A plan that books in one click registers on a card of its seller's type (else it asks).
  const supplierType = plan.seller.region ? supplierTypeForRegion(plan.seller.region) : null
  return !supplierInvoiceBooksOnRegistration(settings, plan.invoice ?? {}, supplierType)
}

/** The message keys (inkorg.*) a one-click answer ends on. */
export type OneClickDoneTitle =
  | 'booking_done'
  | 'booking_done_new_supplier'
  | 'booking_done_no_voucher'
  | 'booking_done_no_voucher_new_supplier'
  | 'registered_done'
  | 'registered_done_new_supplier'

export interface OneClickDoneWords {
  title: OneClickDoneTitle
  /** The voucher the title names, empty when it names none. */
  voucher: string
  /** A second line: when a registration with no verifikat gets booked. */
  description: 'registered_books_on_book_step' | null
}

/**
 * The toast for a one click that went through, from what the server says it
 * wrote: a registration with no verifikat is registered, everything else is
 * booked, on its voucher when it has one.
 */
export function oneClickDoneWords(booked: Pick<InkorgBooked, 'form' | 'journal_entry_id' | 'voucher' | 'supplier_created'>): OneClickDoneWords {
  if (booked.form === 'register' && !booked.journal_entry_id) {
    return {
      title: booked.supplier_created ? 'registered_done_new_supplier' : 'registered_done',
      voucher: '',
      description: 'registered_books_on_book_step',
    }
  }
  const title: OneClickDoneTitle = booked.voucher
    ? booked.supplier_created
      ? 'booking_done_new_supplier'
      : 'booking_done'
    : booked.supplier_created
      ? 'booking_done_no_voucher_new_supplier'
      : 'booking_done_no_voucher'
  return { title, voucher: booked.voucher ?? '', description: null }
}
