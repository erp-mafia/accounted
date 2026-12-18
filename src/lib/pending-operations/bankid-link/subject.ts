/**
 * What a BankID link decides, read fresh on every request: the proposal, the
 * company, and what deciding it means today. For a supplier's new bank
 * details (confirm_supplier_payee): the supplier, the invoice and both
 * accounts in full, as Accounted's own invoice page shows them
 * (payeeKeyLabel). For draft bank payments to an account nobody confirmed
 * (approve_payment_orders_new_payee): each payment's payee, account, amount,
 * currency, paying account and day, as the payment orders hold them; an
 * employee's account never in full to anyone holding the link, on the page
 * or in the BankID text (masksPayeeAccount), as on Betalningar. The page, the
 * text the BankID app shows and the data the signature binds are all built
 * from this, so the person approves exactly what is true when they sign
 * (./decide.ts refuses a signature of anything else); the signature binds
 * every account in full.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { isUuid } from '@/lib/invariants/uuid'
import { roundOre } from '@/lib/money'
import { bankDayFor, changedSinceStaged, type StagedOrderPin } from '@/lib/payments/orders/lifecycle'
import {
  invoiceNumberOf,
  masksPayeeAccount,
  ordersByPayeeAccount,
  payeeAccountInBankIdText,
  payeeAccountShown,
  payingAccountOf,
  PERSON_PAYMENT_APPROVAL_TYPE,
  personApprovalReason,
  readPersonApprovalOrders,
  type PayingAccount,
  type PersonApprovalOrderRow,
  type PersonApprovalReason,
} from '@/lib/payments/orders/person-approval'
import { paymentOrderPayeeKey } from '@/lib/payments/payee-change'
import { readInvoicePayee } from '@/lib/payments/payee-alerts'
import { markdownSafe } from '@/lib/signing/visible-data'
import { signingSenderBrand } from '@/lib/signing/brand'
import { formatCurrency } from '@/lib/utils'
import { servesBankIdLink, type BankIdLinkDecision, type BankIdLinkRow } from './links'

export interface BankIdLinkOperation {
  id: string
  company_id: string
  operation_type: string
  status: string
  params: Record<string, unknown>
  created_at: string
  actor_type: string | null
  actor_label: string | null
  user_id: string | null
}

const OPERATION_COLUMNS = 'id, company_id, operation_type, status, params, created_at, actor_type, actor_label, user_id'

/**
 * Why a link can decide nothing (more): the proposal moved on, there is
 * nothing left to decide, or what it proposes changed since it was staged.
 */
export type BankIdLinkClosedReason = 'approved' | 'rejected' | 'nothing_to_decide' | 'changed' | 'other'

interface DecisionSubjectBase {
  operation: BankIdLinkOperation
  companyName: string
  /** Null while the link can decide; else why not. */
  closed: BankIdLinkClosedReason | null
}

export interface PayeeDecisionSubject extends DecisionSubjectBase {
  kind: 'supplier_payee'
  /** The invoice and the supplier it is from now: the signature binds both. */
  supplierInvoiceId: string | null
  supplierId: string | null
  supplierName: string
  invoiceNumber: string | null
  arrivalNumber: number | null
  total: number | null
  currency: string
  dueDate: string | null
  /** The supplier card's payment account in full, or null when the card has none. */
  cardAccount: string | null
  /** The account the invoice states, in full. */
  invoiceAccount: string | null
  /** The invoice's account as a key: what the decision is recorded for. */
  invoiceAccountKey: string | null
  /** The proposal puts the account on the supplier card (update_supplier_card, default yes). */
  updatesSupplierCard: boolean
}

/** One payment of a person's approval, as the payment order holds it now. */
export interface PaymentDecisionOrder {
  paymentOrderId: string
  supplierInvoiceId: string | null
  invoiceNumber: string | null
  payeeName: string
  /**
   * The account as the BankID text names it (payeeAccountInBankIdText):
   * anyone holding the link can read that text, so an employee's by its
   * clearing number and last four digits, without asterisks; any other in
   * full.
   */
  payeeAccountInText: string | null
  /**
   * The account as the page shows it to anyone holding the link: an
   * employee's masked as every agent read masks it (payeeAccountShown), any
   * other in full.
   */
  payeeAccountOnPage: string | null
  /** False for an employee's account, which the link never shows in full: the page says where it is shown whole. */
  accountInFull: boolean
  /** The account as a key, in full: what the signature binds. */
  payeeKey: string | null
  payeeCheck: string
  reason: PersonApprovalReason
  amount: number
  currency: string
  cashAccountId: string | null
  /** The paying account as the page names it (the IBAN masked). */
  payingAccount: PayingAccount
  /** The paying account's IBAN in full: the signature binds it, the BankID text names its last four digits. */
  payingIban: string | null
  /**
   * The day it is paid on: for a draft awaiting the decision, the banking day
   * it gets when approved today (bankDayFor); once approved or further, the
   * day the order holds, which the approval already moved.
   */
  executionDate: string | null
}

