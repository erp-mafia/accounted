import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { bookedOreRounding } from '@/lib/bookkeeping/ore-rounding'
import {
  creditNotePaidBack,
  invoiceOpenAmount,
  isIssuedCreditNote,
  type CreditNoteAgainstInvoice,
} from '@/lib/bookkeeping/invoice-open-amount'
import { ORE_ROUNDING_ACCOUNT, ORE_TOLERANCE, roundOre, sumOre } from '@/lib/money'

/**
 * What a customer has tillgodo on a kreditfaktura, and whether its refund can
 * be recorded (follow-up of crm#1435). Pure and browser-safe: the credit note
 * page shows "Registrera återbetalning" by the same rule the doors refuse by.
 *
 * A credit note's verifikat credits 1510 for the whole credit (Cr 1510, Dr
 * 30xx/26xx, ML 2023:200 17 kap 22-23 §§), in both accounting methods once
 * the original reached the ledger (creditNoteNeedsJournalEntry). When the
 * original was paid, that credit is money owed back to the customer: 1510
 * stands negative and the kundreskontra lists the credit note as a negative
 * open item until the refund (Dr 1510 / Cr the bank account) clears it.
 *
 * The refund is recorded on the credit note itself, the way a payment is
 * recorded on an invoice: an invoice_payments row (negative, like the credit
 * note's own total) and paid_amount moved by the same amount, so every
 * reskontra reader (total - paid_amount, or the payment rows as of a date)
 * nets the credit note to zero exactly when 1510 does. Its status stays
 * 'sent': invoices_credit_note_not_paid keeps credit notes out of the
 * payment states that ROT/RUT payouts, invoice.paid and the paid stamp read.
 */

/** What the plan reads off the credit note. */
export interface RefundPlanCreditNote {
  id?: string
  status: string
  total: number | string
  paid_amount?: number | string | null
  currency?: string | null
  journal_entry_id?: string | null
  deduction_total?: number | string | null
}

/** One of the invoice's credit notes, as an embed of credited_invoice_id gives it. */
export interface RefundPlanInvoiceCredit extends CreditNoteAgainstInvoice {
  id: string
  created_at?: string | null
  journal_entry_id?: string | null
}

/** What the plan reads off the invoice the credit note credits. */
export interface RefundPlanOriginal {
  total: number | string
  paid_amount?: number | string | null
  /** Every credit note against it, the one being refunded among them (earlierCreditNotes). */
  credit_notes?: readonly RefundPlanInvoiceCredit[] | null
}

/**
 * Why this door cannot record the refund (the refund is then booked as a
 * verifikat of its own, Dr 1510 / Cr the bank account):
 * - not_issued: a draft or cancelled credit note credited nothing.
 * - not_booked: the credit note has no verifikat, so 1510 holds no credit to
 *   clear (kontantmetoden with an unpaid original, or an older credit note
 *   whose reversal is missing: complete its bookkeeping first).
 * - foreign_currency: the refund would carry an exchange difference against
 *   the credit's booked kronor; not handled here.
 * - rot_rut: part of the credit belongs to Skatteverket (1513), not to the
 *   customer.
 * - no_original: the credited invoice could not be read.
 */
export type CreditNoteRefundUnsupportedReason =
  | 'not_issued'
  | 'not_booked'
  | 'foreign_currency'
  | 'rot_rut'
  | 'no_original'

export type CreditNoteRefundPlan =
  /**
   * owed: kronor still to pay back; refunded: what earlier refunds recorded;
   * settlesCredit: paying owed back settles the credit note's whole open
   * credit (the original is settled), so the refund is the last one.
   */
  | { ok: true; owed: number; refunded: number; settlesCredit: boolean }
  | {
      ok: false
      code: 'CREDIT_NOTE_REFUND_UNSUPPORTED'
      details: { reason: CreditNoteRefundUnsupportedReason }
    }
  | {
      ok: false
      code: 'CREDIT_NOTE_REFUND_NOTHING_OWED'
      details: { refunded: number; credit_used: number }
    }

