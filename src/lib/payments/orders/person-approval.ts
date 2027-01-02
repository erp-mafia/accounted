/**
 * A draft bank payment whose account a person confirms as they approve it:
 * the pending type approve_payment_orders_new_payee, staged by
 * gnubok_request_payment_approval (lib/operations/payment-orders.ts) for the
 * drafts agentMayApprove refuses (a new or changed account, an employee
 * account no salary has gone to yet), and decided by a person in Accounted
 * or with their own BankID through the proposal's link
 * (lib/pending-operations/bankid-link).
 *
 * Why a person is needed, and the account as each surface shows it. A
 * supplier's account shows in full everywhere. An employee's (a personkonto
 * number is the holder's personnummer) shows in full only on the approval
 * card on Att göra, to someone who may decide it; to agents and to anyone
 * holding a BankID link, on the /godkann page and in the BankID text alike,
 * it shows as Betalningar shows it: the clearing number and the last four
 * digits (masksPayeeAccount).
 */
import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { maskIban, maskPayeeAccount, payeeAccountEnding } from '@/lib/payments/account-mask'
import { executionDateFor } from '@/lib/payments/bank-days'
import { payeeKeyLabel, paymentOrderPayeeKey } from '@/lib/payments/payee-change'
import type { DebtorSnapshot } from './debtor'
import type { PaymentOrderRow } from './types'

const log = createLogger('payments/person-approval')

/** The pending type of a person's approval of drafts to accounts nobody confirmed. */
export const PERSON_PAYMENT_APPROVAL_TYPE = 'approve_payment_orders_new_payee'

/**
 * The most payments one such approval holds. The BankID app lists each one
 * (payee, account, amount, day) in the text the person signs, and a list
 * longer than this is one nobody checks line by line. BankID's
 * own limit is far above it: 40,000 characters of userVisibleData after
 * base64 (RP API 6.1; lib/pending-operations/bankid-link/__tests__/
 * subject.test.ts holds the longest list to it).
 */
export const PERSON_PAYMENT_APPROVAL_MAX_ORDERS = 20

/** Why a person, not an agent, approves the payment. */
export type PersonApprovalReason = 'new_account' | 'changed_account' | 'first_salary'

export function personApprovalReason(order: Pick<PaymentOrderRow, 'payee_check' | 'payee_source'>): PersonApprovalReason {
  if (order.payee_check === 'changed') return 'changed_account'
  if (order.payee_check === 'unchecked' && order.payee_source === 'employee') return 'first_salary'
  return 'new_account'
}

export type PayeeAccountFields = Pick<
  PaymentOrderRow,
  'payee_type' | 'payee_bankgiro' | 'payee_plusgiro' | 'payee_clearing' | 'payee_account' | 'payee_iban' | 'payee_source'
>

/** The account in full, as people read it ("BG 5050-1055", "8327 123456789", "IBAN SE45 ..."): for the person who confirms it. */
export function payeeAccountInFull(order: PayeeAccountFields): string | null {
  const key = paymentOrderPayeeKey(order)
  return key ? payeeKeyLabel(key) : null
}

/**
 * Whether the account is an employee's, never shown in full to an agent or to
 * anyone holding a BankID link: only its clearing number and last four digits
 * (payeeAccountEnding), as Betalningar shows it. The database keeps an
 * employee's account on salary orders only, frozen from the insert
 * (payment_orders_salary_instruction, freeze_salary_payment_order).
 */
export function masksPayeeAccount(order: Pick<PayeeAccountFields, 'payee_type' | 'payee_source'>): boolean {
  return order.payee_type === 'bank_account' && order.payee_source === 'employee'
}

/** The account as a machine door and the /godkann page show it: an employee's masked ("8327-****1234"), any other in full. */
export function payeeAccountShown(order: PayeeAccountFields): string | null {
  if (masksPayeeAccount(order)) return maskPayeeAccount(order.payee_clearing, order.payee_account)
  return payeeAccountInFull(order)
}