export interface PaymentOrdersDecisionSubject extends DecisionSubjectBase {
  kind: 'payment_orders'
  /** In the order the proposal names them; only those found. */
  orders: PaymentDecisionOrder[]
  /** Null when the payments are in more than one currency. */
  totalAmount: number | null
  currency: string | null
}

export type DecisionSubject = PayeeDecisionSubject | PaymentOrdersDecisionSubject

type SubjectRead = { ok: true; subject: DecisionSubject } | { ok: false; reason: 'operation_missing' }

/** How a proposal that is no longer pending closes its link; null while it is pending. */
function closedByStatus(status: string): BankIdLinkClosedReason | null {
  if (status === 'committed') return 'approved'
  if (status === 'rejected') return 'rejected'
  return status === 'pending' ? null : 'other'
}

/** The proposal behind a link and what deciding it means today. */
export async function loadDecisionSubject(
  service: SupabaseClient,
  link: Pick<BankIdLinkRow, 'company_id' | 'pending_operation_id'>,
  now: number = Date.now(),
): Promise<SubjectRead> {
  const [{ data: opRow, error: opError }, { data: companyRow, error: companyError }] = await Promise.all([
    service.from('pending_operations').select(OPERATION_COLUMNS).eq('id', link.pending_operation_id).eq('company_id', link.company_id).maybeSingle(),
    service.from('companies').select('name').eq('id', link.company_id).maybeSingle(),
  ])
  if (opError) throw opError
  if (companyError) throw companyError
  const operation = (opRow as BankIdLinkOperation | null) ?? null
  if (!operation) return { ok: false, reason: 'operation_missing' }
  const companyName = (companyRow as { name: string | null } | null)?.name?.trim() || 'Företaget'
  if (operation.operation_type === PERSON_PAYMENT_APPROVAL_TYPE) {
    return { ok: true, subject: await loadPaymentOrdersSubject(service, link.company_id, operation, companyName, now) }
  }
  return { ok: true, subject: await loadPayeeSubject(service, link.company_id, operation, companyName) }
}

async function loadPayeeSubject(
  service: SupabaseClient,
  companyId: string,
  operation: BankIdLinkOperation,
  companyName: string,
): Promise<PayeeDecisionSubject> {
  const params = operation.params ?? {}
  const supplierInvoiceId = params.supplier_invoice_id
  const empty: PayeeDecisionSubject = {
    kind: 'supplier_payee',
    operation,
    companyName,
    supplierInvoiceId: null,
    supplierId: null,
    supplierName: '',
    invoiceNumber: null,
    arrivalNumber: null,
    total: null,
    currency: 'SEK',
    dueDate: null,
    cardAccount: null,
    invoiceAccount: null,
    invoiceAccountKey: null,
    updatesSupplierCard: params.update_supplier_card !== false,
    closed: 'other',
  }
  if (!servesBankIdLink(operation.operation_type) || !isUuid(supplierInvoiceId)) return empty

  const [read, { data: invoiceRow, error: invoiceError }] = await Promise.all([
    readInvoicePayee(service, companyId, supplierInvoiceId),
    service
      .from('supplier_invoices')
      .select('supplier_invoice_number, arrival_number, total, currency, due_date')
      .eq('id', supplierInvoiceId)
      .eq('company_id', companyId)
      .maybeSingle(),
  ])
  if (invoiceError) throw invoiceError
  if (!read.ok) return empty
  const view = read.view
  const invoice = invoiceRow as {
    supplier_invoice_number: string | null
    arrival_number: number | null
    total: number | string | null
    currency: string | null
    due_date: string | null
  } | null
  const decidable = Boolean(view.alert && view.new_payee_key)
  return {
    kind: 'supplier_payee',
    operation,
    companyName,
    supplierInvoiceId,
    supplierId: view.supplier_id,
    supplierName: view.supplier_name,
    invoiceNumber: invoice?.supplier_invoice_number?.trim() || null,
    arrivalNumber: invoice?.arrival_number ?? null,
    total: invoice?.total == null ? null : Number(invoice.total),
    currency: invoice?.currency || 'SEK',
    dueDate: invoice?.due_date ?? null,
    cardAccount: view.old_payee,
    invoiceAccount: view.new_payee,
    invoiceAccountKey: view.new_payee_key,
    updatesSupplierCard: params.update_supplier_card !== false,
    closed: closedByStatus(operation.status) ?? (decidable ? null : 'nothing_to_decide'),
  }
}

