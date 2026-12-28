/**
 * Whether a supplier invoice is paid, in one answer: the state every surface
 * shows for it (the invoice list, the invoice page, the supplier card, the
 * invoice picker, Alla inköp, the Inkorg after registration and MCP
 * gnubok_list_supplier_invoices).
 *
 * Each surface used to put its own together from the stored status and side
 * signals: one invoice read "Attesterad", "I betalning" and "Dras
 * automatiskt" in three chips, and a payment order nobody had signed read
 * three different ways on three pages. The words are payment-state-text.ts.
 *
 * Nothing is decided anew here. It composes the rules that exist:
 *   - overdue: isSupplierInvoiceOverdue (reported-status.ts), the nightly
 *     flip's isOverduePayable, computed when shown, never the stored status;
 *   - what is on its way: openPaymentMarker (stages.ts), with the "Inlagd i
 *     banken" tick by bankEnteredHolds, so the tick covers the invoice until
 *     its due date and a bank payment order wins over it;
 *   - whether an order waits for a person: paymentOrderWaitsFor, and whether
 *     the bank is confirming it: isBankConfirming (the proof carries it);
 *   - what waits to be paid: waitsToBePaid (to-pay.ts), the Att betala tab;
 *   - every other status: supplierInvoiceStatusDisplay (status-display.ts).
 *
 * The order of the answers: closed (credited, reversed, paid), the bank's own
 * payment order, then, while the due date has not passed, the tick and the
 * supplier's own debit, then the attest, then what is owed. Past the due date
 * an unpaid invoice is overdue whatever was promised, and says what was
 * (`channel`). A generated payment file may never have reached the bank, so
 * it never holds the overdue word back either. Before all of those but the
 * attest: an unpaid invoice that a posted verifikat books the payment of
 * (`booked_payment`), or an open bank row is proposed to pay (`looks_paid`),
 * looks paid, before or after its due date, and waits for a person to link or
 * confirm it (the proof, read by payment-facts.ts). Never while a bank order,
 * a payment provider or a payment file covers it, nor while the attest hold
 * could not be read.
 *
 * Pure: the pages import it.
 */
import { daysPastDue, todayIsoStockholm } from '@/lib/dates/iso'
import type { SupplierPaymentLevel } from '@/lib/invoices/supplier-invoice-matching'
import { ISO_DATE_RE } from '@/lib/invariants'
import { openPaymentMarker, type OpenPaymentInstruction } from './stages'
import { paymentOrderWaitsFor } from '@/lib/payments/orders/status'
import { isSupplierInvoiceOverdue } from './reported-status'
import { supplierInvoiceStatusDisplay } from './status-display'
import { waitsToBePaid } from './to-pay'

/** In the order a list sorted by status shows them: to attest, then owed, then on its way, closed last. */
export const SUPPLIER_INVOICE_PAYMENT_STATES = [
  'to_attest',
  'to_pay',
  'partially_paid',
  'overdue',
  'looks_paid',
  'looks_booked',
  'awaiting_approval',
  'awaiting_signature',
  'not_found_at_bank',
  'maybe_signed',
  'scheduled',
  'at_payment_provider',
  'paid_per_bank',
  'disputed',
  'nothing_to_pay',
  'paid_privately',
  'paid',
  'credited',
  'reversed',
] as const

/**
 * - to_attest: the attest policy holds it back from payment.
 * - to_pay: money is owed and nothing is on its way.
 * - awaiting_approval, awaiting_signature: a bank payment order waits for a
 *   person here, or at the bank, or a payment file has to be signed there.
 * - not_found_at_bank: the bank does not find the bank payment order that pays
 *   it (isNotFoundAtBank). The money has probably left, or leaves on `date`,
 *   all the same: a person looks in the online bank and answers on Betalningar.
 * - maybe_signed: the bank payment order that pays it may be signed, though the
 *   bank says that it is not (maybe-signed.ts), and is then paid on `date`.
 * - scheduled: it is paid on `date`, by `channel`.
 * - at_payment_provider: a connected payment provider holds it, to be paid
 *   there (channel payment_provider); no other payment is made of it.
 * - paid_per_bank: the bank executed it, its bank row is not matched yet.
 * - paid, paid_privately: settled; privately while the utlägg is still owed.
 * - partially_paid: `remaining` is left (`days_late` once past due).
 * - overdue: past its due date with money left; `channel` is what was to pay it.
 * - looks_paid: unpaid, and an open bank row of `date` is proposed as its
 *   payment (`bank_row`, with how sure); a person confirms the pair.
 *   `days_late` once past due.
 * - looks_booked: unpaid, and one posted verifikat (`verifikat`) already books
 *   its payment: a bank row of what is left, on or after the invoice date,
 *   debiting leverantörsskulder, linked to no invoice. The ledger is right;
 *   a person links the invoice to it, which books nothing new.
 * - disputed, credited, reversed: the stored status says it.
 * - nothing_to_pay: not settled and nothing owed (a credit to set off).
 */
