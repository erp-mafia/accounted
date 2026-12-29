/**
 * Bank payments (payment initiation, lib/payments/orders) through the machine
 * doors: list and read payment orders, prepare drafts for supplier invoices
 * or for a payment in to the skattekonto, approve and un-approve them, cancel one, read whether the company can pay
 * through its bank and whether the provider has verified it, and hand out the
 * link to the Betalningar page where a person signs with BankID.
 *
 * No door here starts or polls a BankID signing: the account holder signs
 * money out in person (session-route-parity PAYMENT_SIGNING). An agent
 * prepares, may stage the approval of drafts to accounts paid before
 * (gnubok_approve_payment_orders, paymentOrdersAttest), may stage a person's
 * approval of the others (gnubok_request_payment_approval,
 * paymentOrdersRequestApproval), and follows up; a person confirms a new or
 * changed account and signs. The rules live in
 * lib/payments/orders (prepare.ts, prepare-skattekonto.ts, lifecycle.ts,
 * availability.ts); the dashboard routes under /api/payments call the same
 * functions.
 */
import { z } from 'zod'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeDefaultCursor, nextCursorFromPage } from '@/lib/api/v1/pagination'
import { getActor } from '@/lib/bookkeeping/actor-context'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getCanonicalAppOrigin } from '@/lib/domains/trusted-app-origin'
import { isoDateSchema } from '@/lib/invariants/zod'
import { periodTitle } from '@/lib/pending-operations/period-title'
import {
  getCompanyPaymentVerification,
  getPaymentsAvailability,
  startCompanyPaymentVerification,
} from '@/lib/payments/orders/availability'
import { PAYMENTS_PAGE_PATH } from '@/lib/payments/orders/page-path'
import { VERIFICATION_STATES } from '@/lib/payments/orders/verification-state'
import { isAgentConnection } from '@/lib/auth/api-keys'
import { agentMayApprove, approvePaymentOrders, bankDayFor, cancelPaymentOrder, unapprovePaymentOrders } from '@/lib/payments/orders/lifecycle'
import {
  invoiceNumberOf,
  payeeAccountShown,
  payingAccountOf,
  payeeAccountGroups,
  PERSON_PAYMENT_APPROVAL_MAX_ORDERS,
  personApprovalReason,
  readPersonApprovalOrders,
  type PayeeAccountGroup,
  type PersonApprovalOrderRow,
} from '@/lib/payments/orders/person-approval'
import { APPROVAL_NOTE_MAX_LENGTH, ApprovalNoteSchema } from '@/lib/payments/orders/approval-note'
import { NO_ENDING, paymentOrderEndings, type PaymentOrderEnding } from '@/lib/payments/orders/order-ending'
import { preparePaymentOrders } from '@/lib/payments/orders/prepare'
import { prepareSkattekontoPaymentOrder } from '@/lib/payments/orders/prepare-skattekonto'
import { refineSkattekontoSource, SKATTEKONTO_SOURCE_FIELDS, toSkattekontoSource } from '@/lib/payments/orders/skattekonto-sources'
import { BANK_ACCOUNTS_INCLUDED_PER_MONTH, BANK_PAYMENTS_INCLUDED_PER_MONTH, getBankPaymentsUsage } from '@/lib/payments/usage'
import { markMaybeSigned } from '@/lib/payments/orders/maybe-signed'
import { isBankConfirming, isNotFoundAtBank, PAYMENT_ORDER_STATUSES, seenAtBankAt } from '@/lib/payments/orders/status'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { formatPayeeLabel } from '@/lib/payments/supplier-payee'
import { maskIban, maskPayeeAccount } from '@/lib/payments/account-mask'
import { roundOre } from '@/lib/money'
import { defineOperation, type OperationContext, type OperationOutcome } from './types'
import { stagedTitle } from '@/lib/pending-operations/staged-title'

const ORDER_ID = z
  .string()
  .uuid()
  .describe('The payment order id (payment_order_id from the list, prepare or get answer).')

const ORDER_IDS = z
  .array(z.string().uuid())
  .min(1)
  .max(100)
  .describe('Payment order ids (payment_order_id), 1-100.')

const STATUS = z
  .enum(PAYMENT_ORDER_STATUSES)
  .describe(
    'draft: prepared, not attested. approved: attested, waiting for a BankID signing. submitted: at the bank unsigned; nothing ' +
      'is paid unless it is signed (maybe_signed says when it may be), and the online bank does not show it. awaiting_signature: in a BankID signing (bank_confirming ' +
      'says whether it finished). awaiting_second_signer, accepted: signed, at the bank. awaiting_second_signer: signed once, the bank waits for another ' +
      'signatory; where the bank takes that signature through the API (SEB) they sign in Accounted (Kontrasignera on ' +
      'Betalningar, or a signing link over those orders), elsewhere in the online bank; nobody signs when a person let go of ' +
      'another payment of that signing, for the signature covers it too (the link is then refused). executed: paid by the bank; the ' +
      'order closes when its debit is matched to the invoice. rejected, cancelled, failed: closed without a payment.',
  )

const Payee = z.object({
  type: z.enum(['bankgiro', 'plusgiro', 'bank_account', 'iban']),
  label: z
    .string()
    .describe('Display form, e.g. "BG 5050-1055", "3300 1234567" or the IBAN; an employee\'s account shows its last four digits ("8327-****7890").'),
  name: z
    .string()
    .describe('The payee name as the order carries it (the supplier name, Skatteverket for a skattekonto payment, or the employee for a salary payment).'),
  source: z
    .enum(['invoice', 'supplier', 'skatteverket', 'employee', 'manual'])
    .describe(
      'Where the account came from: the invoice (as the document states it), the supplier card, skatteverket ' +
        '(a payment in to the skattekonto: bankgiro 5050-1055 with the company\'s OCR number, no supplier invoice), employee ' +
        '(one employee\'s net pay on a salary run, to the account on the employee card, no supplier invoice), or manual ' +
        '(a payment a person entered in Accounted with the payee typed in, no supplier invoice).',
    ),
  check: z
    .enum(['unchecked', 'known', 'new', 'changed'])
    .describe(
      'known: paid before. new: never confirmed for this supplier. changed: differs from the supplier card. ' +
        'new and changed need a person\'s confirmation at approval (confirmed_payee_invoice_ids).',
    ),
})

const Reference = z.object({
  type: z.enum(['ocr', 'message']).describe('ocr: a valid OCR number; message: the reference the invoice states when it is no valid OCR, else the invoice number, sent as a message to the payee.'),
  value: z.string(),
})

/** A payment order as every door answers it (also the salary run's bank payment, ./salary-run-bank-payment.ts). */
export const OrderOut = z.object({
  payment_order_id: z.string().uuid(),
  supplier_invoice_id: z.string().uuid().nullable(),
  payment_order_batch_id: z
    .string()
    .uuid()
    .nullable()
    .describe('The signing batch (one BankID signing) the order went to the bank in, once it did.'),
  status: STATUS,
  amount: z.number(),
  currency: z.string(),
  requested_execution_date: z.string().describe('YYYY-MM-DD: the day the bank is asked to pay.'),
  cash_account_id: z.string().uuid().describe('The company account the payment leaves from.'),
  payee: Payee,
  reference: Reference,
  end_to_end_id: z.string().describe('Accounted\'s id for the payment at the bank; the debit on the bank statement carries it.'),
  provider_status: z.string().nullable().describe('The bank\'s own status code, verbatim, once the bank has the payment.'),
  provider_error_code: z.string().nullable().describe('The bank\'s refusal code when it refused or failed the payment, or refused it in a signing and then closed it as cancelled.'),
  outcome_unknown: z
    .boolean()
    .describe('true while the bank may hold the payment but its answer was lost: a person resolves it in Accounted.'),
  bank_confirming: z
    .boolean()
    .describe(
      'true: its BankID signing finished and the bank still answers that it only received it (RCVD); nothing is left to sign, and ' +
        'unless not_found_at_bank is true the status moves on by itself. false on awaiting_signature: Accounted has not seen the signing finish; one finished ' +
        'outside Accounted shows once the status sync hears it from the bank.',
    ),
  not_found_at_bank: z
    .boolean()
    .describe(
      'true: the bank was given the payment and now answers that it does not find it. The money has probably left all the same, or leaves on ' +
        'the payment day. Never prepare or suggest another payment of it, here or anywhere else, before a person has looked in the online bank ' +
        'and answered in Accounted (Betalningar, Hantera). Until then another payment of the same amount to the same payee is refused ' +
        '(SAME_PAYMENT_NOT_FOUND_AT_BANK).',
    ),
  seen_at_bank_at: z
    .string()
    .nullable()
    .describe(
      'When a person found such a payment in the online bank and said so in Accounted: it still counts as paying what it pays, and no longer ' +
        'holds up another payment of the same amount to the same payee. null until then, and on every other order.',
    ),
  maybe_signed: z
    .boolean()
    .describe(
      'true: submitted, but signed together with a payment that is or may be signed, and one BankID signs them all, so it may leave on the ' +
        'payment day too. Never prepare or suggest another payment of it before a person has looked in the online bank. It counts as signed ' +
        'when its invoice is marked paid or credited.',
    ),
  approved_at: z.string().nullable(),
  submitted_at: z.string().nullable(),
  signed_at: z.string().nullable(),
  executed_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  cancelled_by: z
    .enum(['person', 'at_bank', 'accounted'])
    .nullable()
    .describe(
      'On a cancelled order, who cancelled it. person: a user of the company asked for it, in Accounted or through an API key or agent; ' +
        'provider_status CANC then only confirms the cancel. at_bank: the bank refused the payment (provider_error_code says why), or it was ' +
        'closed at the bank, by the bank or by someone in the online bank, and not on a cancel made in Accounted. accounted: Accounted by itself ' +
        '(invoice closed, draft replaced, salary run recalled, or a signing it stopped). null on other statuses, or when the history does not say or could not be read.',
    ),
  last_signing_failure: z
    .object({
      code: z
        .string()
        .describe(
          'The bank\'s code, verbatim, or Accounted\'s own when the bank gave none. SCA_FAILED: the bank gave no reason code. ' +
            'SIGNING_ABANDONED (Accounted): nobody finished the BankID. ORDER_MOVED_DURING_SIGNING_START (Accounted): a payment in the ' +
            'signing changed while BankID started, so the signing was stopped.',
        ),
      at: z.string(),
    })
    .nullable()
    .describe(
      'The order\'s latest signing, when its BankID ended without a signature, or the bank refused to start it, and no new one is known to have started since. ' +
        'On awaiting_second_signer it is the second signatory\'s: the first signature stands. null otherwise, also on a payment a person cancelled ' +
        'before its BankID ended, when the end is not on record, and on an order the bank accepted, paid, rejected or failed.',
    ),
  matched_at: z.string().nullable().describe('When the bank debit was matched to the invoice, which settles the order.'),
  created_at: z.string(),
  updated_at: z.string(),
  supplier_invoice: z
    .object({
      supplier_invoice_number: z.string().nullable(),
      due_date: z.string().nullable(),
      supplier_name: z.string().nullable(),
    })
    .nullable()
    .describe('The invoice the order pays, when the answer carries it (lists and reads do; prepare does not).'),
})

type OrderOutT = z.infer<typeof OrderOut>

/**
 * The two reads below name their columns literally (the schema guard,
 * tests/schema/no-phantom-columns.test.ts, resolves literal select strings):
 * what a caller needs to follow a payment, never internals such as the
 * idempotency key or the signer. A column the table gains is a decision
 * here, not a leak.
 */

type OrderSelectRow = Pick<
  PaymentOrderRow,
  | 'id'
  | 'supplier_invoice_id'
  | 'batch_id'
  | 'status'
  | 'amount'
  | 'currency'
  | 'requested_execution_date'
  | 'cash_account_id'
  | 'payee_type'
  | 'payee_bankgiro'
  | 'payee_plusgiro'
  | 'payee_clearing'
  | 'payee_account'
  | 'payee_iban'
  | 'payee_name'
  | 'payee_source'
  | 'payee_check'
  | 'reference_type'
  | 'reference'
  | 'end_to_end_id'
  | 'provider_payment_id'
  | 'provider_status'
  | 'provider_status_at'
  | 'provider_error_code'
  | 'outcome_unknown_at'
  | 'provider_not_found_at'
  | 'seen_at_bank_at'
  | 'approved_at'
  | 'submitted_at'
  | 'signed_at'
  | 'executed_at'
  | 'cancelled_at'
  | 'matched_at'
  | 'created_at'
  | 'updated_at'
> & {
  supplier_invoice?: {
    supplier_invoice_number: string | null
    due_date: string | null
    supplier: { name: string | null } | { name: string | null }[] | null
  } | null
  /**
   * The BankID signing the order is in (payment_order_batches through
   * batch_id), read with the order as `ORDER_SIGNING`; absent where the
   * answer does not carry it (prepare: a draft is in no signing). PostgREST
   * returns the many-to-one embed as one object, the generated types an array.
   */
  signing?: { status: string } | { status: string }[] | null
  /** Marked by the list and get reads (markMaybeSigned). */
  maybe_signed?: boolean
}

/** The order's signing, embedded in the list and get reads: what bank_confirming is decided from. */
const ORDER_SIGNING = 'signing:payment_order_batches!fk_payment_orders_batch(status)'

/** The columns a read of orders in the door's shape (toOrderOut) selects, with the invoice and the signing. */
const ORDER_COLUMNS = `id, supplier_invoice_id, batch_id, status, amount, currency, requested_execution_date, cash_account_id, payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_iban, payee_name, payee_source, payee_check, reference_type, reference, end_to_end_id, provider_payment_id, provider_status, provider_status_at, provider_error_code, outcome_unknown_at, provider_not_found_at, seen_at_bank_at, approved_at, submitted_at, signed_at, executed_at, cancelled_at, matched_at, created_at, updated_at, supplier_invoice:supplier_invoices(supplier_invoice_number, due_date, supplier:suppliers(name)), ${ORDER_SIGNING}`

