/**
 * Worklist: the unified "Att göra" pending-work model.
 *
 * One source of truth for what the user still has to do, shared by the
 * dashboard "Att göra" section, the sidebar badges, and (eventually) the
 * MCP list tools. Every surface that shows a pending-work count MUST read
 * it from lib/worklist so the numbers can never diverge: divergent counts
 * are exactly the "vampire transactions" problem this module exists to fix.
 *
 * Each category documents its "done" condition: the status field or link
 * whose write makes an item drop out of the count, everywhere, at once.
 */

import type { PaymentOrderRow } from '@/lib/payments/orders/types'

export const WORKLIST_CATEGORIES = [
  /**
   * Unbooked bank transactions ("N st att bokföra").
   * Pending:  is_business IS NULL AND is_ignored = false.
   * Done:     any booking flow (categorize, match-invoice, bulk-book RPC,
   *           manual booking) sets is_business = true: including the
   *           multi-tx flows, whose RPCs set is_business on every linked tx:
   *           or the user ignores the transaction (is_ignored = true).
   * This is the canonical "unbooked" predicate. Do NOT count bare
   * journal_entry_id IS NULL: multi-allocation and bulk-booked transactions
   * keep journal_entry_id NULL (see lib/transactions/is-booked.ts).
   */
  'book_transaction',
  /**
   * Unbooked skattekonto rows ("N st skattekontohändelser att bokföra").
   * Pending:  skattekonto_transactions with status = 'booked' (Skatteverket's
   *           "tidigare": the event has happened on the tax account),
   *           journal_entry_id IS NULL, is_ignored = false, dated on or
   *           after the ingående balans on the skattekonto account (a row
   *           before it is carried by the IB, crm#2010). Rows with
   *           status = 'upcoming' are future charges with nothing to book
   *           yet and never reach the Transaktioner inbox, so they are not
   *           pending work either.
   * Done:     the skattekonto booking flows set journal_entry_id (here it IS
   *           the booked marker, unlike bank transactions), or the user
   *           ignores the row (is_ignored = true). One reading with the
   *           Transaktioner inbox's Skatteverket rows:
   *           lib/skatteverket/skattekonto-open-rows.ts.
   */
  'book_skattekonto',
  /**
   * Open documents in the inbox ("N st underlag att hantera").
   * Pending:  invoice_inbox_items with a document that are open
   *           (isOpenInboxItem, lib/documents/inbox-item-state.ts).
   * Done:     a link gets stamped (match, book-direct, supplier-invoice
   *           conversion), Arkiv takes it, or a verifikat comes to hold the
   *           document.
   */
  'inbox_document',
  /**
   * Suggested transaction↔invoice matches awaiting one-click confirm.
   * Pending:  unbooked transactions (see book_transaction) carrying a
   *           potential_invoice_id or potential_supplier_invoice_id hint, or
   *           settling several open invoices of one counterparty to the öre
   *           (recomputed at read time, no hint column; the row carries
   *           `allocations`).
   * Done:     the match is confirmed (booking clears is_business) or the
   *           hint column is cleared (for a set: an invoice of it is settled
   *           elsewhere, so the set no longer adds up). NOTE: a subset of
   *           book_transaction: excluded from `total` to avoid double-counting.
   */
  'suggested_match',
  /**
   * Supplier invoices awaiting approval ("attestera").
   * Pending:  supplier_invoices.status 'registered' or 'overdue' with
   *           approved_at null (ATTESTABLE_SUPPLIER_INVOICE_STATUSES: an
   *           unattested invoice past its due date still waits, crm#1631),
   *           not a credit note (a credit note is a reversal, never a
   *           payable), in a company that attests at all: faktureringsmetoden
   *           with the attest policy on (companyAttestsSupplierInvoices);
   *           kontantmetoden and a company without a policy have no attest step.
   * Done:     attested (approved_at set), or the status moves to
   *           paid/partially_paid/credited/….
   */
  'supplier_invoice_approval',
  /**
   * Posted verifikat without underlag (BFL 5 kap 7§ documentation gap).
   * Pending:  posted journal_entries of document-requiring source types with
   *           no current-version document_attachments row and no
   *           journal_entry_no_doc_required exemption.
   * Done:     a document is linked or an exemption is recorded.
   */
  'verifikat_missing_document',
  /**
   * Overdue customer invoices ("N kundfakturor har förfallit"), ONE item per
   * company: the count is the invoices, the total adds 1 (see
   * OverdueInvoicesDue and getWorklistCounts).
   * Pending:  a real invoice (not a credit note) still owed (sent, overdue,
   *           partially_paid) with remaining_amount > 0 and due_date before
   *           today in Stockholm: lib/invoices/overdue.ts, the same rows as
   *           the Förfallna view. Derived, never the stored status. An
   *           invoice the "Hos inkasso" view lists (an open collection case
   *           past delivery, or a case a person must look at) is left out:
   *           it has its own rows (collection_decision, collection_attention).
   * Done:     paid in full, credited or cancelled, handed to collections,
   *           or the due date moved.
   */
  'overdue_invoice',
  /**
   * Tax/VAT deadlines needing attention.
   * Pending:  deadlines.is_completed = false AND status IN
   *           ('action_needed', 'overdue'): same predicate as
   *           lib/deadlines/status-engine.ts getDeadlinesNeedingAttention().
   * Done:     submitted/confirmed (is_completed or status transition).
   */
  'deadline_action',
  /**
   * Agent-staged operations awaiting review ("Granskning").
   * Pending:  pending_operations.status = 'pending', staged by anyone but the
   *           system (a suggestion has its own row, below).
   * Done:     committed or rejected.
   */
  'pending_operations',
  /**
   * Suggestions: package switches the system proposed (lib/suggestions),
   * one Förslag card each with Ja, Inte nu and Visa aldrig, at most three
   * at a time, ranked (lib/suggestions/list.ts listOpenSuggestions; the
   * agent briefing shows the same three).
   * Pending:  a company_suggestions row in state 'open' whose
   *           pending_operations row (actor 'system') is still 'pending'.
   * Done:     approved (accepted), "Inte nu" or any other rejection (snoozed
   *           30 days), "Visa aldrig" (declined for good), or expired.
   * Counts what is shown: a fourth open suggestion waits for a free place.
   */
  'suggestion',
  /**
   * Accounts not signed off through the end of the previous month
   * ("N konton att stämma av"), only for companies that have adopted the
   * sign-off ritual (at least one account_reconciliations row ever).
   * Pending:  an enabled cash account (deduplicated per IBAN + currency) or a
   *           configured skattekonto whose latest ACTIVE sign-off has
   *           through_date before the last day of the previous month.
   * Done:     a sign-off through that date or later (POST .../signoff), or
   *           the account stops being reconcilable (disabled cash account).
   * Zero for companies with no sign-off at all: the nudge is for those who
   * reconcile monthly, not a new chore for everyone.
   */
  'reconciliation_due',
  /**
   * People the company owes for out-of-pocket purchases ("Betala ut utlägg
   * till Anna"), one item per person.
   * Pending:  a claim that waits for a payout: expense_claims.status =
   *           'registered' (booked as cost against a person-liability account
   *           2893/2820/2018, nothing paid out yet) and on no payslip line
   *           (lib/salary/expense-claim-payout-state.ts), grouped by
   *           employee_id, or by claimant_name for the owner.
   * Done:     every claim of that person is marked 'paid' (a payout batch
   *           posted the 1930 leg), put on a salary run (repaid with that
   *           salary), or deleted (storno).
   * Counts PEOPLE, not receipts: the action is one transfer per person.
   */
  'expense_payout',
  /**
   * The next skattekonto charge the balance does not cover ("Betala in till
   * Skatteverket"), one item at most.
   * Pending:  skattekonto_transactions with status = 'upcoming' (Skatteverket's
   *           "kommande": a charge it will draw on forfallodatum), grouped on
   *           the earliest due date on or after today, whose sum exceeds the
   *           last synced saldo (extension_data skattekonto_balance_snapshot).
   *           Ignored rows take part: Skatteverket draws regardless of our
   *           flag. With no snapshot the whole charge is the amount to pay in.
   *           So does a charge already drawn and not paid in: a saldo that
   *           has stood below zero for three banking days
   *           (lib/payments/orders/skattekonto-debt.ts).
   * Done:     the saldo covers the charge (the payment reached Skatteverket
   *           and the next sync or file import shows it), or a payment of the
   *           debt is on its way. The due date passing ends nothing by itself:
   *           the booked event is book_skattekonto's work, the money this row's.
   * Never counts with book_skattekonto: that one is a verifikat to write for
   * a settled event; this one is money that has to move before a date.
   */
  'skattekonto_payment_due',
  /**
   * Arkiv (phase 2): documents held at the door because nothing ties them to
   * the company. Pending: document_attachments.admission_state = 'held'.
   * Done: a person admitted or removed the document.
   */
  'document_relevance',
  /**
   * Arkiv (phase 2): admitted documents the classifier could not type
   * (doc_type 'other' from the model) or typed with low confidence.
   * Done: a person picked the type.
   */
  'document_unclassified',
  /**
   * Arkiv (phase 3): admitted documents whose extraction has fields the two
   * readings disagreed on or a check rejected. Pending: current
   * document_extractions row with review_fields non-empty. Done: a person
   * settled every field.
   */
  'document_field_review',
  /**
   * Arkiv (phase 4): a payment an agreement says was due, with nothing on
   * the bank account within two weeks after the date. Pending:
   * agreement_obligations.status = 'missed'. Done: a matching transaction
   * arrives (the daily observation marks it matched) or the row is waived.
   */
  'agreement_payment_missed',
  /**
   * Arkiv (phase 6): a finding of the nightly lint that a person should look
   * at: a setting that contradicts a Skatteverket decision, an agreement
   * ending with an unknown notice period, a duplicate document, a document
   * that could not be read. Pending: arkiv_findings.status = 'open'. Done:
   * the person applies or dismisses it, or the next lint no longer sees it.
   */
  'arkiv_finding',
  /**
   * Issued invoices the Peppol network did not take ("Peppol-leveranser som
   * misslyckades"), one item per invoice.
   * Pending:  the invoice's newest peppol_deliveries row has status 'failed'
   *           or 'no_route' and the invoice is sent or overdue: the SQL
   *           function peppol_failed_invoice_ids, read on the session client
   *           (lib/invoices/peppol-failed-invoices.ts) and shared with the
   *           invoice list's "Peppol misslyckades" chip. Capped at 200.
   * Done:     a newer delivery that did not fail (a resend of changed
   *           content stages a new delivery row), or the invoice leaves sent
   *           and overdue (paid, partly paid, credited, cancelled).
   */
  'peppol_delivery_failed',
  /**
   * Invoices handed over to the collections provider whose case waits for
   * the company's decision ("N inkassoärenden väntar på ditt beslut"): the
   * next step to approve, a dispute, the customer's "already paid", legal
   * action.
   * Pending:  collection_cases open with stage 'awaiting_decision', less
   *           those the pending daily batch proposes (an approve_step item
   *           still in it counts in collection_batch_ready, so an invoice is
   *           counted once; lib/collections/batch.ts collectionWorkCounts).
   * Done:     the stage leaves 'awaiting_decision' (the company decided, or
   *           the provider moved on), read by the sync or the invoice page.
   */
  'collection_decision',
  /**
   * Collections cases a person must look at ("N saker kring inkasso behöver
   * åtgärdas"): the SQL function collection_attention_case_ids. In this
   * version: a handover the provider refused (until a new handover of the
   * invoice, or the invoice is paid or credited), an open case whose last
   * read or retry failed (until the next good read), a payment or credit
   * note report the drain gave up on (until a person retries it or marks it
   * handled), and a reported amount above what the provider still claims
   * (until a person marks it handled), a bank row the payment-candidate
   * sweep found for an open case (until it is booked or a person says it
   * pays something else, and a case the sweep paused until it is resumed or
   * closes), and a provider principal that differs from what the books
   * expect (until the daily reconcile finds them equal, and a case it paused
   * until it is resumed or closes). Settlements join it with their tables.
   * Done:     each source row leaves its state.
   */
  'collection_attention',
  /**
   * Payouts from the collections provider to book ("Utbetalningar från
   * inkasso att bokföra"): booking waits for a click until the company turns
   * on automatic booking, and a payout the ledger could not book on its own
   * waits for a person (a line it cannot place, VAT it does not deduct on
   * its own, a possible duplicate of a payout booked by hand, a reversed
   * payout voucher). The Avräkningar page counts the same statuses.
   * Pending:  collection_settlements with status 'received' or 'needs_mapping'.
   * Done:     the payout is booked, or a person marks it handled elsewhere
   *           (status booked or ignored), in Avräkningar.
   */
  'collection_settlements_to_book',
  /**
   * Payments a debtor made to the collections provider, to book ("Inbetalningar
   * via inkasso att bokföra"): not booked yet (booking waits for a click until
   * the company turns on automatic booking), or refused by the books (a
   * locked period, an invoice already paid, another currency).
   * Pending:  collection_collected_payments with status 'pending' or 'needs_review'.
   * Done:     the payment is booked in Avräkningar (status booked).
   */
  'collected_payments_to_book',
  /**
   * The day's collections batch waiting for an administrator ("N förfallna
   * fakturor att skicka vidare via {provider}"): the items of the one pending
   * collections_daily_batch operation the ladder cron staged. Counted here,
   * not under pending_operations.
   * Pending:  a collections_daily_batch operation with status 'pending':
   *           its items less those an administrator took out, the decisions
   *           it proposes included.
   * Done:     an administrator approved or rejected it, or the cron rejected
   *           it after 72 hours.
   */
  'collection_batch_ready',
  /**
   * The day's reminders waiting for an owner or administrator ("N
   * påminnelser väntar på godkännande"): the items of the one pending
   * reminder_daily_batch operation the reminders cron staged
   * (lib/reminders/batch.ts). Counted here, not under pending_operations.
   * Pending:  a reminder_daily_batch operation with status 'pending': its
   *           items less those a person took out (collection_batch_removals
   *           rows of kind 'reminder'), read by lib/reminders/pending-batch.ts.
   * Done:     an owner or administrator approved or rejected it, or it
   *           left 'pending' any other way (withdrawn, expired). The
   *           invoices it leaves out today get no row here: the review
   *           lists each with its reason.
   */
  'reminder_batch_ready',
  /**
   * Bank connections to switch from Enable Banking to Open Payments before
   * the campaign deadline ("Byt bankkopplingen för {bank} senast {date}"),
   * one item per connection.
   * Pending:  the campaign is on (OPENPAYMENTS_SWITCH_DEADLINE) and applies
   *           to the company (lib/bank-feed/door.ts), and an active Enable
   *           Banking row at a bank Open Payments reaches has no Open Payments
   *           sibling yet (lib/bank-feed/switch-campaign.ts switchStateFor).
   * Done:     the switch supersedes the row (status revoked, superseded_by
   *           set), an Open Payments connection at the same bank goes live,
   *           the row is removed, or the campaign is switched off.
   * Banks Open Payments does not reach are never counted here: their path is
   * file import, said by the bank_switch_uncovered notice.
   */
  'bank_switch',
  /**
   * The company's verification (know your customer) at the payment provider
   * is about to run out or has ("Förnya verifieringen för betalningar"), or
   * was never started by a company that pays its suppliers through Accounted
   * ("Verifiera företaget för betalningar via banken"), one item at most.
   * Bank payments are refused without it.
   * Pending:  payments through the bank are open to the company
   *           (lib/payments/orders/switched-on.ts) and the stored record
   *           (company_payment_verifications, refreshed by the payment status
   *           cron daily and by every read of the status) derives to expiring
   *           (valid_until within 30 days) or expired (valid_until passed, or
   *           invalid after having been valid): lib/payments/orders/
   *           verification-state.ts.
   *           Or, the first time: the provider has answered not verified
   *           and no form was ever made here (not_started), the company made
   *           a bank payment or a payment file within the last 60 days, and
   *           an account it can pay from needs the verification
   *           (lib/payments/orders/readiness.ts).
   * Done:     the provider answers valid with a new valid_until (a signatory
   *           signed the form), read by the dialog's poll, the page, or the
   *           next sweep; a form is started (the first-time row); or
   *           payments close for the company.
   * A company with nothing on file, or that has not paid a supplier through
   * Accounted for 60 days, is not counted for the first time: it has not
   * shown it pays here, and the Koppla banken step is where it starts.
   */
  'payments_verification_renewal',
  /**
   * Supplier invoices that state bank details the supplier card does not
   * have ("Nya bankuppgifter hos {leverantör}"), one item per invoice: the
   * classic invoice fraud, shown to whoever books invoices, not only to the
   * person who pays. Payment of the invoice is held until it is done.
   * Pending:  an unpaid supplier invoice (registered, approved, partially
   *           paid or overdue; not a credit note) whose stated account
   *           (payee_*) is on none of the supplier card's accounts while the
   *           card has some, or names an account for a supplier the company
   *           has paid before while the card has none, and no person has
   *           decided on that account for that supplier
   *           (lib/payments/payee-alerts.ts listSupplierPayeeAlerts).
   * Done:     a person confirms the account (supplier_payee_confirmations,
   *           which also covers later invoices with it) or rejects it (the
   *           payment then stays held, shown on the invoice), the card is
   *           given the account, or the invoice is paid or credited.
   */
  'supplier_payee_change',
  /**
   * Documents waiting for the signed-in user's BankID signature ("Signera
   * {rubrik}"), one item per signer row, opening /signering/<signerId>.
   * Per person, like the attest rows: counted only for whoever is asked.
   * Pending:  a signing_request_signers row of the active company with
   *           user_id = the user and status = 'pending', on a request that
   *           is open and not past expires_at, while signing is switched
   *           on (lib/signing/switched-on.ts); a row nobody can sign is no
   *           work.
   * Done:     the user signs (record_signing_signature sets the row signed)
   *           or declines, or the request completes, is declined by someone
   *           else, is cancelled by the sender or runs past its expiry.
   * A signer asked by address only (no member) is not counted: they sign
   * through the mailed link.
   */
  'documents_to_sign',
  /**
   * Declarations that lie at Skatteverket and wait for a BankID signature
   * ("Signera momsdeklarationen Q3 2026"), one item per period,
   * opening the page with the signing link. Skatteverket counts none of them
   * as filed before it is signed.
   * Pending:  a momsdeklaration locked for signing or an
   *           arbetsgivardeklaration with a signing link, on a period not
   *           known to be filed, that Accounted has seen unsigned lately:
   *           readReturnsToSign of lib/worklist/returns-to-sign.ts.
   * Done:     signed, deleted by Skatteverket or by a person, replaced by a new
   *           upload, or the period is marked as filed.
   * The item stands in for the period's own deadline_action item, which is
   * then left out of that count (lib/worklist/aggregate.ts): one thing to do,
   * told once.
   */
  'return_to_sign',
  /**
   * Bank payments that did not go through. Shown in the Nu band: the supplier,
   * or the employee, is not paid. Three kinds, all in
   * lib/payments/orders/failed-payments.ts:
   *
   * Supplier invoices ("Betalningen till {mottagare} gick inte igenom"), one
   * item per invoice, opening the invoice, where it is paid again.
   * Pending:  the invoice's newest payment_orders row (by created_at) is one
   *           the bank refused (bankRefusedStatus: rejected, failed, or
   *           cancelled holding the bank's reason about the payment) and the
   *           invoice is still payable
   *           (registered, approved, partially paid or overdue):
   *           listInvoicesAfterFailedPayment.
   * Done:     a newer payment order of the invoice (a new attempt, whatever
   *           became of it), or the invoice is paid, credited or otherwise
   *           settled.
   *
   * Salaries ("Löneutbetalningen till {anställd} gick inte igenom"), one item
   * for the payments of a salary run that ended for the same reason, opening
   * the run, where they are paid again.
   * Pending:  a payment of the employee on the run ended at the bank without
   *           paying the salary: refused, or cancelled there by the bank, or
   *           by a person before anyone had signed it. And none of the
   *           employee's payments on the run is open or executed:
   *           listSalariesAfterFailedPayment.
   * Done:     a new payment, for as long as it is not cancelled; a payment
   *           file of the run made since; the bank shows the salary paid
   *           another way (salary-looks-paid.ts, settled); somebody has said
   *           on a correction that the employee has got all of it; or a week
   *           has passed since payday, the payment's own day and the day it
   *           ended. The run being marked paid is not enough: booking it marks
   *           it.
   *
   * Salaries of a corrected run ("Har {anställd} fått lönen?", "Lön kvar att
   * betala till {anställd}"), one item of each, opening the run's last
   * correction, which asks and pays (lib/salary/payment/earlier-pay.ts).
   * Pending:  a bank payment to the employee before the correction ended
   *           without paying, and nobody has said there how much they have
   *           got; or somebody has, and it leaves something to pay that no
   *           bank payment or payment file of the correction pays:
   *           correctedSalariesToSettle.
   * Done:     the answer, and the rest paid by the correction, or by hand and
   *           the answer changed.
   *
   * Payments nobody signed ("Betalningen till {mottagare} signerades aldrig"),
   * one item for those that stopped for the same reason, opening Betalningar.
   * Pending:  the bank holds the payment unsigned in a signing that stopped
   *           (isKeptInStoppedSigning), of whatever purpose but the
   *           skattekonto, whose own row asks for the money again:
   *           listPaymentsInStoppedSignings.
   * Done:     cancelled on Betalningar, or its invoice or its salary paid
   *           another way.
   *
   * Payments the bank has gone quiet about ("Banken har inte bekräftat
   * betalningen till {mottagare}"), of whatever purpose, one item for those of
   * which the same is known, opening the item's own step, which says what to
   * check and leads to Betalningar.
   * Pending:  one the bank answers that it does not find ("Banken hittar inte
   *           betalningen till {mottagare}"), a signed payment whose day has
   *           passed without the bank confirming it, one the bank has not
   *           answered about for days, one that waits for a second signatory, or
   *           one whose making the bank never answered:
   *           lib/payments/orders/unheard-payments.ts listUnheardPayments.
   * Done:     the bank answers, its debit is matched to it or booked as what
   *           it pays, or a person settles or cancels it on Betalningar, or says
   *           there that the online bank shows the one the bank does not find.
   *
   * The people behind a payment the bank refused are also mailed once
   * (lib/payments/orders/outcome-notify.ts).
   */
  'payment_failed',
  /**
   * Bank payments that seem to have left the account twice ("Möjlig
   * dubbelbetalning till {mottagare}"), one item per extra bank row, opening
   * its own step, which leads to the bank row. Shown in the Nu band: the payee
   * has money to pay back, a thing of its own to do besides booking the row,
   * which looks like one more salary or invoice.
   * Pending:  an open bank row among debits that are one more than the
   *           payments they can be for: an order was cancelled here without
   *           the bank saying that it ended the payment, and the same salary,
   *           invoice or utlägg was paid again: paid-twice.ts
   *           listPaymentsPaidTwice.
   * Done:     a person books one of those debits as money to get back or
   *           ignores it, or books them all. Nothing here does.
   */
  'payment_paid_twice',
  /**
   * Supplier invoices that wait to be paid ("Betala 3 leverantörsfakturor"),
   * one grouped row, the invoices the Att betala tab lists.
   * Pending:  waitsToBePaid of lib/supplier-invoices/to-pay.ts (loadToPayQueue):
   *           a payable status with money left, not a credit note, not
   *           debited by the supplier itself (auto_debit), not at the bank,
   *           not held back by the attest policy; less what the
   *           payment_failed row shows.
   * Done:     paid (a bank payment opens, or the invoice is settled).
   * Counts INVOICES, but the total takes the row as one thing to do (one
   * payment run), like overdue_invoice.
   */
  'attested_to_pay',
  /**
   * Bank payments that wait for a person ("Signera 3 betalningar"), one
   * grouped row, opening Betalningar, where they are approved and signed.
   * Pending:  payment_orders with status 'draft' (prepared by a person, the
   *           API or an agent, approved by nobody) or 'approved' (not signed;
   *           where an order lands again when its BankID ends unsigned):
   *           paymentOrderWaitsFor of lib/payments/orders/status.ts, read by
   *           lib/payments/orders/unsigned-payments.ts. Every purpose (a
   *           supplier invoice, the skattekonto, a salary): the orders
   *           Betalningar lists under Att godkänna and Att signera, less the
   *           salaries that have left the bank another way
   *           (lib/payments/orders/salary-looks-paid.ts, settled). And the
   *           ones that wait at the bank for Signera igen (isSignableAgain),
   *           but for the skattekonto, whose own row asks for the money again.
   * Done:     signed (the BankID takes the order to the bank), cancelled, or
   *           a salary paid another way: its row on Betalningar says so.
   * The order already covers its invoice, which has left attested_to_pay, so
   * no invoice is in both rows. Counts PAYMENTS, but the total takes the row
   * as one thing to do (one visit to Betalningar), like attested_to_pay.
   */
  'payments_to_sign',
] as const