export type SupplierInvoicePaymentStateCode = (typeof SUPPLIER_INVOICE_PAYMENT_STATES)[number]

/** What pays it, or was to: a bank payment order, a payment file, the supplier's own debit, the person by hand in the bank. */
export type SupplierInvoicePaymentChannel = 'bank_order' | 'payment_file' | 'payment_provider' | 'auto_debit' | 'by_hand'

/**
 * What the invoice row alone cannot say, read by loadSupplierInvoicePaymentFacts
 * (payment-facts.ts). Absent or null while unread: the state is the same, with
 * less beside it.
 */
export interface SupplierInvoicePaymentProof {
  /** The last payment that settled it: its day, and the bank account's name when one is known. */
  paid: { date: string; account: string | null } | null
  /** A person paid it and the utlägg still waits to be paid back; their name when known. */
  expense_owed: { payer: string | null } | null
  /** The bank is confirming a signed payment order (isBankConfirming): nothing is left to sign. */
  bank_confirming: boolean
  /** The payment day of the open payment file carrying it. */
  file_payment_day: string | null
  /** The connected bank accounts were searched through the period and hold no payment of it. */
  searched_without_hit: boolean
  /**
   * The last day the search stands: the bank feeds it read were fresh, and
   * stay so until the oldest of them is FEED_FRESH_DAYS past its last sync
   * (payment-facts.ts). Past it the claim is not made (proofClaimHolds).
   */
  searched_until?: string | null
  /**
   * The one open bank row proposed as its payment (by the bank feed's matcher
   * or the retroactive match), with how sure the matcher's own pass is
   * (supplierInvoiceMatchLevel). Read for an invoice that may look paid
   * (supplierInvoiceMayLookPaid); absent where it was not read.
   */
  looks_paid?: { transaction_id: string; date: string; level: SupplierPaymentLevel } | null
  /**
   * The one posted verifikat that already books its payment and is linked to
   * no invoice (payment-facts.ts readBookedPayments): its bank row's day.
   * Read with looks_paid; absent where it was not read.
   */
  booked_payment?: { journal_entry_id: string; voucher_series: string | null; voucher_number: number | null; date: string } | null
}

/** Whether "ingen betalning hittad" may still be said: the search found nothing and the feeds it read are still fresh. */
export function proofClaimHolds(proof: SupplierInvoicePaymentProof | null | undefined, today: string = todayIsoStockholm()): boolean {
  return proof?.searched_without_hit === true && !!proof.searched_until && proof.searched_until >= today
}

/** What the state is read off: the invoice, what covers it, and whether the attest holds it. */
export interface SupplierInvoicePaymentStateFacts {
  /** The invoice's id, where the surface has it: an action that opens the invoice needs it. */
  id?: string | null
  status: string
  is_credit_note?: boolean | null
  due_date?: string | null
  remaining_amount?: number | null
  auto_debit?: boolean | null
  bank_entered_at?: string | null
  paid_at?: string | null
  open_payment?: OpenPaymentInstruction | null
  /**
   * What covers it could not be read (a failed lifecycle request): nothing is
   * said about an unsettled invoice, so a payment on its way never reads as
   * owed.
   */
  open_payment_unread?: boolean
  /**
   * The attest policy requires attest for it and it has not been given
   * (paymentWaitsForAttest). Null: the policy could not be read, and an
   * invoice it could hold is not called free to pay.
   */
  waits_for_attest?: boolean | null
}

export interface SupplierInvoicePaymentState {
  code: SupplierInvoicePaymentStateCode
  /** The day the state names: paid on, to be paid on, overdue since. ISO yyyy-MM-dd. */
  date: string | null
  due_date: string | null
  /** How many days past due it is, while something is owed and no payment order covers it. */
  days_late: number | null
  /** What is left of a part-paid invoice, in its own currency. */
  remaining: number | null
  channel: SupplierInvoicePaymentChannel | null
  /** The signature that is missing is another signatory's. */
  second_signer: boolean
  /** The bank account it was paid from. */
  account: string | null
  /** The person the utlägg is owed to. */
  payer: string | null
  /** The accounts were searched and hold no payment of it (only ever on overdue). */
  no_payment_found: boolean
  /** The open bank row that looks like its payment, and how sure (only ever on looks_paid). */
  bank_row: { transaction_id: string; level: SupplierPaymentLevel } | null
  /** The posted verifikat that already books its payment (only ever on looks_booked). */
  verifikat: { journal_entry_id: string; voucher_series: string | null; voucher_number: number | null } | null
}