function payeeLabel(row: OrderSelectRow): string {
  switch (row.payee_type) {
    case 'bankgiro':
      return row.payee_bankgiro ? formatPayeeLabel({ type: 'bankgiro', bankgiro: row.payee_bankgiro }) : ''
    case 'plusgiro':
      return row.payee_plusgiro ? formatPayeeLabel({ type: 'plusgiro', plusgiro: row.payee_plusgiro }) : ''
    case 'bank_account':
      // An employee's account shows its last four digits only: a Nordea personkonto is the personnummer.
      if (row.payee_source === 'employee') return maskPayeeAccount(row.payee_clearing, row.payee_account)
      return formatPayeeLabel({ type: 'bank_account', clearing: row.payee_clearing ?? '', account: row.payee_account ?? '' })
    case 'iban':
      return row.payee_iban ?? ''
  }
}

/**
 * An order row (with or without its invoice join) in the door's shape.
 * ending: what the order's history says (paymentOrderEndings); a new draft has none.
 */
export function toOrderOut(row: OrderSelectRow, ending: PaymentOrderEnding = NO_ENDING): OrderOutT {
  const invoice = row.supplier_invoice ?? null
  const supplier = invoice ? (Array.isArray(invoice.supplier) ? invoice.supplier[0] ?? null : invoice.supplier) : null
  const signing = Array.isArray(row.signing) ? (row.signing[0] ?? null) : (row.signing ?? null)
  return {
    payment_order_id: row.id,
    supplier_invoice_id: row.supplier_invoice_id,
    payment_order_batch_id: row.batch_id,
    status: row.status,
    amount: Number(row.amount),
    currency: row.currency,
    requested_execution_date: row.requested_execution_date,
    cash_account_id: row.cash_account_id,
    payee: {
      type: row.payee_type,
      label: payeeLabel(row),
      name: row.payee_name,
      source: row.payee_source,
      check: row.payee_check,
    },
    reference: { type: row.reference_type, value: row.reference },
    end_to_end_id: row.end_to_end_id,
    provider_status: row.provider_status ?? null,
    provider_error_code: row.provider_error_code ?? null,
    outcome_unknown: row.outcome_unknown_at !== null && row.outcome_unknown_at !== undefined,
    // The Betalningar page's "Banken bekräftar", from the same rule (api/payments/orders).
    bank_confirming: isBankConfirming(row, signing?.status),
    not_found_at_bank: isNotFoundAtBank(row),
    seen_at_bank_at: seenAtBankAt(row),
    maybe_signed: row.maybe_signed === true,
    approved_at: row.approved_at ?? null,
    submitted_at: row.submitted_at ?? null,
    signed_at: row.signed_at ?? null,
    executed_at: row.executed_at ?? null,
    cancelled_at: row.cancelled_at ?? null,
    cancelled_by: ending.cancelled_by,
    last_signing_failure: ending.last_signing_failure,
    matched_at: row.matched_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    supplier_invoice: invoice
      ? {
          supplier_invoice_number: invoice.supplier_invoice_number ?? null,
          due_date: invoice.due_date ?? null,
          supplier_name: supplier?.name ?? null,
        }
      : null,
  }
}

/**
 * Who cancelled the orders and how their latest signings ended
 * (paymentOrderEndings). Advisory: a failed read answers the orders without
 * it, never no orders.
 */
async function orderEndingsOrNone(ctx: OperationContext, rows: readonly OrderSelectRow[]): Promise<Map<string, PaymentOrderEnding>> {
  try {
    return await paymentOrderEndings(ctx.supabase, ctx.companyId, rows)
  } catch (err) {
    ctx.log.warn('payment orders: history not read', { reason: (err as { message?: string })?.message })
    return new Map()
  }
}

/** The Betalningar page on the canonical app origin, optionally with orders preselected. */
export function paymentsPageUrl(orderIds: readonly string[] = []): string {
  const url = new URL(PAYMENTS_PAGE_PATH, getCanonicalAppOrigin())
  if (orderIds.length > 0) url.searchParams.set('orders', orderIds.join(','))
  return url.toString()
}

const META = { request_id: 'req_…', api_version: '2026-05-12' }
const EXAMPLE_ORDER_ID = '7c2e…'
const EXAMPLE_INVOICE_ID = '9e2f…'
const EXAMPLE_ACCOUNT_ID = '41b0…'
const EXAMPLE_ORDER = {
  payment_order_id: EXAMPLE_ORDER_ID,
  supplier_invoice_id: EXAMPLE_INVOICE_ID,
  payment_order_batch_id: null,
  status: 'draft',
  amount: 737.5,
  currency: 'SEK',
  requested_execution_date: '2026-10-20',
  cash_account_id: EXAMPLE_ACCOUNT_ID,
  payee: { type: 'bankgiro', label: 'BG 5050-1055', name: 'Derome Bygg AB', source: 'supplier', check: 'known' },
  reference: { type: 'ocr', value: '4400112233' },
  end_to_end_id: 'ACC7C2E1A2F3B4C5',
  provider_status: null,
  provider_error_code: null,
  outcome_unknown: false,
  bank_confirming: false,
  not_found_at_bank: false,
  seen_at_bank_at: null,
  maybe_signed: false,
  approved_at: null,
  submitted_at: null,
  signed_at: null,
  executed_at: null,
  cancelled_at: null,
  cancelled_by: null,
  last_signing_failure: null,
  matched_at: null,
  created_at: '2026-10-10T09:00:00Z',
  updated_at: '2026-10-10T09:00:00Z',
  supplier_invoice: { supplier_invoice_number: 'CD3014794407', due_date: '2026-10-20', supplier_name: 'Derome Bygg AB' },
}
const SIGNING_NOTE =
  'Approval and BankID signing happen in Accounted, by a person: open the url. No API or MCP door signs a payment.'

// ─────────────────────────────────────────────────────────────────
// list / get
// ─────────────────────────────────────────────────────────────────

const LIST_STATUS = z
  .enum([...PAYMENT_ORDER_STATUSES, 'open', 'all'])
  .default('all')
  .describe(
    'One status; open (every order not closed: drafts, approved, at the bank, and executed ones whose debit is not matched yet); ' +
      'or all (default).',
  )

const CLOSED_STATUSES = '(rejected,cancelled,failed)'

export const paymentOrdersList = defineOperation({
  id: 'payment-orders.list',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List bank payment orders (betalningar via banken), newest first.',
    description:
      'Returns the company\'s bank payment orders, newest first, cursor-paginated: status, amount, execution date, the payee as ' +
      'the order carries it (with its check), the reference, the bank\'s own status, and the supplier invoice each order pays. ' +
      'Filter by status (one status, open for everything not yet closed, or all) or by supplier_invoice_id. Pass next_cursor from the answer ' +
      'as cursor to get the next page; it is null on the last page.',
    useWhen: 'Following up bank payments: what is waiting for approval or signing, what the bank holds, what is paid.',
    doNotUseFor: 'Payment files (betalfiler): GET /supplier-payment-batches. Preparing a payment: POST /payment-orders.',
    pitfalls: [
      'next_cursor rides in data (not meta): pass it back as ?cursor= until it is null.',
      'An executed order stays open until its bank debit is matched to the invoice (matched_at); the invoice shows as unpaid until then.',
      'outcome_unknown true means the bank may hold the payment while its answer was lost: nobody should pay the invoice again; a person resolves it in Accounted.',
      'not_found_at_bank true means the bank answers that it does not find the payment, and it has probably left all the same. Say so to the user at once and ask them to look in the online bank; no API call answers for them. maybe_signed true means that the payment may leave too.',
      'awaiting_signature with bank_confirming true is signed: the bank answers RCVD for a while after the BankID, and nothing waits for a person. submitted with maybe_signed false is unsigned, and the online bank does not show it.',
      'provider_status CANC does not say who cancelled: a cancel made in Accounted ends there too. Read cancelled_by, and last_signing_failure for why a BankID ended unsigned.',
      'cancelled_by at_bank does not say whether the bank or someone in the online bank cancelled it: ask before paying it again.',
    ],
    example: {
      response: { data: { payment_orders: [EXAMPLE_ORDER], next_cursor: null }, meta: META },
    },
  },
  input: z.object({
    status: LIST_STATUS,
    supplier_invoice_id: z.string().uuid().optional().describe('Only the orders that pay this supplier invoice.'),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .default(DEFAULT_LIMIT)
      .describe(`Page size, 1-${MAX_LIMIT} (default ${DEFAULT_LIMIT}).`),
    cursor: z.string().optional().describe('next_cursor from the previous page. Omit for the first page.'),
  }),
  output: z.object({
    payment_orders: z.array(OrderOut),
    next_cursor: z.string().nullable(),
  }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/payment-orders' },
  mcp: {
    name: 'gnubok_list_payment_orders',
    title: 'List Payment Orders',
    description:
      'List bank payments (betalningar via banken), newest first: status, amount, payee, reference, the bank\'s status and the ' +
      'supplier invoice paid. Filter by status (one status, "open" for orders not yet closed, or "all") or by ' +
      'supplier_invoice_id. Paginate with cursor = next_cursor.',
    keywords: [
      'bankbetalningar',
      'betalningar via banken',
      'lista betalningar',
      'betalstatus',
      'leverantörsbetalning bank',
      'bankid betalning',
      'betalningsuppdrag',
      'att signera',
    ],
  },
  run: async (ctx, input) => {
    const decoded = decodeDefaultCursor(input.cursor)
    let query = ctx.supabase
      .from('payment_orders')
      .select(ORDER_COLUMNS)
      .eq('company_id', ctx.companyId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(input.limit + 1)
    if (input.status === 'open') {
      // Open: not closed, and not an executed order whose debit is matched
      // (supplier_invoice_payment_id is set only by that settlement).
      query = query.not('status', 'in', CLOSED_STATUSES).is('supplier_invoice_payment_id', null)
    } else if (input.status !== 'all') {
      query = query.eq('status', input.status)
    }
    if (input.supplier_invoice_id) query = query.eq('supplier_invoice_id', input.supplier_invoice_id)
    if (decoded) {
      query = query.or(`created_at.lt.${decoded.ts},and(created_at.eq.${decoded.ts},id.lt.${decoded.id})`)
    }
    const { data, error } = await query
    if (error) return { ok: false, code: 'INTERNAL_ERROR', error }
    const rows = (data ?? []) as unknown as Array<OrderSelectRow & { created_at: string; id: string }>
    const nextCursor = nextCursorFromPage(rows, input.limit)
    const page = await markMaybeSigned(ctx.supabase, ctx.companyId, rows.slice(0, input.limit))
    const endings = await orderEndingsOrNone(ctx, page)
    return {
      ok: true,
      data: { payment_orders: page.map((row) => toOrderOut(row, endings.get(row.id))), next_cursor: nextCursor },
    }
  },
})

export const paymentOrdersGet = defineOperation({
  id: 'payment-orders.get',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Read one bank payment order.',
    description:
      'Returns the order with its payee (as the order carries it, with its check), reference, status, the bank\'s own status and ' +
      'error code, its timestamps, who cancelled it (cancelled_by), how its latest BankID ended unsigned (last_signing_failure) ' +
      'and the supplier invoice it pays.',
    useWhen: 'Checking where one payment stands.',
    doNotUseFor: 'Several orders at once (GET /payment-orders).',
    pitfalls: [
      'An order of another company answers 404, like one that does not exist.',
      'provider_status CANC does not say who cancelled: a cancel made in Accounted ends there too. Read cancelled_by.',
      'cancelled_by at_bank does not say whether the bank or someone in the online bank cancelled it: ask before paying it again.',
    ],
    example: { response: { data: EXAMPLE_ORDER, meta: META } },
  },
  input: z.object({ payment_order_id: ORDER_ID }),
  output: OrderOut,
  errorCodes: ['PAYMENT_ORDER_NOT_FOUND'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/payment-orders/:id',
    pathParams: { id: 'payment_order_id' },
  },
  mcp: {
    name: 'gnubok_get_payment_order',
    title: 'Get Payment Order',
    description:
      'Read one bank payment by payment_order_id: payee (with its check), reference, status, the bank\'s own status and error code, timestamps, who cancelled it (cancelled_by), why its last BankID ended unsigned, and the invoice it pays. Several at once: gnubok_list_payment_orders.',
    keywords: ['bankbetalning', 'en betalning', 'betalstatus', 'betalningsuppdrag', 'var är betalningen'],
  },
  run: async (ctx, { payment_order_id }) => {
    const { data, error } = await ctx.supabase
      .from('payment_orders')
      .select(ORDER_COLUMNS)
      .eq('company_id', ctx.companyId)
      .eq('id', payment_order_id)
      .maybeSingle()
    if (error) return { ok: false, code: 'INTERNAL_ERROR', error }
    if (!data) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
    const [row] = await markMaybeSigned(ctx.supabase, ctx.companyId, [data as unknown as OrderSelectRow])
    const endings = await orderEndingsOrNone(ctx, [row])
    return { ok: true, data: toOrderOut(row, endings.get(row.id)) }
  },
})

// ─────────────────────────────────────────────────────────────────
// prepare
// ─────────────────────────────────────────────────────────────────

