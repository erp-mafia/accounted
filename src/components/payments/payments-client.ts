/**
 * The browser side of bank payments: the shapes the session routes under
 * /api/payments answer with, and one fetch helper per route. Every write goes
 * through here so the dialogs and the Betalningar page send the same bodies.
 *
 * Nothing here is logged: a QR payload or an autostart token belongs to the
 * person signing and is rendered, never printed.
 */

import { todayIsoStockholm } from '@/lib/dates/iso'
import { equalOre } from '@/lib/money'
import type { BankPaymentsAllowanceDetails } from '@/lib/payments/allowance'
import type { BankPaymentsTranslator } from '@/lib/payments/orders/failed-payment-reason'
import type { PaymentOrderStatus } from '@/lib/payments/orders/status'
import type { VerificationState } from '@/lib/payments/orders/verification-state'
import { paymentsReadiness, type PaymentAccountContext, type PaymentsReadiness } from '@/lib/payments/orders/readiness'
import type { DocumentChecks, InvoiceDocumentFacts, InvoiceDocumentSource } from '@/lib/payments/orders/invoice-document'
import type { PaymentOrderCancelledBy, PaymentOrderSigningFailure } from '@/lib/payments/orders/order-ending'
// A warning on a payment in to the skattekonto: the shape the route answers with, one definition.
import type { SkattekontoPaymentWarning } from '@/lib/payments/orders/prepare-skattekonto'
import type { PaidSign, ShownPaidSign } from '@/lib/payments/orders/looks-paid'
import type { SkattekontoAmountPaid } from '@/lib/payments/orders/skattekonto-looks-paid'
import type { PaymentPacksView, ScheduledPacks } from '@/lib/stripe/payment-packs'
import type { OpenSupplierCredit } from '@/lib/supplier-invoices/open-credits'

export type { PaymentOrderStatus, VerificationState, PaymentsReadiness, PaymentPacksView, PaidSign, ShownPaidSign, ScheduledPacks, SkattekontoPaymentWarning }

export interface PayableAccount {
  provider?: string

  id: string
  name: string | null
  ledger_account: string
  iban: string | null
  /** The bank behind the account, for its mark and the signing step. */
  bank_name: string | null
  payable: boolean
  reason: 'account_disabled' | 'not_sek' | 'iban_missing' | 'bank_unknown' | 'bank_not_supported' | null
  /** private for the owner's personal agreement (no verification asked at signing), else corporate. Absent from servers before it. */
  account_context?: PaymentAccountContext
  /** The company's primary bank account, which a skattekonto inbetalning is booked against. Absent from servers before it. */
  is_primary?: boolean
  /**
   * Set only on an account the bank pays no bankgiro or plusgiro number from
   * (a company's ordinary account at Nordea): the company's PlusGiro account,
   * which pays them, or null when none is connected. Absent elsewhere.
   */
  giro_account_id?: string | null
  /** The longest message the bank takes on a payment to a bank account, where it is shorter than the usual one. Absent elsewhere. */
  account_message_max?: number
  /** A payment from the account is signed by the company's owner alone: the signing says whose BankID it takes (ownerMustSignFor). Absent elsewhere. */
  owner_must_sign?: boolean
  /** With owner_must_sign: the server is sure of the owner's number, so the signing asks for none (signerKnownFor). Absent elsewhere. */
  owner_signs?: boolean
}

/**
 * Whether a signing of payments from this account asks for no typed
 * personnummer. For an account the owner alone signs (owner_must_sign, a sole
 * trader's private agreement paid through a self-hosted installation's
 * connector key) only when the server is sure of the owner's number
 * (owner_signs): a number on file that is not the owner's is no use there.
 * Elsewhere when the person has a number on file (signer_known). Never a number.
 */
export function signerKnownFor(availability: Pick<PaymentsAvailability, 'signer_known' | 'accounts'>, accountId: string | null | undefined): boolean {
  const account = accountId ? availability.accounts.find((candidate) => candidate.id === accountId) : undefined
  if (account?.owner_must_sign) return account.owner_signs === true
  return availability.signer_known
}

/** Whether payments from this account are signed by the company's owner alone, so the signing says whose BankID it takes. */
export function ownerMustSignFor(availability: Pick<PaymentsAvailability, 'accounts'>, accountId: string | null | undefined): boolean {
  return Boolean(accountId) && availability.accounts.some((account) => account.id === accountId && account.owner_must_sign === true)
}

export interface PaymentsAvailability {
  available: boolean
  /** Why not, when available is false: no_provider, not_in_pilot, sandbox, or subscription (upgrade to pay through the bank). */
  reason: 'no_provider' | 'not_in_pilot' | 'subscription' | 'sandbox' | null
  provider: string | null
  accounts: PayableAccount[]
  /** The person has a number on file, so signing needs no typed personnummer. */
  signer_known: boolean
  /** That number was typed in this company before and may be somebody else's: the signing asks before it starts. Absent from servers before it. */
  signer_remembered?: boolean
  /** Supplier invoices in another currency can be paid abroad from a SEK account. Absent from servers before it. */
  cross_border?: boolean
  /** Where the company's verification stands; null when payments are not open or it could not be read. Absent from servers before it. */
  verification?: CompanyVerification | null
  /** What stands between the company and a signed payment (lib/payments/orders/readiness). Absent from servers before it. */
  readiness?: PaymentsReadiness
  /** Connected payment providers supplier invoices can be handed over to. Absent from servers before it. */
  payment_providers?: Array<{ connection_id: string; name: string }>
}

/** GET /api/payments/verification: the provider's answer and where the verification stands (lib/payments/orders/verification-state). */
export interface CompanyVerification {
  status: 'valid' | 'invalid' | 'unknown'
  valid_until: string | null
  state: VerificationState
  /** ISO instant the current form link runs out; null without a link. */
  link_expires_at: string | null
  checked_at: string | null
}

/** POST /api/payments/verification: a fresh form link, valid 24 hours. Shown or handed over once; never stored by the browser. */
export interface StartedVerification {
  url: string
  expires_at: string
  state: VerificationState
}

export type PayeeType = 'bankgiro' | 'plusgiro' | 'bank_account' | 'iban' | 'own_account'
export type PayeeCheck = 'unchecked' | 'known' | 'new' | 'changed'