export type WorklistCategory = (typeof WORKLIST_CATEGORIES)[number]

/** What every payment_failed item says of its payment, or of the payments it gathers. */
interface PaymentNotMade {
  amount: number
  currency: string
  /** The bank's reason code (payment_orders.provider_error_code); null when it gave none. */
  reason_code: string | null
}

/**
 * One supplier invoice whose newest bank payment the bank rejected or that
 * failed: the Att göra row "Betalningen till {mottagare} gick inte igenom",
 * opening the invoice.
 */
export interface InvoicePaymentFailedDue extends PaymentNotMade {
  kind: 'supplier_invoice'
  status: 'rejected' | 'failed'
  payment_order_id: string
  supplier_invoice_id: string
  /** Who the payment was to (payment_orders.payee_name). */
  payee_name: string
  supplier_invoice_number: string | null
  arrival_number: number | null
  due_date: string | null
  /** When the bank answered (provider_status_at, ISO); null when unknown. */
  ended_at: string | null
}

/**
 * The salaries of one run whose bank payment ended for the same reason without
 * paying them: the Att göra row "Löneutbetalningen till {anställd} gick inte
 * igenom", or how many they are, opening the run.
 */
export interface SalaryPaymentsFailedDue extends PaymentNotMade {
  kind: 'salary'
  /** cancelled: at the bank, by the bank or by a person before anyone had signed. */
  status: 'rejected' | 'failed' | 'cancelled'
  salary_run_id: string
  /** The run is corrected, so it can no longer be paid from Accounted, and has no correction that can ask (CorrectedSalariesDue): that was deleted. */
  run_corrected: boolean
  /** Who the payments were to (payment_orders.payee_name), by name; never empty. */
  payee_names: string[]
  /** The run's payday. */
  due_date: string
}

