/**
 * The focus view's one question: for the item in focus, the question to ask,
 * the one line of evidence under it, and at most three answers.
 *
 * Every answer is an action the Underlag workspace already offers, on the
 * endpoint it already calls; this decides only which of them fit the item:
 *   - register_invoice: NewSupplierInvoiceDialog (POST /items/:id/convert),
 *     also the answer "nobody yet" to who paid a document not read as an
 *     invoice;
 *   - match_purchase: TransactionMatchPicker (POST /items/:id/match-transaction);
 *   - accept_bank_match: the same match-transaction, with the bank row the
 *     Inkorg found when the document arrived (bank_match) instead of a pick;
 *   - register_and_settle: NewSupplierInvoiceDialog with that bank row fixed,
 *     which registers the invoice and books its payment against the row in
 *     one request (POST /api/inkorg/items/:id/register-and-settle);
 *   - pay_in_bank: NewSupplierInvoiceDialog, then what to type in the bank
 *     (giro, OCR or message, amount, due date) read off the registered invoice;
 *   - expense: RegisterExpenseDialog (the utlägg);
 *   - paid_from_account: EditKonteringDialog with the purchase booked
 *     against a company card or another account no bank feed brings rows in
 *     for (./payment-accounts.ts), through book-direct; offered only when the
 *     company has such an account, first when the receipt's card is one of
 *     its registered cards;
 *   - book: EditKonteringDialog with the proposal (POST /items/:id/suggest-booking);
 *   - unmatch: POST /items/:id/unmatch-transaction;
 *   - not_underlag: DELETE /items/:id (the document stays in the archive);
 *   - retry_reading: POST /items/:id/retry-extraction, for a reading that
 *     failed and, where the company can read documents, for one never read;
 *     never for an item with no document: there is nothing to read, and it
 *     asks for the file instead (no_file);
 *   - credit: InboxCreditNotePanel (POST /api/supplier-invoices/:id/credit);
 *   - open_entry, open_supplier_invoice, open_matched_entry: links;
 *   - the company's own sales invoice (isOwnIssuedInvoice) is no purchase:
 *     match_purchase picks the payment it is the underlag of, not_underlag
 *     drops it, book_sale books it as the sale under faktureringsmetoden
 *     (EditKonteringDialog with ./own-sale.ts ownSaleBooking: 1510 against
 *     revenue and output moms on the invoice date, through book-direct), and
 *     register_self_billed opens the self-billing form
 *     (/invoices/new?type=self_billed) filled in from the reading, for a
 *     självfaktura the customer issued in the company's name (PH 325);
 *     nothing else is offered;
 *   - mark_own_invoice: the company's own invoice read as a supplier invoice
 *     (the reader cannot always tell who issued it: a självfaktura's customer,
 *     or the payee another invoicing system prints, taken for the seller).
 *     The person says the seller is the company itself (PATCH
 *     /items/:id/fields, sellerIsOwnCompany), and it is the company's own
 *     invoice above from then on. A quiet link under an unpaid supplier
 *     invoice;
 *   - attach_to_booking: the half of a purchase whose other half is booked
 *     already (./pairs.ts pairWithBookedHalves) is added to that booking's
 *     verifikat as one more underlag (POST /api/inkorg/items/:id/companion),
 *     never booked or paid again; open_booked_entry links to that verifikat
 *     when its period is locked and nothing can be added;
 *   - the same file is the underlag of a posted verifikat already (./same-file.ts,
 *     read with the item's detail): uploaded once to the Inkorg and once onto
 *     the verifikat, the purchase is booked. Taking the copy out of the Inkorg
 *     is the first answer and open_booked_entry the second; nothing is removed
 *     by itself, and the verifikat editor stays reachable under them.
 *   - a posted verifikat looks like it books this purchase already, by hand or
 *     by a connected card service (./purchase-on-entry.ts, read with the item's
 *     detail). attach_to_entry puts the document on that verifikat
 *     (POST /api/documents/:id/link), open_booked_entry shows it first, and
 *     other_purchase says it is another purchase: the item then asks its usual
 *     question, and nothing is stored. Adding it leads only when the amount
 *     agrees; otherwise, and when the verifikat holds an underlag already (the
 *     document here may be a copy), looking at the verifikat comes first.
 *     Taking the document out never leads: the likeness can be wrong;
 *   - attach_to_payment: an invoice or a receipt whose bank row is booked already,
 *     without underlag (./booked-payment.ts): matched to that row
 *     (POST /items/:id/match-transaction with the fit check), which completes
 *     it on the row's verifikat for good (no Ångra: underlag on a booked
 *     verifikat stays); never registered or booked again;
 *   - pick_payment: a purchase paid with one of the company's own cards
 *     (./card-payment.ts) whose bank row more than one row could be: each
 *     candidate is one press, through the same door as accept_bank_match (an
 *     open row: POST /items/:id/match-transaction) or attach_to_payment (a
 *     booked row: the same with the fit check). The company paid it, so it is
 *     never asked who paid: match_purchase is "none of them" (the row picker),
 *     someone paying privately stays the third answer for a misread card;
 *   - a copy of a supplier invoice already registered or booked (./same-invoice.ts
 *     handled_item_id: the same supplier and invoice number, also when that
 *     invoice is booked through its receipt): never asked to be paid or
 *     registered again. Taking the copy out is the one answer; the editor stays
 *     reachable for a reading that took another invoice's number.
 *   - a letter from Skatteverket about the skattekonto (./skatteverket-letter.ts:
 *     the besked om slutlig skatt, or a myndighetsbrev naming the skattekonto's
 *     bankgiro) is no purchase and asks nobody who paid it: what it asks for is
 *     paid to the skattekonto and booked from there, with the letter as
 *     underlag. file_letter keeps it in the archive and takes it out of the
 *     Inkorg (the same DELETE as not_underlag), open_skattekonto links to
 *     Skattekonto, where the saldo is and the payment is made; the verifikat
 *     editor stays one link away for whoever books it by hand.
 *
 * What the company has switched off decides too (lib/modules/package-doors.ts:
 * an off or winding-down package refuses its start doors), so no answer is
 * offered that the server would refuse:
 *   - pay_in_bank_unregistered: without Leverantörsfakturor, what to type in
 *     the bank read off the document itself; nothing is registered, and the
 *     payment is booked with the document when it reaches the bank
 *     (kontantmetoden);
 *   - wait_for_payment: "not paid yet" without Leverantörsfakturor under
 *     kontantmetoden: nothing is written, the bank check offers the row once
 *     it arrives;
 *   - owner_paid: without Utlägg, an enskild firma's cost paid with the
 *     owner's own money, booked through book-direct against 2018 Egna
 *     insättningar (no utlägg to settle: the money is the owner's);
 *   - turn_on_supplier_invoices, turn_on_expenses: Anpassa, where the package
 *     is switched on, when the answer needs it (faktureringsmetoden books an
 *     unpaid invoice as a debt when it arrives; an aktiebolag's utlägg is a
 *     debt to the person who paid).
 * Without a `startable` context every package counts as on, which is every
 * company without a stored profile or a package switch.
 *
 * An invoice that came with its receipt as one purchase (./pairs.ts) is
 * paid: the receipt says so. It never asks how the invoice will be paid; it
 * asks who paid, as a receipt does, with the receipt's payment as the
 * evidence ("Betald med kort •• 3667"), and with a bank row found it is
 * settled against that row. "Inte betald än" is no answer for it.
 *
 * Pure: codes out, the component turns them into words.
 */