/** A payment_orders row as GET /api/payments/orders lists it (named columns, never internals). */
export interface PaymentOrder {
  purpose?: 'supplier_invoice' | 'skattekonto' | 'salary' | 'account_transfer' | 'bank_payment'
  /** Made in the online bank: followed here, changed there, cancelled in the person's own bank login. */
  made_at_bank?: boolean
  transfer_snapshot?: import('@/lib/payments/northmill/transfer-plan').NorthmillTransferPlan | null
  id: string
  supplier_invoice_id: string | null
  /** The salary run and employee a salary payment pays; null for every other payment. */
  salary_run_id: string | null
  employee_id: string | null
  batch_id: string | null
  status: PaymentOrderStatus
  amount: number
  currency: string
  /** A payment abroad: what the bank debit moves in kronor under its quote, the fee included; null otherwise. Absent from servers before it. */
  fx_total_amount?: number | null
  fx_fee?: number | null
  requested_execution_date: string
  cash_account_id: string
  payee_type: PayeeType
  payee_bankgiro: string | null
  payee_plusgiro: string | null
  payee_clearing: string | null
  payee_account: string | null
  payee_iban: string | null
  payee_name: string
  /**
   * skatteverket: a payment in to the skattekonto; employee: one employee's net
   * pay on a salary run; manual: a payment a person entered by hand under
   * Betalningar (none of them has a supplier invoice).
   */
  payee_source: 'invoice' | 'supplier' | 'skatteverket' | 'employee' | 'manual' | 'transfer' | 'bank'
  payee_check: PayeeCheck
  reference_type: 'ocr' | 'message'
  reference: string
  /** A manual payment: the account its debit is booked against. Absent on other payments and from servers before it. */
  counter_account?: string | null
  end_to_end_id: string
  provider: string | null
  provider_status: string | null
  provider_status_at: string | null
  provider_error_code: string | null
  provider_error_message: string | null
  create_started_at: string | null
  outcome_unknown_at: string | null
  approved_by: string | null
  approved_at: string | null
  submitted_at: string | null
  signed_at: string | null
  executed_at: string | null
  cancelled_at: string | null
  matched_credit_transaction_id?: string | null
  matched_at: string | null
  created_at: string
  updated_at: string
  /** Signed, and the bank has not confirmed the payment yet: nothing is left to sign (isBankConfirming). Absent from servers before it. */
  bank_confirming?: boolean
  /** Unsigned at the bank in a signing nobody is in, its payments not cancelled: Signera igen restarts it (isSignableAgain). Absent from servers before it. */
  sign_again?: boolean
  /** Unsigned at the bank in a signing that stopped (the bank did not confirm its cancel, or takes no more BankID on it): not on its way; it goes back to be signed by itself, or Avbryt lets it go (isKeptInStoppedSigning). Absent from servers before it. */
  signing_stopped?: boolean
  /** Refused or closed at the bank with what it was to pay still to pay (endedAtBank). Absent from servers before it. */
  ended_at_bank?: boolean
  /** The bank waits for another signatory and takes that signature through the API: Kontrasignera signs it here (lib/payments/orders/second-signature). Absent from servers before it. */
  sign_second?: boolean
  /**
   * A payment to the skattekonto the bank has not accepted yet: the payments of
   * the same amount that may already pay what it pays, named before it is
   * signed (lib/payments/orders/skattekonto-day skattekontoOrdersDuplicates).
   * Absent on other payments and from servers before it.
   */
  possible_duplicates?: SkattekontoPaymentWarning[]
  /**
   * A payment that can still be signed: why the salary, the supplier invoice or
   * the tax it pays looks paid already, said on its row and before it is signed
   * (lib/payments/orders/looks-paid). Absent when nothing speaks for it, on
   * other payments and from servers before it.
   */
  looks_paid?: PaidSign[]
  /**
   * On one run's payments (salaryRunId): the bank refused or closed it, or
   * holds it unsigned in a signing that stopped, and the salary has not gone
   * out another way. Att göra asks for the same ones
   * (lib/payments/orders/failed-payments, salaryPaymentsNotPaidOut). Absent
   * otherwise and from servers before it.
   */
  not_paid_out?: boolean
  /** Approved through the API on behalf of a person in the caller's own system: who, as the call named them (lib/payments/orders/approval-note). Absent otherwise. */
  approval_note?: string
  /** On a cancelled order, who cancelled it (lib/payments/orders/order-ending). Absent when the history does not say. */
  cancelled_by?: PaymentOrderCancelledBy
  /** The order's latest signing, when its BankID ended without a signature and no new one is known to have started since (lib/payments/orders/order-ending). On awaiting_second_signer it is the second signatory's. Absent otherwise. */
  last_signing_failure?: PaymentOrderSigningFailure
  /** The invoice paid, with what its document states (lib/payments/orders/invoice-document). */
  supplier_invoice: (InvoiceDocumentSource & {
    id: string
    supplier_invoice_number: string | null
    due_date: string | null
    supplier: { name: string } | null
  }) | null
}

export interface PreparedOrders {
  orders: PaymentOrder[]
  skipped: Array<{ supplier_invoice_id: string; reason: string }>
  warnings: Array<{
    supplier_invoice_id: string
    code: 'unattested' | 'ocr_invalid' | 'payee_changed' | 'payee_new' | 'date_moved'
    alternative_payee?: string | null
    from?: string
    to?: string
  }>
  /** Drafts of the same invoices nobody had approved, cancelled so this prepare wins. */
  replaced_draft_ids?: string[]
}

/** One line of the dry run: what a payment would look like, before anything is written. */
export interface PreparedPreviewLine {
  supplier_invoice_id: string
  supplier_name: string
  supplier_invoice_number: string
  amount: number
  currency: string
  requested_execution_date: string
  /** The day asked for when it was no banking day and the payment moved to the next one. */
  date_moved_from: string | null
  payee: { type: string; label: string; source: string }
  reference: { type: 'ocr' | 'message'; value: string }
  warnings: Array<'unattested' | 'ocr_invalid'>
  /** The other account when the supplier card and the invoice disagree; the card is paid unless the person chooses otherwise. */
  alternative_payee: string | null
  /** What the invoice document states, and whether this line pays it. Absent from servers before it. */
  document?: InvoiceDocumentFacts & { checks: DocumentChecks }
  /** The bank rows the invoice looks paid by already (lib/payments/orders/supplier-looks-paid); empty when none does. Absent from servers before it. */
  looks_paid?: PaidSign[]
}

export interface PreparedPreview {
  cash_account_id: string
  debtor: { bank_name: string | null; bic: string | null }
  lines: PreparedPreviewLine[]
  skipped: Array<{ supplier_invoice_id: string; reason: string }>
  /** null when the lines are in more than one currency (a payment abroad beside kronor ones). */
  total_amount: number | null
  currency: string
  replaces_drafts: number
  /** The paid suppliers' credits still open. Absent from servers before it. */
  open_credits?: OpenSupplierCredit[]
}