/**
 * The salaries of runs that have been corrected, whose bank payment ended
 * without paying them: the Att göra row "Har {anställd} fått lönen?", or, once
 * somebody has said, "Lön kvar att betala till {anställd}", opening the last
 * correction.
 */
export interface CorrectedSalariesDue {
  kind: 'corrected_salary'
  /** That correction. */
  salary_run_id: string
  /** Somebody has said how much they have got. */
  answered: boolean
  /** What is left to pay them; the most it can be until somebody has said. */
  amount: number
  currency: string
  /** The employees, by name; never empty. */
  payee_names: string[]
  /** The correction's payday. */
  due_date: string
}

/**
 * The payments the bank holds unsigned in a signing that stopped for the same
 * reason: the Att göra row "Betalningen till {mottagare} signerades aldrig",
 * or how many they are, opening Betalningar, where they are cancelled.
 */
export interface PaymentsInStoppedSigningDue extends PaymentNotMade {
  kind: 'stopped_signing'
  status: 'unsigned'
  /** Who the payments were to (payment_orders.payee_name), by name; never empty. */
  payee_names: string[]
  /** The earliest day the bank was asked to pay one of them. */
  due_date: string
}

/**
 * The payments at the bank that nobody hears the end of and of which the same
 * is known: the Att göra rows "Banken hittar inte betalningen till
 * {mottagare}", "Banken har inte bekräftat ...", "Inget svar från banken om
 * ...", or how many they are.
 */
