/**
 * A received självfaktura registered from the Inkorg (PH 325): what the
 * self-billing form (Fakturor > Självfaktura) opens with, read off the
 * document.
 *
 * The customer issued the document in the company's name (ML 17 kap. 15 §),
 * so the company is the seller on it and the Inkorg reads it as the
 * company's own sales invoice (isOwnIssuedInvoice). For the books it is a
 * sale like any other, registered with the counterparty's number and never
 * one from the company's own series (lib/invoices/self-billed-sale.ts).
 * The reading names no buyer, so the person picks the customer who issued
 * it, and checks every field against the document before registering.
 *
 * - Fakturanummer (kundens), fakturadatum, förfallodatum and valuta: as read.
 *   A date the reading could not read stays for the form's own default.
 * - Mottagningsdatum: the day the document came into the Inkorg.
 * - The rows: one per moms sats, the one definition of which rows a reading
 *   proposes (rowsFromReading), at quantity 1 and the net in the
 *   document's currency. A company that is not momsregistrerad charges no
 *   moms: its rows are the gross at 0 %, as the form books them.
 *
 * Pure: the editor reads the item, this decides what the form opens with.
 */
import { CURRENCIES, type Currency, type InvoiceExtractionResult } from '@/types'
import { normalizeDate } from '@/lib/documents/extract/fields'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { rowsFromReading } from '@/lib/supplier-invoices/reading-rows'

/** The VAT rates a self-billed row may carry (SelfBillingInvoiceItemSchema), in percent like the form. */
const SELF_BILLED_RATES = [0, 6, 12, 25] as const
export type SelfBilledRate = (typeof SELF_BILLED_RATES)[number]

export interface SelfBilledReadingRow {
  description: string
  quantity: number
  unit: string
  /** The row's net in the document's currency. */
  unit_price: number
  vat_rate: SelfBilledRate
}

export interface SelfBilledReadingValues {
  external_invoice_number: string
  /** yyyy-MM-dd, or null when the reading has none. */
  invoice_date: string | null
  /** yyyy-MM-dd, or null when the reading has none. */
  due_date: string | null
  /** yyyy-MM-dd: the Stockholm day the document arrived. */
  received_date: string
  currency: Currency
  rows: SelfBilledReadingRow[]
}

/**
 * The Inkorg document a självfaktura is registered from, and what the form
 * opens with: the editor puts the document on the registration's verifikat
 * once it is registered (POST /api/documents/:id/link).
 */
export interface SelfBilledInboxSource {
  inboxItemId: string
  documentId: string
  fileName: string | null
  values: SelfBilledReadingValues
}

export interface SelfBilledReadingSource {
  extracted_data: Record<string, unknown> | null
  /** When the mail with the document was received, for a mailed one. */
  email_received_at?: string | null
  /** When the document came into the Inkorg. */
  created_at: string
}

function isCurrency(value: unknown): value is Currency {
  return typeof value === 'string' && (CURRENCIES as readonly string[]).includes(value)
}

function isSelfBilledRate(value: number): value is SelfBilledRate {
  return (SELF_BILLED_RATES as readonly number[]).includes(value)
}

/** The Stockholm calendar day of a stored instant; today when it cannot be read. */
function arrivalDay(source: SelfBilledReadingSource): string {
  for (const value of [source.email_received_at, source.created_at]) {
    const at = value ? new Date(value) : null
    if (at && !Number.isNaN(at.getTime())) return todayIsoStockholm(at)
  }
  return todayIsoStockholm()
}

export function selfBilledFromReading(
  source: SelfBilledReadingSource,
  company: { vatRegistered: boolean },
): SelfBilledReadingValues {
  const reading = (source.extracted_data ?? null) as Partial<InvoiceExtractionResult> | null
  const invoice = reading?.invoice
  const currency = isCurrency(invoice?.currency?.trim().toUpperCase())
    ? (invoice!.currency.trim().toUpperCase() as Currency)
    : 'SEK'
  const { rows } = rowsFromReading(
    reading
      ? {
          lineItems: reading.lineItems ?? [],
          totals: reading.totals ?? { subtotal: null, vatAmount: null, total: null },
          vatBreakdown: reading.vatBreakdown ?? [],
          invoice: invoice ?? { invoiceNumber: null, invoiceDate: null, dueDate: null, paymentReference: null, currency },
        }
      : null,
    // A sale: the moms on it is the company's own output moms, never a
    // reverse-charge purchase.
    { vatRegistered: company.vatRegistered, reverseCharge: false },
  )
  return {
    external_invoice_number: invoice?.invoiceNumber?.trim() ?? '',
    invoice_date: normalizeDate(invoice?.invoiceDate),
    due_date: normalizeDate(invoice?.dueDate),
    received_date: arrivalDay(source),
    currency,
    rows: rows.flatMap((row) => {
      const rate = Math.round(row.vat_rate * 100)
      if (!isSelfBilledRate(rate)) return []
      return [{ description: row.description.trim(), quantity: 1, unit: 'st', unit_price: row.amount, vat_rate: rate }]
    }),
  }
}