export interface SigningChallenge {
  approach: 'decoupled' | 'redirect'
  autostartToken: string | null
  qrData: string | null
  /** The QR as a finished image (data: URL) when the bank sends no data to draw it from. */
  qrImage: string | null
  redirectUrl: string | null
}

export type SigningBatchStatus =
  | 'created'
  | 'awaiting_signature'
  | 'awaiting_second_signer'
  | 'signed'
  | 'rejected'
  | 'cancelled'
  | 'failed'

/** A bank may sign in several BankID steps, each with its own QR: identify, approve a new payee, sign. */
export type SigningStep = 'identify' | 'approve_payee' | 'sign'

export interface SigningView {
  batch_id: string
  status: SigningBatchStatus
  /** Only for the person signing; everyone else sees where the signing stands. */
  challenge: SigningChallenge | null
  failure_code: string | null
  /** Which step the bank is at, when it says. */
  step: SigningStep | null
  /** The signing is over and the bank has more to say: it is still confirming a payment of a signed one, or keeps a payment of a stopped one (followsStop). Ask again, with a growing pause. Absent from servers before it. */
  follow_up?: boolean
  /** The bank waits for another signatory (awaiting_second_signer) who signs here with BankID, not in its online bank. Absent from servers before it. */
  second_signature_here?: boolean
  /** A BankID that ended unsigned: the orders whose payments the bank cancelled, approved again, to sign anew in a new signing (signsAnew). Absent from servers before it. */
  sign_anew?: string[]
  /** The payments for which the bank refused the whole signing, each with its reason as a code (refusedPaymentTexts). Absent from servers before it. */
  refused_payments?: Array<{ id: string; code: string }>
  /**
   * On a signing start's or restart's answer, and on the signing a refused start left: the bank waits for the BankID of the holder of a
   * private account, and the person at the screen is not known to be the holder, so the flow says whose BankID it takes
   * (saysAccountHolderSigns); a poll does not repeat it (keepsAccountHolderSigns). Absent everywhere else.
   */
  account_holder_signs?: boolean
  /** The payments are more than the bank takes with a BankID: how much that is, in kronor. They are signed on its own page, when it has one. Absent from servers before it. */
  bankid_limit?: number | null
  /** bank_confirming: signed, the bank has not confirmed it yet; nothing is left to sign. signing_stopped: unsigned, and still kept by the bank after its signing stopped. Absent from servers before them. */
  orders: Array<{ id: string; status: string; provider_status: string | null; outcome_unknown: boolean; bank_confirming?: boolean; signing_stopped?: boolean }>
}

/** BankID in our screen (qr, same_device) or on the bank's own page (redirect); a bank that signs only there gets redirect whatever is asked. */
export type SigningMethod = 'same_device' | 'qr' | 'redirect'

/** A supplier_invoice_payments row, as the invoice detail lists them (the resolve dialog picks one). */
export interface SupplierInvoicePaymentRow {
  id: string
  payment_date: string
  amount: number
  currency: string
  transaction_id: string | null
  journal_entry_id: string | null
}

/**
 * Why a BankID ended without a signature, for a list row: the code
 * (lib/payments/orders/order-ending) in a few words when it has them, else as
 * the sentence the sign dialog shows for it, else the code itself.
 */
export function signingFailureText(t: { has: (key: string) => boolean; (key: string, values?: Record<string, string>): string }, code: string): string {
  const key = `signing_failure_${code}`
  return t.has(key) ? t(key) : (providerCodeText(t, code) ?? t('signing_failure_code', { code }))
}

/**
 * A failed call: the parsed error body (the structured envelope the routes
 * answer with) so getErrorMessage() can turn it into the person's language,
 * and the envelope code when there is one.
 */
/** The bank's or the provider's refusal code as a sentence, when we know one; else null. */
export function providerCodeText(t: { has: (key: string) => boolean; (key: string): string }, code: string | null | undefined): string | null {
  if (!code) return null
  const key = `provider_${code}`
  return t.has(key) ? t(key) : null
}

/**
 * Why an invoice was left out of a bank payment, as a sentence; the reason
 * itself when a newer server names one without a text here. plusgiroAccount is
 * the company's PlusGiro account by name, null when none is connected: the one
 * reason that names an account says to pay from it, or how to get one.
 */
export function skipReasonText(t: BankPaymentsTranslator, reason: string, plusgiroAccount: string | null): string {
  const key = `skip_${reason}`
  return t.has(key) ? t(key, { account: plusgiroAccount ?? 'none' }) : reason
}

/**
 * The server's refusal of an account Nordea pays no bankgiro or plusgiro
 * number from. Its own sentence names the account to pay from, so a dialog
 * shows it where the account is picked.
 */
export const PLUSGIRO_ACCOUNT_REQUIRED = 'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED'

export class PaymentsClientError extends Error {
  constructor(
    readonly body: unknown,
    readonly status: number,
  ) {
    super(`payments request failed (${status})`)
    this.name = 'PaymentsClientError'
  }

  get code(): string | null {
    const code = (this.body as { error?: { code?: unknown } } | null)?.error?.code
    return typeof code === 'string' ? code : null
  }
}

/** Native worker refusals and provider refusals share the same translated vocabulary. */
export function northmillFailureCode(error: unknown): string | null {
  if (!(error instanceof PaymentsClientError)) return null
  const body = error.body as { error?: string | { code?: string; details?: { provider_code?: string } } } | null
  const value = body?.error
  return typeof value === 'string' ? value : value?.details?.provider_code ?? value?.code ?? null
}

async function send<T>(input: string, init?: RequestInit): Promise<T> {
  const res = await fetch(input, {
    ...init,
    headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...(init?.headers ?? {}) },
  })
  let body: unknown = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  if (!res.ok) throw new PaymentsClientError(body, res.status)
  return (body as { data: T }).data
}