import type { ExtractedPaymentMethod } from '@/types'
import { isAddressedToAnotherCompany, isOwnIssuedInvoice, ownInvoiceIsSale, resolveInboxKind, type InboxDocumentKind } from '@/lib/documents/inbox-kind'
import type { BankMatch } from '@/lib/documents/inbox-bank-match'
import { cardEvidence } from '@/lib/documents/bank-match/card-token'
import { isPastDue, todayIsoStockholm } from '@/lib/dates/iso'
import { prepaidDeduction } from '@/lib/documents/reading/assemble'
import { normalizeDate } from '@/lib/documents/extract/fields'
import { roundOre } from '@/lib/money'
import { isUnderlagDivergent, itemStage, removalCanBePutBack } from '@/lib/documents/inbox-item-state'
import { doorOf, itemHeadline, type InkorgItem, type ReadingRetry, type UnderlagStatus } from './items'
import type { SameFileOnEntry } from './same-file'
import type { PurchaseOnEntry, PurchaseOnEntryBasis } from './purchase-on-entry'
import type { SamePurchaseBasis } from '@/lib/documents/same-purchase-reading'
import { linksToItsDocument, nothingToBook, readsAsNoBusinessDocument } from '@/lib/intake/nothing-to-book'
import { skatteverketLetter, type SkattekontoPayment } from './skatteverket-letter'
import { namedPaymentAccount, paymentAccountOfCard, type InkorgPaymentAccount } from './payment-accounts'
import type { CardPayment, CardPaymentCandidate } from './card-payment'

export type DecisionAction =
  | 'accept_bank_match'
  | 'register_and_settle'
  | 'pay_in_bank'
  | 'register_invoice'
  | 'match_purchase'
  | 'expense'
  | 'paid_from_account'
  | 'book'
  | 'unmatch'
  | 'not_underlag'
  | 'retry_reading'
  | 'credit'
  | 'open_entry'
  | 'open_supplier_invoice'
  | 'open_matched_entry'
  | 'pay_in_bank_unregistered'
  | 'wait_for_payment'
  | 'owner_paid'
  | 'turn_on_supplier_invoices'
  | 'turn_on_expenses'
  | 'attach_to_booking'
  | 'open_booked_entry'
  | 'register_self_billed'
  | 'mark_own_invoice'
  | 'book_sale'
  | 'file_letter'
  | 'open_skattekonto'
  | 'attach_to_payment'
  | 'pick_payment'
  | 'attach_to_entry'
  | 'other_purchase'

export type DecisionQuestion =
  | 'already_paid'
  | 'reading'
  | 'unreadable'
  | 'no_file'
  | 'not_read'
  | 'invoice_paid'
  | 'who_paid'
  | 'credit_note'
  | 'own_invoice'
  | 'book_purchase'
  | 'underlag_off_entry'
  | 'booked'
  | 'supplier_invoice_done'
  | 'already_booked_with'
  | 'same_file_booked'
  | 'purchase_on_entry'
  | 'same_invoice_handled'
  | 'same_purchase_booked'
  | 'same_purchase_open'
  | 'nothing_to_book'
  | 'payment_booked'
  | 'final_tax'
  | 'skatteverket_letter'
  | 'which_payment'
  | 'company_card'

export type DecisionEvidence =
  | { kind: 'reading' }
  | { kind: 'unreadable' }
  | { kind: 'no_file' }
  | {
      kind: 'not_read'
      /** The AI provider could not take the last reading: whether the sweep reads it again (./items.ts ReadingRetry). */
      retry?: ReadingRetry
    }
  | { kind: 'due'; date: string; overdue: boolean }
  | { kind: 'issued'; date: string }
  | {
      kind: 'paid_with'
      method: ExtractedPaymentMethod
      cardLast4: string | null
      /** The card number is one of the company's own cards (InkorgItem.payment_card_known); else it shows as read. */
      cardKnown: boolean
    }
  | { kind: 'amount'; amount: number; currency: string; date: string | null }
  | { kind: 'linked_purchase' }
  | {
      /** A copy of a purchase booked already, or of an older one still open (./same-purchase.ts), and what made them one. */
      kind: 'same_purchase'
      basis: SamePurchaseBasis
      booked: boolean
      /** The verifikat it is booked on, when known (A12). */
      voucher: string | null
    }
  | {
      /** Read, and nothing on it to book: no amount anywhere (none, or 0), no due date, no OCR and no account to pay to. */
      kind: 'nothing_to_book'
      zeroTotal: boolean
      /** The mail only links to its receipt or invoice ("download your receipt here"): the document is behind the link. */
      behindLink: boolean
      /** It reads as no business document at all, whatever sums its text names (lib/intake/nothing-to-book.ts readsAsNoBusinessDocument). */
      noDocument: boolean
    }
  | { kind: 'underlag_status'; status: Exclude<UnderlagStatus, 'anchored'> }
  | { kind: 'credit_note' }
  /** bookSale: faktureringsmetoden, where the evidence says the sale can be booked against kundfordringar. */
  | { kind: 'own_invoice'; bookSale: boolean }
  | { kind: 'booked' }
  | {
      /** The other half of the purchase is booked: on this verifikat, its period open or locked. */
      kind: 'booked_with'
      bookedKind: 'invoice' | 'receipt'
      voucher: string | null
      locked: boolean
    }
  | {
      /** A letter about the skattekonto (./skatteverket-letter.ts): what to pay there, and how it is booked. */
      kind: 'tax_account'
      finalTax: boolean
      /** An enskild firma's slutlig skatt: the owner's own tax, booked in the firm only as an eget uttag. */
      ownTax: boolean
      payment: SkattekontoPayment | null
    }
  | {
      /** The same file (its exact bytes) is the underlag of this posted verifikat. */
      kind: 'same_file_on'
      voucher: string
      journalEntryId: string
    }
  | {
      /**
       * This posted verifikat looks like it books the purchase already (./purchase-on-entry.ts), what tied them, and
       * the verifikat's own text to judge by. place: the document can be added to it (add), its period is locked
       * (locked), a reversed or cancelled verifikat keeps the document (held), or it has an underlag already (copy).
       */
      kind: 'on_entry'
      voucher: string
      journalEntryId: string
      date: string
      basis: PurchaseOnEntryBasis
      text: string
      place: 'add' | 'locked' | 'held' | 'copy'
    }
  | {
      /** The bank row that paid it is booked already, on this verifikat, without underlag (./booked-payment.ts). */
      kind: 'payment_booked'
      transactionId: string
      journalEntryId: string
      voucher: string | null
      date: string
      amount: number
      currency: string
    }
  | {
      kind: 'bank_match'
      transactionId: string
      date: string
      amount: number
      currency: string
      counterparty: string | null
      /** What paired them: the OCR, the payee's giro, or the amount near the date. */
      basis: BankMatch['basis']
      level: BankMatch['evidence_level']
      /** The bank row names the card the document (or its receipt) was paid with, and that weighed in. */
      cardAgrees: boolean
      /**
       * The proposal is the one bank row a purchase paid with this company
       * card could be (./card-payment.ts), not match on arrival's: the card's
       * last four. Absent for match on arrival.
       */
      companyCard?: string
    }
  | {
      /** Paid with this company card (./card-payment.ts): the bank rows that could be its payment, one to pick. */
      kind: 'payment_candidates'
      cardLast4: string
      rows: CardPaymentCandidate[]
    }
  | {
      /**
       * Paid with this company card, and no bank row found for it. account:
       * the card is registered on an account no bank row comes in for, and the
       * purchase is booked against that account.
       */
      kind: 'company_card'
      cardLast4: string
      account: boolean
    }