/** The pins a proposal was staged with (payment-orders.request-approval's pinParams); null when it carries none. */
function stagedPins(params: Record<string, unknown>): StagedOrderPin[] | null {
  const pins = params.expected_orders
  if (!Array.isArray(pins)) return null
  return pins.filter((pin): pin is StagedOrderPin => pin !== null && typeof pin === 'object' && typeof (pin as StagedOrderPin).payment_order_id === 'string')
}

/**
 * The payments of a person's approval as their orders hold them now. Closed
 * when an order is gone or no longer a draft (the approval is all or
 * nothing), when one changed since staging or would get another banking day
 * than the one the proposal showed (changedSinceStaged), and when they go to
 * more than one account (ordersByPayeeAccount), since the text says the
 * person checked the account: the commit refuses all of those, so a person
 * never signs what it would refuse.
 */
async function loadPaymentOrdersSubject(
  service: SupabaseClient,
  companyId: string,
  operation: BankIdLinkOperation,
  companyName: string,
  now: number,
): Promise<PaymentOrdersDecisionSubject> {
  const params = operation.params ?? {}
  const ids = Array.isArray(params.payment_order_ids) ? [...new Set(params.payment_order_ids.filter(isUuid))] : []
  const empty: PaymentOrdersDecisionSubject = { kind: 'payment_orders', operation, companyName, orders: [], totalAmount: null, currency: null, closed: 'other' }
  if (ids.length === 0) return empty
  const { rows, error } = await readPersonApprovalOrders(service, companyId, ids)
  if (error) throw error
  const byId = new Map(rows.map((row) => [row.id, row]))
  const found = ids.map((id) => byId.get(id)).filter((row): row is PersonApprovalOrderRow => row !== undefined)
  const today = todayIsoStockholm(new Date(now))
  const orders = found.map((row): PaymentDecisionOrder => ({
    paymentOrderId: row.id,
    supplierInvoiceId: row.supplier_invoice_id,
    invoiceNumber: invoiceNumberOf(row),
    payeeName: row.payee_name,
    payeeAccountInText: payeeAccountInBankIdText(row),
    payeeAccountOnPage: payeeAccountShown(row),
    accountInFull: !masksPayeeAccount(row),
    payeeKey: paymentOrderPayeeKey(row),
    payeeCheck: row.payee_check,
    reason: personApprovalReason(row),
    amount: roundOre(Number(row.amount)),
    currency: row.currency,
    cashAccountId: row.cash_account_id,
    payingAccount: payingAccountOf(row.debtor_snapshot),
    payingIban: row.debtor_snapshot?.iban ?? null,
    executionDate: row.status === 'draft' ? bankDayFor(row.requested_execution_date, today) : row.requested_execution_date,
  }))
  const currencies = new Set(orders.map((o) => o.currency))
  const pins = stagedPins(params)
  const pending = closedByStatus(operation.status)
  const closed: BankIdLinkClosedReason | null =
    pending ??
    (found.length !== ids.length || found.some((row) => row.status !== 'draft')
      ? 'nothing_to_decide'
      : !pins || changedSinceStaged(found, pins, today).length > 0 || ordersByPayeeAccount(found).length > 1
        ? 'changed'
        : null)
  return {
    kind: 'payment_orders',
    operation,
    companyName,
    orders,
    totalAmount: currencies.size === 1 ? roundOre(orders.reduce((sum, o) => sum + o.amount, 0)) : null,
    currency: currencies.size === 1 ? orders[0]!.currency : null,
    closed,
  }
}