/** Bank payments sent and accounts used in a month, against the monthly cap (GET /api/payments/usage). */
export interface BankPaymentsUsage {
  period: string
  payments_sent: number
  accounts_used: number
  /** What the month includes; also the cap unless extra payments are billed. */
  included_payments: number
  included_accounts: number
  /** The hard stop. Absent from servers before usage billing (then included_payments). */
  cap_payments?: number
  /** Whether payments above included_payments are offered at unit_price_ore: the company has a payer, so Fler betalningar opens them. */
  extra_offered?: boolean
  /** Whether the charge is open: payments above included_payments are billed instead of refused. */
  billed_above_included?: boolean
  /** Whether more would be offered with a subscription of its own: the company has none. */
  subscription_required?: boolean
  /** Whether more will be offered once the company's subscription, started during the trial, has its first charge. */
  subscription_starting?: boolean
  /** The byrå that pays for the company, when one does: its people open the charge. */
  byra_name?: string
  /** Öre exkl. moms per payment above included_payments. */
  unit_price_ore?: number
  /** Payments the month still takes. Absent from servers before the cap. */
  remaining_payments?: number
  /** Approved and waiting for a signature (Att signera). Absent from servers before it was counted: read as 0. */
  payments_waiting?: number
  extra_payments: number
  extra_accounts: number
}

export function fetchBankPaymentsUsage(period?: string): Promise<BankPaymentsUsage> {
  return send<BankPaymentsUsage>(period ? `/api/payments/usage?period=${encodeURIComponent(period)}` : '/api/payments/usage')
}

/** What the month still takes, from a usage answer of any server version. */
export function remainingBankPayments(usage: BankPaymentsUsage): number {
  return usage.remaining_payments ?? Math.max(0, usage.included_payments - usage.payments_sent)
}

/**
 * Room for NEW payments this month: what remains, less the payments already
 * approved and waiting for a signature, which take their room when they are
 * signed. The signing of those very payments reads remainingBankPayments.
 */
export function roomForNewBankPayments(usage: BankPaymentsUsage): number {
  return Math.max(0, remainingBankPayments(usage) - (usage.payments_waiting ?? 0))
}

/** A usage read before packs were bought, with the cap they raised it to (null stays null). */
export function withIncludedPayments(usage: BankPaymentsUsage | null, included: number): BankPaymentsUsage | null {
  if (!usage) return null
  return {
    ...usage,
    included_payments: included,
    remaining_payments: Math.max(0, included - usage.payments_sent),
    extra_payments: Math.max(0, usage.payments_sent - included),
  }
}

/** A refusal at the cap, with the cap packs bought since raised it to (null stays null). */
export function withIncludedRefusal(refusal: BankPaymentsAllowanceRefusal | null, included: number): BankPaymentsAllowanceRefusal | null {
  return refusal ? { ...refusal, included, remaining: Math.max(0, included - refusal.used) } : null
}

/** A signing refused at the monthly cap (BANK_PAYMENTS_ALLOWANCE_EXCEEDED): the numbers the refusal carries. */
export type BankPaymentsAllowanceRefusal = BankPaymentsAllowanceDetails

/** The cap's numbers when `error` is that refusal; null for anything else. */
export function allowanceRefusalOf(error: unknown): BankPaymentsAllowanceRefusal | null {
  if (!(error instanceof PaymentsClientError) || error.code !== 'BANK_PAYMENTS_ALLOWANCE_EXCEEDED') return null
  const details = (error.body as { error?: { details?: Partial<BankPaymentsAllowanceRefusal> } } | null)?.error?.details
  if (!details || typeof details.period !== 'string' || typeof details.used !== 'number' || typeof details.included !== 'number') return null
  return {
    period: details.period,
    used: details.used,
    included: details.included,
    cap: typeof details.cap === 'number' ? details.cap : details.included,
    extra_offered: details.extra_offered === true,
    billed: details.billed === true,
    subscription_required: details.subscription_required === true,
    subscription_starting: details.subscription_starting === true,
    unit_price_ore: typeof details.unit_price_ore === 'number' ? details.unit_price_ore : 0,
    ...(typeof details.byra_name === 'string' ? { byra_name: details.byra_name } : {}),
    remaining: typeof details.remaining === 'number' ? details.remaining : Math.max(0, details.included - details.used),
    requested: typeof details.requested === 'number' ? details.requested : 0,
  }
}

/**
 * The signing a refused start left its payments in (details.signing), when
 * the start moved them and they did not go back to approved: held with an
 * unknown outcome, refused by the bank, or waiting unsigned at the bank. The
 * same start can then only be refused again (crm#1357). So can a start again
 * the bank refused for good (PAYMENT_SIGNING_NOT_REPEATABLE), whose signing
 * is stopped. Null for any other refusal, after which the same start may be
 * tried again.
 */
export function signingOfRefusedStart(error: unknown): SigningView | null {
  if (!(error instanceof PaymentsClientError)) return null
  const signing = (error.body as { error?: { details?: { signing?: Partial<SigningView> | null } } } | null)?.error?.details?.signing
  if (!signing || typeof signing.batch_id !== 'string' || typeof signing.status !== 'string' || !Array.isArray(signing.orders)) return null
  return signing as SigningView
}

/** The company's bank payment packs and whether this person may buy more (GET /api/billing/payment-packs). */
export function fetchPaymentPacks(): Promise<PaymentPacksView> {
  return send<PaymentPacksView>('/api/billing/payment-packs')
}

/** What POST /api/billing/payment-packs answers: the cap now, and a decrease waiting for the period end. */
export interface PaymentPacksSet {
  included_payments: number
  scheduled: ScheduledPacks | null
}

/** Set the packs (the total wanted). More take effect now and are charged now; fewer at the period end. Owner only. */
export function setPaymentPacks(packs: number): Promise<PaymentPacksSet> {
  return send<PaymentPacksSet>('/api/billing/payment-packs', { method: 'POST', body: JSON.stringify({ packs }) })
}

/** What Fler betalningar did: opened the charge at once (with the month's usage after it), or sent a request an operator answers. */
export interface BankPaymentsMoreResult {
  request_id: string
  created_at: string
  /** Absent from servers before the charge could open itself: read as a request. */
  opened?: boolean
  /** Who was mailed the request when nothing opened: the byrå that pays, or support. */
  asked?: 'deciders' | 'support'
  usage?: BankPaymentsUsage
}

/**
 * Fler betalningar (POST /api/payments/allowance-requests): a company with a
 * payer opens the charge at the price the dialog stated; any other company's
 * request is mailed to support and an operator answers.
 */
export function requestMoreBankPayments(input: { monthlyPaymentsWanted: number | null; message: string | null }): Promise<BankPaymentsMoreResult> {
  return send<BankPaymentsMoreResult>('/api/payments/allowance-requests', {
    method: 'POST',
    body: JSON.stringify({ monthly_payments_wanted: input.monthlyPaymentsWanted, message: input.message }),
  })
}

export function fetchPaymentsAvailability(): Promise<PaymentsAvailability> {
  return send<PaymentsAvailability>('/api/payments/availability')
}

