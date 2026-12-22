import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Logger } from '@/lib/logger'
import { multiplyOre, roundOre } from '@/lib/money'
import { listFetchAccounts } from '@/lib/bank-browser/fetch-accounts'
import { cashAccountFetchBank } from '@/lib/cash-accounts/labels'
import { normalizeBankNumber, resolveDomesticBankAccount } from '@/lib/payments/bank-account'
import { applyProviderState } from '@/lib/payments/orders/apply-state'
import { BANK_HELD_PAYMENT_ORDER_STATUSES } from '@/lib/payments/orders/status'
import { logPaymentOrderEvents, type PaymentOrderRow } from '@/lib/payments/orders/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { loadNorthmillDebtor } from './debtor'
import { resolveNorthmillSource } from './mapped-accounts'
import { isNorthmillSavings, MADE_AT_BANK_PRODUCT, NORTHMILL_TRANSFER_CAPABILITIES } from './transfer-capabilities'

const requestSchema = z.object({
  transactionId: z.string().regex(/^[a-zA-Z0-9-]{1,100}$/), cashAccountId: z.uuid(), orderId: z.uuid().nullable(), status: z.string(),
  amount: z.number().nullable(), currency: z.string().nullable(), executionDate: z.iso.date().nullable(),
  message: z.string().nullable(), reference: z.string().nullable(), method: z.string().nullable(),
  recipient: z.object({ name: z.string().nullable(), number: z.string().nullable(), numberType: z.string().nullable() }),
})
/** The worker's read of the bank's payment list (northmill-payment-list.mjs). */
export const northmillPaymentList = z.object({
  requests: z.array(requestSchema),
  checked: z.array(z.object({ transactionId: z.string(), orderId: z.uuid().nullable(), outcome: z.enum(['cancelled', 'completed', 'missing']) })),
})
export type NorthmillPaymentList = z.infer<typeof northmillPaymentList>
type BankRequest = NorthmillPaymentList['requests'][number]

export interface NorthmillSyncSummary {
  /** Payments made at the bank, now in the list. */
  added: number
  /** Payments cancelled at the bank, now cancelled here. */
  cancelled: number
  /** Our payments whose amount or date somebody changed at the bank. */
  changed: number
  /** Our payments the bank refused. */
  refused: number
  /** Payments the bank no longer lists although their day has come: paid or removed, the statement tells. */
  missing: number
  /** Payments at the bank that could not be read into the list. */
  skipped: number
}

const atBank = (order: PaymentOrderRow) => BANK_HELD_PAYMENT_ORDER_STATUSES.includes(order.status) && order.provider_payment_id !== null
const madeAtBank = (order: PaymentOrderRow) => order.provider_payment_product === MADE_AT_BANK_PRODUCT
const endedUnpaid = (order: PaymentOrderRow) => ['cancelled', 'rejected', 'failed'].includes(order.status)
const ore = (value: number) => multiplyOre(roundOre(value), 100)

async function northmillOrders(db: SupabaseClient, companyId: string): Promise<PaymentOrderRow[]> {
  return await fetchAllRows(({ from, to }) => db.from('payment_orders').select('*').eq('company_id', companyId)
    .eq('provider', 'northmill').order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, to)) as PaymentOrderRow[]
}

/** The one payment made at the bank that a person asks to have cancelled; null when it is not one the bank holds. */
export async function bankMadePayment(db: SupabaseClient, companyId: string, orderId: string): Promise<PaymentOrderRow | null> {
  const { data, error } = await db.from('payment_orders').select('*').eq('company_id', companyId).eq('id', orderId).eq('provider', 'northmill').maybeSingle()
  if (error) throw error
  const order = data as PaymentOrderRow | null
  return order && madeAtBank(order) && atBank(order) ? order : null
}

