/**
 * The refusals of an approval that the person approving in the app can fix
 * WITHOUT changing the proposal (tracker #206 point 2). The one list.
 *
 * For these, the app's single approval (the commit route, which sets
 * CommitOptions.keepFixableRefusals) hands the proposal back to 'pending'
 * instead of consuming it as rejected: the page says what to fix, and
 * Godkänn works again on the same proposal afterwards. A person's click on
 * the card in an AI client sets it too where the AI may not approve
 * (mcp-server/view-approval.ts): the card then opens the proposal in the app.
 * Every other door (bulk approval, API keys, agents) keeps the rejection: an
 * agent restages, and a kept proposal beside its restaged twin would be two
 * proposals for one booking.
 *
 * A code belongs here only when BOTH hold for each operation type named:
 *   1. the executor refuses with it before it has written anything, so the
 *      second approval starts from the same books as the first;
 *   2. what is wrong lies outside the proposal (a setting, a session, a
 *      confirmation), so the same proposal is right once it is fixed.
 * Anything else is not listed and keeps closing the proposal. Adding a code
 * means reading its executor from the top to the refusal for writes.
 *
 * Client-safe: plain constants, read by the dispatcher (commit.ts) and by
 * the approvals page for the link to the fix.
 */
import { IMPORT_HISTORY_HREF } from '@/lib/onboarding-books/skip'
import { BANK_ACCOUNTS_HOME_HREF } from '@/lib/cash-accounts/home'

export interface FixableRefusal {
  /** The operation types whose executor refuses with this code before any write; 'any' when the dispatcher itself answers it. */
  operationTypes: readonly string[] | 'any'
  /** The page where the person fixes it, when there is one. */
  fixHref?: string
}