export interface FocusDecision {
  question: DecisionQuestion
  evidence: DecisionEvidence | null
  /** At most three, the first one primary. */
  actions: DecisionAction[]
  /** Answers that fell off the three, still reachable as a quiet link under them. */
  quietActions: DecisionAction[]
  /** The verifikat editor stays reachable under the answers, as in the workspace (its escape hatch). */
  editorEscape: boolean
  /**
   * With paid_from_account: the account the answer names (./payment-accounts.ts
   * namedPaymentAccount), first among the answers when it is the receipt's card;
   * null when the person picks one from the list.
   */
  paymentAccount?: InkorgPaymentAccount | null
  /**
   * The document is addressed to another company (its buyer's number is not
   * the company's, markBuyerElsewhere): who, said before anything is booked
   * from it, with Ta bort ur Inkorgen first. Absent on everything else.
   */
  addressedElsewhere?: { name: string | null; orgNumber: string | null }
}

export const MAX_DECISION_ACTIONS = 3

/**
 * Whether taking the item out of the Inkorg from this question can be undone
 * from Senast borttagna, so the confirm and the toast promise it: as
 * removalCanBePutBack says, except for the same file booked on a verifikat.
 * That copy sits beside a booked twin, and putting it back refuses one
 * (lib/operations/inbox-restore.ts, hasQueuedOrBookedTwin), so its removal
 * promises nothing.
 */
export function removalPutsBack(item: InkorgItem, decision: Pick<FocusDecision, 'evidence'>): boolean {
  return decision.evidence?.kind !== 'same_file_on' && removalCanBePutBack(item)
}

/** What the company can start, as far as the Inkorg's answers go. */
export interface InkorgStartable {
  /** Leverantörsfakturor och betalningar is on: a supplier invoice can be registered. */
  supplierInvoices: boolean
  /** Kundfakturor is on: a received självfaktura can be registered (POST /api/invoices/self-billed). */
  customerInvoices: boolean
  /** Utlägg is on: an expense claim can be started. */
  expenses: boolean
  /** An enskild firma: a cost paid with the owner's own money is an egen insättning. */
  soleTrader: boolean
  /** Kontantmetoden: a purchase is booked when it is paid. */
  cashMethod: boolean
}

/** Every package on: the Inkorg as it was before packages could be switched off. */
export const ALL_STARTABLE: InkorgStartable = Object.freeze({
  supplierInvoices: true,
  customerInvoices: true,
  expenses: true,
  soleTrader: false,
  cashMethod: false,
})

/** Who else paid a receipt, when the company account did not: the utlägg, the owner, or Anpassa. */
function privatelyPaid(startable: InkorgStartable): DecisionAction {
  if (startable.expenses) return 'expense'
  return startable.soleTrader ? 'owner_paid' : 'turn_on_expenses'
}

/**
 * Who paid a purchase no bank row was found for: the company account (its
 * row is picked), another payment account of the company when it has one,
 * and someone privately. That account leads when the card read off the
 * document, or off the receipt it came with, is one of its registered cards:
 * the card the evidence line shows when it shows one, so the answer never
 * names another card than the line beside it. `rest` are the answers after
 * these, the first of them the third answer when no such account exists;
 * what falls off the three is a quiet link.
 */
function whoPaidAnswers(
  item: InkorgItem,
  companion: InkorgItem | null | undefined,
  evidence: DecisionEvidence | null,
  startable: InkorgStartable,
  paymentAccounts: readonly InkorgPaymentAccount[],
  rest: readonly DecisionAction[],
): Pick<FocusDecision, 'actions' | 'quietActions' | 'paymentAccount'> {
  const privately = privatelyPaid(startable)
  if (paymentAccounts.length === 0) {
    return { actions: ['match_purchase', privately, ...rest.slice(0, 1)], quietActions: rest.slice(1) }
  }
  const shown = evidence?.kind === 'paid_with' || evidence?.kind === 'company_card' ? evidence.cardLast4 : null
  const card = shown ?? item.extracted_data?.payment?.cardLast4 ?? companion?.extracted_data?.payment?.cardLast4 ?? null
  return {
    actions: paymentAccountOfCard(paymentAccounts, card)
      ? ['paid_from_account', 'match_purchase', privately]
      : ['match_purchase', 'paid_from_account', privately],
    quietActions: [...rest],
    paymentAccount: namedPaymentAccount(paymentAccounts, card),
  }
}

/** A bank row booked without underlag, as payment_booked shows it. */
interface BookedPaymentRowShown {
  transaction_id: string
  journal_entry_id: string
  voucher: string | null
  date: string
  amount: number
  currency: string
}

/**
 * Paid and booked already: the bank row that paid it is on a posted verifikat
 * without underlag. This is that booking's document, so the one answer puts it
 * there; registering or booking it again would book the purchase twice.
 * Another row stays one pick away.
 */
function paymentBookedDecision(paid: BookedPaymentRowShown): FocusDecision {
  return {
    question: 'payment_booked',
    evidence: {
      kind: 'payment_booked',
      transactionId: paid.transaction_id,
      journalEntryId: paid.journal_entry_id,
      voucher: paid.voucher,
      date: paid.date,
      amount: paid.amount,
      currency: paid.currency,
    },
    actions: ['attach_to_payment', 'match_purchase'],
    quietActions: ['not_underlag'],
    editorEscape: true,
  }
}

/**
 * A posted verifikat looks like it books the purchase already
 * (./purchase-on-entry.ts). A proposal, so "another purchase" is always one of
 * the answers, and taking the document out only a quiet one: when the likeness
 * is wrong, the purchase would be left unbooked.
 */