/** What the worker needs to read the company's Northmill payments; null when no business account can be read. */
export async function northmillSyncRequest(db: SupabaseClient, companyId: string, organizationNumber: string, cancel: PaymentOrderRow | null = null) {
  const { data, error } = await db.from('cash_accounts').select('id,name,bank_name,kind,bank_connection_id,external_uid')
    .eq('company_id', companyId).eq('enabled', true).eq('currency', NORTHMILL_TRANSFER_CAPABILITIES.currency).order('ledger_account')
  if (error) throw error
  const accounts: { cashAccountId: string; number: string; clearing: string | null }[] = []
  for (const row of data ?? []) {
    if (cashAccountFetchBank(row) !== 'northmill' || isNorthmillSavings(row)) continue
    const resolved = await resolveNorthmillSource(db, companyId, row.id)
    const number = resolved.ok ? normalizeBankNumber(resolved.source.account) : null
    if (resolved.ok && number) accounts.push({ cashAccountId: row.id, number, clearing: resolved.source.clearing })
  }
  if (accounts.length === 0) return null
  const known = (await northmillOrders(db, companyId)).filter(order => madeAtBank(order) && atBank(order))
    .sort((a, b) => b.requested_execution_date.localeCompare(a.requested_execution_date)).slice(0, 25)
    .map(order => ({ transactionId: order.provider_payment_id, cashAccountId: order.cash_account_id, executionDate: order.requested_execution_date }))
  const listed = accounts.slice(0, 5)
  if (cancel && !listed.some(row => row.cashAccountId === cancel.cash_account_id)) return null
  // The rows of every account known here come in the same login; a cancel only reads the payments.
  const fetched = cancel ? null : await listFetchAccounts({ supabase: db, companyId }, 'northmill')
  const statements = (fetched && 'accounts' in fetched ? fetched.accounts : []).filter(row => row.number !== '').slice(0, 6)
    .map(row => ({ cashAccountId: row.id, number: row.number, savings: row.savings }))
  return { sync: { companyId, organizationNumber, accounts: listed, known, ...(statements.length > 0 ? { statements } : {}), ...(cancel ? { cancel: { transactionId: cancel.provider_payment_id,
    cashAccountId: cancel.cash_account_id, amountOre: ore(Number(cancel.amount)), executionDate: cancel.requested_execution_date } } : {}) } }
}

type Payee = Pick<PaymentOrderRow, 'payee_type' | 'payee_bankgiro' | 'payee_plusgiro' | 'payee_clearing' | 'payee_account'>
const NO_NUMBERS = { payee_bankgiro: null, payee_plusgiro: null, payee_clearing: null, payee_account: null }

export function requestPayee(request: Pick<BankRequest, 'method' | 'recipient'>): Payee | null {
  if (request.method === 'Internal') return { ...NO_NUMBERS, payee_type: 'own_account' }
  const { number, numberType } = request.recipient
  const digits = normalizeBankNumber(number)
  if (!number || !digits) return null
  if (numberType === 'BankGiroNumber') return { ...NO_NUMBERS, payee_type: 'bankgiro', payee_bankgiro: digits }
  if (numberType === 'PlusGiroNumber') return { ...NO_NUMBERS, payee_type: 'plusgiro', payee_plusgiro: digits }
  if (numberType !== 'SwedishAccountNumber') return null
  // 8-series clearing numbers may have five digits; only a separator says so.
  const split = /^\s*(\d{4}(?:-?\d)?)\s*[-\s,]\s*([\d\s-]+)$/.exec(number)
  const routing = resolveDomesticBankAccount(split?.[1] ?? digits.slice(0, 4), split?.[2] ?? digits.slice(4))
  return routing.ok ? { ...NO_NUMBERS, payee_type: 'bank_account', payee_clearing: routing.clearing, payee_account: routing.account } : null
}

