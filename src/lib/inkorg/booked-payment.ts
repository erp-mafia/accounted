/**
 * An invoice or a receipt whose payment is booked already: the bank row that
 * paid it is on a posted verifikat, booked without any underlag. The
 * document is that booking's missing underlag, so the Inkorg asks to put it
 * there ("Ser redan betald ut", under Koppla) instead of asking who paid it
 * or how the invoice is paid, which would book the purchase a second time.
 *
 * A booked row is never a bank-match proposal (lib/documents/inbox-bank-match.ts
 * proposes open rows only); this is the other half. A document has a booked
 * payment when:
 *   - it is still waiting for its first answer (needs_action), and is an
 *     invoice or a receipt with a total in kronor and a date
 *     (./pairs.ts purchaseFacts);
 *   - exactly one booked bank row has the total to the öre, going out, dated
 *     from BOOKED_PAYMENT_DAYS_BEFORE days before the document to
 *     BOOKED_PAYMENT_DAYS_AFTER days after it (after its due date when it
 *     has one);
 *   - no other such document points at that same row: two documents for one
 *     payment is a question for a person, not a proposal.
 * The read (lib/operations/inbox-booked-payments.ts) gives only rows whose
 * verifikat is posted, holds no document and lies in an open period, so the
 * one answer, matching the document to the row, puts it on that verifikat.
 *
 * Pure: no client, no I/O, no React.
 */
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { addDaysIso } from '@/lib/dates/iso'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'
import { itemStage, type StageFields } from '@/lib/documents/inbox-item-state'
import type { InvoiceExtractionResult } from '@/types'
import { purchaseFacts, type PairableItem } from './pairs'

/** Days before the document's own date a card payment may be dated. */
export const BOOKED_PAYMENT_DAYS_BEFORE = 3
/** Days after the document's date (its due date, for an invoice) the payment may come. */
export const BOOKED_PAYMENT_DAYS_AFTER = 45

/** The booked bank row an open document looks like the missing underlag of. */
export interface BookedPayment {
  transaction_id: string
  journal_entry_id: string
  /** The verifikat's label (A123), when it has one. */
  voucher: string | null
  date: string
  /** As the bank row carries it: signed, a payment below zero. */
  amount: number
  currency: string
}

/** A booked bank row as the read gives it: posted, no underlag, open period. */
export interface BookedPaymentRow {
  id: string
  date: string
  amount: number
  currency: string | null
  journal_entry_id: string
  voucher: string | null
}

export type BookedPaymentItem = StageFields &
  Pick<PairableItem, 'kind_hint' | 'extracted_data'> & {
    id: string
  }

/** Where a document's payment may be found: its total and the days, or null for one that cannot have one. */
export interface PaymentWindow {
  total: number
  from: string
  to: string
}

/**
 * The total and the days a document's booked payment may lie in, or null:
 * not waiting for its first answer, not an invoice or a receipt, no total or
 * no date read, or not in the ledger currency (the bank rows are).
 */
export function paymentWindow(item: BookedPaymentItem): PaymentWindow | null {
  if (itemStage(item) !== 'needs_action') return null
  const facts = purchaseFacts(item)
  if (!facts || !facts.date || !isLedgerCurrency(facts.currency)) return null
  const due = ((item.extracted_data ?? null) as InvoiceExtractionResult | null)?.invoice?.dueDate
  const dueDate = typeof due === 'string' && ISO_DATE_RE.test(due.slice(0, 10)) ? due.slice(0, 10) : null
  const last = dueDate && dueDate > facts.date ? dueDate : facts.date
  return {
    total: facts.total,
    from: addDaysIso(facts.date, -BOOKED_PAYMENT_DAYS_BEFORE),
    to: addDaysIso(last, BOOKED_PAYMENT_DAYS_AFTER),
  }
}

/** The row pays exactly this total, going out, inside the days. */
function pays(row: BookedPaymentRow, window: PaymentWindow): boolean {
  return row.amount < 0 && Math.abs(-row.amount - window.total) < 0.005 && row.date >= window.from && row.date <= window.to
}

/**
 * The booked payment of each document that has exactly one, and whose row no
 * other document claims. Documents without a window, or with none or several
 * rows, are absent.
 */
export function pairBookedPayments(
  documents: ReadonlyArray<{ id: string; window: PaymentWindow }>,
  rows: readonly BookedPaymentRow[],
): Map<string, BookedPayment> {
  const only = new Map<string, BookedPaymentRow>()
  const claims = new Map<string, number>()
  for (const { id, window } of documents) {
    const fits = rows.filter((row) => pays(row, window))
    for (const row of fits) claims.set(row.id, (claims.get(row.id) ?? 0) + 1)
    if (fits.length === 1) only.set(id, fits[0])
  }
  const out = new Map<string, BookedPayment>()
  for (const [id, row] of only) {
    if ((claims.get(row.id) ?? 0) !== 1) continue
    out.set(id, {
      transaction_id: row.id,
      journal_entry_id: row.journal_entry_id,
      voucher: row.voucher,
      date: row.date,
      amount: row.amount,
      currency: (row.currency ?? 'SEK').toUpperCase(),
    })
  }
  return out
}