/**
 * The readiness of a payment from one account (the payment dialog's choice),
 * derived by the same rule the server answers for the whole company
 * (lib/payments/orders/readiness). An account without a context reads as
 * corporate, as the signing does.
 */
export function paymentReadinessFor(availability: PaymentsAvailability, account: PayableAccount | null): PaymentsReadiness {
  return paymentsReadiness({
    available: availability.available,
    accounts: account ? [{ provider: account.provider, payable: account.payable, account_context: account.account_context ?? 'corporate' }] : [],
    verification: availability.verification ?? null,
  })
}

/** `refresh` asks the provider even when the stored answer is fresh: the poll while a form is open. */
export function fetchCompanyVerification(options: { refresh?: boolean } = {}): Promise<CompanyVerification> {
  return send<CompanyVerification>(options.refresh ? '/api/payments/verification?refresh=1' : '/api/payments/verification')
}

/** `handoff` when the link is for a firmatecknare (mailed or copied for them): the state then reads awaiting_signatory. */
export function startCompanyVerification(options: { handoff?: boolean } = {}): Promise<StartedVerification> {
  return send<StartedVerification>('/api/payments/verification', { method: 'POST', body: JSON.stringify({ handoff: options.handoff === true }) })
}

export function listPaymentOrders(
  params: { status?: PaymentOrderStatus[]; supplierInvoiceId?: string; salaryRunId?: string } = {},
): Promise<PaymentOrder[]> {
  const search = new URLSearchParams()
  if (params.status?.length) search.set('status', params.status.join(','))
  if (params.supplierInvoiceId) search.set('supplier_invoice_id', params.supplierInvoiceId)
  if (params.salaryRunId) search.set('salary_run_id', params.salaryRunId)
  const query = search.toString()
  return send<PaymentOrder[]>(`/api/payments/orders${query ? `?${query}` : ''}`)
}

/** The dry run of a prepare: every rule, no draft. The dialog's preview. */
export function previewPaymentOrders(input: {
  supplierInvoiceIds: string[]
  cashAccountId: string
  executionDate: string | null
  useStatedPayeeFor?: string[]
}): Promise<PreparedPreview> {
  return send<PreparedPreview>('/api/payments/orders', {
    method: 'POST',
    body: JSON.stringify({
      supplier_invoice_ids: input.supplierInvoiceIds,
      cash_account_id: input.cashAccountId,
      execution_date: input.executionDate,
      use_stated_payee_for: input.useStatedPayeeFor,
      dry_run: true,
    }),
  })
}

export function preparePaymentOrders(input: {
  supplierInvoiceIds: string[]
  cashAccountId: string
  executionDate: string | null
  useStatedPayeeFor?: string[]
}): Promise<PreparedOrders> {
  return send<PreparedOrders>('/api/payments/orders', {
    method: 'POST',
    body: JSON.stringify({
      supplier_invoice_ids: input.supplierInvoiceIds,
      cash_account_id: input.cashAccountId,
      execution_date: input.executionDate,
      use_stated_payee_for: input.useStatedPayeeFor,
    }),
  })
}

/** One declaration in a payment of everything due on a day. */
export interface SkattekontoDueDatePart {
  source: 'vat_declaration' | 'agi'
  /** The declaration's period label: YYYY-MM, YYYY-QN, or the räkenskapsår. */
  period: string
  amount: number
}

/**
 * The declaration a skattekonto payment is named from: a momsdeklaration by
 * its period, the AGI of a month, or every declaration due on a day
 * (lib/payments/orders/skattekonto-sources).
 */
export type SkattekontoPaymentSourceInput =
  | { source: 'vat_declaration'; period_type: 'monthly' | 'quarterly' | 'yearly'; year: number; period: number; fiscal_period_id?: string }
  | { source: 'agi'; year: number; month: number }
  | { source: 'due_date'; due_date: string }

/** What the declaration asks for, as the server read it. */
export interface SkattekontoPaymentSourceDue {
  kind: 'vat_declaration' | 'agi'
  tax_period: string
  /** Signed: ruta 49 (negative = to get back), or the AGI's skatt + avgifter. */
  declared: number
  due_date: string | null
  filed: boolean
  paid_at: string | null
}

/** The dry run of a payment in to the skattekonto: what would be paid, from where, when and with which OCR. */
export interface SkattekontoPaymentPreview {
  cash_account_id: string
  debtor: { bank_name: string | null; bic: string | null }
  amount: number
  currency: string
  requested_execution_date: string
  /** The first day the paying bank takes: today's banking day from Northmill, the next one from another bank. */
  earliest_execution_date?: string
  /** The day asked for when it was no banking day the bank takes. */
  date_moved_from: string | null
  /** What the skattekonto lacks: for the next charge, or the debt of a saldo below zero; null when nothing is due. */
  due: { kind: 'charge' | 'negative_balance'; date: string; charge: number; balance: number | null; amount: number } | null
  payee: { type: 'bankgiro'; label: string; name: string }
  reference: { type: 'ocr'; value: string }
  warnings: SkattekontoPaymentWarning[]
  /** What a bank row says is paid already: the payment's amount, or another it holds or pays towards. Absent when none is, and from servers before it. */
  looks_paid?: SkattekontoAmountPaid[]
  /** Always 0 since crm#1485: a same-day order nobody signed is added to (merges_into), never replaced. */
  replaces_drafts: number
  /** The same day's order nobody signed yet that this amount is added to: its amount now and the total after. */
  merges_into?: { payment_order_id: string; status: string; amount: number; total: number }
  /** The declaration paid, when the payment is named from one (or pays the one declaration due on the day). */
  source: SkattekontoPaymentSourceDue | null
  /** With source due_date: what the payment consists of, and the declarations due that day left out. */
  combined?: {
    due_date: string
    total: number
    components: SkattekontoDueDatePart[]
    excluded: Array<{
      source: 'vat_declaration' | 'agi'
      period: string
      declared: number
      reason: 'refund' | 'zero' | 'already_paid' | 'period_not_ended'
    }>
  }
  /** With a declaration: the saldo Skatteverket last reported, as information (never netted). */
  balance: { saldo: number; fetched_at: string | null } | null
}

export interface PreparedSkattekontoPayment {
  order: PaymentOrder
  warnings: SkattekontoPaymentWarning[]
  looks_paid?: SkattekontoAmountPaid[]
  replaced_draft_ids: string[]
}

interface SkattekontoPaymentInput {
  cashAccountId: string
  amount: number | null
  executionDate: string | null
  /** The declaration paid; omitted, the next charge on the synced skattekonto. */
  source?: SkattekontoPaymentSourceInput | null
}