/** The instruction an order made from this request carries; null when the bank's answer names no full payment. */
export function requestInstruction(request: BankRequest) {
  const payee = requestPayee(request)
  if (!payee || request.currency !== NORTHMILL_TRANSFER_CAPABILITIES.currency || !request.executionDate || request.amount === null ||
      !Number.isFinite(request.amount) || request.amount <= 0) return null
  const name = (request.recipient.name ?? request.recipient.number ?? 'Northmill').slice(0, 140)
  const giro = payee.payee_type === 'bankgiro' || payee.payee_type === 'plusgiro'
  const ocr = giro && request.reference && /^\d{2,25}$/.test(request.reference) ? request.reference : null
  return { ...payee, amount: roundOre(request.amount), requested_execution_date: request.executionDate, payee_name: name,
    reference_type: ocr ? 'ocr' as const : 'message' as const, reference: (ocr ?? request.message ?? request.reference ?? name).slice(0, 140) }
}
type Instruction = NonNullable<ReturnType<typeof requestInstruction>>

const importKey = (request: BankRequest, instruction: Instruction) => `northmill-bank:${request.transactionId}:${
  createHash('sha256').update(JSON.stringify([request.cashAccountId, instruction])).digest('hex').slice(0, 16)}`

/**
 * The one unpaid supplier invoice a scheduled giro payment pays: the same OCR or invoice number, the same giro and
 * the whole amount. The order then covers the invoice, so it is not paid a second time from here.
 */
async function paidInvoice(db: SupabaseClient, companyId: string, instruction: Instruction): Promise<string | null> {
  const giro = instruction.payee_bankgiro ?? instruction.payee_plusgiro
  if (!giro) return null
  const { data, error } = await db.from('supplier_invoices')
    .select('id,supplier_invoice_number,payment_reference,remaining_amount,payee_bankgiro,payee_plusgiro,supplier:suppliers(bankgiro,plusgiro)')
    .eq('company_id', companyId).eq('currency', NORTHMILL_TRANSFER_CAPABILITIES.currency).eq('is_credit_note', false)
    .in('status', ['registered', 'approved', 'overdue', 'partially_paid']).eq('remaining_amount', instruction.amount).limit(50)
  if (error) throw error
  const rows = (data ?? []) as unknown as Array<{ id: string; supplier_invoice_number: string | null; payment_reference: string | null
    payee_bankgiro: string | null; payee_plusgiro: string | null; supplier: { bankgiro: string | null; plusgiro: string | null } | null }>
  const key = instruction.payee_bankgiro ? 'bankgiro' as const : 'plusgiro' as const
  const plain = (value: string | null) => value?.replace(/\s/g, '').toLowerCase() || null
  const wanted = plain(instruction.reference)
  const matches = rows.filter(row => [row[`payee_${key}`], row.supplier?.[key]].some(value => normalizeBankNumber(value ?? null) === giro) &&
    [row.payment_reference, row.supplier_invoice_number].some(value => plain(value) === wanted))
  return matches.length === 1 ? matches[0].id : null
}

type Actor = { companyId: string; userId: string; log: Logger }

async function importRequest(db: SupabaseClient, actor: Actor, request: BankRequest, instruction: Instruction, idempotencyKey: string): Promise<boolean> {
  const resolved = await loadNorthmillDebtor(db, actor.companyId, request.cashAccountId)
  if (!resolved?.ok) return false
  const scheduled = request.status === 'Scheduled', now = new Date().toISOString()
  const insert = (invoiceId: string | null) => db.from('payment_orders').insert({
    company_id: actor.companyId, user_id: actor.userId, purpose: invoiceId ? 'supplier_invoice' : 'bank_payment', supplier_invoice_id: invoiceId,
    status: scheduled ? 'accepted' : 'submitted', currency: NORTHMILL_TRANSFER_CAPABILITIES.currency, cash_account_id: request.cashAccountId,
    debtor_snapshot: resolved.debtor, ...instruction, payee_source: invoiceId ? 'invoice' : 'bank', payee_check: 'unchecked',
    idempotency_key: idempotencyKey, provider: 'northmill', provider_payment_id: request.transactionId, provider_payment_product: MADE_AT_BANK_PRODUCT,
    provider_status: request.status, provider_status_at: now, submitted_at: now, signed_at: scheduled ? now : null,
  }).select('id,status').single()
  const invoiceId = scheduled ? await paidInvoice(db, actor.companyId, instruction) : null
  let result = await insert(invoiceId)
  // The invoice is already in another payment: the bank still holds this one, so it is shown on its own.
  if (result.error?.code === '23505' && invoiceId) result = await insert(null)
  if (result.error?.code === '23505') return false
  if (result.error) throw result.error
  await logPaymentOrderEvents(db, [{ company_id: actor.companyId, payment_order_id: result.data.id, event_type: 'created', to_status: result.data.status,
    provider_status: request.status, actor_user_id: actor.userId, detail: { source: 'northmill_sync', provider_payment_id: request.transactionId } }], actor.log)
  return true
}