function purchaseOnEntryDecision(found: PurchaseOnEntry): FocusDecision {
  const place = found.has_underlag ? 'copy' : found.attach === 'ok' ? 'add' : found.attach
  const answers = (): Pick<FocusDecision, 'actions' | 'quietActions'> => {
    if (place !== 'add') {
      return { actions: ['open_booked_entry', 'other_purchase'], quietActions: found.attach === 'ok' ? ['attach_to_entry', 'not_underlag'] : ['not_underlag'] }
    }
    const actions: DecisionAction[] = found.amount_agrees
      ? ['attach_to_entry', 'open_booked_entry', 'other_purchase']
      : ['open_booked_entry', 'attach_to_entry', 'other_purchase']
    return { actions, quietActions: ['not_underlag'] }
  }
  return {
    question: 'purchase_on_entry',
    evidence: {
      kind: 'on_entry',
      voucher: found.voucher,
      journalEntryId: found.journal_entry_id,
      date: found.date,
      basis: found.basis,
      text: found.text,
      place,
    },
    ...answers(),
    editorEscape: true,
  }
}

/**
 * A purchase paid with one of the company's own cards (./card-payment.ts):
 * the company's account paid it, so the question is which bank row, never
 * who paid.
 *   - one row: proposed as a bank match would be (an open row is linked,
 *     accept_bank_match through match-transaction, never register_and_settle,
 *     which settles only match on arrival's stored proposal), or, booked
 *     without underlag, as payment_booked;
 *   - several: "Någon av dessa?" (pick_payment), the row picker as "none of
 *     them";
 *   - none: the company card paid it and no row is found: the row picker
 *     first, or the card's own account when it is one no bank row comes in
 *     for (whoPaidAnswers); `rest` are the answers after them.
 * Someone paying privately stays the third answer throughout: a card read as
 * the company's may still be misread.
 */
function companyCardDecision(
  item: InkorgItem,
  payment: CardPayment,
  startable: InkorgStartable,
  paymentAccounts: readonly InkorgPaymentAccount[],
  invoiceQuiet: DecisionAction[],
  rest: readonly DecisionAction[],
): FocusDecision {
  const privately = privatelyPaid(startable)
  if (payment.kind === 'one') {
    const row = payment.row
    if (row.journal_entry_id) return paymentBookedDecision({ ...row, journal_entry_id: row.journal_entry_id })
    return {
      question: 'already_paid',
      evidence: {
        kind: 'bank_match',
        transactionId: row.transaction_id,
        date: row.date,
        amount: row.amount,
        currency: row.currency,
        counterparty: row.counterparty,
        basis: 'rule_amount_date',
        // The row names the seller or the card: trolig, as match on arrival says it; the amount alone: möjlig.
        level: row.seller_agrees || row.card_agrees ? 'trolig' : 'mojlig',
        cardAgrees: row.card_agrees,
        companyCard: payment.card,
      },
      actions: ['accept_bank_match', 'match_purchase', privately],
      quietActions: invoiceQuiet,
      editorEscape: true,
    }
  }
  if (payment.kind === 'several') {
    return {
      question: 'which_payment',
      evidence: { kind: 'payment_candidates', cardLast4: payment.card, rows: payment.rows },
      actions: ['pick_payment', 'match_purchase', privately],
      quietActions: ['not_underlag'],
      editorEscape: true,
    }
  }
  const evidence: DecisionEvidence = {
    kind: 'company_card',
    cardLast4: payment.card,
    account: paymentAccountOfCard(paymentAccounts, payment.card) !== null,
  }
  return {
    question: 'company_card',
    evidence,
    ...whoPaidAnswers(item, null, evidence, startable, paymentAccounts, rest),
    editorEscape: true,
  }
}

/** What the evidence line says for a document waiting for its first decision. */
function firstDecisionEvidence(item: InkorgItem, kind: InboxDocumentKind | null, today: string): DecisionEvidence | null {
  const data = item.extracted_data
  const headline = itemHeadline(item)
  if (kind === 'supplier_invoice') {
    const due = invoiceDue(item, today)
    if (due) return { kind: 'due', date: due.dueDate, overdue: due.overdue }
    if (data?.invoice?.invoiceDate) return { kind: 'issued', date: data.invoice.invoiceDate }
  }
  const method = data?.payment?.method
  if (method) return { kind: 'paid_with', method, cardLast4: data?.payment?.cardLast4 ?? null, cardKnown: item.payment_card_known === true }
  if (headline.amount != null) {
    return { kind: 'amount', amount: headline.amount, currency: headline.currency, date: headline.documentDate }
  }
  return null
}

/** The evidence a paid invoice's receipt gives: how it was paid, else the invoice's own amount. */
function receiptEvidence(item: InkorgItem, companion: InkorgItem | null): DecisionEvidence | null {
  const payment = companion?.extracted_data?.payment
  if (payment?.method) {
    return { kind: 'paid_with', method: payment.method, cardLast4: payment.cardLast4 ?? null, cardKnown: companion?.payment_card_known === true }
  }
  const headline = itemHeadline(item)
  return headline.amount != null ? { kind: 'amount', amount: headline.amount, currency: headline.currency, date: headline.documentDate } : null
}

/**
 * Whether the card that paid the purchase weighed in on the proposal: on the
 * amount-and-date basis a stark level only comes from the card
 * (lib/documents/bank-match/decide.ts), and a trolig one may rest on it in
 * place of the name. The card is the document's own, else its receipt's.
 */
function cardWeighedIn(item: InkorgItem, companion: InkorgItem | null | undefined, match: BankMatch): boolean {
  if (match.basis !== 'rule_amount_date') return false
  if (match.evidence_level === 'stark') return true
  const card = item.extracted_data?.payment?.cardLast4 ?? companion?.extracted_data?.payment?.cardLast4 ?? null
  return cardEvidence(card, [match.counterparty]) === 'agrees'
}

/**
 * Nothing was read off the document: no seller, no number, no date, no
 * amount. The same test the Underlag workspace offers "Tolka med AI igen" by
 * (hasAnyExtractedField); the currency alone is the empty reading's default,
 * never a sign of one.
 */
export function nothingRead(data: InkorgItem['extracted_data']): boolean {
  if (!data) return true
  const s = data.supplier
  const inv = data.invoice
  const t = data.totals
  return !(
    s?.name || s?.orgNumber || s?.vatNumber || s?.bankgiro || s?.plusgiro ||
    inv?.invoiceNumber || inv?.invoiceDate || inv?.dueDate || inv?.paymentReference ||
    t?.subtotal != null || t?.vatAmount != null || t?.total != null ||
    (data.lineItems?.length ?? 0) > 0 || (data.vatBreakdown?.length ?? 0) > 0 ||
    (data.prominentAmounts ?? []).some((a) => Number.isFinite(a.amount) && a.amount !== 0)
  )
}

/**
 * Read, and nothing on it to book (lib/intake/nothing-to-book.ts): no
 * amount anywhere, or only a total of 0, no due date, no OCR or payment
 * reference and no giro or account; or a mail the connected mailbox filed
 * reads as no business document at all (a conversation, a notification, a
 * ticket), whatever sums it names (mailReadsAsNoDocument). Never a supplier invoice or a credit
 * note (a bill whose amount the reading missed is registered by hand), the
 * company's own invoice, a half of a pair or a document nothing was read off
 * (that one is read again first: not_read).
 */