export interface PaymentsUnheardDue extends Pick<PaymentNotMade, 'amount' | 'currency'> {
  kind: 'unheard'
  /**
   * not_found, not_found_unsigned: the bank does not find it, and it has
   * probably left all the same (isNotFoundAtBank). Signed; or not, as far as
   * is known here.
   * day_passed: signed, and its day has passed without the bank confirming it.
   * no_answer: signed, and the bank has not answered about it for days. Both
   * hold one whose BankID the bank has said nothing of for days: it may be signed.
   * second_signature, second_signature_in_bank: the bank waits for another
   * signatory, who signs through Betalningar or in the online bank.
   * second_signature_let_go, second_signature_let_go_not_found,
   * second_signature_let_go_seen: it waits for one who must not sign, for that
   * would sign a payment let go of here too (signingsWithOneLetGo), whatever
   * else is known of it. A person cancels it; or, when the bank does not find
   * it, looks in the online bank and answers; or has found it there, and
   * removes it.
   * answer_lost: the bank never answered when it was made. Nobody has signed it.
   */
  state: 'not_found' | 'not_found_unsigned' | 'day_passed' | 'no_answer' | 'second_signature' | 'second_signature_in_bank' | 'second_signature_let_go' | 'second_signature_let_go_not_found' | 'second_signature_let_go_seen' | 'answer_lost'
  /** Who the payments are to (payment_orders.payee_name), by name; never empty. */
  payee_names: string[]
  /** The earliest day the bank was asked to pay one of them. */
  due_date: string
  /** When the bank last answered about the one it has been quiet about the longest (ISO), or when that one was made. */
  answered_at: string
}