/**
 * The account as a BankID text names it (Swedish, like every BankID text).
 * Anyone holding the link can start a signing and read the text in their
 * BankID app before their standing is checked, so an employee's account is
 * named by its clearing number and last four digits, as Betalningar shows it
 * but without the asterisks that start formatting in simpleMarkdownV1 ("8327,
 * konto som slutar på 1234"); any other in full. The signature binds the
 * account in full either way (paymentOrderPayeeKey).
 */
export function payeeAccountInBankIdText(order: PayeeAccountFields): string | null {
  if (!masksPayeeAccount(order)) return payeeAccountInFull(order)
  const ending = payeeAccountEnding(order.payee_clearing, order.payee_account)
  return `${ending.clearing}, konto som slutar på ${ending.lastFour}`
}

/** The paying account as a payment states it (its debtor snapshot): name, bank and the IBAN masked, as the signing link page shows it. */
export interface PayingAccount {
  name: string | null
  bank_name: string | null
  iban: string | null
}

export function payingAccountOf(snapshot: Partial<DebtorSnapshot> | null | undefined): PayingAccount {
  return {
    name: snapshot?.name?.trim() || null,
    bank_name: snapshot?.bank_name?.trim() || null,
    iban: snapshot?.iban ? maskIban(snapshot.iban) || null : null,
  }
}

const ORDER_COLUMNS =
  'id, status, purpose, supplier_invoice_id, amount, currency, requested_execution_date, cash_account_id, debtor_snapshot, payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_iban, payee_name, payee_source, payee_check, supplier_invoice:supplier_invoices(supplier_invoice_number)'

export type PersonApprovalOrderRow = PayeeAccountFields &
  Pick<
    PaymentOrderRow,
    'id' | 'status' | 'purpose' | 'supplier_invoice_id' | 'amount' | 'currency' | 'requested_execution_date' | 'cash_account_id' | 'payee_name' | 'payee_check'
  > & {
    debtor_snapshot: Partial<DebtorSnapshot> | null
    /** PostgREST answers the many-to-one embed as one object, the generated types as an array. */
    supplier_invoice?: { supplier_invoice_number: string | null } | Array<{ supplier_invoice_number: string | null }> | null
  }

/**
 * The payments a person approves, as the staging preview and the BankID link
 * (its page and the signature) read them: through the caller's own client
 * when staging, through the service role on the link, which has no session.
 * Orders of another company are never read.
 */
export async function readPersonApprovalOrders(
  client: SupabaseClient,
  companyId: string,
  ids: readonly string[],
): Promise<{ rows: PersonApprovalOrderRow[]; error: PostgrestError | null }> {
  const { data, error } = await client.from('payment_orders').select(ORDER_COLUMNS).eq('company_id', companyId).in('id', [...ids])
  return { rows: (data ?? []) as unknown as PersonApprovalOrderRow[], error }
}

/** The supplier's own number of the invoice the payment pays, or null (a salary or manual payment). */
export function invoiceNumberOf(row: Pick<PersonApprovalOrderRow, 'supplier_invoice'>): string | null {
  const invoice = Array.isArray(row.supplier_invoice) ? (row.supplier_invoice[0] ?? null) : (row.supplier_invoice ?? null)
  return invoice?.supplier_invoice_number?.trim() || null
}

/**
 * One person's approval confirms one account: never one decision for a whole
 * selection (lifecycle.ts: one confirmation per invoice), so a changed account
 * cannot hide among ordinary ones. The orders grouped by the account they pay
 * to (paymentOrderPayeeKey), in the order they come; an order whose account
 * cannot be read is a group of its own. Each group is one proposal, and the
 * payments to one account may share it (at most
 * PERSON_PAYMENT_APPROVAL_MAX_ORDERS).
 */
export function ordersByPayeeAccount<T extends PayeeAccountFields & { id: string }>(orders: readonly T[]): T[][] {
  const groups = new Map<string, T[]>()
  for (const order of orders) {
    const key = paymentOrderPayeeKey(order) ?? `order:${order.id}`
    const group = groups.get(key)
    if (group) group.push(order)
    else groups.set(key, [order])
  }
  return [...groups.values()]
}