function skattekontoPaymentBody(input: SkattekontoPaymentInput & { idempotencyKey?: string }, dryRun: boolean) {
  return JSON.stringify({
    cash_account_id: input.cashAccountId,
    amount: input.amount,
    execution_date: input.executionDate,
    ...(input.source ?? {}),
    idempotency_key: input.idempotencyKey,
    ...(dryRun ? { dry_run: true } : {}),
  })
}

/** The dry run of a payment in to the skattekonto: every rule, nothing written. The dialog's preview. */
export function previewSkattekontoPayment(input: SkattekontoPaymentInput): Promise<SkattekontoPaymentPreview> {
  return send<SkattekontoPaymentPreview>('/api/payments/orders/skattekonto', { method: 'POST', body: skattekontoPaymentBody(input, true) })
}

/** A draft payment in to the skattekonto, to be approved and signed like a supplier payment. idempotencyKey: one per preview, so a second send returns the same payment instead of adding to it. */
export function prepareSkattekontoPayment(input: SkattekontoPaymentInput & { idempotencyKey: string }): Promise<PreparedSkattekontoPayment> {
  return send<PreparedSkattekontoPayment>('/api/payments/orders/skattekonto', { method: 'POST', body: skattekontoPaymentBody(input, false) })
}

/** A warning on a salary run paid through the bank (lib/salary/payment/pay-via-bank). */
export interface SalaryBankPaymentWarning {
  code: 'after_payday' | 'date_moved'
  payday?: string
  from?: string
  to?: string
}

/** The dry run of a salary run paid through the bank: who is paid what, from where and when. */
export interface SalaryBankPaymentPreview {
  salary_run_id: string
  period: string
  payment_date: string | null
  cash_account_id: string
  debtor: { bank_name: string | null; bic: string | null }
  currency: string
  requested_execution_date: string
  /** The day asked for when it was no banking day the bank takes. */
  date_moved_from: string | null
  /** The message each employee sees on the payment. */
  reference: string
  payees: Array<{
    employee_id: string
    name: string
    masked_account: string
    amount: number
    known_account: boolean
    /** The day the same amount left the paying account around payday: the salary may be paid already. Absent from servers before it. */
    left_account_on?: string | null
  }>
  total: number
  zero_payouts: number
  /** Employees whose payment is already approved, at the bank or executed: left out. */
  in_payment: number
  /** Drafts of the run nobody approved, replaced by this preparation. */
  replaces_drafts: number
  /** Set when the person must confirm the salaries were not paid another way (a paid or booked run, or a payment file). */
  confirmation_required: { status: string; payment_file_generated_at: string | null } | null
  /**
   * A correction run (rättelsekörning): every amount is the difference against
   * the run it corrects, and an employee it overpaid is left out and named here.
   */
  correction: {
    corrects_run_id: string
    overpaid: Array<{ employee_id: string; name: string; amount: number }>
  } | null
  warnings: SalaryBankPaymentWarning[]
}

export interface PreparedSalaryBankPayment {
  orders: PaymentOrder[]
  replaced_draft_ids: string[]
  warnings: SalaryBankPaymentWarning[]
  total: number
}

export interface SalaryBankPaymentInput {
  salaryRunId: string
  cashAccountId: string
  executionDate: string | null
  confirmedUnpaid: boolean
}

function salaryBankPaymentBody(input: SalaryBankPaymentInput, dryRun: boolean) {
  return JSON.stringify({
    cash_account_id: input.cashAccountId,
    execution_date: input.executionDate,
    confirmed_unpaid: input.confirmedUnpaid,
    ...(dryRun ? { dry_run: true } : {}),
  })
}

/** The dry run of paying a salary run through the bank: every rule, nothing written. The dialog's preview. */
export function previewSalaryBankPayment(input: SalaryBankPaymentInput): Promise<SalaryBankPaymentPreview> {
  return send<SalaryBankPaymentPreview>(`/api/salary/runs/${input.salaryRunId}/payment/pay-via-bank`, {
    method: 'POST',
    body: salaryBankPaymentBody(input, true),
  })
}

/** One draft payment per employee with a payout, to be approved and signed like supplier payments. */
export function prepareSalaryBankPayment(input: SalaryBankPaymentInput): Promise<PreparedSalaryBankPayment> {
  return send<PreparedSalaryBankPayment>(`/api/salary/runs/${input.salaryRunId}/payment/pay-via-bank`, {
    method: 'POST',
    body: salaryBankPaymentBody(input, false),
  })
}

/** Whether the payments prepared are the ones the person was shown: the same employees, with the same amounts. */
export function madeAsShown(shown: SalaryBankPaymentPreview['payees'], made: ReadonlyArray<Pick<PaymentOrder, 'employee_id' | 'amount'>>): boolean {
  const amounts = new Map(shown.map((payee) => [payee.employee_id, payee.amount]))
  return made.length === amounts.size && made.every((order) => order.employee_id && equalOre(Number(order.amount), amounts.get(order.employee_id) ?? NaN))
}

export function approvePaymentOrders(input: {
  orderIds: string[]
  confirmedPayeeInvoiceIds: string[]
  /** Orders without an invoice (a manual payment) whose new account the person confirmed. */
  confirmedPayeeOrderIds?: string[]
  confirmedTransferDigests?: Record<string, string>
}): Promise<{ approved: string[] }> {
  return send<{ approved: string[] }>('/api/payments/orders/approve', {
    method: 'POST',
    body: JSON.stringify({
      order_ids: input.orderIds,
      confirmed_payee_invoice_ids: input.confirmedPayeeInvoiceIds,
      ...(input.confirmedPayeeOrderIds?.length ? { confirmed_payee_order_ids: input.confirmedPayeeOrderIds } : {}),
      confirmed_transfer_digests: input.confirmedTransferDigests,
    }),
  })
}

/** A payment a person enters by hand under Betalningar (POST /api/payments/orders/manual). */
export interface ManualPaymentInput {
  cashAccountId: string
  amount: number
  executionDate: string | null
  payee: { type: 'bankgiro' | 'plusgiro' | 'bank_account'; number?: string; clearing?: string; account?: string; name: string }
  message: string
  counterAccount: string
  /** One per opened form: a second send of the same form returns the same draft. */
  idempotencyKey: string
}

export interface PreparedManualPayment {
  order: PaymentOrder
  warnings: Array<{ code: 'date_moved'; from: string; to: string }>
}