export function readNothingToBook(item: Pick<InkorgItem, 'extracted_data' | 'kind_hint' | 'pairing' | 'source' | 'channel_context'>): boolean {
  const data = item.extracted_data
  if (!data || nothingRead(data) || item.pairing) return false
  if (isOwnIssuedInvoice(data)) return false
  // An invoice is a bill whatever was read off it: one whose amount the reading missed is registered by hand.
  const kind = resolveInboxKind({ kind_hint: item.kind_hint ?? null, extracted_data: data })
  if (kind === 'credit_note' || kind === 'supplier_invoice') return false
  return mailReadsAsNoDocument(item) || nothingToBook(data)
}

/**
 * A mail the connected mailbox filed (picked by the reader, not by a person)
 * that reads as no business document: asked nothing about a payment, whatever
 * sums its text names. What a person uploaded or forwarded keeps its
 * question: an agency's invoice read as "other" is still registered (crm#1799).
 */
function mailReadsAsNoDocument(item: Pick<InkorgItem, 'extracted_data' | 'kind_hint' | 'source' | 'channel_context'>): boolean {
  if (!item.extracted_data || item.kind_hint) return false
  return doorOf(item) === 'mailbox' && readsAsNoBusinessDocument(item.extracted_data)
}

/** An invoice its receipt from the same arrival says is paid (./pairs.ts). */
export function paidByReceipt(item: Pick<InkorgItem, 'pairing' | 'kind_hint' | 'extracted_data'>): boolean {
  return item.pairing?.role === 'invoice' && resolveInboxKind({ kind_hint: item.kind_hint ?? null, extracted_data: item.extracted_data }) === 'supplier_invoice'
}

/** What the company is asked about a document before anything is booked or registered from it. */
const PURCHASE_QUESTIONS: ReadonlySet<DecisionQuestion> = new Set<DecisionQuestion>([
  'already_paid',
  'invoice_paid',
  'who_paid',
  'credit_note',
  'book_purchase',
  'payment_booked',
  'purchase_on_entry',
  'which_payment',
  'company_card',
  'underlag_off_entry',
  'already_booked_with',
])

/**
 * The buyer a document is addressed to when the reading showed it another
 * company (isAddressedToAnotherCompany); null otherwise, and for the company's
 * own sales document, whose buyer is its customer.
 */
export function addressedElsewhere(item: Pick<InkorgItem, 'extracted_data'>): { name: string | null; orgNumber: string | null } | null {
  const data = item.extracted_data
  if (!data || !isAddressedToAnotherCompany(data)) return null
  return { name: data.buyer?.name?.trim() || null, orgNumber: data.buyer?.orgNumber?.trim() || null }
}

/**
 * The opened item's one question and its answers (focusDecisionOf). A
 * purchase addressed to another company (a personal mailbox's private
 * purchase, another of the owner's companies) keeps its question and its
 * answers, so a reading that got the buyer wrong is booked as before, but
 * says who it is addressed to and leads with Ta bort ur Inkorgen.
 */
export function focusDecision(item: InkorgItem, context: Parameters<typeof focusDecisionOf>[1] = {}): FocusDecision {
  const decision = focusDecisionOf(item, context)
  const elsewhere = PURCHASE_QUESTIONS.has(decision.question) ? addressedElsewhere(item) : null
  if (!elsewhere) return decision
  const answers: DecisionAction[] = ['not_underlag', ...decision.actions.filter((action) => action !== 'not_underlag')]
  return {
    ...decision,
    addressedElsewhere: elsewhere,
    actions: answers.slice(0, 3),
    quietActions: [...answers.slice(3), ...decision.quietActions.filter((action) => action !== 'not_underlag' && !answers.includes(action))],
  }
}