const SKIP_REASON = z
  .enum([
    'not_payable',
    'nothing_remaining',
    'credit_note',
    'foreign_currency',
    'payee_missing',
    'payee_invalid',
    'reference_missing',
    'attest_required',
    'payment_already_booked',
    'payee_unconfirmed',
    'payee_rejected',
    'not_found',
    'in_bank_payment',
    'in_payment_file',
    'already_in_payment',
    'at_payment_provider',
    'auto_debit',
    'payee_abroad_incomplete',
    'abroad_over_reporting_limit',
    'abroad_rate_missing',
    'plusgiro_account_required',
    'payment_date_too_far_ahead',
  ])
  .describe(
    'not_payable: not approved (or paid, credited...); nothing_remaining; credit_note; foreign_currency (another currency than SEK, where ' +
      'payments abroad are not open: availability cross_border false); payee_abroad_incomplete (a payment abroad: the supplier card lacks a ' +
      'foreign IBAN, the BIC, the bank name or a whole postal address); abroad_over_reporting_limit (a payment abroad above 150 000 kr, paid in ' +
      'the online bank); abroad_rate_missing (the invoice has no exchange rate); payee_missing / payee_invalid ' +
      '(the supplier card has no valid bankgiro, plusgiro or clearing + account); reference_missing; attest_required (the attest policy requires ' +
      'attest and it has not been given); payment_already_booked (the books hold a payment verifikat the invoice does not name: link or reverse ' +
      'it first); payee_unconfirmed / payee_rejected (the invoice states bank details the supplier card lacks, not ' +
      'approved or rejected by a person: gnubok_confirm_supplier_payee stages the approval); not_found; in_payment_file (sits in an active ' +
      'betalfil: cancel it first); already_in_payment (an open bank payment covers the invoice); at_payment_provider (handed over to a connected ' +
      'payment provider to be paid there: a person takes it back first); plusgiro_account_required (Nordea takes ' +
      'the payment to this bankgiro or plusgiro only from the company\'s PlusGiro account: prepare it again from an account with pays_giro true); payment_date_too_far_ahead (due more than twelve months ahead, further ' +
      'than the bank takes: send an earlier execution_date, or prepare it when it is nearer).',
  )

const PrepareWarning = z.object({
  supplier_invoice_id: z.string().uuid(),
  code: z
    .enum(['unattested', 'ocr_invalid', 'payee_changed', 'payee_new', 'date_moved'])
    .describe(
      'unattested: the invoice is not attested; ocr_invalid: the OCR fails its check digit, so it goes as written as a message; ' +
        'payee_changed: the account differs from the supplier card; payee_new: never confirmed for this supplier. The payee warnings ' +
        'need a person\'s confirmation at approval. date_moved: the day asked for was no banking day; from and to say which.',
    ),
  alternative_payee: z.string().nullable().optional().describe('For payee_changed: the other account, as a label, so the person can compare.'),
  from: z.string().optional().describe('For date_moved: the day asked for (YYYY-MM-DD).'),
  to: z.string().optional().describe('For date_moved: the banking day the payment got.'),
})

const SkattekontoPayment = z
  .object({
    ...SKATTEKONTO_SOURCE_FIELDS,
    amount: z
      .number()
      .positive()
      .optional()
      .describe('Kronor and öre to pay in instead of what the source asks for (a fyllnadsinbetalning, or a part payment).'),
  })
  .superRefine(refineSkattekontoSource)

const DueDatePart = z.object({
  source: z.enum(['vat_declaration', 'agi']),
  period: z.string().describe('The declaration\'s period: YYYY-MM, YYYY-QN, or the räkenskapsår for helårsmoms.'),
  amount: z.number().describe('What the declaration adds to the payment.'),
})

const SkattekontoPrepared = z.object({
  source: z
    .object({
      kind: z.enum(['vat_declaration', 'agi']),
      tax_period: z.string().describe('YYYY-MM, YYYY-QN, or the räkenskapsår for helårsmoms.'),
      declared: z.number().describe('What the declaration declares: ruta 49 (negative = to get back), or the AGI\'s skatt + avgifter.'),
      due_date: z.string().nullable().describe('YYYY-MM-DD the money must be on the skattekonto by.'),
      filed: z.boolean().describe('On record as filed with Skatteverket.'),
      paid_at: z.string().nullable().describe('AGI: when the month\'s tax was marked paid.'),
    })
    .nullable()
    .describe('The declaration paid; null for next_charge, an amount without a source, or a due_date payment of several declarations.'),
  combined: z
    .object({
      due_date: z.string(),
      total: z.number().describe('The sum of the components: what the payment pays without an amount.'),
      components: z.array(DueDatePart).describe('Each declaration due that day that asks for a payment.'),
      excluded: z
        .array(
          z.object({
            source: z.enum(['vat_declaration', 'agi']),
            period: z.string(),
            declared: z.number().describe('As declared; negative = money back.'),
            reason: z.enum(['refund', 'zero', 'already_paid', 'period_not_ended']),
          }),
        )
        .describe('Declarations due that day that ask for nothing: left out, never netted against the payment.'),
    })
    .nullable()
    .optional()
    .describe('source due_date: what the payment consists of; null otherwise.'),
  balance: z
    .object({ saldo: z.number(), fetched_at: z.string().nullable() })
    .nullable()
    .describe('The saldo Skatteverket last reported for the skattekonto (positive = money on it), as information: never netted.'),
  warnings: z.array(
    z.object({
      code: z
        .enum(['late', 'date_moved', 'not_filed', 'possible_duplicate', 'same_due_date_parts'])
        .describe(
          'late: the day is on or after the due date (Skatteverket charges kostnadsränta); date_moved: the day asked for was no banking ' +
            'day; not_filed: the declaration is not on record as filed; possible_duplicate: a bank payment to the skattekonto of the ' +
            'same amount was made since the period, one warning per payment, executed or not gone out yet (status, ' +
            'requested_execution_date, pays_declaration); same_due_date_parts: other declarations (parts) are due the same day (due), ' +
            'total for all: pay them as one with suggested_source.',
        ),
      due: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      payment_order_id: z.string().optional(),
      executed_at: z.string().nullable().optional(),
      status: z.string().optional().describe('possible_duplicate: where that payment stands (a payment order status).'),
      requested_execution_date: z.string().optional().describe('possible_duplicate: the day that payment goes out (YYYY-MM-DD).'),
      pays_declaration: z
        .boolean()
        .optional()
        .describe('possible_duplicate: true when that payment is executed or signed, so the bank pays it; false while it waits for a person to approve or sign it.'),
      not_found_at_bank: z
        .boolean()
        .optional()
        .describe('possible_duplicate, set only then: the bank does not find that payment, which has probably left all the same. A person looks in the online bank before the tax is paid again.'),
      maybe_signed: z
        .boolean()
        .optional()
        .describe('possible_duplicate, set only then: that payment may be signed (maybe_signed on the order), so pays_declaration is true and a person looks in the online bank before the tax is paid again.'),
      source: z.enum(['vat_declaration', 'agi']).optional().describe('With several declarations in the payment: the one the warning is about.'),
      period: z.string().optional(),
      parts: z.array(DueDatePart).optional(),
      total: z.number().optional(),
      replaces_draft: z.boolean().optional(),
      suggested_source: z.object({ source: z.literal('due_date'), due_date: z.string() }).optional(),
    }),
  ),
  replaced_draft_ids: z.array(z.string().uuid()),
  merged_into: z
    .object({ payment_order_id: z.string(), status: z.string(), amount: z.number(), total: z.number() })
    .optional()
    .describe('The same day\'s unsigned order this amount was added to (amount before, total after); approve it again.'),
})

/** payment-orders.prepare with skattekonto: one payment in to the skattekonto (lib/payments/orders/prepare-skattekonto.ts). */
async function prepareSkattekonto(
  ctx: OperationContext,
  skattekonto: z.infer<typeof SkattekontoPayment>,
  input: { cash_account_id: string; execution_date?: string },
  dryRun: boolean,
) {
  const outcome = await prepareSkattekontoPaymentOrder(ctx, {
    cashAccountId: input.cash_account_id,
    amount: skattekonto.amount ?? null,
    executionDate: input.execution_date ?? null,
    source: toSkattekontoSource(skattekonto),
    today: todayIsoStockholm(),
    dryRun,
  })
  if (!outcome.ok || outcome.dryRun) return outcome
  const { order, warnings, replaced_draft_ids, merged_into, source, combined, balance } = outcome.data
  return {
    ok: true as const,
    created: true,
    data: {
      payment_orders: [toOrderOut(order)],
      skipped: [],
      warnings: [],
      skattekonto: {
        source: source
          ? {
              kind: source.kind,
              tax_period: source.tax_period,
              declared: source.declared,
              due_date: source.due_date,
              filed: source.filed,
              paid_at: source.paid_at,
            }
          : null,
        combined: combined ?? null,
        balance,
        warnings,
        replaced_draft_ids,
        ...(merged_into ? { merged_into } : {}),
      },
      next: {
        approve: '/api/v1/companies/{companyId}/payment-orders/approve',
        sign_in_app: paymentsPageUrl([order.id]),
      },
    },
  }
}