const EMPTY: Omit<SupplierInvoicePaymentState, 'code' | 'due_date'> = {
  date: null,
  days_late: null,
  remaining: null,
  channel: null,
  second_signer: false,
  account: null,
  payer: null,
  no_payment_found: false,
  bank_row: null,
  verifikat: null,
}

/** The Stockholm day of a moment or a date; null for something that is neither. */
function dayOf(value: string | null | undefined): string | null {
  if (!value) return null
  if (ISO_DATE_RE.test(value)) return value
  const at = new Date(value)
  return Number.isNaN(at.getTime()) ? null : todayIsoStockholm(at)
}

/**
 * The invoice's payment state (see the file header), or null when it cannot
 * be told: a status this build does not know, or an unsettled invoice whose
 * open payments or attest hold could not be read. The caller then shows the
 * stored status. An unread input never yields a state that asks less of the
 * person than the truth might. `today` is todayIsoStockholm().
 */
export function supplierInvoicePaymentState(
  invoice: SupplierInvoicePaymentStateFacts,
  options: { today?: string; proof?: SupplierInvoicePaymentProof | null } = {},
): SupplierInvoicePaymentState | null {
  const today = options.today ?? todayIsoStockholm()
  const proof = options.proof ?? null
  const dueDate = invoice.due_date ?? null
  const state = (
    code: SupplierInvoicePaymentStateCode,
    more: Partial<SupplierInvoicePaymentState> = {},
  ): SupplierInvoicePaymentState => ({ ...EMPTY, code, due_date: dueDate, ...more })

  if (!supplierInvoiceStatusDisplay(invoice.status)) return null

  // Closed: nothing is owed.
  if (invoice.status === 'reversed') return state('reversed')
  if (invoice.is_credit_note || invoice.status === 'credited') return state('credited')
  if (invoice.status === 'paid') {
    const date = proof?.paid?.date ?? dayOf(invoice.paid_at)
    if (proof?.expense_owed) return state('paid_privately', { date, payer: proof.expense_owed.payer })
    return state('paid', { date, account: proof?.paid?.account ?? null })
  }

  // Unread: what covers it decides every state below.
  if (invoice.open_payment_unread) return null

  const late = isSupplierInvoiceOverdue(invoice, today) && dueDate ? daysPastDue(dueDate, today) : null
  const remaining = invoice.status === 'partially_paid' ? Number(invoice.remaining_amount ?? 0) : null
  const marker = openPaymentMarker(invoice, today)

  // A bank payment order, the one payment the system follows itself.
  const order = invoice.open_payment?.payment_order
  if (order && (marker === 'bank_payment' || marker === 'bank_payment_unsigned')) {
    const covered = { date: order.requested_execution_date, remaining, channel: 'bank_order' as const }
    if (order.status === 'executed') return state('paid_per_bank', covered)
    if (order.not_found_at_bank) return state('not_found_at_bank', covered)
    if (order.maybe_signed) return state('maybe_signed', covered)
    if (order.status === 'accepted' || proof?.bank_confirming) return state('scheduled', covered)
    // Everything else is unsigned: here, or in a signing at the bank.
    if (paymentOrderWaitsFor(order) === 'approval') return state('awaiting_approval', { ...covered, days_late: late })
    return state('awaiting_signature', {
      ...covered,
      days_late: late,
      second_signer: order.status === 'awaiting_second_signer',
    })
  }

  // A payment provider holds it to be paid there (takesNoNewPayment): it is
  // on its way, whatever the due date or a tick say, as a bank order is.
  if (marker === 'payment_provider') return state('at_payment_provider', { remaining, channel: 'payment_provider' })

  if (invoice.status === 'disputed') return state('disputed', { remaining })

  const owed = waitsToBePaid({ ...invoice, auto_debit: false }, { atTheBank: false, waitsForAttest: false })
  // What was to pay it, when no bank payment order does: the supplier's debit,
  // the person in the bank, a payment file.
  const channel: SupplierInvoicePaymentChannel | null = invoice.auto_debit
    ? 'auto_debit'
    : invoice.bank_entered_at
      ? 'by_hand'
      : marker === 'payment_file'
        ? 'payment_file'
        : null

  // A posted verifikat already books its payment, or an open bank row is
  // proposed as it: it looks paid, before or after the due date, so it never
  // reads as one to pay (and pay twice) nor as overdue. The verifikat first:
  // linking it is all that is left. Only for an invoice nothing else is to pay
  // (no payment file; a bank order and a payment provider answered above) and
  // whose attest hold was read and does not hold it: an unread one falls back
  // to the stored status below, with no guess beside it.
  const mayLookPaid = owed && (invoice.waits_for_attest === false || invoice.waits_for_attest === undefined)
  const coveredByFile = !!invoice.open_payment?.batch
  const booked = proof?.booked_payment
  if (booked && mayLookPaid && !coveredByFile) {
    return state('looks_booked', {
      date: booked.date,
      days_late: late,
      remaining,
      channel,
      verifikat: { journal_entry_id: booked.journal_entry_id, voucher_series: booked.voucher_series, voucher_number: booked.voucher_number },
    })
  }
  const proposed = proof?.looks_paid
  if (proposed && mayLookPaid && !coveredByFile) {
    return state('looks_paid', {
      date: proposed.date,
      days_late: late,
      remaining,
      channel,
      bank_row: { transaction_id: proposed.transaction_id, level: proposed.level },
    })
  }

  // A person's word, or the supplier's: good until the due date has passed.
  if (marker === 'bank_entered') return state('scheduled', { date: dueDate, remaining, channel: 'by_hand' })
  if (invoice.auto_debit && owed && late === null) {
    return state('scheduled', { date: dueDate, remaining, channel: 'auto_debit' })
  }

  if (invoice.waits_for_attest && owed) return state('to_attest', { days_late: late, remaining })
  // The policy could not be read: it may hold what follows.
  if (invoice.waits_for_attest === null && owed) return null

  if (late !== null) {
    if (remaining !== null) return state('partially_paid', { days_late: late, remaining, channel })
    return state('overdue', {
      date: dueDate,
      days_late: late,
      channel,
      no_payment_found: proofClaimHolds(proof, today),
    })
  }

  // A generated file has to be taken to the bank and signed there.
  if (marker === 'payment_file' && owed) {
    return state('awaiting_signature', { date: proof?.file_payment_day ?? null, remaining, channel: 'payment_file' })
  }
  if (remaining !== null && owed) return state('partially_paid', { remaining })
  return owed ? state('to_pay') : state('nothing_to_pay')
}

