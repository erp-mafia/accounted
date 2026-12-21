/**
 * Whether two readings are one purchase: the same receipt or invoice that
 * reached the company twice, through two doors or two mails.
 *
 * A receipt forwarded to the inbox address in October and read again from
 * the connected mailbox in December is one purchase in two files. The file
 * check (a byte-identical copy, lib/documents/queued-inbox-item.ts) misses
 * it whenever the sender makes the file anew per mail (Stripe's PDFs, the
 * mail text rendered as a PDF, a photo taken twice), and the invoice rule
 * (./same-invoice-reading.ts) leaves receipts out. Read here, the copy is
 * never asked about as a purchase of its own (lib/inkorg/same-invoice.ts),
 * and where the inflow sorter runs, a copy of what is booked leaves the
 * Inkorg as soon as it is read (lib/operations/inbox-copy.ts).
 *
 * One purchase needs all of:
 *   - a receipt or a supplier invoice on both sides (a credit note, a letter
 *     or the company's own invoice never is one);
 *   - the same total, to the öre, not zero, in one currency: a copy never
 *     costs another amount, and an amount that differs is another purchase;
 *   - no two read dates that disagree;
 *   - one of three proofs, strongest first:
 *       number    the same supplier and the same document number;
 *       subject   the same mail subject, once Fwd:, Re: and their Swedish
 *                 forms are taken off, naming something of its own (a digit
 *                 or a #): "Receipt from SHACK15 #TRE6" twice. Two numbers
 *                 read that differ are two documents, whatever the subject;
 *       date      the same supplier on the same read date, both receipts:
 *                 likely, never sure (two coffees at the same price on one
 *                 day are two purchases), so nothing acts on it by itself.
 *
 * Pure: no client, no I/O.
 */
import { resolveInboxKind } from '@/lib/documents/inbox-kind'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'
import { equalOre } from '@/lib/money'
import type { InvoiceExtractionResult } from '@/types'
import { normaliseInvoiceNumber, normaliseSupplierName } from './same-invoice-reading'

/** What made two readings one purchase, strongest first. */
export type SamePurchaseBasis = 'number' | 'subject' | 'date'

/** The proofs a door may act on by itself: a number or a subject, never a date alone. */
export const SURE_PURCHASE_BASES: ReadonlySet<SamePurchaseBasis> = new Set<SamePurchaseBasis>(['number', 'subject'])

/** An item as the rule reads it: its reading, the kind it was filed as, the subject of the mail it came in. */
export interface PurchaseSource {
  extracted_data?: unknown
  kind_hint?: string | null
  email_subject?: string | null
}

/** What the rule compares of one reading; null when the reading is no purchase with a total. */
export interface PurchaseFingerprint {
  kind: 'receipt' | 'supplier_invoice'
  total: number
  currency: string
  supplier: string | null
  number: string | null
  date: string | null
  subject: string | null
}

/** Reply and forward marks a mail client puts before a subject, Swedish and English: "Fwd:", "VB:", "Sv:", "Re:", "Fw:", "AW:", "Antw:". */
const SUBJECT_PREFIX = /^\s*(?:(?:fwd?|vb|vs|sv|svar|re|aw|antw|wg|tr)\s*:\s*)+/i

/**
 * A mail subject as two copies of one mail share it: forward and reply marks
 * off, case and spacing evened out. Null when nothing is left, or when what is
 * left names nothing of its own (no digit and no #): "Your receipt" or
 * "Kvitto" is every mail of a sender, not this one.
 */
export function purchaseSubjectKey(subject: string | null | undefined): string | null {
  if (typeof subject !== 'string') return null
  let rest = subject
  // "Fwd: Fw: VB: ..." in any order: take marks off until none is left.
  for (let i = 0; i < 6 && SUBJECT_PREFIX.test(rest); i++) rest = rest.replace(SUBJECT_PREFIX, '')
  const key = rest.toLowerCase().replace(/\s+/g, ' ').trim()
  if (key === '' || !/[\d#]/.test(key)) return null
  return key
}

/** A number the reading holds: a number, or a numeric string (an older reading's). */
function amountOf(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(n) ? n : null
}

/** A currency code as it is compared: no code is SEK, and case does not count. */
const currencyCode = (code: unknown): string => (typeof code === 'string' && code.trim() ? code : 'SEK').trim().toUpperCase()

/** What the rule reads of one item, or null when it is no purchase with a total. */
export function purchaseFingerprint(source: PurchaseSource): PurchaseFingerprint | null {
  const data = (source.extracted_data ?? null) as InvoiceExtractionResult | null
  if (!data) return null
  const kind = resolveInboxKind({ kind_hint: source.kind_hint ?? null, extracted_data: data })
  if (kind !== 'receipt' && kind !== 'supplier_invoice') return null
  const total = amountOf(data.totals?.total)
  if (total === null || equalOre(total, 0)) return null
  const rawDate = typeof data.invoice?.invoiceDate === 'string' ? data.invoice.invoiceDate.slice(0, 10) : ''
  return {
    kind,
    total,
    currency: currencyCode(data.invoice?.currency),
    supplier: normaliseSupplierName(data.supplier?.name),
    number: normaliseInvoiceNumber(data.invoice?.invoiceNumber),
    date: ISO_DATE_RE.test(rawDate) ? rawDate : null,
    subject: purchaseSubjectKey(source.email_subject),
  }
}

/**
 * The amount two copies of one purchase share, as a key to sort candidates
 * by before they are compared: only readings under one key can be one purchase.
 */
export function purchaseAmountKey(print: PurchaseFingerprint): string {
  return `${print.currency}:${Math.round(Math.abs(print.total) * 100)}`
}

/** Why two readings are one purchase, the strongest proof first; null when they are not. */
export function samePurchaseBasis(a: PurchaseFingerprint, b: PurchaseFingerprint): SamePurchaseBasis | null {
  if (a.currency !== b.currency || !equalOre(a.total, b.total)) return null
  if (a.date && b.date && a.date !== b.date) return null
  const sameSupplier = !!a.supplier && a.supplier === b.supplier
  const numbersDiffer = !!a.number && !!b.number && a.number !== b.number
  if (sameSupplier && a.number && a.number === b.number) return 'number'
  if (numbersDiffer) return null
  // A subject is the mail's: the supplier, where both are read, still has to be one.
  const suppliersDiffer = !!a.supplier && !!b.supplier && a.supplier !== b.supplier
  if (a.subject && a.subject === b.subject && !suppliersDiffer) return 'subject'
  if (sameSupplier && a.kind === 'receipt' && b.kind === 'receipt' && a.date && a.date === b.date) return 'date'
  return null
}

/** True when two items read as one purchase by the rule above, on any proof. */
export function readsAsSamePurchase(a: PurchaseSource, b: PurchaseSource): SamePurchaseBasis | null {
  const left = purchaseFingerprint(a)
  const right = purchaseFingerprint(b)
  return left && right ? samePurchaseBasis(left, right) : null
}