function focusDecisionOf(
  item: InkorgItem,
  context: {
    bankMatch?: BankMatch | null
    startable?: InkorgStartable
    /** The receipt the invoice came with as one purchase (its pairing), when the list has it. */
    companion?: InkorgItem | null
    /** The company can have documents read (the ai capability): a document nobody read can be read now. */
    canRead?: boolean
    /** The Stockholm calendar day (yyyy-MM-dd) a due date is judged against; today when left out. */
    today?: string
    /** The posted verifikat the same file sits on already (./same-file.ts), from the item's detail read. */
    sameFileOnEntry?: SameFileOnEntry | null
    /** The posted verifikat the purchase looks booked on already (./purchase-on-entry.ts), from the item's detail read. */
    purchaseOnEntry?: PurchaseOnEntry | null
    /** The company's cards and other accounts no bank feed brings rows in for (./payment-accounts.ts). */
    paymentAccounts?: readonly InkorgPaymentAccount[]
  } = {},
): FocusDecision {
  const stage = itemStage(item)
  const today = context.today ?? todayIsoStockholm()
  const startable = context.startable ?? ALL_STARTABLE
  const paymentAccounts = context.paymentAccounts ?? []

  if (stage === 'booked') {
    if (item.created_supplier_invoice_id) {
      return { question: 'supplier_invoice_done', evidence: null, actions: ['open_supplier_invoice'], quietActions: [], editorEscape: false }
    }
    return { question: 'booked', evidence: { kind: 'booked' }, actions: ['open_entry'], quietActions: [], editorEscape: false }
  }

  if (stage === 'processing') {
    return { question: 'reading', evidence: { kind: 'reading' }, actions: [], quietActions: [], editorEscape: false }
  }

  // The other half of this purchase is booked already: it is the same
  // purchase, so it is never paid or booked again. Its one answer adds it to
  // that booking; in a locked period nothing can be added, and the page says so.
  if (item.pairing?.role === 'booked_companion') {
    const pairing = item.pairing
    const locked = pairing.locked === true
    return {
      question: 'already_booked_with',
      evidence: { kind: 'booked_with', bookedKind: pairing.booked_kind, voucher: pairing.voucher ?? null, locked },
      actions: locked ? (pairing.journal_entry_id ? ['open_booked_entry'] : []) : ['attach_to_booking'],
      quietActions: [],
      editorEscape: false,
    }
  }

  // No document: the mail intake kept a row for a mail that brought no file
  // it could take (none attached, or one refused or lost on the way). Nothing
  // failed to read, so nothing is read again: the person brings the file in
  // another way, or drops the row.
  if (stage === 'error' && !item.document_id) {
    return { question: 'no_file', evidence: { kind: 'no_file' }, actions: ['not_underlag'], quietActions: [], editorEscape: false }
  }

  // The same file is booked already: uploaded once here and once straight onto
  // the verifikat. Whatever it reads as, the purchase is on that verifikat, so
  // the copy here goes (the archive keeps it) or the person looks at the
  // verifikat; the editor stays one link away. A row matched to a bank
  // transaction answers as linked: unmatching it comes first.
  if (context.sameFileOnEntry && item.document_id && stage !== 'linked') {
    const { voucher, journal_entry_id: journalEntryId } = context.sameFileOnEntry
    return {
      question: 'same_file_booked',
      evidence: { kind: 'same_file_on', voucher, journalEntryId },
      actions: ['not_underlag', 'open_booked_entry'],
      quietActions: [],
      editorEscape: true,
    }
  }

  if (stage === 'error') {
    return {
      question: 'unreadable',
      evidence: { kind: 'unreadable' },
      actions: ['retry_reading', 'not_underlag'],
      quietActions: [],
      editorEscape: false,
    }
  }

  if (stage === 'linked') {
    if (isUnderlagDivergent(item)) {
      const status = (item.underlag_status ?? 'unknown') as Exclude<UnderlagStatus, 'anchored'>
      return {
        question: 'underlag_off_entry',
        evidence: { kind: 'underlag_status', status },
        actions: ['open_matched_entry', 'unmatch'],
        quietActions: [],
        editorEscape: false,
      }
    }
    return { question: 'book_purchase', evidence: { kind: 'linked_purchase' }, actions: ['book', 'unmatch'], quietActions: [], editorEscape: false }
  }

  // Never read, and the company can have it read: a document filed before its reading (a receipt dropped in Dokument,
  // a mailbox, a company that had no reading then) asked who paid with nothing to go on, and only a failed reading
  // offered "Läs igen" (PH 101). Reading it is the first answer; who paid stays one click away. A reading the AI
  // provider could not take says so, and whether the sweep reads it again, so an outage never reads as "not read".
  if (context.canRead && item.document_id && nothingRead(item.extracted_data)) {
    return {
      question: 'not_read',
      evidence: item.reading_retry ? { kind: 'not_read', retry: item.reading_retry } : { kind: 'not_read' },
      actions: ['retry_reading', 'match_purchase', privatelyPaid(startable)],
      quietActions: ['not_underlag'],
      editorEscape: true,
    }
  }

  // The company's own sales invoice, sent in from another invoicing system
  // (crm#1830): no purchase, so nobody is asked who paid it and nothing
  // offers to register it as a supplier invoice or an utlägg. It is the
  // underlag of the payment it brought in (the bank row is picked), or it
  // has no place here. A reading that got the seller wrong is put right in
  // the fields (a seller named on it makes it a purchase again), which is
  // why the editor stays one link away.
  //
  // A självfaktura the customer issued in the company's name reads the same
  // way, the company being the seller on it (PH 325): it is registered as
  // the sale it is, through the self-billing form filled in from the
  // reading, with the document put on the registration's verifikat. Only
  // under faktureringsmetoden, where registering it posts that verifikat;
  // under kontantmetoden the sale is booked with its payment, and the
  // document goes with the payment as before.
  //
  // Under faktureringsmetoden the sale is booked when it is invoiced, not
  // when it is paid (BFL 5 kap. 2 §): book_sale books the invoice sent from
  // another system against kundfordringar with the document as underlag,
  // with no Kundfakturor needed, as the person would by hand. With the
  // självfaktura answer there too, removing it is the quiet link, so the
  // answers stay three.
  if (isOwnIssuedInvoice(item.extracted_data)) {
    const selfBilled = startable.customerInvoices && !startable.cashMethod
    // A credit note of the company's own is no sale to book, nor is one not
    // known to be none (ownInvoiceIsSale). The sale is booked on its invoice
    // date, which the verifikat form does not ask for: without one read,
    // typing it in the reading brings the answer.
    const bookSale =
      !startable.cashMethod &&
      ownInvoiceIsSale(item.extracted_data) &&
      normalizeDate(item.extracted_data?.invoice?.invoiceDate) != null
    if (!bookSale) {
      return {
        question: 'own_invoice',
        evidence: { kind: 'own_invoice', bookSale: false },
        actions: selfBilled ? ['match_purchase', 'register_self_billed', 'not_underlag'] : ['match_purchase', 'not_underlag'],
        quietActions: [],
        editorEscape: true,
      }
    }
    return {
      question: 'own_invoice',
      evidence: { kind: 'own_invoice', bookSale: true },
      actions: ['match_purchase', 'book_sale', selfBilled ? 'register_self_billed' : 'not_underlag'],
      quietActions: selfBilled ? ['not_underlag'] : [],
      editorEscape: true,
    }
  }

  // A letter from Skatteverket about the skattekonto: no purchase, so nobody is
  // asked who paid it, and a bank row that looks like its payment is a
  // payment to the skattekonto (booked against 1630 by itself), never this
  // letter's. It is kept in the archive, to be the underlag when its amount
  // is booked from the skattekonto. An enskild firma's slutlig skatt is the
  // owner's own: no skattekonto to open for it here.
  const letter = skatteverketLetter(item, today)
  if (letter) {
    const ownTax = letter.finalTax && startable.soleTrader
    return {
      question: letter.finalTax ? 'final_tax' : 'skatteverket_letter',
      evidence: { kind: 'tax_account', finalTax: letter.finalTax, ownTax, payment: letter.payment },
      actions: ownTax ? ['file_letter'] : ['file_letter', 'open_skattekonto'],
      quietActions: [],
      editorEscape: true,
    }
  }

  // A copy (or another page) of a supplier invoice that is registered or
  // booked already: the invoice is in the books, so this one is never paid,
  // registered or matched to a payment again. A bank row that looks like its
  // payment is that invoice's payment, not this copy's.
  if (item.same_invoice?.handled_item_id) {
    return { question: 'same_invoice_handled', evidence: null, actions: ['not_underlag'], quietActions: [], editorEscape: true }
  }

  // The same receipt or invoice came in twice (./same-purchase.ts): a copy of
  // one booked already is never paid, booked or matched to a payment again,
  // and a copy of an older one still open waits for nothing, the older one is
  // the purchase. Taking the copy out is the one answer; the editor stays
  // reachable for the rare second purchase at the same price on the same day.
  if (item.same_purchase) {
    const { basis, booked, voucher } = item.same_purchase
    return {
      question: booked ? 'same_purchase_booked' : 'same_purchase_open',
      evidence: { kind: 'same_purchase', basis, booked, voucher: voucher ?? null },
      actions: ['not_underlag'],
      quietActions: [],
      editorEscape: true,
    }
  }

  // Read, and nothing on it a booking or a payment could use: no amount (or a
  // total of 0), no due date, no OCR and no account to pay to. Nobody paid for
  // it, so nobody is asked who did: a mail that only talks about a receipt, an
  // order confirmed at no cost, a page with the amount on another. Taking it
  // out comes first, a new reading second; the editor stays for a person who
  // knows what it is the underlag of.
  if (readNothingToBook(item)) {
    const total = item.extracted_data?.totals?.total
    return {
      question: 'nothing_to_book',
      evidence: {
        kind: 'nothing_to_book',
        zeroTotal: typeof total === 'number' && total === 0,
        behindLink: linksToItsDocument(item.email_body_text),
        noDocument: mailReadsAsNoDocument(item),
      },
      actions: context.canRead && item.document_id ? ['not_underlag', 'retry_reading'] : ['not_underlag'],
      quietActions: [],
      editorEscape: true,
    }
  }

  // Paid and booked already: the bank row that paid it is on a posted verifikat
  // without underlag (./booked-payment.ts). This is that booking's document, so
  // the one answer puts it there; registering or booking it again would book
  // the purchase twice. Another row stays one pick away, and a bank row the
  // check proposes (an open one) comes first.
  if (!context.bankMatch && item.booked_payment && !item.pairing) {
    return paymentBookedDecision(item.booked_payment)
  }

  // A verifikat with no tie to the Inkorg looks like it books the purchase
  // already (./purchase-on-entry.ts). With the document's own number and
  // amount on it, it comes before a bank row that looks like the payment:
  // registering or booking against that row would book the purchase twice.
  // With less, an open bank row says more: that purchase is not booked yet.
  const onEntry = context.purchaseOnEntry
  const paymentFound = !!context.bankMatch || (!!item.card_payment && item.card_payment.kind !== 'none')
  if (onEntry && (!paymentFound || (onEntry.basis === 'number' && onEntry.amount_agrees))) {
    return purchaseOnEntryDecision(onEntry)
  }

  // Waiting for the first decision.
  const kind = itemHeadline(item).kind
  const match = context.bankMatch
  const paid = paidByReceipt(item)
  // An unpaid supplier invoice may be the company's own, read with its
  // customer or a payee as the seller: saying so makes it the company's own
  // invoice, booked as the sale (faktureringsmetoden) or matched to its
  // inbetalning (kontantmetoden).
  const invoiceQuiet: DecisionAction[] =
    kind === 'supplier_invoice' && !paid ? ['not_underlag', 'mark_own_invoice'] : ['not_underlag']
  if (match && kind !== 'credit_note') {
    // The bank was checked when it arrived: it looks paid already, by this row.
    // Yes: an invoice is registered and settled against it (the supplier
    // ledger sees both), a receipt is linked to it. Another row: the picker.
    // No: an invoice is registered unpaid; a receipt was an utlägg after all.
    // Dropping it falls off the three and stays a quiet link.
    // Without Leverantörsfakturor a paid invoice is linked to its row and
    // booked with it, like a receipt; "No" then means it waits for its
    // payment (kontantmetoden) or needs the package (faktureringsmetoden).
    // An invoice its receipt says is paid has no "not paid": the third
    // answer is the receipt's, someone paid it privately.
    const actions: DecisionAction[] =
      kind === 'supplier_invoice'
        ? startable.supplierInvoices
          ? ['register_and_settle', 'match_purchase', paid ? privatelyPaid(startable) : 'register_invoice']
          : [
              'accept_bank_match',
              'match_purchase',
              paid ? privatelyPaid(startable) : startable.cashMethod ? 'wait_for_payment' : 'turn_on_supplier_invoices',
            ]
        : ['accept_bank_match', 'match_purchase', privatelyPaid(startable)]
    return {
      question: 'already_paid',
      evidence: {
        kind: 'bank_match',
        transactionId: match.transaction_id,
        date: match.date,
        amount: match.amount,
        currency: match.currency,
        counterparty: match.counterparty,
        basis: match.basis,
        level: match.evidence_level,
        cardAgrees: cardWeighedIn(item, context.companion, match),
      },
      actions,
      quietActions: invoiceQuiet,
      editorEscape: true,
    }
  }
  // Paid with one of the company's own cards, as the receipt (or the receipt
  // an invoice came with) says (./card-payment.ts): the company paid it, so
  // the question is which bank row, never who paid. Without a company card
  // (none read, or a card the company does not know) who paid stays the question.
  if (item.card_payment && (paid || kind === 'receipt')) {
    const registrable = startable.supplierInvoices && !item.pairing
    const rest: DecisionAction[] = paid ? ['not_underlag'] : registrable ? ['not_underlag', 'register_invoice'] : ['not_underlag']
    return companyCardDecision(item, item.card_payment, startable, paymentAccounts, invoiceQuiet, rest)
  }
  if (paid) {
    // Paid, by the receipt it came with, and no bank row found for it: who
    // paid decides the booking, as for the receipt itself. The company's
    // account means picking the bank row; never "pay it" or "not paid yet".
    const evidence = receiptEvidence(item, context.companion ?? null)
    return {
      question: 'who_paid',
      evidence,
      ...whoPaidAnswers(item, context.companion, evidence, startable, paymentAccounts, ['not_underlag']),
      editorEscape: true,
    }
  }
  if (kind === 'credit_note') {
    // A credit note credits the invoice it references, never a payable of its own (#2980).
    return { question: 'credit_note', evidence: { kind: 'credit_note' }, actions: ['credit', 'not_underlag'], quietActions: [], editorEscape: true }
  }
  if (kind === 'supplier_invoice') {
    // Nothing in the bank looks like its payment: register it to pay later,
    // register it and pay it in the bank, or it was paid after all and the
    // person picks the bank row (never "paid" without one). Dropping it
    // falls off the three and stays a quiet link.
    if (!startable.supplierInvoices) {
      // Nothing is registered: under kontantmetoden it is paid from what the
      // document says and booked when the payment reaches the bank (an
      // enskild firma may have paid it privately); faktureringsmetoden books
      // it as a debt when it arrives, which is what Leverantörsfakturor does.
      const actions: DecisionAction[] = startable.cashMethod
        ? ['pay_in_bank_unregistered', 'match_purchase', ...(startable.soleTrader ? (['owner_paid'] as const) : [])]
        : ['turn_on_supplier_invoices', 'match_purchase']
      return {
        question: 'invoice_paid',
        evidence: firstDecisionEvidence(item, kind, today),
        actions,
        quietActions: invoiceQuiet,
        editorEscape: true,
      }
    }
    return {
      question: 'invoice_paid',
      evidence: firstDecisionEvidence(item, kind, today),
      actions: ['register_invoice', 'pay_in_bank', 'match_purchase'],
      quietActions: invoiceQuiet,
      editorEscape: true,
    }
  }
  // A receipt, a letter or an unread document: who paid decides the booking.
  // Nobody yet is an answer too: an invoice the reading took for a letter or
  // another document (an agency's invoice reads as a myndighetsbrev) had no
  // road to the supplier ledger here (crm#1799). Anything not read as a
  // receipt gets it as the third answer, and dropping the item falls to the
  // quiet link as it does for an invoice; a receipt says it is paid, so
  // there it is only a quiet link, for the reading that got it wrong. When
  // the company has a card or another account no bank row comes in for,
  // that account takes the third answer and nobody yet is a quiet link here
  // too (whoPaidAnswers). The receipt half of a pair follows its invoice and
  // never becomes one.
  const canRegister = startable.supplierInvoices && !item.pairing
  if (canRegister && kind !== 'receipt') {
    const evidence = firstDecisionEvidence(item, kind, today)
    return {
      question: 'who_paid',
      evidence,
      ...whoPaidAnswers(item, context.companion, evidence, startable, paymentAccounts, ['register_invoice', 'not_underlag']),
      editorEscape: true,
    }
  }
  const evidence = firstDecisionEvidence(item, kind, today)
  return {
    question: 'who_paid',
    evidence,
    ...whoPaidAnswers(item, context.companion, evidence, startable, paymentAccounts, canRegister ? ['not_underlag', 'register_invoice'] : ['not_underlag']),
    editorEscape: true,
  }
}