/** One row of the payment_failed category. */
export type PaymentFailedDue =
  | InvoicePaymentFailedDue
  | SalaryPaymentsFailedDue
  | CorrectedSalariesDue
  | PaymentsInStoppedSigningDue
  | PaymentsUnheardDue

/**
 * One bank row that seems to be a payment leaving the account a second time:
 * the Att göra row "Möjlig dubbelbetalning till {mottagare}".
 */
export interface PaymentPaidTwiceDue {
  /** The extra bank row. */
  transaction_id: string
  purpose: PaymentOrderRow['purpose']
  /** Who was paid twice; null when the row can be the payment of one of several. */
  payee_name: string | null
  /** What left the account, above zero. */
  amount: number
  currency: string
  /** The row's booking day. */
  date: string
}

/**
 * One supplier invoice whose stated bank details wait for a person: the Att
 * göra row "Nya bankuppgifter hos {leverantör}", whose action opens the
 * decision (approve, optionally onto the supplier card, or reject).
 */
export interface SupplierPayeeChangeDue {
  supplier_invoice_id: string
  supplier_id: string
  supplier_name: string
  supplier_invoice_number: string | null
  arrival_number: number | null
  due_date: string
  /** changed: the card has other accounts; new_supplier_account: the card has none, for a supplier paid before. */
  alert: 'changed' | 'new_supplier_account'
  /** Null while nobody decided; rejected keeps the payment held (and the row gone). */
  decision: 'confirmed' | 'rejected' | null
  hold: 'payee_unconfirmed' | 'payee_rejected' | null
  /** The account the supplier card pays today, as a label; null for an empty card. */
  old_payee: string | null
  /** The account the invoice states, as a label. */
  new_payee: string
}