export const paymentOrdersPrepare = defineOperation({
  id: 'payment-orders.prepare',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Prepare draft bank payments (betalningar via banken) for supplier invoices, or one payment in to the skattekonto.',
    description:
      'Creates one draft payment order per payable supplier invoice, from one of the company\'s own bank accounts: the remaining ' +
      'amount, the due date (the banking day before it when it falls on a weekend or holiday, or today when that has passed) unless ' +
      'execution_date is given, the supplier\'s bankgiro, plusgiro or bank ' +
      'account, and as reference the OCR, else the invoice\'s payment reference as written, else the invoice number. Nothing reaches the bank: a draft is approved by a person ' +
      '(POST /payment-orders/approve) and then signed with BankID on the Betalningar page in Accounted. The database decides each ' +
      'order\'s payee check (known, new, changed) from the supplier card, the invoice and payments a person already approved; new and ' +
      'changed accounts need that person\'s confirmation at approval. Invoices that cannot be paid are skipped with a reason; the ' +
      'request fails only when nothing is payable. Dry-runnable: ?dry_run=true answers the lines without creating anything; each ' +
      'line carries document: what the invoice document states (document_id, the account and the OCR read off it, its total and due ' +
      'date) and checks (same, differs or missing) for the account and the reference against what would be paid; and looks_paid: the ' +
      'open bank transactions the invoice looks paid by already (transaction_id, date, text), empty when there are none. ' +
      'With skattekonto instead of supplier_invoice_ids it creates one draft payment in to the skattekonto: Skatteverket\'s bankgiro ' +
      '5050-1055 with the company\'s OCR number (set by Accounted, never typed). skattekonto.source names what it pays: next_charge ' +
      '(default: a skattekonto that has stood below zero for three banking days, else what it lacks for its next charge, less payments ' +
      'on their way), vat_declaration (ruta 49 of the momsdeklaration as filed, due ' +
      'on its deadline), agi (avdragen skatt + arbetsgivaravgifter of the arbetsgivardeklaration, due the 12th, 17th in January and ' +
      'August) or due_date (everything declared due on skattekonto.due_date as one payment, its parts in skattekonto.combined); ' +
      'skattekonto.amount pays another amount instead. The day defaults to the banking day before the due date, and for a ' +
      'skattekonto below zero to the earliest day the bank takes. The synced ' +
      'saldo comes back as information and is never netted. Nothing is booked when the order is made or paid: the bank row to ' +
      'Skatteverket is booked like any other, against the skattekonto account (1630).',
    useWhen:
      'The user wants to pay approved supplier invoices from their bank account in Accounted instead of a payment file, or to pay ' +
      'the moms or the arbetsgivardeklaration (or any amount) in to the skattekonto after filing. Call with the invoices or skattekonto ' +
      'and the account; then hand the person the Betalningar link (GET /payment-orders/signing-link).',
    doNotUseFor:
      'A payment file (POST /supplier-payment-batches), marking an invoice paid (mark-paid), or signing: no API or MCP door signs.',
    pitfalls: [
      'PAYMENTS_UNAVAILABLE: bank payments are not switched on for the company (no provider, or a sandbox company). Check GET /payment-orders/availability first.',
      'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE: the account needs a Swedish IBAN in SEK, enabled, at a bank the provider reaches; details.reason says which.',
      'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED: a company\'s ordinary account at Nordea pays no bankgiro or plusgiro number (nor the skattekonto); call again with details.suggested_cash_account_id, its PlusGiro account, or tell the person to connect one when it is null. Among several invoices such a one is skipped (plusgiro_account_required) and the rest are prepared.',
      'PAYMENT_DATE_TOO_FAR_AHEAD: execution_date, or the day before the skattekonto due date, is more than twelve months ahead, which the bank refuses; details.latest_execution_date is the last day it takes. Nothing is created and the day is never moved: prepare that payment when its day is nearer. An invoice whose own due date is that far ahead is skipped (payment_date_too_far_ahead).',
      'PAYMENT_ORDERS_INELIGIBLE: no invoice in the selection is payable; details.skipped names each reason.',
      'An invoice already in an open bank payment or an active betalfil is skipped (already_in_payment, in_payment_file), never paid twice.',
      'looks_paid on a dry run line names the open bank transactions of exactly the amount, dated on or after the invoice date and matched to no invoice (at most three): the invoice may have been paid outside Accounted already. Tell the person their dates and texts before they sign. When one is the payment, match it to the invoice (POST /transactions/{id}/match-supplier-invoice) instead of paying again. A warning: the payment can be made all the same.',
      'SAME_PAYMENT_NOT_FOUND_AT_BANK: the bank does not find an earlier payment of the same amount to the same payee, and that money has probably left. Nothing is created. A person looks in the online bank and answers in Accounted (Betalningar, Hantera), then the same request goes through; no API call answers it, and a dry run does not check it.',
      'use_stated_payee_for pays the account the invoice states instead of the supplier card for the listed invoices; the database then marks the order\'s payee changed and a person confirms it at approval.',
      'SEK invoices; another currency only where availability says cross_border (paid abroad from the SEK account under the bank\'s exchange quote, one payment per BankID); at most 100 invoices per call; execution_date may not be in the past.',
      'Send supplier_invoice_ids or skattekonto, never both.',
      'One open payment to Skatteverket per execution_date: an unsigned one takes the amount as an addition (skattekonto.merged_into); a signed one refuses SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT, pick another day. VAT and AGI due the same day: source due_date. Paying one alone warns same_due_date_parts.',
      'source due_date never nets: a declaration asking for nothing (a refund in ruta 49, already paid) is left out and listed in skattekonto.combined.excluded.',
      'SKATTEKONTO_PAYMENT_NOTHING_DUE: the declaration asks for no payment (details.reason refund, zero, already_paid, period_not_ended; for due_date also no_declaration, nothing_payable) or nothing is due on the skattekonto; skattekonto.amount pays in anyway.',
      'skattekonto.warnings not_filed: the declaration is not on record as filed; possible_duplicate: a bank payment to the skattekonto of the same amount was made since the period, one warning per payment: executed or signed (pays_declaration true), or waiting for a person to approve or sign it (pays_declaration false), with its status and requested_execution_date. Tell the person before they sign: one not signed is signed or cancelled on the Betalningar page instead of paying again. When a possible_duplicate has the payment_order_id of merged_into, this amount was added to a payment that already held the same amount, so it now holds it twice: tell the person, who cancels it there unless both are meant. An addition of another amount (moms and AGI due the same day) is no duplicate.',
    ],
    example: {
      request: { supplier_invoice_ids: [EXAMPLE_INVOICE_ID], cash_account_id: EXAMPLE_ACCOUNT_ID },
      response: {
        data: {
          payment_orders: [{ ...EXAMPLE_ORDER, supplier_invoice: null }],
          skipped: [],
          warnings: [],
          skattekonto: null,
          next: { approve: '/api/v1/companies/{companyId}/payment-orders/approve', sign_in_app: 'https://app.accounted.se/payments' },
        },
        meta: META,
      },
    },
  },
  input: z.object({
    supplier_invoice_ids: z
      .array(z.string().uuid())
      .min(1)
      .max(100)
      .optional()
      .describe('The supplier invoices to pay (supplier_invoice_id), 1-100. SEK, or another currency where availability says cross_border. Omit when skattekonto is sent.'),
    skattekonto: SkattekontoPayment.optional().describe(
      'Instead of supplier_invoice_ids: one payment in to the skattekonto (bankgiro 5050-1055, the company\'s OCR number).',
    ),
    cash_account_id: z
      .string()
      .uuid()
      .describe('The company bank account to pay from (cash_account_id from GET /payment-orders/availability, payable true; pays_giro true for a bankgiro or plusgiro number and the skattekonto).'),
    execution_date: isoDateSchema
      .optional()
      .describe('YYYY-MM-DD for every order; defaults per invoice to the due date, the banking day before it when it falls on a weekend or holiday, or today when that has passed. A non-banking day given here moves to the next banking day. Never in the past, and at most twelve months ahead.'),
    use_stated_payee_for: z
      .array(z.string().uuid())
      .max(100)
      .optional()
      .describe('Invoice ids where the account the invoice states is paid instead of the supplier card.'),
  }).superRefine((value, ctx) => {
    if (Boolean(value.supplier_invoice_ids) === Boolean(value.skattekonto)) {
      ctx.addIssue({ code: 'custom', path: ['supplier_invoice_ids'], message: 'Send supplier_invoice_ids or skattekonto, not both or neither.' })
    }
  }),
  output: z.object({
    payment_orders: z.array(OrderOut),
    skipped: z.array(z.object({ supplier_invoice_id: z.string().uuid(), reason: SKIP_REASON })),
    warnings: z.array(PrepareWarning),
    skattekonto: SkattekontoPrepared.nullable().optional().describe('For a payment in to the skattekonto: what it pays, and its warnings.'),
    next: z.object({
      approve: z.string().describe('The v1 path that attests the drafts (a person\'s API key).'),
      sign_in_app: z.string().describe('The Betalningar page where a person approves and signs with BankID.'),
    }),
  }),
  errorCodes: [
    'PAYMENTS_UNAVAILABLE',
    'PAYMENT_ORDERS_EMPTY_SELECTION',
    'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE',
    'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED',
    'PAYMENT_DATE_TOO_FAR_AHEAD',
    'PAYMENT_ORDERS_INELIGIBLE',
    'PAYMENT_ORDERS_ALREADY_IN_PAYMENT',
    'PAYMENT_ORDERS_IN_PAYMENT_FILE',
    'PAYMENT_ORDERS_AMOUNT_EXCEEDS_REMAINING',
    'PAYMENT_ORDERS_CURRENCY_MISMATCH',
    'PAYMENT_ORDERS_PAYEE_MISMATCH',
    'SAME_PAYMENT_NOT_FOUND_AT_BANK',
    'SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT',
    'SKATTEKONTO_PAYMENT_NOTHING_DUE',
    'SKATTEKONTO_PAYMENT_OCR_MISSING',
    'SKATTEKONTO_PAYMENT_AGI_NOT_FOUND',
    'AGI_PAYMENT_PERIOD_CONFLICT',
    'VAT_REPORT_FISCAL_YEAR_NOT_FOUND',
    'VAT_REPORT_GENERATION_FAILED',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/payment-orders' },
  mcp: {
    name: 'gnubok_prepare_payments',
    title: 'Prepare Bank Payments',
    description:
      'Stage draft bank payments for supplier invoices, or one payment in to the skattekonto (moms or AGI after filing, or any ' +
      'sum). Nothing reaches the bank until approved (gnubok_approve_payment_orders, or Betalningar) and signed with BankID. ' +
      'looks_paid: a bank row may have paid it.',
    keywords: [
      'betala via banken',
      'bankbetalning',
      'förbered betalning',
      'betala leverantörsfaktura',
      'leverantörsbetalning',
      'betalningsuppdrag',
      'bankid betalning',
      'open payments',
      'betala skatt',
      'betala moms',
      'betala in till skattekontot',
      'skattekonto',
      'arbetsgivaravgifter betala',
    ],
    stage: {
      pendingType: 'prepare_payment_orders',
      title: (input) => {
        const skattekonto = input.skattekonto as
          | { source?: string; year?: number; period?: number; month?: number; period_type?: string; due_date?: string }
          | undefined
        if (skattekonto) {
          if (skattekonto.source === 'due_date') {
            return stagedTitle('prepare_skattekonto_payment_due')`Förbered bankbetalning till Skatteverket: allt som förfaller ${skattekonto.due_date}`
          }
          if (skattekonto.source === 'vat_declaration') {
            return stagedTitle('prepare_skattekonto_payment_vat')`Förbered bankbetalning till Skatteverket: moms ${periodTitle(skattekonto.period_type as 'monthly' | 'quarterly' | 'yearly', Number(skattekonto.year), Number(skattekonto.period))}`
          }
          if (skattekonto.source === 'agi') {
            return stagedTitle('prepare_skattekonto_payment_agi')`Förbered bankbetalning till Skatteverket: arbetsgivardeklaration ${skattekonto.year}-${String(skattekonto.month).padStart(2, '0')}`
          }
          return stagedTitle('prepare_skattekonto_payment')`Förbered bankbetalning till Skatteverket`
        }
        const count = Array.isArray(input.supplier_invoice_ids) ? input.supplier_invoice_ids.length : 0
        return count === 1
          ? stagedTitle('prepare_payment_orders_one')`Förbered bankbetalning: ${count} leverantörsfaktura`
          : stagedTitle('prepare_payment_orders')`Förbered bankbetalning: ${count} leverantörsfakturor`
      },
      extras: () => ({
        next: {
          description:
            'Once this proposal is approved the drafts exist: stage gnubok_approve_payment_orders with their payment_order_ids ' +
            '(gnubok_list_payment_orders, status draft). A payment to a new or changed account: stage gnubok_request_payment_approval, ' +
            'one proposal per account, which only a person approves (with their own BankID through its link, or on Betalningar).',
          tool: 'gnubok_approve_payment_orders',
        },
      }),
    },
  },
  run: async (ctx, input, { dryRun }) => {
    if (input.skattekonto) return prepareSkattekonto(ctx, input.skattekonto, input, dryRun)
    const outcome = await preparePaymentOrders(ctx, {
      supplierInvoiceIds: input.supplier_invoice_ids ?? [],
      cashAccountId: input.cash_account_id,
      executionDate: input.execution_date ?? null,
      useStatedPayeeFor: input.use_stated_payee_for,
      today: todayIsoStockholm(),
      dryRun,
    })
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      created: true,
      data: {
        payment_orders: outcome.data.orders.map((order) => toOrderOut(order)),
        skipped: outcome.data.skipped,
        warnings: outcome.data.warnings,
        skattekonto: null,
        next: {
          approve: '/api/v1/companies/{companyId}/payment-orders/approve',
          sign_in_app: paymentsPageUrl(outcome.data.orders.map((order) => order.id)),
        },
      },
    }
  },
})

// ─────────────────────────────────────────────────────────────────
// approve / unapprove
// ─────────────────────────────────────────────────────────────────

/** What approve and un-approve show on a dry run: the orders as they stand. */
async function orderStatusPreview(ctx: OperationContext, orderIds: string[]): Promise<Record<string, unknown>> {
  const { data, error } = await ctx.supabase
    .from('payment_orders')
    .select('id, supplier_invoice_id, status, payee_check, amount, currency')
    .eq('company_id', ctx.companyId)
    .in('id', orderIds)
  if (error) throw error
  const rows = (data ?? []) as Array<{
    id: string
    supplier_invoice_id: string | null
    status: string
    payee_check: string
    amount: number
    currency: string
  }>
  return {
    payment_orders: rows.map((row) => ({
      payment_order_id: row.id,
      supplier_invoice_id: row.supplier_invoice_id,
      status: row.status,
      payee_check: row.payee_check,
      amount: Number(row.amount),
      currency: row.currency,
    })),
    missing: orderIds.filter((id) => !rows.some((row) => row.id === id)),
    needs_payee_confirmation: rows
      .filter((row) => row.payee_check === 'new' || row.payee_check === 'changed')
      .map((row) => row.supplier_invoice_id),
  }
}

/**
 * Whether the request came through an agent connection: the OAuth token an
 * MCP client holds (credentialActor: mcp_oauth), which reaches REST v1 too;
 * withApiV1 runs the handler as that actor. Its approval follows the rule of
 * gnubok_approve_payment_orders: it never confirms an account, and approves
 * only what agentMayApprove passes. A key a person created for an integration
 * (api_key) and a service account's key approve as before.
 */
function viaAgentConnection(): boolean {
  return isAgentConnection(getActor())
}

/** An agent connection's account confirmation, refused before the operation reads or writes anything. */
function agentConfirmsPayee(orderIds: string[]): OperationOutcome<never> {
  return {
    ok: false,
    code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_NEEDS_PERSON',
    details: { approve_in_app: paymentsPageUrl(orderIds) },
  }
}

/** A payment as an agent's approval is checked before it is made (agentApprovalRefusal). */
type AgentApprovalRow = Pick<
  PaymentOrderRow,
  | 'id'
  | 'status'
  | 'supplier_invoice_id'
  | 'payee_check'
  | 'payee_name'
  | 'payee_type'
  | 'payee_bankgiro'
  | 'payee_plusgiro'
  | 'payee_clearing'
  | 'payee_account'
  | 'payee_iban'
  | 'payee_source'
>

/** The payments an agent connection's dry run checks (agentApprovalRefusal). */
async function readAgentApprovalRows(ctx: OperationContext, orderIds: string[]): Promise<AgentApprovalRow[]> {
  const { data, error } = await ctx.supabase
    .from('payment_orders')
    .select('id, status, supplier_invoice_id, payee_check, payee_name, payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_iban, payee_source')
    .eq('company_id', ctx.companyId)
    .in('id', orderIds)
  if (error) throw error
  return (data ?? []) as AgentApprovalRow[]
}