/**
 * The item can be taken out of the Inkorg: its decision offers "Ta bort ur
 * Inkorgen", as an answer or as the quiet link. What the list lets a person
 * pick for removing several at once, so the list and the focus view never
 * disagree about what can go. No context is needed: nothing a decision reads
 * from it adds or takes away this answer.
 */
export function offersRemoval(item: InkorgItem): boolean {
  const decision = focusDecision(item)
  return (
    decision.actions.includes('not_underlag') || decision.actions.includes('file_letter') || decision.quietActions.includes('not_underlag')
  )
}

/**
 * The actions an existing endpoint can truly undo, and how: a match is
 * released by unmatch-transaction, a released match is made again by
 * match-transaction with the transaction it had (both sides restore the
 * transaction's document pin the same way), and an item taken out of the
 * Inkorg is put back as it was by restore (lib/operations/inbox-restore.ts),
 * when its removal kept a copy that can come back (removalCanBePutBack,
 * lib/documents/inbox-item-state.ts): Ångra is offered for those only.
 * Everything else posts a verifikat or a supplier invoice (undone only by a
 * correction, never by Ångra), so it gets no Ångra.
 */
export const UNDO_OF: Readonly<Partial<Record<DecisionAction, 'unmatch' | 'rematch' | 'restore'>>> = {
  match_purchase: 'unmatch',
  accept_bank_match: 'unmatch',
  unmatch: 'rematch',
  not_underlag: 'restore',
  file_letter: 'restore',
}