function invoiceReference(subject: PayeeDecisionSubject): string {
  if (subject.invoiceNumber) return `faktura ${markdownSafe(subject.invoiceNumber)}`
  if (subject.arrivalNumber != null) return `ankomstnummer ${subject.arrivalNumber}`
  return 'fakturan'
}

/**
 * At most this many characters of a name in the BankID text: a name typed in
 * by someone never pushes the list of payments past what BankID takes
 * (40,000 characters of userVisibleData after base64).
 */
const NAME_MAX = 80

function shortName(value: string | null | undefined, fallback: string): string {
  const safe = markdownSafe(value ?? '')
  if (!safe) return fallback
  return safe.length > NAME_MAX ? `${safe.slice(0, NAME_MAX - 1).trimEnd()}…` : safe
}

/** An amount as the BankID text writes it ("12 345,67 kr"), with plain spaces. */
function amountText(amount: number, currency: string): string {
  return formatCurrency(amount, currency).replace(/[\u00a0\u202f]/g, ' ').replace(/\u2212/g, '-')
}

/**
 * The paying account in the BankID text: its name, its bank and the last four
 * characters of its IBAN ("Företagskonto SEB (slutar på 7466)"). Never the
 * masked IBAN the page shows: an asterisk starts formatting in
 * simpleMarkdownV1 (lib/signing/visible-data.ts). It is the company's own
 * account, which the name, the bank and the last four tell apart, and the
 * signature binds its IBAN in full (signedPayments: paying_iban).
 */
function payingAccountText(order: PaymentDecisionOrder, ordinal?: number): string {
  const iban = markdownSafe((order.payingIban ?? '').replace(/\s+/g, ''))
  const lastFour = iban.length >= 4 ? `(slutar på ${iban.slice(-4)})` : null
  const text =
    [shortName(order.payingAccount.name, ''), shortName(order.payingAccount.bank_name, ''), lastFour].filter(Boolean).join(' ') ||
    'okänt konto'
  return ordinal ? `${text}, konto ${ordinal}` : text
}

/**
 * How the paying accounts of a person's approval are named, in the BankID
 * text and on the page alike: once, below the payments, when every payment
 * is paid from the same account, else on each payment. An account here is
 * what the signature binds for the paying side, the cash account and the
 * IBAN its payment debits (paidFrom): a draft keeps the IBAN of the moment it
 * was made, so two drafts of one cash account can debit two IBANs after the
 * account's IBAN was corrected. A paying account reads as its name, bank and
 * the last four characters of its IBAN; where two distinct accounts in one
 * approval read the same that way, each is told apart by a number in the
 * order it first appears ("konto 1", "konto 2"), never by more of its IBAN:
 * a paying account can be an enskild firma owner's private account, and a
 * personkonto IBAN carries the personnummer. The signature binds each cash
 * account and its IBAN in full either way.
 */
export interface PayingAccountsNaming {
  /** Every payment is paid from the same cash account and IBAN, so it is named once. */
  shared: boolean
  /** For a payment whose paying account reads like another account in the approval: its number, by first appearance. */
  ordinal: ReadonlyMap<string, number>
}

/** The paying side as the signature binds it (signedPayments: cash account, paying_iban). */
function paidFrom(order: PaymentDecisionOrder): string {
  return `${order.cashAccountId ?? ''}|${(order.payingIban ?? '').replace(/\s+/g, '').toUpperCase()}`
}

export function namePayingAccounts(orders: readonly PaymentDecisionOrder[]): PayingAccountsNaming {
  // The accounts that read alike, in the order they first appear.
  const accountsByName = new Map<string, string[]>()
  for (const o of orders) {
    const name = payingAccountText(o)
    const accounts = accountsByName.get(name) ?? []
    if (!accounts.includes(paidFrom(o))) accounts.push(paidFrom(o))
    accountsByName.set(name, accounts)
  }
  const ordinal = new Map<string, number>()
  for (const o of orders) {
    const accounts = accountsByName.get(payingAccountText(o)) ?? []
    if (accounts.length > 1) ordinal.set(o.paymentOrderId, accounts.indexOf(paidFrom(o)) + 1)
  }
  return { shared: new Set(orders.map(paidFrom)).size <= 1, ordinal }
}