export const paymentOrdersApprove = defineOperation({
  id: 'payment-orders.approve',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'high',
  reversible: true,
  docs: {
    summary: 'Approve (attest) draft bank payments so they can be signed.',
    description:
      'Moves draft orders to approved: the attestation that these invoices are to be paid, from this account, to these payees. ' +
      'An order to an account that is new for the supplier or differs from the supplier card (payee.check new or changed) needs ' +
      'its invoice named in confirmed_payee_invoice_ids: one confirmation per invoice, never one flag for a whole selection. ' +
      'Only a person confirms an account. With an agent connection\'s token (the OAuth token of an MCP connection, which this API ' +
      'also takes) the approval follows gnubok_approve_payment_orders: it approves payments to an account paid before (payee.check ' +
      'known, as a payment in to the skattekonto always is) and nothing else. A payment to a new or changed account, or to an ' +
      'employee account no salary was paid to yet (payee.check unchecked), is refused, and a request that names ' +
      'confirmed_payee_invoice_ids is refused before any payment is read or changed. ' +
      'Nothing reaches the bank: signing with BankID happens on the Betalningar page, by a person. All or nothing: a draft that ' +
      'changed meanwhile fails the request. Undo with POST /payment-orders/unapprove. ' +
      'Accounted records the key\'s user as the approver. When the call relays an approval made in your own system (a client ' +
      'who attested in your portal), name that person in approval_note: it is kept in each payment\'s history and shown on the ' +
      'Betalningar page.',
    useWhen:
      'The person behind the API key has checked the drafts and attests them, or the key relays an approval a person made in ' +
      'your own system (name them in approval_note), before signing in Accounted.',
    doNotUseFor: 'Signing (only a person signs, in Accounted) or preparing (POST /payment-orders).',
    pitfalls: [
      'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED, with a key a person created: details.orders lists the payments whose account must be confirmed (id, supplier_invoice_id, payee_check new or changed). Resend with their supplier_invoice_id in confirmed_payee_invoice_ids after a person has checked the account; a payment without an invoice (a manual payment) is approved by a person on Betalningar.',
      'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED, with an agent connection\'s token (an OAuth token, as an MCP client holds), answers as gnubok_approve_payment_orders does: details.orders (payment_order_id, supplier_invoice_id, payee_check) lists the payments to an account no person has confirmed (new, changed or unchecked), details.accounts (payee_account, payee_name, payment_order_ids) groups them by account, and details.approve_in_app is the Betalningar page with them. Stage gnubok_request_payment_approval once per account (a person approves with their own BankID through its link, or under Att göra) or have a person approve them on Betalningar, and approve the rest here without them.',
      'PAYMENT_ORDERS_PAYEE_CONFIRMATION_NEEDS_PERSON (403): the token is an agent connection\'s and the request named confirmed_payee_invoice_ids. Only a person confirms an account: send the approval without them, as above. A key a person created, and a service account\'s key, approve and confirm as before.',
      'PAYMENT_ORDERS_WRONG_STATUS: an order is no longer a draft (details.orders); reload and select again.',
      'SKATTEKONTO_PAYMENT_DAY_TAKEN: a skattekonto draft whose day passed would move onto a day that already has an open skattekonto payment; cancel it and prepare it again (the amount is added to that day\'s payment).',
      'Over MCP, gnubok_approve_payment_orders stages the same approval for orders to an account paid before (payee.check known) or in to the skattekonto; it never confirms an account. gnubok_request_payment_approval stages the approval of the others, one account per proposal, which only a person gives, with their own BankID or in Accounted.',
    ],
    example: {
      request: { payment_order_ids: [EXAMPLE_ORDER_ID], approval_note: 'Approved in our client portal by Anna Berg' },
      response: { data: { approved_payment_order_ids: [EXAMPLE_ORDER_ID], sign_in_app: 'https://app.accounted.se/payments' }, meta: META },
    },
  },
  input: z.object({
    payment_order_ids: ORDER_IDS,
    confirmed_payee_invoice_ids: z
      .array(z.string().uuid())
      .max(100)
      .optional()
      .describe(
        'Supplier invoice ids whose payee account the person checked; required for every order with payee.check new or changed. ' +
          'A person\'s key only: an agent connection\'s token is refused (PAYMENT_ORDERS_PAYEE_CONFIRMATION_NEEDS_PERSON).',
      ),
    approval_note: ApprovalNoteSchema.optional().describe(
      `Who approved in your own system when this call relays their approval, e.g. the person who attested in your portal. One line, at most ${APPROVAL_NOTE_MAX_LENGTH} characters. ` +
        'Kept in each payment\'s history and shown on the Betalningar page; the key\'s user stays the approver on record.',
    ),
  }),
  output: z.object({
    approved_payment_order_ids: z.array(z.string().uuid()),
    sign_in_app: z.string().describe('The Betalningar page where a person signs the approved orders with BankID.'),
  }),
  errorCodes: [
    'PAYMENT_ORDERS_EMPTY_SELECTION',
    'PAYMENT_ORDER_NOT_FOUND',
    'PAYMENT_ORDERS_WRONG_STATUS',
    'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
    'PAYMENT_ORDERS_PAYEE_CONFIRMATION_NEEDS_PERSON',
    'SKATTEKONTO_PAYMENT_DAY_TAKEN',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/payment-orders/approve' },
  run: async (ctx, input, { dryRun }) => {
    const byAgent = viaAgentConnection()
    if (byAgent && input.confirmed_payee_invoice_ids?.length) return agentConfirmsPayee(input.payment_order_ids)
    if (dryRun) {
      // An agent connection's preview never promises an approval it would be
      // refused: it answers what the commit would, in the commit's order.
      if (byAgent) {
        const ids = [...new Set(input.payment_order_ids)]
        const refusal = agentApprovalRefusal(ids, await readAgentApprovalRows(ctx, ids))
        if (refusal) return refusal
      }
      return { ok: true, dryRun: true, preview: await orderStatusPreview(ctx, input.payment_order_ids) }
    }
    const outcome = await approvePaymentOrders(ctx, {
      orderIds: input.payment_order_ids,
      confirmedPayeeInvoiceIds: input.confirmed_payee_invoice_ids,
      approvalNote: input.approval_note,
      byAgent,
    })
    // The refusal gnubok_approve_payment_orders answers, with the proposals that ask a person.
    if (byAgent && !outcome.ok && outcome.code === 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED') {
      const orders = (outcome.details?.orders ?? []) as Array<{ id: string; supplier_invoice_id: string | null; payee_check: string }>
      return personConfirmsPayee(orders, (outcome.details?.accounts ?? []) as PayeeAccountGroup[])
    }
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      data: { approved_payment_order_ids: outcome.data.approved, sign_in_app: paymentsPageUrl(outcome.data.approved) },
    }
  },
})

/**
 * The agent's refusal of a payment whose account a person has not confirmed:
 * the orders and the accounts they go to, the proposals that ask a person
 * (gnubok_request_payment_approval, the next step: one per account, the
 * first one's payments handed over), the page where a person approves them,
 * and what an agent may approve instead.
 */
function personConfirmsPayee(
  orders: Array<{ id: string; supplier_invoice_id: string | null; payee_check: string }>,
  accounts: PayeeAccountGroup[],
): OperationOutcome<never> {
  const count = orders.length
  const ids = orders.map((o) => o.id)
  const first = (accounts[0]?.payment_order_ids ?? ids).slice(0, PERSON_PAYMENT_APPROVAL_MAX_ORDERS)
  return {
    ok: false,
    code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
    details: {
      orders: orders.map((o) => ({ payment_order_id: o.id, supplier_invoice_id: o.supplier_invoice_id, payee_check: o.payee_check })),
      accounts,
      approve_in_app: paymentsPageUrl(ids),
    },
    messageSv:
      `Ingen person har bekräftat kontot för ${count === 1 ? 'en betalning' : `${count} betalningar`}: det är nytt, ändrat eller ett ` +
      'anställdskonto som ingen lön har betalats till än. En person kontrollerar kontot och godkänner betalningarna dit med sitt ' +
      'BankID via en länk, ett konto i taget, eller i Accounted under Betalningar. En agent godkänner bara betalningar till konton ' +
      'som har betalats förut och till skattekontot.',
    messageEn:
      `No person has confirmed the account of ${count === 1 ? 'one payment' : `${count} payments`} (details.orders): it is new, ` +
      'changed, or an employee account no salary was paid to yet. Stage gnubok_request_payment_approval for them, one proposal per ' +
      'account (details.accounts): a person checks the account and approves with their own BankID through the link in its answer, ' +
      'or in Accounted on Betalningar (details.approve_in_app). An agent approves payments to accounts paid before and to the ' +
      'skattekonto only: stage the others without these.',
    remediation: {
      description:
        'Stage gnubok_request_payment_approval once per account in details.accounts, each with that account\'s payment_order_ids: ' +
        `one approval confirms one account. A proposal holds at most ${PERSON_PAYMENT_APPROVAL_MAX_ORDERS} payments, so an account ` +
        'with more takes further proposals. Only a person approves each, with their own BankID through the answer\'s ' +
        'bankid_approval.url, or in Accounted. Stage gnubok_approve_payment_orders again without these for the other payments.',
      tool: 'gnubok_request_payment_approval',
      args: { payment_order_ids: first },
    },
  }
}

/**
 * An agent's approval checked before it is made, in the order its commit
 * (approvePaymentOrders with byAgent) checks it: every payment found, every
 * one still a draft, then every one to an account agentMayApprove passes.
 * Null when the approval would go through. The staging of
 * gnubok_approve_payment_orders and the dry run of an agent connection's
 * POST /payment-orders/approve ask it.
 */
function agentApprovalRefusal(ids: readonly string[], rows: readonly AgentApprovalRow[]): OperationOutcome<never> | null {
  const missing = ids.filter((id) => !rows.some((row) => row.id === id))
  if (missing.length > 0) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND', details: { missing } }
  const notDraft = rows.filter((row) => row.status !== 'draft')
  if (notDraft.length > 0) {
    return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { orders: notDraft.map((o) => ({ id: o.id, status: o.status })) } }
  }
  const waiting = rows.filter((row) => !agentMayApprove(row))
  return waiting.length > 0 ? personConfirmsPayee(waiting, payeeAccountGroups(waiting)) : null
}

/**
 * An agent's approval (attestation) of draft bank payments: staged by
 * gnubok_approve_payment_orders as approve_payment_orders, committed by the
 * proposal's approval through approvePaymentOrders, the function the
 * Betalningar page and POST /payment-orders/approve run. MCP only: v1 keeps
 * payment-orders.approve.
 *
 * It never confirms an account: only an order agentMayApprove passes (an
 * account paid before) is approved, checked on staging and again at the
 * commit, which passes no confirmation. And only as the approver saw it:
 * staging pins each order's amount, currency, paying account and day, and the
 * banking day the preview showed (pinParams), and the commit refuses an order
 * that changed since, such as a skattekonto order another due amount was
 * added to, or one approved a banking day later than staged, which would pay
 * on another day than the one shown. Nothing reaches the bank:
 * a person still signs with BankID, on Betalningar or through
 * gnubok_request_payment_signature.
 */
const PinnedOrder = z.object({
  payment_order_id: z.string().uuid(),
  amount: z.number(),
  currency: z.string(),
  cash_account_id: z.string().uuid().nullable(),
  requested_execution_date: z.string().nullable(),
  // The banking day the preview showed (StagedOrderPin.execution_date); a proposal staged before it was pinned has none.
  execution_date: z.string().nullable().optional(),
})

export const paymentOrdersAttest = defineOperation({
  id: 'payment-orders.attest',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'high',
  reversible: true,
  docs: {
    summary: 'Stage an agent\'s approval (attestation) of draft bank payments to accounts paid before.',
    description:
      'Stages moving draft orders to approved, the attestation that they are to be paid, from this account, to these payees, ' +
      'so a person can sign them with BankID. Only orders to an account paid before (payee.check known) and payments in to the ' +
      'skattekonto. A new or changed account, or an employee account no salary was paid to yet, is refused: stage ' +
      'gnubok_request_payment_approval for those, one proposal per account, which only a person approves, with their own BankID or in Accounted. Approving the ' +
      'proposal checks each payment again: one that is no ' +
      'longer a draft, whose amount, currency, paying account or day changed after staging, or that would get another banking ' +
      'day than the preview\'s execution_date (approved a banking day later than staged) is refused. ' +
      'Approved, the orders wait for a BankID signing; a person takes an approval back on Betalningar. ' +
      'When the approval relays one made in your own system, name that person in approval_note: it is kept in each payment\'s history.',
    useWhen:
      'Drafts from gnubok_prepare_payments or gnubok_prepare_salary_payments are checked and should be signed: approve them, then ' +
      'stage gnubok_request_payment_signature for the firmatecknare, or hand out the Betalningar link.',
    doNotUseFor:
      'Confirming an account (gnubok_request_payment_approval: a person approves it), signing (a person, with BankID) or preparing (gnubok_prepare_payments).',
    pitfalls: [
      'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED: details.orders lists the payments to an account no person has confirmed and details.accounts groups them by account; stage gnubok_request_payment_approval once per account (a person approves each with BankID, or on Betalningar: details.approve_in_app) and the rest here without them.',
      'PAYMENT_ORDERS_WRONG_STATUS: an order is no longer a draft (details.orders); read the orders again.',
      'PAYMENT_ORDERS_CHANGED_SINCE_STAGED: a payment changed after staging, such as a skattekonto payment another due amount was added to, or approving it now would give it another banking day than the preview showed (details.orders shows each as it is now, its execution_date now and the staged_execution_date shown); read the orders again and stage a new approval.',
      'SKATTEKONTO_PAYMENT_DAY_TAKEN: a skattekonto draft whose day passed would move onto a day that already has an open skattekonto payment; cancel it and prepare it again.',
    ],
    example: {
      request: { payment_order_ids: [EXAMPLE_ORDER_ID], approval_note: 'Approved in our client portal by Anna Berg' },
      response: { data: { approved_payment_order_ids: [EXAMPLE_ORDER_ID], sign_in_app: 'https://app.accounted.se/payments' }, meta: META },
    },
  },
  input: z.object({
    payment_order_ids: ORDER_IDS,
    approval_note: ApprovalNoteSchema.optional().describe(
      `Who approved in your own system when this relays their approval, e.g. the person who attested in your app. One line, at most ${APPROVAL_NOTE_MAX_LENGTH} characters. ` +
        'Kept in each payment\'s history and shown on the Betalningar page.',
    ),
    expected_orders: z
      .array(PinnedOrder)
      .max(100)
      .optional()
      .describe('Pinned at staging: each payment as the approver saw it. Leave it out.'),
  }),
  output: z.object({
    approved_payment_order_ids: z.array(z.string().uuid()),
    sign_in_app: z.string().describe('The Betalningar page where a person signs the approved orders with BankID.'),
  }),
  errorCodes: [
    'PAYMENT_ORDERS_EMPTY_SELECTION',
    'PAYMENT_ORDER_NOT_FOUND',
    'PAYMENT_ORDERS_WRONG_STATUS',
    'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
    'PAYMENT_ORDERS_CHANGED_SINCE_STAGED',
    'SKATTEKONTO_PAYMENT_DAY_TAKEN',
  ],
  mcp: {
    name: 'gnubok_approve_payment_orders',
    title: 'Approve Bank Payments',
    description:
      'Stage approving (attesting) draft bank payments to accounts paid before, or in to the skattekonto, so a person signs them ' +
      'with BankID (gnubok_request_payment_signature). A payment to an account nobody confirmed is refused: stage gnubok_request_payment_approval per account.',
    keywords: ['attestera betalning', 'attestera', 'godkänn betalning', 'godkänn bankbetalning', 'attest bankbetalning', 'betalningsorder', 'utkast betalning'],
    stage: {
      pendingType: 'approve_payment_orders',
      title: (input) => {
        const count = Array.isArray(input.payment_order_ids) ? input.payment_order_ids.length : 0
        return count === 1
          ? stagedTitle('approve_payment_orders_one')`Godkänn bankbetalning: ${count} betalning`
          : stagedTitle('approve_payment_orders')`Godkänn bankbetalningar: ${count} betalningar`
      },
      // The commit holds to what the approver saw: each payment's amount,
      // currency, paying account and day (a skattekonto draft grows in place
      // when another due amount joins its day), and the banking day shown.
      pinParams: (input, preview) => ({
        ...input,
        expected_orders: Array.isArray(preview.payment_orders)
          ? (preview.payment_orders as Array<Record<string, unknown>>).map((o) => ({
              payment_order_id: o.payment_order_id,
              amount: o.amount,
              currency: o.currency,
              cash_account_id: o.cash_account_id,
              requested_execution_date: o.requested_execution_date,
              execution_date: o.execution_date,
            }))
          : undefined,
      }),
      extras: (input) => ({
        next: {
          description:
            'Once this proposal is approved the payments wait for a BankID signing: stage gnubok_request_payment_signature for the ' +
            'person who signs, or hand out the Betalningar link (gnubok_get_payments_signing_link).',
          tool: 'gnubok_request_payment_signature',
          args: { payment_order_ids: input.payment_order_ids },
        },
      }),
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const ids = [...new Set(input.payment_order_ids)]
    if (dryRun) {
      const { data, error } = await ctx.supabase
        .from('payment_orders')
        .select(ORDER_COLUMNS)
        .eq('company_id', ctx.companyId)
        .in('id', ids)
      if (error) return { ok: false, code: 'INTERNAL_ERROR', error }
      const rows = (data ?? []) as unknown as OrderSelectRow[]
      const refusal = agentApprovalRefusal(ids, rows)
      if (refusal) return refusal
      const orders = rows.map((row) => toOrderOut(row))
      const currencies = new Set(orders.map((o) => o.currency))
      const today = todayIsoStockholm()
      return {
        ok: true,
        dryRun: true,
        preview: {
          payment_orders: orders.map((o) => ({
            payment_order_id: o.payment_order_id,
            supplier_invoice_id: o.supplier_invoice_id,
            invoice_number: o.supplier_invoice?.supplier_invoice_number ?? null,
            payee: o.payee,
            amount: o.amount,
            currency: o.currency,
            requested_execution_date: o.requested_execution_date,
            // The banking day the payment gets when approved today (approvePaymentOrders moves the day it carries there).
            execution_date: bankDayFor(o.requested_execution_date, today),
            cash_account_id: o.cash_account_id,
          })),
          order_count: orders.length,
          // A total only where the payments share one currency.
          total_amount: currencies.size === 1 ? roundOre(orders.reduce((sum, o) => sum + o.amount, 0)) : null,
          currency: currencies.size === 1 ? orders[0].currency : null,
          ...(input.approval_note ? { approval_note: input.approval_note } : {}),
        },
      }
    }
    const outcome = await approvePaymentOrders(ctx, {
      orderIds: ids,
      approvalNote: input.approval_note,
      byAgent: true,
      expected: input.expected_orders,
    })
    if (!outcome.ok && outcome.code === 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED') {
      const orders = (outcome.details?.orders ?? []) as Array<{ id: string; supplier_invoice_id: string | null; payee_check: string }>
      return personConfirmsPayee(orders, (outcome.details?.accounts ?? []) as PayeeAccountGroup[])
    }
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      data: { approved_payment_order_ids: outcome.data.approved, sign_in_app: paymentsPageUrl(outcome.data.approved) },
    }
  },
})

