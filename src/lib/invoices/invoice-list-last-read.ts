/**
 * Kundfakturor and Offerter as they stood when a row was opened, per
 * company, kind and fiscal year (lib/lists/last-read.ts): the list's next
 * mount paints them at once and reads again behind them. The invoice page
 * clears it when it changes its invoice or leaves for anything but the list.
 */

import type { CollectionsStage } from '@accounted/connect-contract'
import { createLastRead } from '@/lib/lists/last-read'
import type { InvoiceListRow } from './invoice-list-row'

/** An open collection case on an invoice, as the list shows it (collection_open_invoice_ids). */
export interface InvoiceListCollectionCase {
  stage: CollectionsStage
  inCollection: boolean
  displayName: string | null
}

/** What the list asks the company as a whole, beyond the year it holds. */
export interface InvoiceListRegisterFacts {
  anyRow: boolean
  anyPastDue: boolean
  deductionLines: Array<Pick<InvoiceListRow, 'deduction_lines'>>
}

export interface InvoiceListLastRead {
  invoices: InvoiceListRow[]
  peppolFailedIds: ReadonlySet<string>
  collectionCases: ReadonlyMap<string, InvoiceListCollectionCase>
  collectionAttention: { all: ReadonlySet<string>; failed: ReadonlySet<string> }
  registerFacts: InvoiceListRegisterFacts | null
}

export const invoiceListLastRead = createLastRead<InvoiceListLastRead>((read) => read.invoices.length)

/** The list paths the invoice page leads back to, and where its records live (keepsLastRead). */
export const INVOICE_LIST_PATHS = ['/invoices', '/quotes'] as const
export const INVOICE_RECORD_BASE = '/invoices'