/**
 * One document waiting for the signed-in user's BankID signature: the Att
 * göra row "Signera {rubrik}", which opens the member signing page
 * /signering/<signerId> (no mailed link needed).
 */
export interface DocumentToSignDue {
  signer_id: string
  signing_request_id: string
  title: string
  /** The signer's role on the request ("Styrelseledamot"), when the sender gave one. */
  role_label: string | null
  /** When the request stops taking signatures (ISO timestamp). */
  expires_at: string
}

/**
 * One declaration that lies at Skatteverket unsigned: the Att göra row "Signera
 * momsdeklarationen {period}" or "Signera AGI {period}", which opens the page
 * with the signing link (return_to_sign).
 */
export interface ReturnToSignDue {
  kind: 'vat' | 'agi'
  period_type: 'monthly' | 'quarterly' | 'yearly'
  /** Calendar year of the period; for a yearly one, the year the räkenskapsår ends. */
  year: number
  /** 1-12 monthly, 1-4 quarterly, 1 yearly. */
  period: number
  /** The period as the deadline list writes it: `2026-10`, `2026-Q3`, `2026` or `2025/2026`. */
  tax_period: string
  /** It corrects a return Skatteverket already has for the period. */
  correction: boolean
  /** The last day to file it (ISO yyyy-MM-dd). Null for a correction, and when no day can be placed. */
  due_date: string | null
  /**
   * The day Skatteverket deletes it if nobody signs (ISO yyyy-MM-dd). Null for
   * an arbetsgivardeklaration: Skatteverket names no day for one.
   */
  deleted_on: string | null
  /** The day to sign it by: the first of the two above. Null when neither is known. */
  sign_by: string | null
  /** The period's rows in deadline_action that this one stands in for. */
  deadline_ids: string[]
  /** The page with the signing link. */
  href: string
}

/**
 * The payments verification a company must start or renew: the Att göra row
 * "Verifiera företaget för betalningar via banken" or "Förnya verifieringen
 * för betalningar", which opens Betalningar, where the form is started.
 */
export interface PaymentsVerificationDue {
  state: 'not_started' | 'expiring' | 'expired'
  /** The date the provider holds the verification valid through (ISO date); null when it never said. */
  valid_until: string | null
  /** Whole days left; 0 on the day, negative after; null without a date. */
  days_left: number | null
}

/**
 * One Enable Banking connection the switch campaign still waits for: the Att
 * göra row "Byt bankkopplingen för {bank} senast {date}", which opens Koppla
 * banken in switch mode for exactly that connection.
 */