// ─────────────────────────────────────────────────────────────────
// request-approval: a person's approval of drafts to an account nobody confirmed
// ─────────────────────────────────────────────────────────────────

/**
 * A person's approval (attestation) of draft bank payments to an account no
 * person has confirmed: a new or changed account, or an employee account no
 * salary has gone to yet, the orders agentMayApprove refuses. Staged by
 * gnubok_request_payment_approval as approve_payment_orders_new_payee, which
 * no agent approves (WEB_ONLY_APPROVAL_TYPES): a person who may approve
 * proposals in the company approves it in Accounted, or with their own
 * BankID through the proposal's link (lib/pending-operations/bankid-link),
 * without signing in. MCP only, like payment-orders.attest.
 *
 * A tool of its own rather than a branch of gnubok_approve_payment_orders:
 * that one stages a proposal an agent may approve, this one a proposal only a
 * person decides, and one tool staging either by what the orders hold would
 * answer an approve call or a BankID link depending on data the agent has not
 * read.
 *
 * One proposal confirms one account (ordersByPayeeAccount): the payments to
 * that account may share it, payments to another go in a proposal of their
 * own, so a changed account never hides among ordinary ones. Checked on
 * staging (PAYMENT_ORDERS_ONE_ACCOUNT_PER_APPROVAL) and again at the commit.
 *
 * The approval runs approvePaymentOrders as that person (approved_by),
 * confirming the account of exactly the staged orders: confirmedPayeeInvoiceIds
 * for an order with an invoice, confirmedPayeeOrderIds for one without. And
 * only as the person saw them: staging pins each order's amount, currency,
 * paying account, day and the banking day shown, invoice, payee name and
 * account, and the commit refuses an order that changed since. Nothing
 * reaches the bank: a person still signs with BankID.
 */
const PersonPinnedOrder = PinnedOrder.extend({
  supplier_invoice_id: z.string().uuid().nullable(),
  payee_name: z.string().nullable(),
  payee_account: z.string().nullable(),
})

/** A payment as the person approving it is shown it: what they confirm, the account as the machine doors show it. */
function personApprovalLine(row: PersonApprovalOrderRow, today: string) {
  return {
    payment_order_id: row.id,
    supplier_invoice_id: row.supplier_invoice_id,
    invoice_number: invoiceNumberOf(row),
    payee_name: row.payee_name,
    payee_account: payeeAccountShown(row),
    reason: personApprovalReason(row),
    amount: Number(row.amount),
    currency: row.currency,
    requested_execution_date: row.requested_execution_date,
    // The banking day the payment gets when approved today (approvePaymentOrders moves the day it carries there).
    execution_date: bankDayFor(row.requested_execution_date, today),
    cash_account_id: row.cash_account_id,
    paying_account: payingAccountOf(row.debtor_snapshot),
  }
}

/** The refusal of an order an agent may approve itself: no person needs to confirm its account. */
function noPersonNeeded(orders: Array<{ id: string; supplier_invoice_id: string | null }>): OperationOutcome<never> {
  return {
    ok: false,
    code: 'PAYMENT_ORDERS_NO_PERSON_NEEDED',
    details: { orders: orders.map((o) => ({ payment_order_id: o.id, supplier_invoice_id: o.supplier_invoice_id })) },
    remediation: {
      description:
        'These payments go to an account paid before or in to the skattekonto: stage gnubok_approve_payment_orders for them, and this ' +
        'proposal again without them.',
      tool: 'gnubok_approve_payment_orders',
      args: { payment_order_ids: orders.map((o) => o.id) },
    },
  }
}

/** The refusal of a proposal whose payments go to more than one account: one person's approval confirms one. */
function oneAccountPerApproval(accounts: PayeeAccountGroup[]): OperationOutcome<never> {
  return {
    ok: false,
    code: 'PAYMENT_ORDERS_ONE_ACCOUNT_PER_APPROVAL',
    details: { accounts },
    remediation: {
      description:
        'One approval confirms one account, so a changed account never hides among ordinary ones: stage this tool once per account ' +
        'in details.accounts, each with that account\'s payment_order_ids.',
      tool: 'gnubok_request_payment_approval',
      args: { payment_order_ids: accounts[0]!.payment_order_ids },
    },
  }
}

export const paymentOrdersRequestApproval = defineOperation({
  id: 'payment-orders.request-approval',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'high',
  reversible: true,
  docs: {
    summary: 'Stage a person\'s approval (attestation) of draft bank payments to one account no person has confirmed.',
    description:
      'Stages moving draft orders to approved for payments gnubok_approve_payment_orders refuses: to an account that is new for the ' +
      'payee, that differs from the supplier card, or an employee account no salary was paid to yet. One proposal confirms one ' +
      'account: the payments to that account may share it, a payment to another account goes in a proposal of its own. Only a ' +
      'person approves the proposal, never an agent: someone who may approve proposals in the company, with their own BankID ' +
      'through the answer\'s bankid_approval.url (no Accounted login needed), or in Accounted. They see each payment with the ' +
      'payee, the account, the amount, the day and the paying account before they approve, and approving confirms the account. ' +
      'An employee\'s account shows in full only in Accounted, to someone who may approve; the link shows its clearing number ' +
      'and last four digits, as Betalningar does. A payment that is no longer a draft, that changed after staging, or that ' +
      'would get another banking day than the preview\'s execution_date (approved a banking day later than staged) is ' +
      'refused. Approved, the payments wait for a BankID signing.',
    useWhen:
      'gnubok_approve_payment_orders answered PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED for drafts the user wants paid: stage this ' +
      'once per account in its details.accounts and hand the person who approves payments each bankid_approval.url, for example in ' +
      'your own app.',
    doNotUseFor:
      'Payments to an account paid before or in to the skattekonto (gnubok_approve_payment_orders), signing (a person, with BankID: ' +
      'gnubok_request_payment_signature), or new bank details on a supplier invoice not being paid yet (gnubok_confirm_supplier_payee).',
    pitfalls: [
      'Only a person approves it: gnubok_approve_pending_operation refuses this type. Hand the person bankid_approval.url from the staging answer or gnubok_list_pending_operations, or send them to Att göra in Accounted.',
      'PAYMENT_ORDERS_ONE_ACCOUNT_PER_APPROVAL: the payments go to more than one account (details.accounts groups them); stage one proposal per account. The first payment to each new account, and a first salary to each employee, is one BankID approval per account; once that payment has reached the bank, later payments to the account an agent approves with gnubok_approve_payment_orders.',
      `At most ${PERSON_PAYMENT_APPROVAL_MAX_ORDERS} payments to the account per proposal, so the BankID app shows every payment the person signs for; stage another proposal for more.`,
      'PAYMENT_ORDERS_NO_PERSON_NEEDED: an order goes to an account paid before or in to the skattekonto (details.orders); stage those with gnubok_approve_payment_orders.',
      'PAYMENT_ORDERS_WRONG_STATUS: an order is no longer a draft (details.orders); read the orders again.',
      'PAYMENT_ORDERS_CHANGED_SINCE_STAGED: a payment changed after staging, or approving it now would give it another banking day than the preview showed (details.orders shows each as it is now, its execution_date now and the staged_execution_date shown); read the orders again and stage a new proposal.',
      'A new or changed account is how invoice fraud gets paid: the person checks each account with the payee on a channel they already know, never through the invoice or the e-mail it came with.',
    ],
    example: {
      request: { payment_order_ids: [EXAMPLE_ORDER_ID] },
      response: { data: { approved_payment_order_ids: [EXAMPLE_ORDER_ID], sign_in_app: 'https://app.accounted.se/payments' }, meta: META },
    },
  },
  input: z.object({
    payment_order_ids: z
      .array(z.string().uuid())
      .min(1)
      .max(PERSON_PAYMENT_APPROVAL_MAX_ORDERS)
      .describe(
        `Payment order ids (payment_order_id) of drafts to one account no person has confirmed, 1-${PERSON_PAYMENT_APPROVAL_MAX_ORDERS}.`,
      ),
    expected_orders: z
      .array(PersonPinnedOrder)
      .max(PERSON_PAYMENT_APPROVAL_MAX_ORDERS)
      .optional()
      .describe('Pinned at staging: each payment as the approver saw it. Leave it out.'),
  }),
  output: z.object({
    approved_payment_order_ids: z.array(z.string().uuid()),
    sign_in_app: z.string().describe('The Betalningar page where a person signs the approved orders with BankID.'),
  }),
  errorCodes: [
    'PAYMENT_ORDERS_EMPTY_SELECTION',
    'PAYMENT_ORDER_NOT_FOUND',
    'PAYMENT_ORDERS_WRONG_STATUS',
    'PAYMENT_ORDERS_NO_PERSON_NEEDED',
    'PAYMENT_ORDERS_ONE_ACCOUNT_PER_APPROVAL',
    'PAYMENT_ORDERS_CHANGED_SINCE_STAGED',
  ],
  mcp: {
    name: 'gnubok_request_payment_approval',
    title: 'Request Bank Payment Approval',
    description:
      'Stage a person\'s approval of draft bank payments to one account nobody confirmed (new, changed, an employee\'s first ' +
      'salary): one proposal per account. Only a person approves it, with their own BankID through the answer\'s ' +
      'bankid_approval.url or in Accounted.',
    keywords: [
      'attestera betalning',
      'godkänn betalning',
      'nytt konto',
      'ändrat konto',
      'nya bankuppgifter',
      'bekräfta konto',
      'första lönen',
      'godkänn med bankid',
      'betalningsmottagare',
    ],
    stage: {
      pendingType: 'approve_payment_orders_new_payee',
      title: (input, preview) => {
        const orders = Array.isArray(preview?.payment_orders) ? (preview.payment_orders as Array<Record<string, unknown>>) : []
        const count = Array.isArray(input.payment_order_ids) ? input.payment_order_ids.length : 0
        const name = count === 1 && typeof orders[0]?.payee_name === 'string' && orders[0].payee_name ? orders[0].payee_name : null
        return name
          ? stagedTitle('approve_payment_orders_new_payee_one')`Godkänn betalning till obekräftat konto: ${name}`
          : stagedTitle('approve_payment_orders_new_payee')`Godkänn betalningar till obekräftat konto: ${count} betalningar`
      },
      // The commit holds to what the person saw, and confirms the account of
      // exactly these orders: each one's amount, currency, paying account,
      // day and banking day, invoice, payee name and account as the preview
      // shows it.
      pinParams: (input, preview) => ({
        ...input,
        expected_orders: Array.isArray(preview.payment_orders)
          ? (preview.payment_orders as Array<Record<string, unknown>>).map((o) => ({
              payment_order_id: o.payment_order_id,
              amount: o.amount,
              currency: o.currency,
              cash_account_id: o.cash_account_id,
              requested_execution_date: o.requested_execution_date,
              execution_date: o.execution_date,
              supplier_invoice_id: o.supplier_invoice_id,
              payee_name: o.payee_name,
              payee_account: o.payee_account,
            }))
          : undefined,
      }),
      extras: (input) => ({
        next: {
          description:
            'Only a person approves this proposal: hand them bankid_approval.url, or they approve it in Accounted. Once it is approved ' +
            'the payments wait for a BankID signing: stage gnubok_request_payment_signature for the person who signs, or hand out the ' +
            'Betalningar link (gnubok_get_payments_signing_link).',
          tool: 'gnubok_request_payment_signature',
          args: { payment_order_ids: input.payment_order_ids },
        },
      }),
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const ids = [...new Set(input.payment_order_ids)]
    if (dryRun) {
      const { rows, error } = await readPersonApprovalOrders(ctx.supabase, ctx.companyId, ids)
      if (error) return { ok: false, code: 'INTERNAL_ERROR', error }
      const byId = new Map(rows.map((row) => [row.id, row]))
      const missing = ids.filter((id) => !byId.has(id))
      if (missing.length > 0) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND', details: { missing } }
      const notDraft = rows.filter((row) => row.status !== 'draft')
      if (notDraft.length > 0) {
        return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { orders: notDraft.map((o) => ({ id: o.id, status: o.status })) } }
      }
      const known = rows.filter((row) => agentMayApprove(row))
      if (known.length > 0) return noPersonNeeded(known)
      const accounts = payeeAccountGroups(ids.map((id) => byId.get(id)!))
      if (accounts.length > 1) return oneAccountPerApproval(accounts)
      const today = todayIsoStockholm()
      const lines = ids.map((id) => personApprovalLine(byId.get(id)!, today))
      const currencies = new Set(lines.map((line) => line.currency))
      return {
        ok: true,
        dryRun: true,
        preview: {
          payment_orders: lines,
          order_count: lines.length,
          // A total only where the payments share one currency.
          total_amount: currencies.size === 1 ? roundOre(lines.reduce((sum, line) => sum + line.amount, 0)) : null,
          currency: currencies.size === 1 ? lines[0].currency : null,
        },
      }
    }
    // The pins say what the person saw and whose accounts they confirm. A
    // proposal is always staged with them (pinParams): without them nothing
    // says what was approved, so nothing is.
    const pins = input.expected_orders
    if (!pins) return { ok: false, code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED' }
    const staged = pins.filter((pin) => ids.includes(pin.payment_order_id))
    const outcome = await approvePaymentOrders(ctx, {
      orderIds: ids,
      confirmedPayeeInvoiceIds: staged.flatMap((pin) => (pin.supplier_invoice_id ? [pin.supplier_invoice_id] : [])),
      confirmedPayeeOrderIds: staged.flatMap((pin) => (pin.supplier_invoice_id ? [] : [pin.payment_order_id])),
      expected: staged,
      onePayeeAccount: true,
    })
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      data: { approved_payment_order_ids: outcome.data.approved, sign_in_app: paymentsPageUrl(outcome.data.approved) },
    }
  },
})

