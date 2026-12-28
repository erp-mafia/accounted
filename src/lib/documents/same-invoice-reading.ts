/**
 * Whether two readings are one supplier invoice: both read as supplier
 * invoices with the same supplier and the same invoice number, and no two
 * read invoice dates that disagree. A credit note, a receipt or a reading
 * without a supplier or a number is never the same invoice as anything.
 *
 * The inbox groups its items by this rule (lib/inkorg/same-invoice.ts), and a
 * Peppol delivery joins an earlier item by it (lib/invoices/
 * peppol-inbox-delivery.ts); it sits beside the documents it reads so both
 * blocks reach it through the kernel.
 *
 * Pure: no client, no I/O.
 */
import type { InvoiceExtractionResult } from '@/types'
import { resolveInboxKind } from '@/lib/documents/inbox-kind'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** An invoice number as printed: case, spaces and a leading # do not make it another one. */
export function normaliseInvoiceNumber(value: unknown): string | null {
  const raw = text(value)
  if (!raw) return null
  const cleaned = raw.toUpperCase().replace(/\s+/g, '').replace(/^#/, '')
  return cleaned === '' ? null : cleaned
}

/** A supplier name as read: case and punctuation do not make it another one. */
export function normaliseSupplierName(value: unknown): string | null {
  const raw = text(value)
  if (!raw) return null
  const cleaned = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
  return cleaned === '' ? null : cleaned
}

/** An invoice date as read: the calendar day, null when it names none. */
export function normaliseInvoiceDate(value: unknown): string | null {
  const day = typeof value === 'string' ? value.slice(0, 10) : ''
  return ISO_DATE_RE.test(day) ? day : null
}

/** Supplier and invoice number as one key, and the read invoice date; null when the reading is no supplier invoice or lacks either. */
export function supplierInvoiceReadingKey(reading: unknown): { key: string; date: string | null } | null {
  const data = (reading ?? null) as InvoiceExtractionResult | null
  if (data?.documentKind !== 'supplier_invoice') return null
  if (resolveInboxKind({ kind_hint: null, extracted_data: data }) !== 'supplier_invoice') return null
  const supplier = normaliseSupplierName(data.supplier?.name)
  const number = normaliseInvoiceNumber(data.invoice?.invoiceNumber)
  if (!supplier || !number) return null
  return { key: JSON.stringify([supplier, number]), date: normaliseInvoiceDate(data.invoice?.invoiceDate) }
}

/** True when two readings are one supplier invoice by the rule above. */
export function readsAsSameInvoice(a: unknown, b: unknown): boolean {
  const left = supplierInvoiceReadingKey(a)
  const right = supplierInvoiceReadingKey(b)
  if (!left || !right || left.key !== right.key) return false
  return !left.date || !right.date || left.date === right.date
}