/**
 * What the BankID app shows (simpleMarkdownV1, Swedish like every BankID
 * text here): the decision, the company and each payment with its payee, its
 * account (an employee's by its last four digits: anyone holding the link
 * can read this text before their standing is checked), its amount and its
 * day, then the paying account, named as namePayingAccounts decides. One
 * approval confirms one account (ordersByPayeeAccount), so the text names it
 * in the singular.
 * Text from people passes markdownSafe, and a long name is cut (NAME_MAX).
 */
function paymentsVisibleText(subject: PaymentOrdersDecisionSubject, decision: BankIdLinkDecision): string {
  const company = shortName(subject.companyName, 'företaget')
  const one = subject.orders.length === 1
  const naming = namePayingAccounts(subject.orders)
  const paying = (o: PaymentDecisionOrder) => payingAccountText(o, naming.ordinal.get(o.paymentOrderId))
  const perLine = !naming.shared
  const lines = subject.orders.map((o) => {
    const parts = [
      `${shortName(o.payeeName, 'mottagaren')}: ${o.payeeAccountInText ?? 'konto saknas'}`,
      amountText(o.amount, o.currency),
      o.executionDate,
      perLine ? `från ${paying(o)}` : null,
    ]
    return `+ ${parts.filter(Boolean).join(', ')}`
  })
  if (decision === 'approve') {
    return [
      one ? '# Godkänn betalning till obekräftat konto' : '# Godkänn betalningar till obekräftat konto',
      '',
      `Jag har kontrollerat kontot och godkänner att ${company} betalar:`,
      '',
      ...lines,
      ...(perLine ? [] : [`+ Från: ${subject.orders[0] ? paying(subject.orders[0]) : 'okänt konto'}`]),
    ].join('\n')
  }
  return [
    one ? '# Avvisa betalning till obekräftat konto' : '# Avvisa betalningar till obekräftat konto',
    '',
    `Jag avvisar förslaget att godkänna ${one ? 'betalningen' : 'betalningarna'} från ${company}. Inget godkänns.`,
    '',
    ...lines,
  ].join('\n')
}

/**
 * What the BankID app shows (simpleMarkdownV1, Swedish like every BankID
 * text here): the decision and what it decides, a supplier's accounts in
 * full and an employee's by its last four digits. Text from people passes
 * markdownSafe.
 */
export function decisionVisibleText(subject: DecisionSubject, decision: BankIdLinkDecision): string {
  if (subject.kind === 'payment_orders') return paymentsVisibleText(subject, decision)
  const supplier = markdownSafe(subject.supplierName) || 'leverantören'
  const company = markdownSafe(subject.companyName)
  const account = subject.invoiceAccount ?? ''
  const reference = invoiceReference(subject)
  const card = subject.cardAccount ?? 'inget konto'
  if (decision === 'approve') {
    return [
      '# Godkänn nya bankuppgifter',
      '',
      `Jag godkänner att *${supplier}* betalas till kontot ${account} för ${company}.`,
      '',
      `+ Nytt konto (enligt ${reference}): ${account}`,
      `+ Konto på leverantörskortet: ${card}`,
      `+ Leverantörskortet får det nya kontot: ${subject.updatesSupplierCard ? 'ja' : 'nej'}`,
    ].join('\n')
  }
  return [
    '# Avvisa nya bankuppgifter',
    '',
    `Jag avvisar förslaget att godkänna kontot ${account} för *${supplier}* hos ${company}. Inget betalas till kontot.`,
    '',
    `+ Kontot (enligt ${reference}): ${account}`,
    `+ Konto på leverantörskortet: ${card}`,
  ].join('\n')
}

/**
 * The payments a signature binds, each by identity: the order, its invoice,
 * the payee, the account as a key, what the account check said, the amount,
 * the currency, the paying account and its IBAN, and the day. In the order of
 * the ids, so the same payments always read the same.
 */
function signedPayments(orders: readonly PaymentDecisionOrder[]) {
  return [...orders]
    .sort((a, b) => (a.paymentOrderId < b.paymentOrderId ? -1 : a.paymentOrderId > b.paymentOrderId ? 1 : 0))
    .map((o) => ({
      order: o.paymentOrderId,
      invoice: o.supplierInvoiceId,
      payee: o.payeeName,
      account: o.payeeKey,
      check: o.payeeCheck,
      amount: o.amount,
      currency: o.currency,
      paying_account: o.cashAccountId,
      paying_iban: o.payingIban,
      day: o.executionDate,
    }))
}