export const FIXABLE_REFUSALS: Readonly<Record<string, FixableRefusal>> = {
  // create_voucher: the booking-time warnings (a duplicate in the books, an
  // implausible line) run again at approval, after reads only and before the
  // verifikat is posted. The person reads them and confirms; the approval is
  // sent again with acknowledged_warnings, the guard runs again, and the
  // booking leaves a behandlingshistorik record of what was confirmed.
  // post_draft_entry: the same guard on a draft, also after reads only
  // (lib/operations/draft-posting.ts).
  // categorize_transaction, bulk_book_transactions: the row's invoice was
  // booked from another copy of it after the card was made. Asked by the
  // dispatcher before its claim, so the proposal stays pending for every door
  // (./booked-invoice-note.ts).
  VOUCHER_NEEDS_CONFIRMATION: { operationTypes: ['create_voucher', 'post_draft_entry', 'categorize_transaction', 'bulk_book_transactions'] },
  // prepare_salary_payment_orders: a paid or booked run, one with a payment
  // file, or one with a payment that did not go through may have been paid
  // another way. The service refuses after
  // reads only, before the draft payments are written. The person confirms
  // the pay has not left, and the approval is sent again with this code in
  // acknowledged_warnings (lib/operations/salary-run-bank-payment.ts).
  SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED: { operationTypes: ['prepare_salary_payment_orders'] },
  // book_salary_run: no fiscal year covers the run's payment date (next
  // year's first run, approved before that year is created). The walk
  // answers it after reads only (bookingPeriodRefusal in
  // lib/salary/book-run.ts), before the run's status moves, before the
  // booking claim and before any verifikat. The person creates the year
  // under Räkenskapsår, and the same proposal is right. The approvals page
  // words it for a salary run: another operation type listed here needs
  // its own words there.
  NO_OPEN_PERIOD_FOR_DATE: { operationTypes: ['book_salary_run'], fixHref: '/settings/fiscal-years' },
  // The Skatteverket filings and skattekonto bookings: the person's BankID
  // session with Skatteverket is missing or has run out (they last about ten
  // hours). Answered before anything is sent or booked, and already kept
  // pending for every door by the dispatcher (SkatteverketRecoverableError,
  // and its 401). Listed for the page's reconnect link.
  SKATTEVERKET_NOT_CONNECTED: { operationTypes: 'any', fixHref: '/settings/skatteverket' },
  // The three below are answered by the issue step both invoice doors share
  // (issuable and the numbering in lib/invoices/issue-and-book-invoice.ts):
  // before a number is drawn, before the status changes, before any
  // verifikat. The one write that can come before them is the draft's own
  // printed payee, refreshed from the bank account the invoice chose
  // (snapshotInvoicePayee): no booking, the same value every time, written
  // again by the next approval and by a restaged proposal alike.
  //
  // mark_invoice_sent only: the series already has a higher number
  // (generate_invoice_number refuses and draws nothing). The person sets
  // Nästa fakturanummer or a prefix. Not send_invoice (attachments are linked
  // before its numbering) and not convert_to_invoice (the invoice is written,
  // then restored).
  INVOICE_NUMBER_SERIES_BEHIND: { operationTypes: ['mark_invoice_sent'], fixHref: '/settings/invoicing' },
  // The company has no payment details for the invoice currency (bankgiro,
  // plusgiro, Swish, bank account or IBAN). The person adds them. A batch
  // send answers with it only when every draft was refused for it
  // (commitBulkSendInvoices), so nothing had been sent.
  INVOICE_SEND_PAYMENT_ACCOUNT_MISSING: { operationTypes: ['mark_invoice_sent', 'send_invoice', 'bulk_send_invoices'], fixHref: '/settings/invoicing' },
  // The company is VAT-registered without a VAT number, which the invoice
  // must carry (ML 17 kap. 24 §). The person adds it.
  INVOICE_SEND_VAT_NUMBER_MISSING: { operationTypes: ['mark_invoice_sent', 'send_invoice', 'bulk_send_invoices'], fixHref: '/settings/tax' },
  // import_sie: another SIE import of the company is queued, running or
  // stopped mid-way (start_sie_import_job and start_sie_append_job refuse,
  // lib/import/sie-jobs.ts). The job RPC rolled back, so nothing was queued
  // or booked. What submitSIEJob writes before it is found again by the
  // second approval: the file archive is content-addressed and
  // ensureFiscalPeriod returns the year it created. The other import lies
  // outside the proposal; once it is done the same proposal is right. The
  // link opens the import history, where Fortsätt and Ångra import are.
  // reverse_entry: the import holds the verifikat's year, and the database
  // refuses the storno's draft, reverseEntry's first write. Refused at a later
  // step (the import began in between), at most an unposted draft of the
  // storno is left: it has no number, and the original stands.
  SIE_IMPORT_UNFINISHED: { operationTypes: ['import_sie', 'reverse_entry'], fixHref: IMPORT_HISTORY_HREF },
  // import_sie: the fiscal year is closed, or the books are locked through a
  // date the file reaches (planSIEAppend, lib/import/sie-append.ts). Answered
  // after reads only, before the file is archived or a job is queued. The
  // person unlocks, and the same proposal is right.
  SIE_IMPORT_PERIOD_LOCKED: { operationTypes: ['import_sie'], fixHref: '/settings/bookkeeping' },
  // create_transaction: the bank account on the row's ledger_account is
  // turned off and marked to be printed on invoices, which rows never turn
  // back on (reenableIfUnused in lib/cash-accounts/service.ts). Refused in
  // ensureManualCashAccount after reads only, before the account is touched
  // or the row stored; the one write that can come first is the rate cache a
  // foreign row's exchange rate fills (no booking, the same value every
  // time). The fix lies outside the proposal: an owner or admin turns the
  // account on (it is printed on invoices again) or hides it on invoices
  // (the approval then turns it on as an ordinary account), and either way
  // the same proposal is right. The link opens Konton och saldo, the bank
  // accounts' home, where the account is listed under Avstängda bankkonton.
  CASH_ACCOUNT_DISABLED_PAYEE: { operationTypes: ['create_transaction'], fixHref: BANK_ACCOUNTS_HOME_HREF },
  // file_arsredovisning (lib/bokslut/arsredovisning/bolagsverket-filing.ts):
  // four answers that are the approver's, never the proposal's. The first two
  // come after reads only, before Bolagsverket is called. The approver has
  // no personnummer on file: they link BankID under Säkerhet and approve
  // again. The approver is not the board member who signs the
  // fastställelseintyg: the same proposal is right once that person approves.
  ARSREDOVISNING_FILING_PERSONNUMMER_MISSING: { operationTypes: ['file_arsredovisning'], fixHref: '/settings/security' },
  ARSREDOVISNING_FILING_NOT_CERTIFICATE_SIGNER: { operationTypes: ['file_arsredovisning'] },
  // Bolagsverket's avtalstext, which the person filing accepts once per
  // version of the text: answered by Bolagsverket's token call, before
  // anything is stored or sent. The page shows the text; accepting sends the
  // approval again with BOLAGSVERKET_AVTAL_ACCEPTED:<avtalstext_andrad>, so a
  // text changed meanwhile is shown again.
  BOLAGSVERKET_AVTAL_REQUIRED: { operationTypes: ['file_arsredovisning'] },
  // Bolagsverket's kontroll answered warnings only. Written before it: the
  // filing attempt's row (draft, then kontrollerad) and the validation
  // evidence, no booking and nothing sent for registration. The second
  // approval resumes the same row by its request key, as the page's "lämna
  // in ändå" does; the page lists the warnings and the approval goes again
  // with this code.
  BOLAGSVERKET_KONTROLLERA_WARNINGS: { operationTypes: ['file_arsredovisning'] },
}

/** The fix for a refusal of this operation type, or null when the refusal is not one a person fixes around the proposal. */
export function fixableRefusalFor(operationType: string, code: string | null | undefined): FixableRefusal | null {
  if (!code || !Object.hasOwn(FIXABLE_REFUSALS, code)) return null
  const fix = FIXABLE_REFUSALS[code]
  return fix.operationTypes === 'any' || fix.operationTypes.includes(operationType) ? fix : null
}