export const paymentOrdersUnapprove = defineOperation({
  id: 'payment-orders.unapprove',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Take approved bank payments back to draft.',
    description:
      'Moves approved orders back to draft so they can be edited or cancelled before signing. Only orders the bank does not have ' +
      'yet (status approved) can go back; anything submitted is cancelled instead (POST /payment-orders/{id}/cancel). All or nothing.',
    useWhen: 'An attested payment should not be signed as it stands.',
    doNotUseFor: 'Stopping a payment the bank has (cancel) or removing a draft (cancel).',
    pitfalls: ['PAYMENT_ORDERS_WRONG_STATUS: an order is not approved any more (details.unapproved lists what did move).'],
    example: {
      request: { payment_order_ids: [EXAMPLE_ORDER_ID] },
      response: { data: { unapproved_payment_order_ids: [EXAMPLE_ORDER_ID] }, meta: META },
    },
  },
  input: z.object({ payment_order_ids: ORDER_IDS }),
  output: z.object({ unapproved_payment_order_ids: z.array(z.string().uuid()) }),
  errorCodes: ['PAYMENT_ORDERS_EMPTY_SELECTION', 'PAYMENT_ORDERS_WRONG_STATUS'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/payment-orders/unapprove' },
  run: async (ctx, input, { dryRun }) => {
    if (dryRun) return { ok: true, dryRun: true, preview: await orderStatusPreview(ctx, input.payment_order_ids) }
    const outcome = await unapprovePaymentOrders(ctx, { orderIds: input.payment_order_ids })
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: { unapproved_payment_order_ids: outcome.data.unapproved } }
  },
})

// ─────────────────────────────────────────────────────────────────
// cancel
// ─────────────────────────────────────────────────────────────────

export const paymentOrdersCancel = defineOperation({
  id: 'payment-orders.cancel',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Cancel a bank payment order.',
    description:
      'Before the bank has the payment (draft, approved) the order is cancelled in Accounted. After that the bank is asked, and the ' +
      'order is cancelled only when the bank confirms the cancel, in its answer or in a status read of the payment right after (an ' +
      'order the bank reports rejected then closes as rejected); any other bank answer leaves the payment where it is and is ' +
      'reported as an error code. An executed payment cannot be cancelled. An order whose bank outcome is unknown is not cancelled ' +
      'here: a person resolves it in Accounted after checking the online bank. Dry-runnable.',
    useWhen: 'A prepared or approved payment should not be made, or a payment the bank holds must be stopped before execution.',
    doNotUseFor: 'Un-paying an invoice, or an executed payment (ask the bank to recall it).',
    pitfalls: [
      'PAYMENT_CANCEL_NEEDS_SIGNING: the bank wants the cancel signed; cancel it in the online bank.',
      'PAYMENT_CANCEL_TOO_LATE: executed, or past the bank\'s cut-off.',
      'PAYMENT_CANCEL_UNSIGNED_REFUSED: the bank holds the payment unsigned and refused the cancel; nothing is paid unless someone signs it. Retry in 30 minutes; with details.releasable true a person releases it in Accounted (Betalningar). With details.may_be_signed true another payment of its signing was signed or is not found by the bank, so this one may be paid after all: do not prepare a new payment, and retry from details.releasable_from (null while another payment of the signing waits for its second signature).',
      'PAYMENT_CANCEL_PENDING_UNSIGNED: the bank has not confirmed the cancel of a payment it reports unsigned; nothing is paid unless someone signs it. The status sync (every 15 minutes) applies the bank\'s cancel; read the order again after it, and cancel again if it is still open. Do not prepare a new payment of the invoice meanwhile.',
      'PAYMENT_CANCEL_NOT_CONFIRMED: the bank did not confirm; check the payment in the online bank. The order is unchanged.',
      'PAYMENT_CANCEL_NOT_FOUND_AT_BANK: the bank does not find the payment, which does not show that it is stopped: a signed one has probably left all the same. The order stays, with not_found_at_bank true. Do not prepare a new payment; a person looks in the online bank and answers in Accounted (Betalningar, Hantera).',
      'PAYMENT_CANCEL_CONFIRMATION_REQUIRED: the bank may hold the payment but its answer was lost; a person resolves the order in Accounted.',
      'PAYMENT_ORDER_CREATE_IN_PROGRESS: the payment is on its way to the bank right now; wait a few minutes.',
    ],
    example: {
      response: { data: { payment_order_id: EXAMPLE_ORDER_ID, cancelled: true, status: 'cancelled' }, meta: META },
    },
  },
  input: z.object({ payment_order_id: ORDER_ID }),
  output: z.object({
    payment_order_id: z.string().uuid(),
    cancelled: z.boolean(),
    status: z.string().describe('The order\'s status after the answer.'),
  }),
  errorCodes: [
    'PAYMENT_ORDER_NOT_FOUND',
    'PAYMENT_ORDERS_WRONG_STATUS',
    'PAYMENT_ORDER_CREATE_IN_PROGRESS',
    'PAYMENT_CANCEL_CONFIRMATION_REQUIRED',
    'PAYMENT_CANCEL_NEEDS_SIGNING',
    'PAYMENT_CANCEL_TOO_LATE',
    'PAYMENT_CANCEL_UNSIGNED_REFUSED',
    'PAYMENT_CANCEL_PENDING_UNSIGNED',
    'PAYMENT_CANCEL_NOT_CONFIRMED',
    'PAYMENT_CANCEL_NOT_FOUND_AT_BANK',
    'PAYMENTS_UNAVAILABLE',
    'PAYMENT_ORG_NUMBER_MISSING',
    'PAYMENT_PROVIDER_UNAVAILABLE',
    'PAYMENT_PROVIDER_REFUSED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/payment-orders/:id/cancel',
    pathParams: { id: 'payment_order_id' },
  },
  mcp: {
    name: 'gnubok_cancel_payment_order',
    title: 'Cancel Payment Order',
    description:
      'Stage cancelling a bank payment. Before the bank has it the draft is cancelled in Accounted; after that the bank is asked and ' +
      'the order is cancelled only when the bank confirms. An executed payment cannot be cancelled.',
    keywords: ['makulera betalning', 'avbryt bankbetalning', 'stoppa betalning', 'ta bort betalningsuppdrag', 'återkalla betalning'],
    stage: { pendingType: 'cancel_payment_order', title: () => stagedTitle('cancel_payment_order')`Makulera bankbetalning` },
  },
  run: async (ctx, { payment_order_id }, { dryRun }) => {
    const outcome = await cancelPaymentOrder(ctx, { orderId: payment_order_id, dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      data: { payment_order_id, cancelled: outcome.data.cancelled, status: outcome.data.status },
    }
  },
})

// ─────────────────────────────────────────────────────────────────
// availability / verification
// ─────────────────────────────────────────────────────────────────

export const paymentsAvailability = defineOperation({
  id: 'payments.availability',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Whether the company can pay through its bank from Accounted, and from which accounts.',
    description:
      'Answers available (a payment provider serves this installation, the company is on a paid plan and it is not a sandbox), ' +
      'why not when it is false (reason: no_provider, not_in_pilot, subscription, sandbox), the provider, and the company\'s bank accounts with ' +
      'payable true or a reason (account_disabled, not_sek, iban_missing, bank_unknown, bank_not_supported: the payment provider does not pay from this bank, Svea Bank, Ålandsbanken and Northmill today). signer_known says whether the calling ' +
      'person has a BankID login on file, so signing needs no typed personnummer. IBANs are masked.',
    useWhen: 'Before preparing a bank payment: pick a payable cash_account_id, with pays_giro true for a bankgiro or plusgiro number and the skattekonto.',
    doNotUseFor: 'Payment files, which need no provider (GET /supplier-payment-batches/preview).',
    pitfalls: [
      'available false means POST /payment-orders answers PAYMENTS_UNAVAILABLE; pay with a payment file instead.',
      'reason subscription: bank payments are part of the paid plan; the company upgrades under Inställningar, Abonnemang.',
    ],
    example: {
      response: {
        data: {
          available: true,
          reason: null,
          provider: 'open_payments',
          accounts: [{ cash_account_id: EXAMPLE_ACCOUNT_ID, name: 'Företagskonto', ledger_account: '1930', iban: 'SE35 **** 0003', bank_name: 'Swedbank', payable: true, reason: null, pays_giro: true }],
          signer_known: true,
          cross_border: false,
        },
        meta: META,
      },
    },
  },
  input: z.object({}),
  output: z.object({
    available: z.boolean(),
    reason: z.enum(['no_provider', 'not_in_pilot', 'subscription', 'sandbox']).nullable().describe('Why available is false; null when it is true.'),
    provider: z.string().nullable(),
    accounts: z.array(
      z.object({
        cash_account_id: z.string().uuid(),
        name: z.string().nullable(),
        ledger_account: z.string(),
        iban: z.string().nullable().describe('Masked to country, check digits and the last four.'),
        bank_name: z.string().nullable().describe('The bank behind the account, as its connection reports it.'),
        payable: z.boolean(),
        reason: z.enum(['account_disabled', 'not_sek', 'iban_missing', 'bank_unknown', 'bank_not_supported']).nullable(),
        pays_giro: z
          .boolean()
          .describe('A bankgiro or plusgiro number, and so the skattekonto, can be paid from the account. false on a payable account: a company\'s ordinary account at Nordea, which takes those payments only from its PlusGiro account.'),
      }),
    ),
    signer_known: z.boolean(),
    cross_border: z
      .boolean()
      .describe('Supplier invoices in another currency can be paid abroad from a SEK account under the bank\'s exchange quote; false: only SEK invoices.'),
  }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/payment-orders/availability' },
  mcp: {
    name: 'gnubok_get_payments_availability',
    title: 'Get Bank Payments Availability',
    description:
      'Whether the company can pay through its bank from Accounted (available, or the reason it cannot) and its bank accounts with payable true or a reason each. Call before gnubok_prepare_payments to pick a payable cash_account_id. IBANs are masked.',
    keywords: ['kan vi betala via banken', 'bankbetalning tillgänglig', 'betalbara konton', 'betalkonto', 'betalningar via banken'],
  },
  run: async (ctx) => {
    const availability = await getPaymentsAvailability(ctx)
    return {
      ok: true,
      data: {
        available: availability.available,
        reason: availability.reason,
        provider: availability.provider,
        accounts: availability.accounts.map((account) => ({
          cash_account_id: account.id,
          name: account.name,
          ledger_account: account.ledger_account,
          iban: account.iban ? maskIban(account.iban) : null,
          bank_name: account.bank_name,
          payable: account.payable,
          reason: account.reason,
          pays_giro: account.payable && account.giro_account_id === undefined,
        })),
        signer_known: availability.signer_known,
        cross_border: availability.cross_border,
      },
    }
  },
})