/**
 * The data the signature carries unseen (userNonVisibleData): the link, the
 * proposal, the decision and what it decides by identity (the names in the
 * visible text are display): for a supplier's new bank details the invoice,
 * its supplier and both accounts; for payments each payment as it is
 * (signedPayments). Rebuilt from the state when the signature comes back and
 * again just before the commit: a signature made while anything here was
 * different binds nothing.
 */
export function decisionPayload(link: Pick<BankIdLinkRow, 'id'>, subject: DecisionSubject, decision: BankIdLinkDecision): string {
  if (subject.kind === 'payment_orders') {
    return JSON.stringify({
      v: 1,
      kind: 'accounted.pending_operation_decision',
      link: link.id,
      operation: subject.operation.id,
      decision,
      payments: signedPayments(subject.orders),
    })
  }
  return JSON.stringify({
    v: 1,
    kind: 'accounted.pending_operation_decision',
    link: link.id,
    operation: subject.operation.id,
    decision,
    invoice: subject.supplierInvoiceId,
    supplier: subject.supplierId,
    invoice_account: subject.invoiceAccountKey,
    card_account: subject.cardAccount,
    update_card: subject.updatesSupplierCard,
  })
}

/** How long a decision may take to be written before a missing outcome is read as final. */
const DECIDING_MS = 60_000

export interface SettledOutcome {
  outcome: NonNullable<BankIdLinkRow['outcome']>
  code: string | null
}

/**
 * How a link's decision ended: its recorded outcome, or, while that is not
 * written, what the proposal's status says. Null while the decision is still
 * being made: the proposal committing, or pending for at most DECIDING_MS
 * after the claim; after that an outcome never written reads as refused.
 */
export function settledOutcome(
  link: Pick<BankIdLinkRow, 'decided_at' | 'decision' | 'outcome' | 'outcome_code'>,
  operationStatus: string | null,
  now: number,
): SettledOutcome | null {
  if (link.outcome) return { outcome: link.outcome, code: link.outcome_code }
  if (link.decision === 'approve' && operationStatus === 'committed') return { outcome: 'committed', code: null }
  if (link.decision === 'reject' && operationStatus === 'rejected') return { outcome: 'rejected', code: null }
  if (operationStatus === 'committing') return null
  if (operationStatus === 'pending' && link.decided_at && now - new Date(link.decided_at).getTime() < DECIDING_MS) return null
  return { outcome: 'refused', code: operationStatus === 'pending' ? 'INTERNAL_ERROR' : 'PENDING_OPERATION_NOT_PENDING' }
}

/** Who proposed it, as the page names them: the agent and the person it acted for (formatted in the page's language). */
export interface BankIdLinkProposer {
  actor_type: string | null
  actor_label: string | null
  person_name: string | null
}

interface BankIdLinkPageBase {
  company_name: string
  /** The company's own logo, or null: the page draws its initials. */
  logo_url: string | null
  /** For "via Accounted": the white-label brand's name when there is one. */
  platform_name: string
  proposed_by: BankIdLinkProposer
  proposed_at: string
  expires_at: string
  /** open: a decision can be made; decided: this link made it; closed: the proposal moved on, or nothing is left to decide. */
  state: 'open' | 'decided' | 'closed'
  closed_reason: BankIdLinkClosedReason | null
  decision: {
    decision: BankIdLinkDecision
    /** Null while the decision is still being written (the page reads it again shortly). */
    outcome: BankIdLinkRow['outcome']
    outcome_code: string | null
    decided_at: string
    /** The name in the BankID that decided. */
    name: string | null
  } | null
  /** Why the last BankID attempt on this link ended without a decision, or null. */
  last_error_code: string | null
}

export interface PayeeLinkPageData extends BankIdLinkPageBase {
  kind: 'supplier_payee'
  supplier_name: string
  invoice_number: string | null
  arrival_number: number | null
  total: number | null
  currency: string
  due_date: string | null
  card_account: string | null
  invoice_account: string | null
  updates_supplier_card: boolean
}

/** One payment as the person's page shows it: the account, what it is for and why a person confirms it. */
export interface BankIdLinkPagePayment {
  payment_order_id: string
  payee_name: string
  /**
   * The account: in full, except an employee's, masked as every agent read
   * masks it, since anyone holding the link reads the page (and the BankID
   * text, which names it by its last four digits too). Accounted shows it in
   * full on Att göra to whoever may decide it.
   */
  payee_account: string | null
  /** False when payee_account is masked: the page says where the whole number is shown. */
  account_in_full: boolean
  reason: PersonApprovalReason
  amount: number
  currency: string
  execution_date: string | null
  invoice_number: string | null
  /** The account it is paid from, its IBAN masked. */
  paying_account: PayingAccount
  /**
   * Where the paying account reads like another account in this approval:
   * its number by first appearance, which tells them apart (namePayingAccounts);
   * else null.
   */
  paying_account_ordinal: number | null
}