/**
 * One proposal per account, as an agent is told it: each account as the
 * machine doors show it (an employee's masked), its payee and its orders.
 * payee_source says when it is an employee's, whom only some callers may be
 * told of (readable-payee.ts).
 */
export interface PayeeAccountGroup {
  payee_account: string | null
  payee_name: string | null
  payee_source: PaymentOrderRow['payee_source']
  payment_order_ids: string[]
}

export function payeeAccountGroups(orders: ReadonlyArray<PayeeAccountFields & { id: string; payee_name: string | null }>): PayeeAccountGroup[] {
  return ordersByPayeeAccount(orders).map((group) => ({
    payee_account: payeeAccountShown(group[0]!),
    payee_name: group[0]!.payee_name ?? null,
    // An employee can be a supplier too, paid to the same account.
    payee_source: (group.find((order) => order.payee_source === 'employee') ?? group[0]!).payee_source,
    payment_order_ids: group.map((order) => order.id),
  }))
}

const QUEUE_COLUMNS = 'id, requested_execution_date, payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_iban, payee_source'

interface QueueRow {
  operation_type: string
  status: string
  preview_data: Record<string, unknown> | null
}

/** A person's approval of payments that still waits for its decision. */
export function waitsForPersonApproval(row: QueueRow): boolean {
  return row.status === 'pending' && row.operation_type === PERSON_PAYMENT_APPROVAL_TYPE
}

function stagedOrders(row: QueueRow): Array<Record<string, unknown>> {
  const orders = row.preview_data?.payment_orders
  return Array.isArray(orders) ? orders.filter((o): o is Record<string, unknown> => o !== null && typeof o === 'object') : []
}

/**
 * The approval queue's rows (GET /api/pending-operations, for a caller who
 * may decide them) with each payment of a waiting person's approval showing
 * its account in full, read when the queue is listed and never stored: the
 * staged preview, which agents read, keeps an employee's account masked.
 * Only an account that is still the one staged is shown in full; one that
 * changed since keeps the staged form (the approval refuses it:
 * PAYMENT_ORDERS_CHANGED_SINCE_STAGED). The banking day is the one approving
 * it today gives, which moves on while the proposal waits (changedSinceStaged,
 * lifecycle.ts). Read through the caller's own client, so RLS decides which
 * orders it reads. A failed read lists the rows as
 * stored.
 */
export async function withPayeeAccountsInFull<T extends QueueRow>(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly T[],
  today: string = todayIsoStockholm(),
): Promise<T[]> {
  const ids = [
    ...new Set(
      rows
        .filter(waitsForPersonApproval)
        .flatMap(stagedOrders)
        .map((o) => o.payment_order_id)
        .filter((id): id is string => typeof id === 'string'),
    ),
  ]
  if (ids.length === 0) return [...rows]
  const { data, error } = await supabase.from('payment_orders').select(QUEUE_COLUMNS).eq('company_id', companyId).in('id', ids)
  if (error) {
    log.warn('payee accounts could not be read for the approval queue', { companyId, error: error.message })
    return [...rows]
  }
  const current = new Map(
    ((data ?? []) as Array<PayeeAccountFields & { id: string; requested_execution_date: string | null }>).map((order) => [
      order.id,
      { shown: payeeAccountShown(order), inFull: payeeAccountInFull(order), requested: order.requested_execution_date },
    ]),
  )
  return rows.map((row) => {
    if (!waitsForPersonApproval(row)) return row
    const orders = stagedOrders(row).map((o) => {
      const order = current.get(String(o.payment_order_id))
      if (!order) return o
      return {
        ...o,
        ...(order.inFull && order.shown === o.payee_account ? { payee_account: order.inFull } : {}),
        ...(order.requested && order.requested === o.requested_execution_date
          ? { execution_date: executionDateFor(order.requested, today) }
          : {}),
      }
    })
    return { ...row, preview_data: { ...(row.preview_data ?? {}), payment_orders: orders } }
  })
}
