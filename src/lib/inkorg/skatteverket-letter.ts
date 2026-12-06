/**
 * A letter from Skatteverket whose money runs through the skattekonto: never
 * a bill to pay, a purchase or an utlägg, so the Inkorg never asks who paid
 * it (./decision.ts).
 *
 * Whatever such a letter says is owed or given back is registered on the
 * skattekonto, an amount to pay on its förfallodag (SFL 61 kap. 2 §), and is
 * booked from there against 1630 with the letter as underlag; nothing is
 * booked when the letter arrives. An enskild firma's slutlig skatt is the
 * owner's own tax, booked in the firm only when the firm's money pays it (an
 * eget uttag). See the swedish-daily-bookkeeping skill,
 * references/skattekonto-and-owner.md §1.3, §1.4 and §1.8.
 *
 * Two kinds are told apart:
 *   - the besked om slutlig skatt, by its subject: Kivra delivers it as
 *     "Besked om slutlig skatt" from Skatteverket, once a year to every
 *     company;
 *   - any other letter read as a myndighetsbrev that names Skatteverket's
 *     skattekonto bankgiro, 5050-1055 (förseningsavgift, omprövning,
 *     debiterad preliminärskatt): what it asks for is paid to the skattekonto.
 * A Skatteverket letter with neither stays as it was: a ROT/RUT payout lands
 * in the bank and is linked to its bank row, and a document with another
 * payee's giro is somebody else's bill (trängselskatt is paid to
 * Transportstyrelsen). What a person typed it as wins: a receipt, a supplier
 * invoice or a credit note is never a letter here.
 *
 * What to pay is read off the letter only when the letter asks for it: a due
 * date and the skattekonto bankgiro. A besked that gives money back carries
 * neither, and its amount (read as a positive total, seen in readings) is
 * never shown as something to pay.
 *
 * Pure: the item in, the facts out.
 */
import { isSkattekontoBankgiro, namesSkatteverket } from '@/lib/bookkeeping/skatteverket-payment'
import { isPastDue, todayIsoStockholm } from '@/lib/dates/iso'
import { normalizeDate } from '@/lib/documents/extract/fields'
import { resolveInboxKind } from '@/lib/documents/inbox-kind'
import type { InkorgItem } from './items'

/** "Besked om slutlig skatt", "Slutskattebesked 2025": the subject Kivra and a forwarded mail carry. */
const FINAL_TAX_SUBJECT = /slutlig\s+skatt|slutskatt/i

/** The kinds a person or the reading gave a purchase: never a letter, whoever sent it. */
const PURCHASE_KINDS: ReadonlySet<string> = new Set(['receipt', 'supplier_invoice', 'credit_note'])

export interface SkattekontoPayment {
  /** What the letter says to pay; null when the reading found no total (the letter names it). */
  amount: number | null
  /** The förfallodag, yyyy-MM-dd. */
  dueDate: string
  /** The förfallodag has passed (Stockholm calendar day): the letter is history, not a to-do. */
  passed: boolean
  /** The OCR the letter gives, the company's skattekonto reference; null when none was read. */
  ocr: string | null
}

export interface SkatteverketLetter {
  /** The besked om slutlig skatt, else another letter about the skattekonto. */
  finalTax: boolean
  /** What to pay to the skattekonto and by when, when the letter asks for a payment. */
  payment: SkattekontoPayment | null
}

type LetterSource = Pick<InkorgItem, 'email_from' | 'email_subject' | 'extracted_data' | 'kind_hint'>

/** Whether the item is such a letter, and what it asks for; null for anything else. */
export function skatteverketLetter(item: LetterSource, today: string = todayIsoStockholm()): SkatteverketLetter | null {
  const kind = resolveInboxKind({ kind_hint: item.kind_hint ?? null, extracted_data: item.extracted_data })
  if (kind && PURCHASE_KINDS.has(kind)) return null

  const supplier = item.extracted_data?.supplier
  const paysSkattekonto = isSkattekontoBankgiro(supplier?.bankgiro)
  // Another payee's giro on it: somebody else's bill, whatever name the reading put on it.
  const otherGiro = (!!supplier?.bankgiro && !paysSkattekonto) || !!supplier?.plusgiro
  const fromSkatteverket = paysSkattekonto || (!otherGiro && (namesSkatteverket(item.email_from) || namesSkatteverket(supplier?.name)))
  if (!fromSkatteverket) return null

  const finalTax = FINAL_TAX_SUBJECT.test(item.email_subject ?? '')
  if (!finalTax && !(kind === 'government_letter' && paysSkattekonto)) return null

  return { finalTax, payment: paysSkattekonto ? paymentAskedFor(item.extracted_data, today) : null }
}

/**
 * The payment the letter asks for: its due date with the skattekonto bankgiro,
 * the amount and OCR when read. The amount is the reading's total only: a
 * letter's other amounts (slutlig skatt, preliminärskatt, ränta) are not what
 * is paid, and the letter names the sum when its total was not read.
 */
function paymentAskedFor(data: InkorgItem['extracted_data'], today: string): SkattekontoPayment | null {
  const invoice = data?.invoice
  const dueDate = invoice?.dueDate ? normalizeDate(invoice.dueDate) : null
  if (!dueDate) return null
  const total = data?.totals?.total
  const ocr = invoice?.paymentReference?.replace(/\s/g, '') || null
  return {
    amount: total != null && Number.isFinite(total) && total > 0 ? total : null,
    dueDate,
    passed: isPastDue(dueDate, today),
    ocr,
  }
}