/**
 * How the state is toned: what waits for a person is ochre, what is overdue
 * red, what is settled muted with a green check, what is closed muted. The
 * tone sits in the text and the mark, never on the row.
 */
export type SupplierInvoicePaymentTone = 'plain' | 'waits' | 'overdue' | 'settled' | 'closed'

const TONES: Record<SupplierInvoicePaymentStateCode, SupplierInvoicePaymentTone> = {
  to_attest: 'waits',
  overdue: 'overdue',
  looks_paid: 'waits',
  looks_booked: 'waits',
  to_pay: 'plain',
  awaiting_approval: 'waits',
  awaiting_signature: 'waits',
  not_found_at_bank: 'waits',
  maybe_signed: 'waits',
  partially_paid: 'plain',
  scheduled: 'plain',
  at_payment_provider: 'plain',
  paid_per_bank: 'plain',
  disputed: 'waits',
  nothing_to_pay: 'closed',
  paid_privately: 'settled',
  paid: 'settled',
  credited: 'closed',
  reversed: 'closed',
}

export function supplierInvoicePaymentTone(code: SupplierInvoicePaymentStateCode): SupplierInvoicePaymentTone {
  return TONES[code]
}

/** The state's place when a list is ordered by it (SUPPLIER_INVOICE_PAYMENT_STATES). */
export function supplierInvoicePaymentStateRank(code: SupplierInvoicePaymentStateCode): number {
  return SUPPLIER_INVOICE_PAYMENT_STATES.indexOf(code)
}

/**
 * Whether an open bank row proposed as its payment, or a posted verifikat
 * that books it, would make the invoice look paid: the states they take the
 * place of (money owed, nothing the system follows itself or a payment file
 * paying it, the attest not waiting).
 */
export function supplierInvoiceMayLookPaid(state: SupplierInvoicePaymentState): boolean {
  // A payment file may still reach the bank: nothing guesses beside it.
  if (state.channel === 'payment_file') return false
  switch (state.code) {
    case 'to_pay':
    case 'partially_paid':
    case 'overdue':
      return true
    case 'scheduled':
      return state.channel === 'by_hand' || state.channel === 'auto_debit'
    default:
      return false
  }
}

/**
 * Whether the proof (payment-facts.ts) can add anything to the invoice's
 * state: it is paid, it may look paid (a proposed bank row), past due (the
 * accounts searched), in a file or being confirmed.
 */
export function supplierInvoicePaymentStateNeedsProof(
  invoice: SupplierInvoicePaymentStateFacts,
  today: string = todayIsoStockholm(),
): boolean {
  const state = supplierInvoicePaymentState(invoice, { today })
  if (!state) return false
  if (state.code === 'paid' || supplierInvoiceMayLookPaid(state)) return true
  return state.code === 'awaiting_signature' && (state.channel === 'payment_file' || !paymentOrderWaitsFor(invoice.open_payment!.payment_order!))
}