export interface PaymentsLinkPageData extends BankIdLinkPageBase {
  kind: 'payment_orders'
  payments: BankIdLinkPagePayment[]
  /** Every payment is paid from the same cash account and IBAN: the page names it once, below the list (namePayingAccounts). */
  paying_account_shared: boolean
  total_amount: number | null
  currency: string | null
}

export type BankIdLinkPageData = PayeeLinkPageData | PaymentsLinkPageData

/** The person's page. A full name only (never an e-mail address) for whoever the agent acted for. */
export async function describeBankIdLink(service: SupabaseClient, link: BankIdLinkRow, now: number = Date.now()): Promise<BankIdLinkPageData | null> {
  const read = await loadDecisionSubject(service, link, now)
  if (!read.ok) return null
  const { subject } = read
  // read-error-ignored: the proposer's name on the page only; unread, the page names the actor label
  // read-error-ignored: the BankID signer's name on a decided link's page only; unread, the page shows no name
  const [brand, { data: profile }, { data: evidenceRow }] = await Promise.all([
    signingSenderBrand(service, link.company_id),
    subject.operation.user_id
      ? service.from('profiles').select('full_name').eq('id', subject.operation.user_id).maybeSingle()
      : Promise.resolve({ data: null }),
    link.decided_at
      ? service.from('pending_operation_bankid_links').select('evidence').eq('id', link.id).maybeSingle()
      : Promise.resolve({ data: null }),
  ])
  const evidence = (evidenceRow as { evidence?: { given_name?: unknown; surname?: unknown } | null } | null)?.evidence ?? null
  const bankIdName = evidence ? [evidence.given_name, evidence.surname].filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join(' ') : ''
  const settled = link.decided_at && link.decision ? settledOutcome(link, subject.operation.status, now) : null
  const base: BankIdLinkPageBase = {
    company_name: subject.companyName,
    logo_url: brand.logoUrl,
    platform_name: brand.platformName,
    proposed_by: {
      actor_type: subject.operation.actor_type,
      actor_label: subject.operation.actor_label,
      person_name: (profile as { full_name?: string | null } | null)?.full_name?.trim() || null,
    },
    proposed_at: subject.operation.created_at,
    expires_at: link.expires_at,
    state: link.decided_at ? 'decided' : subject.closed ? 'closed' : 'open',
    closed_reason: link.decided_at ? null : subject.closed,
    decision:
      link.decided_at && link.decision
        ? { decision: link.decision, outcome: settled?.outcome ?? null, outcome_code: settled?.code ?? null, decided_at: link.decided_at, name: bankIdName || null }
        : null,
    last_error_code: link.decided_at ? null : link.last_error_code,
  }
  if (subject.kind === 'payment_orders') {
    const naming = namePayingAccounts(subject.orders)
    return {
      ...base,
      kind: 'payment_orders',
      payments: subject.orders.map((o) => ({
        payment_order_id: o.paymentOrderId,
        payee_name: o.payeeName,
        payee_account: o.payeeAccountOnPage,
        account_in_full: o.accountInFull,
        reason: o.reason,
        amount: o.amount,
        currency: o.currency,
        execution_date: o.executionDate,
        invoice_number: o.invoiceNumber,
        paying_account: o.payingAccount,
        paying_account_ordinal: naming.ordinal.get(o.paymentOrderId) ?? null,
      })),
      paying_account_shared: naming.shared,
      total_amount: subject.totalAmount,
      currency: subject.currency,
    }
  }
  return {
    ...base,
    kind: 'supplier_payee',
    supplier_name: subject.supplierName,
    invoice_number: subject.invoiceNumber,
    arrival_number: subject.arrivalNumber,
    total: subject.total,
    currency: subject.currency,
    due_date: subject.dueDate,
    card_account: subject.cardAccount,
    invoice_account: subject.invoiceAccount,
    updates_supplier_card: subject.updatesSupplierCard,
  }
}