/** The statuses an issued credit note rests in. */
export const REFUNDABLE_CREDIT_NOTE_STATUSES = ['sent', 'overdue'] as const

const num = (value: number | string | null | undefined): number => Number(value ?? 0) || 0

/**
 * What was paid back on a credit note, in kronor (creditNotePaidBack). Only
 * the refund door pays one back and it takes linked notes only: the
 * paid_amount of a note imported without a link is the provider's netting,
 * no refund anyone made.
 */
export function creditNoteRefundedAmount(
  creditNote: { credited_invoice_id?: string | null; paid_amount?: number | null },
): number {
  return creditNote.credited_invoice_id ? creditNotePaidBack(creditNote) : 0
}

/**
 * The issued credit notes the invoice had when `creditNote` was made, oldest
 * first: what they took off the invoice was not the customer's to pay any
 * more. None when `creditNotes` does not hold `creditNote` itself: nothing
 * says which came first then.
 */
export function earlierCreditNotes(
  creditNote: Pick<RefundPlanCreditNote, 'id'>,
  creditNotes: readonly RefundPlanInvoiceCredit[] | null | undefined,
): RefundPlanInvoiceCredit[] {
  const inOrder = (creditNotes ?? [])
    .filter((note) => isIssuedCreditNote(note) || note.id === creditNote.id)
    .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || String(a.id).localeCompare(String(b.id)))
  const own = creditNote.id ? inOrder.findIndex((note) => note.id === creditNote.id) : -1
  return own > 0 ? inOrder.slice(0, own) : []
}

/**
 * What was open on the original when `creditNote` was made: its total less
 * what is paid and less what its earlier credit notes took off, which grows
 * again by what those paid other invoices (`creditUsed`, keyed by credit note
 * id). The credit settles this first; only what it exceeds is the customer's,
 * to be paid back (planCreditNoteRefund) or set off against another invoice
 * (creditNoteVoucherUses). Signed: below zero is money the customer paid.
 */
export function originalOpenBefore(
  creditNote: Pick<RefundPlanCreditNote, 'id'>,
  original: RefundPlanOriginal,
  creditUsed: ReadonlyMap<string, number> = new Map(),
): number {
  const earlier = earlierCreditNotes(creditNote, original.credit_notes)
  return roundOre(
    invoiceOpenAmount({ total: num(original.total) }, num(original.paid_amount), earlier) +
      sumOre(earlier.map((note) => creditUsed.get(note.id) ?? 0)),
  )
}

/**
 * The refund still owed on a credit note.
 *
 * Both documents are read the reskontra's way, outstanding = total -
 * paid_amount: the original's open remainder and the credit note's open
 * credit (negative) net to what the customer has tillgodo from this pair.
 * The original's remainder is what its earlier credit notes left
 * (invoiceOpenAmount of earlierCreditNotes), so on an invoice credited in
 * parts each credit note has a refund of its own, and together they are what
 * the customer paid too much. The credit an earlier set-off used (the credit
 * note's verifikat linked as a payment of another invoice,
 * credit-note-settlement.ts) is no longer the customer's: this credit note's
 * comes off its own credit, and an earlier one's is what the customer then
 * still owes here. `creditUsed` is both, keyed by credit note id
 * (readCreditNoteCreditUsed). A refund never exceeds the credit note's own
 * open credit.
 *
 *   original 10 000 paid in full, credited:               owed 10 000
 *   original 10 000 paid 7 000, credited:                 owed  7 000
 *   original unpaid, credited:                            owed      0
 *   credited 3 000, then 7 000 paid, then 2 000 credited: owed  2 000
 */