export function canUndo(action: DecisionAction): boolean {
  return UNDO_OF[action] !== undefined
}

/**
 * What a list row says about where an item stands, from what the list knows:
 *   - looks_paid: a bank row it looks paid by (match on arrival), from the
 *     first sight: the list read carries the stored proposal, checked against
 *     its bank row for the whole page at once;
 *   - maybe_paid: the same, for a proposal on the amount alone (mojlig):
 *     a possible payment, never "looks paid";
 *   - paid_by_receipt: an invoice the receipt it came with says is paid,
 *     no bank row found for it yet;
 *   - to_pay: an invoice with a due date that nothing says is paid, and
 *     whether that date has passed (overdue);
 *   - unreadable, reading, linked: its stage;
 *   - no_file: an error row with no document, nothing to read (focusDecision);
 *   - booked_with: the other half of the purchase is booked already, on
 *     this verifikat;
 *   - waiting: everything else waiting for a decision;
 *   - done: booked or registered.
 * `bankMatch` is what a later read said (the focus view reads the item again
 * when it opens): it wins, null included (the row was booked or claimed
 * since). Undefined leaves the list's own. `today` is the Stockholm calendar
 * day (yyyy-MM-dd) the due date is judged against.
 */
export type RowStatus =
  | { kind: 'looks_paid' }
  | { kind: 'maybe_paid' }
  | { kind: 'paid_by_receipt' }
  | { kind: 'to_pay'; dueDate: string; overdue: boolean }
  | { kind: 'unreadable' }
  | { kind: 'no_file' }
  | { kind: 'reading' }
  | { kind: 'linked' }
  | { kind: 'waiting' }
  | { kind: 'done' }
  | { kind: 'booked_with'; voucher: string | null }

export function rowStatus(
  item: InkorgItem,
  bankMatch: BankMatch | null | undefined = item.bank_match,
  today: string = todayIsoStockholm(),
): RowStatus {
  const stage = itemStage(item)
  if (stage === 'booked') return { kind: 'done' }
  if (stage === 'processing') return { kind: 'reading' }
  // The other half of the purchase is booked: "Redan bokförd" with its verifikat.
  if (item.pairing?.role === 'booked_companion') return { kind: 'booked_with', voucher: item.pairing.voucher ?? null }
  if (stage === 'error') return item.document_id ? { kind: 'unreadable' } : { kind: 'no_file' }
  if (stage === 'linked') return { kind: 'linked' }
  const headline = itemHeadline(item)
  const kind = headline.kind
  // The company's own invoice is never "paid" by a purchase's bank row (focusDecision).
  if (isOwnIssuedInvoice(item.extracted_data)) return { kind: 'waiting' }
  // Nor is a letter about the skattekonto, and it falls due on the skattekonto, not as a bill (focusDecision).
  if (skatteverketLetter(item, today)) return { kind: 'waiting' }
  if (bankMatch && kind !== 'credit_note') return { kind: bankMatch.evidence_level === 'mojlig' ? 'maybe_paid' : 'looks_paid' }
  if (paidByReceipt(item)) return { kind: 'paid_by_receipt' }
  const due = kind === 'supplier_invoice' ? invoiceDue(item, today) : null
  if (due) return { kind: 'to_pay', ...due }
  return { kind: 'waiting' }
}

/** Paid at the till, as the reading says: nothing is left to fall due. */
const PAID_AT_PURCHASE: ReadonlySet<ExtractedPaymentMethod> = new Set(['card', 'swish', 'cash'])

/**
 * A supplier invoice's due date as the list and the opened document both
 * show it, and whether it has passed: the one Inkorg reading of "Förfallen".
 * The date is read as the extraction's other readers read it (normalizeDate:
 * yyyy-MM-dd, a timestamp, d/m/yyyy, "15 sep 2026"); one it cannot read is
 * shown as written and never called overdue. Overdue by the date rule a
 * registered supplier invoice's nightly flip uses (isPastDue), and only while
 * something is owed: the amount due is the total less what was settled
 * before (prepaidDeduction, the reading's own amount due), an amount not
 * read yet counts as owed, as "Att betala" already does, and an invoice the
 * reading says was paid by card, Swish or cash owes nothing. The date rule
 * sits in lib/dates because the inbox may not import the supplier-invoices
 * block (module boundary).
 */
function invoiceDue(item: InkorgItem, today: string): { dueDate: string; overdue: boolean } | null {
  const data = item.extracted_data
  const written = data?.invoice?.dueDate
  if (!written) return null
  const dueDate = normalizeDate(written)
  if (!dueDate) return { dueDate: written, overdue: false }
  const method = data?.payment?.method
  if (method && PAID_AT_PURCHASE.has(method)) return { dueDate, overdue: false }
  const total = itemHeadline(item).amount
  if (total !== null && roundOre(total - prepaidDeduction(data?.totals)) <= 0) return { dueDate, overdue: false }
  return { dueDate, overdue: isPastDue(dueDate, today) }
}

/** A journal line as a booking proposal carries it. */
interface ProposedLine {
  account_number: string
  debit_amount: number
}

/**
 * The account a proposal books the purchase on: its largest debit line,
 * which for a purchase is the net cost (larger than its VAT; the bank or
 * the payable is the credit side). Null when the proposal has no debit.
 * Read off the proposal's own lines, so no chart is assumed here.
 */
export function bookedOnAccount(lines: readonly ProposedLine[] | null | undefined): string | null {
  let best: ProposedLine | null = null
  for (const line of lines ?? []) {
    if (!(line.debit_amount > 0)) continue
    if (!best || line.debit_amount > best.debit_amount) best = line
  }
  return best?.account_number ?? null
}