export const paymentsUsage = defineOperation({
  id: 'payments.usage',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Bank payments sent and accounts used in a month, against the monthly cap.',
    description:
      'Counts the payments that reached the provider (an order with a provider payment id) and the accounts they left from, ' +
      'in one month in Stockholm time, against what the company may send per month. A payment counts in the month its signing ' +
      'sent it to the provider, not the month it was drafted. included_payments is what the month includes (10 unless raised ' +
      'for the company) and cap_payments the hard stop: the same number, or a higher safety ceiling once billed_above_included ' +
      'is true and payments above what is included cost unit_price_ore each, billed in arrears. extra_offered says that charge ' +
      'is on offer: a person opens it under Settings → Sources → Bank payments (Fler betalningar), at the price stated there; an agent cannot. byra_name is there when a byrå pays for the company, and then only the byrå\'s own people open it. subscription_required says ' +
      'it would be, but the company has no subscription of its own (a trial or a free period) and stops at what is included until a ' +
      'person starts one under Settings → Company → Subscription. subscription_starting says the company has one, started during the trial, and ' +
      'stops at what is included until its first charge at the end of the trial; nothing is to be started. remaining_payments is what the ' +
      'month still takes, and a BankID signing that would pass the cap is refused with BANK_PAYMENTS_ALLOWANCE_EXCEEDED. ' +
      'payments_waiting counts payments approved and waiting for a signature (any month): new payments fit in remaining_payments minus payments_waiting. ' +
      'Accounts are counted, not capped. Payment files are not counted. The month defaults to the current one.',
    useWhen: 'Before a batch of bank payments, to see how many the month still takes.',
    doNotUseFor: 'Payment files (pain.001): they are not bank payments and are neither counted nor capped.',
    pitfalls: [
      'A person opens more under Settings, Sources, Bank payments; no API raises the cap or opens the charge.',
      'extra_payments counts payments above what is included: billed when billed_above_included, otherwise non-zero only when two signings raced past the cap or the cap was lowered mid-month. The counter is read from the orders, never edited.',
    ],
    example: {
      response: {
        data: {
          period: '2026-10',
          payments_sent: 4,
          accounts_used: 1,
          included_payments: BANK_PAYMENTS_INCLUDED_PER_MONTH,
          included_accounts: BANK_ACCOUNTS_INCLUDED_PER_MONTH,
          cap_payments: BANK_PAYMENTS_INCLUDED_PER_MONTH,
          extra_offered: false,
          billed_above_included: false,
          subscription_required: false,
          subscription_starting: false,
          unit_price_ore: 200,
          remaining_payments: BANK_PAYMENTS_INCLUDED_PER_MONTH - 4,
          payments_waiting: 0,
          extra_payments: 0,
          extra_accounts: 0,
        },
        meta: META,
      },
    },
  },
  input: z.object({
    period: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional()
      .describe('YYYY-MM in Stockholm time. Default: the current month.'),
  }),
  output: z.object({
    period: z.string(),
    payments_sent: z.number().int(),
    accounts_used: z.number().int(),
    included_payments: z.number().int(),
    included_accounts: z.number().int(),
    cap_payments: z.number().int(),
    extra_offered: z.boolean(),
    billed_above_included: z.boolean(),
    subscription_required: z.boolean(),
    subscription_starting: z.boolean(),
    byra_name: z.string().optional(),
    unit_price_ore: z.number().int(),
    remaining_payments: z.number().int(),
    payments_waiting: z.number().int(),
    extra_payments: z.number().int(),
    extra_accounts: z.number().int(),
  }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/payment-orders/usage' },
  mcp: {
    name: 'gnubok_get_payments_usage',
    title: 'Get Bank Payments Usage',
    description:
      'Bank payments sent and accounts used in a month (default: this month) against what the month includes and its cap, with remaining_payments. Call before a batch of bank payments. Payment files are neither counted nor capped.',
    keywords: ['betalningar denna månad', 'betalningstak', 'antal bankbetalningar', 'ingår i abonnemanget', 'betalpaket'],
  },
  run: async (ctx, input) => ({ ok: true, data: await getBankPaymentsUsage(ctx.supabase, ctx.companyId, input.period) }),
})

const VERIFICATION_STATE = z
  .enum(VERIFICATION_STATES)
  .describe(
    'not_started: no form yet. form_open: a form link exists (24 h). awaiting_signatory: that form was handed to a firmatecknare. ' +
      'link_expired: the link ran out unsigned; start again. valid: payments allowed until valid_until. expiring: valid_until within 30 days; renew. ' +
      'expired: valid_until passed or the verification lapsed; renew.',
  )

const Verification = z.object({
  status: z
    .enum(['valid', 'invalid', 'unknown'])
    .describe('valid: payments are allowed. invalid: not verified, or the verification failed or lapsed. unknown: the provider gave no answer.'),
  valid_until: z.string().nullable().describe('YYYY-MM-DD, when the provider reports it.'),
  state: VERIFICATION_STATE,
  link_expires_at: z.string().nullable().describe('ISO instant the current form link runs out (24 h after it was created); null without a link.'),
})

export const paymentsVerification = defineOperation({
  id: 'payments.verification',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'The company\'s verification (know your customer) at the payment provider, and where it stands.',
    description:
      'Answers whether the provider has verified the company (status, valid_until) and the derived state: not_started, form_open, ' +
      'awaiting_signatory, link_expired, valid, expiring (within 30 days of valid_until), expired. Payments are refused until the status is ' +
      'valid. The stored answer is used when it is under six hours old; the provider is asked again when it is older or a form is out. ' +
      'A missing, expired or expiring verification is started or renewed with POST /payment-orders/verification/start, which answers a ' +
      'form link (valid 24 h) a signatory fills in and signs.',
    useWhen: 'Bank payments are available but signing is refused for the company, before the first payment, or to see whether a renewal is due.',
    doNotUseFor: 'Whether payments are switched on at all (GET /payment-orders/availability).',
    pitfalls: [
      'PAYMENT_PROVIDER_UNAVAILABLE is transient: the provider did not answer and nothing was on file; try again shortly.',
      'state link_expired: the 24-hour form link ran out unsigned; start again rather than re-sending the old link.',
    ],
    example: { response: { data: { status: 'valid', valid_until: '2027-10-03', state: 'valid', link_expires_at: null }, meta: META } },
  },
  input: z.object({}),
  output: Verification,
  errorCodes: ['PAYMENTS_UNAVAILABLE', 'PAYMENT_ORG_NUMBER_MISSING', 'PAYMENT_PROVIDER_UNAVAILABLE', 'PAYMENT_PROVIDER_REFUSED'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/payment-orders/verification' },
  mcp: {
    name: 'gnubok_get_payments_verification',
    title: 'Get Bank Payments Verification',
    description:
      'The company\'s verification (know your customer) at the payment provider: status, valid_until and state (not_started, form_open, awaiting_signatory, link_expired, valid, expiring, expired). Payments are refused until it is valid; a person starts or renews it in Accounted.',
    keywords: ['kundkännedom', 'kyc', 'verifiering betalningar', 'bolagsverifiering', 'förnya verifiering'],
  },
  run: async (ctx) => getCompanyPaymentVerification(ctx),
})

export const paymentsVerificationStart = defineOperation({
  id: 'payments.verification-start',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Start or renew the company\'s verification at the payment provider and get the form link.',
    description:
      'Creates a verification form at the provider and answers its link, which a person fills in and a signatory of the company ' +
      'signs with BankID. The link is valid 24 hours (expires_at); starting again makes a new form and a new link. The state is then ' +
      'form_open, or awaiting_signatory with handoff true (the link goes to a firmatecknare rather than the caller). The provider ' +
      'approves afterwards; read the result with GET /payment-orders/verification. Changes nothing in the books.',
    useWhen: 'GET /payment-orders/verification answers a state of not_started, link_expired, expiring or expired.',
    doNotUseFor: 'Checking the status (GET /payment-orders/verification).',
    pitfalls: [
      'The link is for a person who may sign for the company; it is not an API. Hand it over once and do not store it.',
      'A non-signatory can fill the form in and share it with a signatory to sign; pass handoff true when the link is for the signatory.',
    ],
    example: {
      request: { handoff: true },
      response: { data: { url: 'https://kyc.openbankingplatform.com/…', expires_at: '2026-10-14T09:00:00.000Z', state: 'awaiting_signatory' }, meta: META },
    },
  },
  input: z.object({
    handoff: z.boolean().optional().describe('True when the link is handed to a firmatecknare rather than opened by the caller: the state reads awaiting_signatory.'),
  }),
  output: z.object({
    url: z.string(),
    expires_at: z.string().describe('ISO instant the form link runs out (24 hours).'),
    state: VERIFICATION_STATE,
  }),
  errorCodes: ['PAYMENTS_UNAVAILABLE', 'PAYMENT_ORG_NUMBER_MISSING', 'PAYMENT_PROVIDER_UNAVAILABLE', 'PAYMENT_PROVIDER_REFUSED'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/payment-orders/verification/start', requireIdempotencyKey: false },
  run: async (ctx, input, { dryRun }) => {
    if (dryRun) return { ok: true, dryRun: true, preview: { action: 'start_company_verification', handoff: input.handoff === true } }
    return startCompanyPaymentVerification(ctx, { handoff: input.handoff === true })
  },
})

// ─────────────────────────────────────────────────────────────────
// signing link
// ─────────────────────────────────────────────────────────────────

const OPEN_FOR_SIGNING_STATUSES = ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'] as const

export const paymentsSigningLink = defineOperation({
  id: 'payments.signing-link',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'The Betalningar page link where a person approves and signs bank payments, with what is waiting there.',
    description:
      'Answers the URL of the Betalningar page in Accounted (optionally with orders preselected), how many orders wait for ' +
      'approval, how many wait for a BankID signing, how many the bank holds, how many have an unknown bank outcome, and the ' +
      'company\'s verification at the provider when it answers. Approval and signing are a person\'s acts in Accounted; no door here ' +
      'does them.',
    useWhen: 'After preparing payments, to hand the person the place where they sign; or to report what is waiting.',
    doNotUseFor: 'The orders themselves (GET /payment-orders).',
    pitfalls: [
      'verification is null when the provider did not answer in time; it is informational here.',
      'verification.state says what to do: not_started, link_expired, expiring or expired call for POST /payment-orders/verification/start.',
    ],
    example: {
      response: {
        data: {
          url: 'https://app.accounted.se/payments?orders=7c2e…',
          awaiting_approval: 1,
          awaiting_signature: 0,
          at_bank: 0,
          outcome_unknown: 0,
          verification: { status: 'valid', valid_until: '2027-10-03', state: 'valid', link_expires_at: null },
          note: SIGNING_NOTE,
        },
        meta: META,
      },
    },
  },
  input: z.object({
    payment_order_ids: z
      .string()
      .optional()
      .describe('Comma-separated payment_order_id values to preselect on the page; omit for the page as it stands.'),
  }),
  output: z.object({
    url: z.string(),
    awaiting_approval: z.number().int().describe('Draft orders.'),
    awaiting_signature: z.number().int().describe('Approved orders not yet signed.'),
    at_bank: z.number().int().describe('Orders the bank holds and has not finished with.'),
    outcome_unknown: z.number().int().describe('Orders whose bank answer was lost; a person resolves them.'),
    verification: Verification.nullable(),
    note: z.string(),
  }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/payment-orders/signing-link' },
  mcp: {
    name: 'gnubok_get_payments_signing_link',
    title: 'Get Payments Signing Link',
    description:
      'The Betalningar page link where a person approves and signs bank payments with BankID, how many orders wait for approval, ' +
      'signing or the bank, and the verification state (valid, expiring, expired, form_open, ...). Agents hand out the link; a person signs.',
    keywords: ['signera betalningar', 'bankid signering', 'betalningar att signera', 'länk betalningar', 'godkänn betalningar', 'betalningssida'],
  },
  run: async (ctx, input) => {
    const ids = (input.payment_order_ids ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
    const invalid = ids.filter((id) => !z.string().uuid().safeParse(id).success)
    if (invalid.length > 0) {
      return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'payment_order_ids', invalid } }
    }
    const { data, error } = await ctx.supabase
      .from('payment_orders')
      .select('id, status, outcome_unknown_at')
      .eq('company_id', ctx.companyId)
      .in('status', [...OPEN_FOR_SIGNING_STATUSES])
      .limit(1000)
    if (error) return { ok: false, code: 'INTERNAL_ERROR', error }
    const rows = (data ?? []) as Array<{ id: string; status: string; outcome_unknown_at: string | null }>
    let verification: z.infer<typeof Verification> | null = null
    try {
      const outcome = await getCompanyPaymentVerification(ctx)
      if (outcome.ok && !outcome.dryRun) verification = outcome.data
    } catch (err) {
      ctx.log.warn('payments verification not read for the signing link', { err: err instanceof Error ? err.message : String(err) })
    }
    return {
      ok: true,
      data: {
        url: paymentsPageUrl(ids),
        awaiting_approval: rows.filter((row) => row.status === 'draft').length,
        awaiting_signature: rows.filter((row) => row.status === 'approved').length,
        at_bank: rows.filter((row) => row.status !== 'draft' && row.status !== 'approved').length,
        outcome_unknown: rows.filter((row) => row.outcome_unknown_at !== null).length,
        verification,
        note: SIGNING_NOTE,
      },
    }
  },
})