export function prepareManualPayment(input: ManualPaymentInput): Promise<PreparedManualPayment> {
  return send<PreparedManualPayment>('/api/payments/orders/manual', {
    method: 'POST',
    body: JSON.stringify({
      cash_account_id: input.cashAccountId,
      amount: input.amount,
      execution_date: input.executionDate,
      payee: input.payee,
      message: input.message,
      counter_account: input.counterAccount,
      idempotency_key: input.idempotencyKey,
    }),
  })
}

/** An employee's utlägg paid through the bank, from the Utlägg page (POST /api/payments/orders/expense-payout). */
export interface ExpensePayoutPaymentInput {
  claimIds: string[]
  cashAccountId: string
  executionDate: string | null
  /** The message the employee sees; "Utlägg" when empty. */
  message: string | null
  /** One per opened form: a second send of the same form returns the same draft. */
  idempotencyKey: string
}

export function prepareExpensePayoutPayment(input: ExpensePayoutPaymentInput): Promise<PreparedManualPayment> {
  return send<PreparedManualPayment>('/api/payments/orders/expense-payout', {
    method: 'POST',
    body: JSON.stringify({
      claim_ids: input.claimIds,
      cash_account_id: input.cashAccountId,
      execution_date: input.executionDate,
      message: input.message,
      idempotency_key: input.idempotencyKey,
    }),
  })
}

export function unapprovePaymentOrders(orderIds: string[]): Promise<{ unapproved: string[] }> {
  return send<{ unapproved: string[] }>('/api/payments/orders/unapprove', {
    method: 'POST',
    body: JSON.stringify({ order_ids: orderIds }),
  })
}

export function cancelPaymentOrder(
  orderId: string,
  options: { releaseUnsigned?: boolean } = {},
): Promise<{ cancelled: boolean; status: string; released_unsigned?: boolean }> {
  return send<{ cancelled: boolean; status: string; released_unsigned?: boolean }>(`/api/payments/orders/${orderId}/cancel`, {
    method: 'POST',
    body: JSON.stringify(options.releaseUnsigned ? { release_unsigned: true } : {}),
  })
}

/**
 * Cancel a payment only while the bank does not have it, for the same to be
 * paid another way. One cancelled already is answered the same. With an
 * amount, only while it is to pay just that: somebody else may have added to it.
 */