export function planCreditNoteRefund(
  creditNote: RefundPlanCreditNote,
  original: RefundPlanOriginal | null | undefined,
  creditUsed: ReadonlyMap<string, number> = new Map(),
): CreditNoteRefundPlan {
  const unsupported = (reason: CreditNoteRefundUnsupportedReason): CreditNoteRefundPlan => ({
    ok: false,
    code: 'CREDIT_NOTE_REFUND_UNSUPPORTED',
    details: { reason },
  })
  if (!(REFUNDABLE_CREDIT_NOTE_STATUSES as readonly string[]).includes(creditNote.status)) {
    return unsupported('not_issued')
  }
  if (!creditNote.journal_entry_id) return unsupported('not_booked')
  if (!isLedgerCurrency(creditNote.currency)) return unsupported('foreign_currency')
  if (num(creditNote.deduction_total) > 0) return unsupported('rot_rut')
  if (!original) return unsupported('no_original')

  // + 0 turns a -0 (nothing refunded) into 0.
  const refunded = creditNotePaidBack(creditNote) + 0
  const ownUsed = creditUsed.get(creditNote.id ?? '') ?? 0
  const creditOpen = roundOre(num(creditNote.total) - num(creditNote.paid_amount) + ownUsed)
  const originalOpen = originalOpenBefore(creditNote, original, creditUsed)
  const owed = roundOre(Math.min(-creditOpen, -(originalOpen + creditOpen)))
  if (!(owed > 0.005)) {
    return { ok: false, code: 'CREDIT_NOTE_REFUND_NOTHING_OWED', details: { refunded, credit_used: ownUsed } }
  }
  return { ok: true, owed, refunded, settlesCredit: roundOre(owed + creditOpen) === 0 }
}

/** The receivable the credit note's verifikat credits and the refund debits: 1510. */
export const RECEIVABLE_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'accounts_receivable')

/** A line of the credit note's own verifikat. */
export interface CreditNoteVoucherLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
}

/**
 * The öresavrundning a kreditfaktura's own verifikat booked: its total
 * against what that verifikat credited 1510, when the gap is inside the öre
 * band (bookedOreRounding) and is exactly what the same verifikat booked on
 * 3740. A credit of 999,75 issued as Cr 1510 1 000 / Dr 3740 0,25 (the
 * mirror of an original whose issue verifikat booked its rounding, the way
 * Fortnox books it) is 0,25; one issued as Cr 1510 1 000 / Cr 3740 0,25 on a
 * credit of 1 000,25 is -0,25. 0 when the verifikat booked no öre, or when
 * 1510 and 3740 disagree: then the refund pays back the credit note's own
 * figure, as it always did.
 */
export function creditNoteBookedOre(
  total: number | string | null | undefined,
  lines: readonly CreditNoteVoucherLine[],
): number {
  let receivable = 0
  let ore = 0
  for (const line of lines) {
    const net = num(line.debit_amount) - num(line.credit_amount)
    if (line.account_number === RECEIVABLE_ACCOUNT) receivable += net
    else if (line.account_number === ORE_ROUNDING_ACCOUNT) ore += net
  }
  const booked = bookedOreRounding(roundOre(num(total)), roundOre(receivable))
  return booked !== 0 && booked === roundOre(ore) ? booked : 0
}

/**
 * What the refund takes off 1510 when it pays `plan.owed` back.
 *
 * The kundreskontra reads the credit note at its total, but when the credit
 * note's own verifikat booked its öresavrundning (creditNoteBookedOre), 1510
 * was credited the rounded figure: Cr 1510 1 000 for a credit of 999,75,
 * which is also what the customer paid for the original. The refund that
 * settles the whole open credit pays that figure back, so nothing is left on
 * 1510 and the öre on 3740 stands as the credit note booked it. A part refund
 * pays its own kronor and leaves the öre for the last one.
 *
 *   credit 999,75 booked Cr 1510 1 000 / Dr 3740 0,25, original paid:  1 000
 *   the same after a part refund of 400:                                  600
 *   a credit note that booked no öre:                                  owed
 *
 * Never below zero: when earlier refunds already took all of what 1510
 * carries, nothing more is paid out.
 */
export function refundLedgerAmount(
  plan: { owed: number; settlesCredit: boolean },
  bookedOre: number,
): number {
  if (!plan.settlesCredit || bookedOre === 0) return plan.owed
  const amount = roundOre(plan.owed + bookedOre)
  return amount > ORE_TOLERANCE ? amount : 0
}
