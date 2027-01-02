/**
 * Leverantörsfakturor as it stood when a row was opened, per company: the
 * list reads the whole register whatever the year (lib/lists/last-read.ts).
 * The list's next mount paints it at once and reads again behind it. The
 * supplier invoice page clears it when it changes its invoice or leaves for
 * anything but the list.
 */

import type { PayeeAlertMarker } from '@/components/payments/payee-change-client'
import { createLastRead } from '@/lib/lists/last-read'
import type { SupplierInvoice } from '@/types'
import type { ListAttest } from './list-attest-line'
import type { OpenPaymentInstruction } from './stages'

/** A list row: the invoice, its supplier, the payment instruction that already covers it and its attest (GET /api/supplier-invoices?attest=1). */
export type SupplierInvoiceListRow = SupplierInvoice & {
  supplier?: { id: string; name: string }
  open_payment?: OpenPaymentInstruction | null
  /** The attest policy holds it back from payment; null when that could not be read. */
  waits_for_attest?: boolean | null
  /** Who attested it or whom it waits for; absent where the company has no attest step (lib/supplier-invoices/list-attest.ts). */
  attest?: ListAttest | null
}

export interface SupplierInvoiceListLastRead {
  invoices: SupplierInvoiceListRow[]
  payeeMarkers: Map<string, PayeeAlertMarker>
}

export const supplierInvoiceListLastRead = createLastRead<SupplierInvoiceListLastRead>((read) => read.invoices.length)

/** The list path the supplier invoice page leads back to, and where its records live (keepsLastRead). */
export const SUPPLIER_INVOICE_LIST_PATHS = ['/supplier-invoices'] as const
export const SUPPLIER_INVOICE_RECORD_BASE = '/supplier-invoices'