export function cancelUnsentPaymentOrder(orderId: string, amount?: number): Promise<{ cancelled: boolean; status: string; amount: number }> {
  return send<{ cancelled: boolean; status: string; amount: number }>(`/api/payments/orders/${orderId}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ only_unsent: amount === undefined ? true : { amount } }),
  })
}

/**
 * The bank refused to cancel a payment it holds unsigned, and the order may be
 * released here instead (lib/payments/orders/lifecycle isReleasableUnsigned).
 */
export function isReleasableUnsignedRefusal(error: unknown): boolean {
  if (!(error instanceof PaymentsClientError) || error.code !== 'PAYMENT_CANCEL_UNSIGNED_REFUSED') return false
  const details = (error.body as { error?: { details?: { releasable?: unknown } } } | null)?.error?.details
  return details?.releasable === true
}

export type PaymentOrderResolution = { resolution: 'not_at_bank' } | { resolution: 'paid'; supplier_invoice_payment_id: string }

export function resolvePaymentOrder(orderId: string, resolution: PaymentOrderResolution): Promise<{ status: string }> {
  return send<{ status: string }>(`/api/payments/orders/${orderId}/resolve`, {
    method: 'POST',
    body: JSON.stringify(resolution),
  })
}

/** The Nordea Corporate Netbank logon id for a signing body, only when one was typed. */
export function psuAuthoriserBody(psuAuthoriserId: string | null | undefined): { psu_authoriser_id?: string } {
  return psuAuthoriserId ? { psu_authoriser_id: psuAuthoriserId } : {}
}

export function startSigning(input: { orderIds: string[]; method: SigningMethod; personalNumber: string | null; psuAuthoriserId?: string | null }): Promise<SigningView> {
  return send<SigningView>('/api/payments/signing', {
    method: 'POST',
    body: JSON.stringify({ order_ids: input.orderIds, method: input.method, personal_number: input.personalNumber, ...psuAuthoriserBody(input.psuAuthoriserId) }),
  })
}

export function restartSigning(input: { batchId: string; method: SigningMethod; personalNumber: string | null; psuAuthoriserId?: string | null }): Promise<SigningView> {
  return send<SigningView>(`/api/payments/signing/${input.batchId}/restart`, {
    method: 'POST',
    body: JSON.stringify({ method: input.method, personal_number: input.personalNumber, ...psuAuthoriserBody(input.psuAuthoriserId) }),
  })
}

/** The other signatory's BankID for a signing the bank holds for them: the poll follows it as any signing. */
export function startSecondSignature(input: { batchId: string; method: SigningMethod; personalNumber: string | null; psuAuthoriserId?: string | null }): Promise<SigningView> {
  return send<SigningView>(`/api/payments/signing/${input.batchId}/second-signature`, {
    method: 'POST',
    body: JSON.stringify({ method: input.method, personal_number: input.personalNumber, ...psuAuthoriserBody(input.psuAuthoriserId) }),
  })
}

export function pollSigning(input: { batchId: string; personalNumber: string | null; psuAuthoriserId?: string | null }, signal?: AbortSignal): Promise<SigningView> {
  return send<SigningView>(`/api/payments/signing/${input.batchId}/poll`, {
    method: 'POST',
    body: JSON.stringify({ personal_number: input.personalNumber, ...psuAuthoriserBody(input.psuAuthoriserId) }),
    signal,
  })
}

export async function fetchSupplierInvoicePayments(supplierInvoiceId: string): Promise<SupplierInvoicePaymentRow[]> {
  const invoice = await send<{ payments?: SupplierInvoicePaymentRow[] }>(`/api/supplier-invoices/${supplierInvoiceId}`)
  return invoice.payments ?? []
}

// Bankgiro Lookup (premium, behind OPENPAYMENTS_BANKGIRO_LOOKUP on the server):
// the name Bankgirot has registered for a giro, and the company's own giros.

export type CreditorLookupReason = 'premium_not_enabled' | 'provider_refused' | 'not_found' | 'invalid_number' | 'org_number_missing'

/** GET /api/payments/creditor-lookup with a giro: flat, `enabled` false means the installation never asks. */
export interface CreditorLookupResult {
  enabled: boolean
  available: boolean
  reason: CreditorLookupReason | null
  creditor_name: string | null
  /** With an OCR: whether the creditor accepts it; null when nothing was checked. */
  ocr_valid: boolean | null
  warnings: Array<{ code: string; text: string | null }>
}

export interface RegisteredGiroNumber {
  number: string
  type: 'bankgiro' | 'plusgiro'
  name: string | null
}

export interface CompanyGiroNumbersResult {
  enabled: boolean
  available: boolean
  reason: CreditorLookupReason | null
  giro_numbers: RegisteredGiroNumber[]
}

/** Whether the premium lookups are switched on, without asking anything: the probe form of the route. */
export async function probeCreditorLookup(): Promise<boolean> {
  const answer = await send<{ enabled: boolean }>('/api/payments/creditor-lookup')
  return answer.enabled === true
}

export function lookupCreditorName(input: { giro: string; type: 'bankgiro' | 'plusgiro'; ocr?: string | null; invoiceRef?: string | null }): Promise<CreditorLookupResult> {
  const search = new URLSearchParams({ giro: input.giro, type: input.type })
  if (input.ocr) search.set('ocr', input.ocr)
  else if (input.invoiceRef) search.set('invoice_ref', input.invoiceRef)
  return send<CreditorLookupResult>(`/api/payments/creditor-lookup?${search.toString()}`)
}

export function fetchCompanyGiroNumbers(): Promise<CompanyGiroNumbersResult> {
  return send<CompanyGiroNumbersResult>('/api/payments/giro-numbers')
}

/** The giro of a payment order as the lookup takes it, or null for a bank account or IBAN payee (Bankgirot registers neither). */
export function orderGiroForLookup(order: Pick<PaymentOrder, 'payee_type' | 'payee_bankgiro' | 'payee_plusgiro'>): { giro: string; type: 'bankgiro' | 'plusgiro' } | null {
  if (order.payee_type === 'bankgiro' && order.payee_bankgiro) return { giro: order.payee_bankgiro, type: 'bankgiro' }
  if (order.payee_type === 'plusgiro' && order.payee_plusgiro) return { giro: order.payee_plusgiro, type: 'plusgiro' }
  return null
}

/**
 * "BG 5050-1055", "PG 123456-7", "1234 567890" or an IBAN: the account a payment goes to. An employee's
 * account shows its last four digits only (8327-****7890): a Nordea personkonto is the personnummer.
 */
export function payeeLabel(
  order: Pick<PaymentOrder, 'payee_type' | 'payee_bankgiro' | 'payee_plusgiro' | 'payee_clearing' | 'payee_account' | 'payee_iban'> & {
    payee_source?: PaymentOrder['payee_source']
    payee_name?: string
  },
): string {
  switch (order.payee_type) {
    case 'own_account':
      return order.payee_name ?? ''
    case 'bankgiro': {
      const bg = order.payee_bankgiro ?? ''
      return bg.length > 4 ? `BG ${bg.slice(0, -4)}-${bg.slice(-4)}` : `BG ${bg}`
    }
    case 'plusgiro': {
      const pg = order.payee_plusgiro ?? ''
      return pg.length > 1 ? `PG ${pg.slice(0, -1)}-${pg.slice(-1)}` : `PG ${pg}`
    }
    case 'bank_account':
      if (order.payee_source === 'employee') return `${order.payee_clearing ?? ''}-****${(order.payee_account ?? '').slice(-4)}`
      return `${order.payee_clearing ?? ''} ${order.payee_account ?? ''}`.trim()
    case 'iban':
      return order.payee_iban ?? ''
  }
}

/** The reference a payment carries, as the app writes it: "OCR 4400112233", or the message as it is sent. */
export function paymentReferenceLabel(type: PaymentOrder['reference_type'], reference: string): string {
  return type === 'ocr' ? `OCR ${reference}` : reference
}

/** An order with a recorded provider cannot be signed through another provider's availability. */
export function paymentOrderProviderAvailable(
  order: Pick<PaymentOrder, 'provider'>, availability: Pick<PaymentsAvailability, 'available' | 'provider'> | null, northmill = false,
): boolean {
  if (order.provider === 'northmill') return northmill || availability?.available === true && availability.provider === 'northmill'
  return availability?.available === true && (!order.provider || order.provider === availability.provider)
}

/** Existing native payments can reopen the bank connection for status reads and cancellation. */
export function northmillReconnectAvailable(order: Pick<PaymentOrder, 'provider' | 'status'>): boolean {
  return order.provider === 'northmill' && (order.status === 'submitted' || order.status === 'accepted')
}

/** Close the signed-in user's own open bank login, so another can start. */
export async function closeNorthmillLogin(): Promise<void> {
  await send('/api/payments/northmill/session', { method: 'DELETE' })
}

/** A savings withdrawal is submitted without a BankID of its own, so it is never signed together with others. */
export function northmillSignsAlone(order: Pick<PaymentOrder, 'provider' | 'transfer_snapshot'>): boolean {
  return order.provider === 'northmill' && Boolean(order.transfer_snapshot?.from.native_ocr)
}

/** The day a payment is made. A savings withdrawal has none until it is signed: it is made at once. */
export function paymentOrderDay(order: Pick<PaymentOrder, 'provider' | 'transfer_snapshot' | 'requested_execution_date' | 'signed_at'>): string | null {
  if (!northmillSignsAlone(order)) return order.requested_execution_date
  return order.signed_at ? todayIsoStockholm(new Date(order.signed_at)) : null
}

/** The bank's answer needs a login that is closed, expired or used for something else. */
export function northmillLoginNeeded(code: string | null): boolean {
  return code !== null && ['NORTHMILL_LOGIN_REQUIRED', 'NOT_FOUND', 'EXPIRED', 'PAYMENT_NOT_READY', 'BANK_AUTHENTICATION_REQUIRED'].includes(code)
}

/** The name the list shows for an order: the supplier, then the invoice number. */
export function orderInvoiceLabel(order: PaymentOrder): string {
  const supplier = order.supplier_invoice?.supplier?.name ?? order.payee_name
  const number = order.supplier_invoice?.supplier_invoice_number
  return number ? `${supplier} ${number}` : supplier
}

// Shared with the bank reading consents (components/bankid); re-exported so
// the signing flow's import keeps working.
export { bankIdAutostartHref } from '@/components/bankid/autostart'

/** Hide cancelled entries; the original instruction and events remain stored. */
export function archivePaymentOrders(orderIds: string[]): Promise<{ archived: string[] }> {
  return send('/api/payments/orders/archive', { method: 'POST', body: JSON.stringify({ order_ids: orderIds }) })
}