export interface BankSwitchDue {
  connection_id: string
  bank_name: string
  /** The campaign deadline (ISO date). */
  deadline: string
  /** Whole days left; 0 on the day, negative after. */
  days_left: number
  /** The deadline has passed: the row says the feed has stopped. */
  passed: boolean
  /** Inside 14 days of the deadline, or past it: the row moves to the top. */
  urgent: boolean
}

/**
 * One person the company owes for registered, unpaid utlägg: the Att göra
 * row "Betala ut utlägg till {name}". Grouped server-side by employee_id
 * (or claimant_name for the owner, who has no employee row).
 */
export interface ExpensePayoutDue {
  /** employee_id, or `owner:<claimant_name trimmed and lower-cased>` for claims without one. */
  key: string
  employee_id: string | null
  claimant_name: string
  /** What repaying the whole total debits, per debt account: 2893 (AB owner), 2820 (employee), or the 28xx account a corrected verifikat moved a debt to. */
  debits: Array<{ account_number: string; amount_sek: number }>
  claim_count: number
  /** The registered claims behind the total, in expense_date order. */
  claim_ids: string[]
  total_sek: number
  /** ISO date of the oldest unpaid claim. */
  oldest_expense_date: string
}

/**
 * One supplier invoice waiting for the signed-in user's attest under the
 * company's attest policy: the Att göra row "Attestera {leverantör}
 * {belopp}". Per person, not per company: only an attester the policy lets
 * attest the invoice, who has not approved it in the current round, gets it.
 * A view of supplier_invoice_approval for one person, so it is not added to
 * the total (the company count already holds the invoice).
 */
export interface SupplierInvoiceAttestDue {
  supplier_invoice_id: string
  supplier_name: string | null
  supplier_invoice_number: string | null
  arrival_number: number
  total: number
  currency: string
  due_date: string
}

/**
 * The supplier invoices waiting to be paid: the Att göra row "Betala N
 * leverantörsfakturor" (attested_to_pay). Null when there are none.
 */
export interface AttestedToPayDue {
  count: number
  /** The earliest due date among them (ISO yyyy-MM-dd). */
  next_due: string
  /** How many have passed their due date. */
  overdue: number
}

/**
 * The bank payments that wait for a person's approval or BankID signature:
 * the Att göra row "Signera N betalningar" (payments_to_sign), which opens
 * Betalningar. Null when there are none.
 */
export interface PaymentsToSignDue {
  /** Payments nobody has signed, the ones to approve and the ones to sign together, less the salaries already paid another way. */
  count: number
  /** How many of them nobody has approved yet; the rest wait only for the BankID. */
  to_approve: number
  /** The earliest day the bank is asked to pay one of them (requested_execution_date, ISO yyyy-MM-dd). */
  next_date: string
  /** What they add up to when they share one currency; null across currencies. */
  amount: number | null
  /** The currency of `amount`; null across currencies. */
  currency: string | null
}

/**
 * What has to be paid in to the skattekonto: the Att göra row "Betala in till
 * Skatteverket", the /skattekonto page's line and the payment dialog.
 */
export interface SkattekontoPaymentDue {
  /**
   * charge: the next charge Skatteverket will draw, which the saldo does not
   * cover. negative_balance: a charge already drawn and not paid in, so the
   * saldo stands below zero and costs kostnadsränta every day
   * (lib/payments/orders/skattekonto-debt.ts): due now.
   */
  kind: 'charge' | 'negative_balance'
  /** ISO due date of the charge (forfallodatum, else transaktionsdatum); today for negative_balance. */
  due: string
  /** Everything Skatteverket draws on `due`, as a positive amount; 0 for negative_balance. */
  charge: number
  /** Last synced saldo; null when no balance snapshot exists. */
  balance: number | null
  /**
   * What has to be paid in: charge minus balance, or the full charge when the balance is unknown (for
   * negative_balance: the debt that has stood), less what bank payments to the skattekonto already cover
   * (on their way, or executed and not yet booked by Skatteverket).
   * Always above 0: nothing left to pay in is no row at all.
   */
  amount: number
  /** Number of skattekonto rows drawn on `due`; 0 for negative_balance. */
  count: number
  /** OCR reference for the payment; null when the company's org number cannot produce one. */
  ocr: string | null
  /** Bankgiro for every skattekonto payment (5050-1055). */
  bankgiro: string
}

export interface WorklistCounts {
  counts: Record<WorklistCategory, number>
  /**
   * Distinct actionable items. Excludes suggested_match, which is a fast
   * path over transactions already counted in book_transaction, and counts
   * the overdue customer invoices as one item (one grouped row), not one per
   * invoice.
   */
  total: number
  /**
   * The grouped overdue row's facts (count, amount, oldest due date), so
   * the row and its count can never disagree after a refetch. Null when
   * nothing is overdue; absent from older payloads.
   */
  overdueInvoices?: OverdueInvoicesDue | null
  /**
   * Where the inbox lives for this company (lib/inkorg/flag.ts inboxHref):
   * the new Inkorg in the rollout, else the workspace under Inköp. The
   * inbox row links here. Absent from older payloads.
   */
  inboxHref?: string
  /**
   * Att bokföra's own figures, where the booking screen is switched on:
   * every open bank row (open_bank_rows, rows triaged as business but never
   * booked included) and the receipts the list shows on their bank row.
   * Hem's Att bokföra row counts with them as the list does. Absent elsewhere
   * and from older payloads. feedRowsFolded, where the decision inbox is
   * switched on (lib/env/att-gora-list-switch.ts isDecisionInboxEnabled):
   * how many of the bank rows that list gathers into its feed rows, one per
   * cash account (categories.ts countFeedRowsFoldedAway), so Hem's row counts
   * them as one each too; absent elsewhere.
   */
  toBook?: { bankRows: number; foundPairs: number; feedRowsFolded?: number }
  /**
   * True when at least one count could not be read and answered zero
   * (lib/worklist/categories.ts watchCountFailures): a zero total then does
   * not mean nothing waits. Absent from older payloads.
   */
  incomplete?: boolean
}