/** Brings the payment list in line with what the bank holds. Safe to repeat: the same answer changes nothing twice. */
export async function applyNorthmillPaymentList(db: SupabaseClient, actor: Actor, list: NorthmillPaymentList): Promise<NorthmillSyncSummary> {
  const summary: NorthmillSyncSummary = { added: 0, cancelled: 0, changed: 0, refused: 0, missing: 0, skipped: 0 }
  const orders = await northmillOrders(db, actor.companyId)
  const byId = new Map(orders.map(order => [order.id, order]))
  const imported = new Map<string, PaymentOrderRow[]>()
  for (const order of orders) if (madeAtBank(order) && order.provider_payment_id) imported.set(order.provider_payment_id, [...imported.get(order.provider_payment_id) ?? [], order])
  const apply = (order: PaymentOrderRow, status: 'submitted' | 'accepted' | 'executed' | 'cancelled', providerStatus: string) =>
    applyProviderState(db, order, { status, providerStatus, messages: [] }, actor.userId, actor.log)

  for (const request of list.requests) {
    const instruction = requestInstruction(request)
    const held = request.status === 'Scheduled' ? 'accepted' as const : request.status === 'Pending' ? 'submitted' as const : null
    const own = request.orderId ? byId.get(request.orderId) : undefined
    if (own && !endedUnpaid(own)) {
      if (!atBank(own)) continue
      if (!held) { summary.refused += 1; continue }
      await apply(own, held, request.status)
      if (!instruction || ore(instruction.amount) !== ore(Number(own.amount)) || instruction.requested_execution_date !== own.requested_execution_date) summary.changed += 1
      continue
    }
    const earlier = imported.get(request.transactionId) ?? [], live = earlier.find(order => !endedUnpaid(order))
    if (!held) { if (live && atBank(live)) summary.refused += 1; continue }
    if (live && !atBank(live)) continue
    if (!instruction) { summary.skipped += 1; continue }
    const key = importKey(request, instruction)
    if (live?.idempotency_key.startsWith(key)) { await apply(live, held, request.status); continue }
    // Changed at the bank: an order's instruction never changes, so a new one takes its place.
    if (live) await apply(live, 'cancelled', 'changed_at_bank')
    const repeat = earlier.filter(order => order.idempotency_key.startsWith(key)).length
    if (await importRequest(db, actor, request, instruction, `${key}:${repeat}`)) { if (live) summary.changed += 1; else summary.added += 1 }
    else summary.skipped += 1
  }

  for (const check of list.checked) {
    const order = check.orderId ? byId.get(check.orderId) : imported.get(check.transactionId)?.find(row => !endedUnpaid(row))
    if (!order || !atBank(order)) continue
    if (check.outcome === 'cancelled') { if (await apply(order, 'cancelled', 'cancelled_at_bank') === 'cancelled') summary.cancelled += 1 }
    else if (check.outcome === 'missing') summary.missing += 1
    else {
      // The bank has paid it. Its bank row is still matched to it, and settles it, when the statement comes.
      const signed = order.status === 'accepted' || await apply(order, 'accepted', 'Completed') === 'accepted'
      if (signed) await apply({ ...order, status: 'accepted' }, 'executed', 'Completed')
    }
  }
  return summary
}