/**
 * A company's overdue customer invoices as ONE Att göra row ("N
 * kundfakturor har förfallit", linking to Förfallna), never one row per
 * invoice. The same rows the Förfallna view lists (lib/invoices/overdue.ts),
 * the "Hos inkasso" view's invoices left out.
 */
export interface OverdueInvoicesDue {
  /** Overdue invoices in the group. */
  count: number
  /**
   * What the customers still owe on them, in SEK: remaining_amount for a
   * SEK invoice, the same share of total_sek for one in another currency.
   */
  remaining_sek: number
  /** Invoices in another currency with no SEK amount stored: counted, not summed. */
  unconverted_count: number
  /** YYYY-MM-DD: the earliest due date in the group. */
  oldest_due_date: string
  /** Days the oldest is past due (the day after the due date is day 1). */
  oldest_days_overdue: number
}

/** A transaction↔invoice match suggestion, ready for one-click confirm. */
export interface SuggestedMatch {
  transaction_id: string
  transaction_date: string
  transaction_description: string
  transaction_amount: number
  transaction_currency: string
  /**
   * Which match endpoint confirms it: match-invoice, match-supplier-invoice,
   * match-rot-rut-payout (Skatteverkets utbetalning for an open begäran;
   * candidate_number is then the request name), or match-expense-payout (a
   * transfer repaying one person's registered utlägg; candidate_id is the
   * person key and claim_ids carries the claims the transfer covers).
   */
  kind: 'invoice' | 'supplier_invoice' | 'rot_rut_payout' | 'expense_payout'
  candidate_id: string
  candidate_number: string | null
  counterparty_name: string | null
  candidate_total: number | null
  /**
   * rot_rut_payout only: every begäran the transfer settles. Absent for a
   * persisted 1:1 hint (candidate_id is the request); several when
   * Skatteverket paid a bundle of beslut in one transfer (#2239), in which
   * case candidate_number joins their names.
   */
  request_ids?: string[]
  /** expense_payout only: the registered claims this transfer pays. */
  claim_ids?: string[]
  /**
   * invoice / supplier_invoice only: the row settles SEVERAL open invoices of
   * one counterparty (lib/transactions/invoice-combination.ts), one
   * allocation each at what it still owes, summing to the row. Confirmed in
   * the batch allocation (POST /api/transactions/{id}/match-batch), never
   * one-click; candidate_id is then the first invoice and candidate_number
   * joins their numbers. Absent for a single-invoice hint.
   */
  allocations?: InvoiceSetAllocation[]
}

/**
 * One allocation of a several-invoice suggestion, in the shape the batch
 * allocation dialog takes (lib/transactions/parts-read.ts
 * BatchAllocationPrefill; repeated here so this file stays dependency-free).
 */
export type InvoiceSetAllocation =
  | { kind: 'customer_invoice'; invoice_id: string; amount: number }
  | { kind: 'supplier_invoice'; supplier_invoice_id: string; amount: number }

/**
 * Journal-entry source types that require underlag (BFL 5 kap 7 §). Source
 * types representing system-generated entries (VAT settlement, year-end,
 * currency revaluation, ...) are exempt by omission.
 *
 * Single source of truth for EVERY TS surface (worklist counts, journal-list
 * chip/waiver UI, no-doc-required batch route, push notifications); the SQL
 * mirrors live in the verifikat_without_documents RPC and the journal list's
 * list_verifikat_missing_underlag RPC (change both together), pinned by
 * tests/pg/document-surfaces-unification.pg.test.ts. Lives here (not in
 * categories.ts) because this module is dependency-free and safe to import
 * from client components.
 */
export const NEEDS_DOC_SOURCE_TYPES = [
  'manual',
  'bank_transaction',
  'supplier_invoice_registered',
  'supplier_invoice_paid',
  'supplier_invoice_cash_payment',
  'import',
  // Webshop order bookings rest on the generated orderunderlag (#1881); an
  // entry whose underlag failed to attach must surface here.
  'webshop_order',
  // A point-of-sale day rests on the day report archived at booking
  // (lib/pos-sales/book-day.ts); a verifikat whose report did not attach
  // must surface here.
  'pos_daily_sales',
  // A company card expense rests on the receipt files the provider sent
  // (lib/spend/book-item.ts); a verifikat booked without one, or whose
  // receipt did not attach, must surface here.
  'spend_item',
  // An inbox item booked directly (book-direct) rests on the item's archived
  // document; an item without one (error row, upload that never completed)
  // books a verifikat with no underlag and must surface here (#1317).
  'inbox_item',
] as const

/**
 * The source type of a verifikat imported from the company's earlier books:
 * an SIE file, or a migration from another program.
 */
export const IMPORTED_SOURCE_TYPE = 'import'

/**
 * Whether a verifikat's underlag is kept where the earlier books were kept
 * (the earlier program, the byrå or paper), not in Accounted: an imported
 * verifikat. BFL 5 kap 7 § asks a verifikation to say where the documents
 * behind it are available ("samt var dessa finns tillgängliga"), and
 * 7 kap 2 § that they stay available through the bevarandetid; neither asks
 * that they move into the program the books moved to. So an imported
 * verifikat without an underlag here is "Importerat, underlag i tidigare
 * system", never "Underlag saknas": every missing-underlag list and count
 * leaves it out unless asked for (include_imported), and no "Inget underlag
 * krävs" is needed for it.
 *
 * Mirrored in SQL by p_include_imported in verifikat_without_documents,
 * list_verifikat_missing_underlag and transactions_without_documents
 * (migration 20261127194500).
 */
export function underlagInEarlierSystem(sourceType: string | null | undefined): boolean {
  return sourceType === IMPORTED_SOURCE_TYPE
}
