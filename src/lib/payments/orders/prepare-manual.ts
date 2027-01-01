/**
 * Prepare a payment a person enters by hand (Ny betalning under
 * Betalningar): one draft payment order to a payee they name, with a
 * message, from one of the company's own accounts, booked against the
 * account they choose (counter_account) once its debit arrives. For money
 * that settles something the books already hold and no invoice asks for: a
 * shareholder loan paid back by an agreement, a dividend paid out, an
 * expense claim already booked as a debt.
 *
 * The payee is nobody's card and no invoice states it, so it gets the check a
 * supplier's new account gets: create_manual_payment_order decides
 * payee_check ('new' until a manual payment to the same account and name was
 * executed) and refuses an account a person rejected for a supplier, and a
 * new account is confirmed by a person, order by order, when the draft is
 * approved (lifecycle.ts). Nothing reaches the bank here: the draft is
 * approved and signed with BankID under Betalningar like any other.
 *
 * A company whose supplier payments wait for an attest (the attest policy on,
 * faktureringsmetoden: PAYMENT_ATTEST_GATE.attestsSupplierInvoices) gets no
 * manual payment: it has no invoice to attest, so it would be a payment to
 * any account that no attester saw. A policy that cannot be read refuses too.
 *
 * The counter account follows manual-counter-account.ts: a balance-sheet
 * account the payment settles, never a bank account or an account another
 * flow owns. The database checks the class, the chart and the bank accounts
 * again (create_manual_payment_order); this service checks first so the
 * person gets a sentence, not a refusal code.
 *
 * Swedish kronor only (loadDebtor refuses another currency), to a bankgiro, a plusgiro or a Swedish bank account:
 * the rails the supplier payment already validates (resolveSupplierPayee).
 */

import { PAYMENT_ATTEST_GATE } from '@/lib/composition/payment-attest-gate'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { roundOre } from '@/lib/money'
import { earliestExecutionDateIso, executionDateFor, executionDateTooFarAhead } from '@/lib/payments/bank-days'
import { needsPlusgiroAccount } from '@/lib/payments/nordea-giro'
import { giroMessage, resolveSupplierPayee, type SupplierPayee } from '@/lib/payments/supplier-payee'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { createServiceClient } from '@/lib/supabase/server'
import { loadNorthmillDebtor } from '@/lib/payments/northmill/debtor'
import { northmillPaymentsEnabled } from '@/lib/payments/northmill/provider'
import { loadDebtor } from './debtor'
import { manualCounterAccountProblem, type ManualCounterAccountCandidate, type ManualCounterAccountProblem } from './manual-counter-account'
import { plusgiroAccountRequired } from './payment-accounts'
import { openPaymentsDoor } from './switched-on'
import type { PaymentOrderRow } from './types'

/** The longest payee name a manual payment takes (the creditor name the bank carries). */
export const MANUAL_PAYEE_NAME_MAX = 70

export interface ManualPayeeInput {
  type: SupplierPayee['type']
  /** The bankgiro or plusgiro number (for those types), as typed: a hyphen is allowed. */
  number?: string | null
  /** For a bank account: the clearing number and the account number, as typed. */
  clearing?: string | null
  account?: string | null
  name: string
}

export interface PrepareManualPaymentInput {
  cashAccountId: string
  amount: number
  /** YYYY-MM-DD. Defaults to the earliest banking day the bank takes. */
  executionDate?: string | null
  payee: ManualPayeeInput
  /** The message the payee sees, cut to the giro message field. */
  message: string
  /** The BAS account the payment is booked against when its debit arrives. */
  counterAccount: string
  /** The dialog's own key: a second send of the same form returns the same draft. */
  idempotencyKey: string
  /** YYYY-MM-DD in Stockholm; injected so tests and the route agree. */
  today: string
}

export interface ManualPaymentWarning {
  /** date_moved: the day asked for is no banking day the bank takes, so it moved to the next one. */
  code: 'date_moved'
  from: string
  to: string
}

export interface PreparedManualPayment {
  order: PaymentOrderRow
  warnings: ManualPaymentWarning[]
}

const RPC_CODES: Record<string, string> = {
  sandbox: 'PAYMENTS_UNAVAILABLE',
  idempotency_mismatch: 'PAYMENT_ORDERS_IDEMPOTENCY_MISMATCH',
  invalid_payload: 'VALIDATION_ERROR',
  counter_account_invalid: 'MANUAL_PAYMENT_COUNTER_ACCOUNT_INVALID',
  payee_rejected: 'MANUAL_PAYMENT_PAYEE_REJECTED',
}

/** The payee as the bank takes it, or why it cannot be paid: the supplier payment's own rules. */
export function resolveManualPayee(payee: ManualPayeeInput): { ok: true; payee: SupplierPayee } | { ok: false; reason: 'payee_missing' | 'payee_invalid' } {
  const number = payee.number?.trim() || null
  switch (payee.type) {
    case 'bankgiro':
      return resolveSupplierPayee({ bankgiro: number ?? '', plusgiro: null, bank_account: null })
    case 'plusgiro':
      return resolveSupplierPayee({ bankgiro: null, plusgiro: number ?? '', bank_account: null })
    case 'bank_account':
      return resolveSupplierPayee({
        bankgiro: null,
        plusgiro: null,
        bank_account: null,
        clearing_number: payee.clearing ?? null,
        account_number: payee.account ?? null,
      })
  }
}

/** Why the counter account cannot carry a manual payment (manual-counter-account.ts), or null. */
async function counterAccountProblem(ctx: OperationContext, counterAccount: string): Promise<ManualCounterAccountProblem | null> {
  const [{ data: account, error }, { data: banks, error: bankError }] = await Promise.all([
    ctx.supabase
      .from('chart_of_accounts')
      .select('account_number, account_class, is_active')
      .eq('company_id', ctx.companyId)
      .eq('account_number', counterAccount)
      .maybeSingle(),
    ctx.supabase.from('cash_accounts').select('ledger_account').eq('company_id', ctx.companyId),
  ])
  if (error) throw error
  if (bankError) throw bankError
  const bankLedgers = new Set(
    ((banks ?? []) as Array<{ ledger_account: string | null }>).flatMap((b) => (b.ledger_account ? [b.ledger_account] : [])),
  )
  return manualCounterAccountProblem((account ?? null) as ManualCounterAccountCandidate | null, bankLedgers)
}

export async function prepareManualPaymentOrder(
  ctx: OperationContext,
  input: PrepareManualPaymentInput,
): Promise<OperationOutcome<PreparedManualPayment>> {
  const { supabase, companyId, userId, log } = ctx
  // A company that pays through Northmill alone has no default provider: its
  // door opens on the Northmill account chosen below, as for a supplier payment.
  let door = await openPaymentsDoor(ctx)
  if (!door.ok && !northmillPaymentsEnabled(companyId)) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: door.reason } }
  // Never from the sandbox: a demo visitor must not reach a real bank.
  if (await isSandboxCompany(supabase, companyId)) {
    return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'sandbox' } }
  }
  // An attest step before supplier payments has nothing to attest here: the
  // payment is refused rather than let past it. A failed read answers true.
  if (await PAYMENT_ATTEST_GATE.attestsSupplierInvoices(supabase, companyId)) {
    return { ok: false, code: 'MANUAL_PAYMENT_ATTEST_POLICY' }
  }
  if (input.executionDate && input.executionDate < input.today) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'execution_date', reason: 'in_the_past' } }
  }
  const amount = roundOre(Number(input.amount))
  if (!(amount > 0)) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'amount', reason: 'not_positive' } }
  }
  const name = input.payee.name.trim()
  if (!name || [...name].length > MANUAL_PAYEE_NAME_MAX) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'payee_name', reason: name ? 'too_long' : 'missing' } }
  }
  const message = giroMessage(input.message)
  if (!message) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'message', reason: 'missing' } }
  }
  const payee = resolveManualPayee(input.payee)
  if (!payee.ok) return { ok: false, code: 'MANUAL_PAYMENT_PAYEE_INVALID', details: { reason: payee.reason } }

  const counterAccount = input.counterAccount.trim()
  const counterProblem = await counterAccountProblem(ctx, counterAccount)
  if (counterProblem) {
    return { ok: false, code: 'MANUAL_PAYMENT_COUNTER_ACCOUNT_INVALID', details: { counter_account: counterAccount, reason: counterProblem } }
  }

  // An account in another currency is not payable (not_sek): kronor only.
  // A Northmill source binds the order to Northmill (bind_native_invoice_provider); another bank's keeps the default door.
  const native = northmillPaymentsEnabled(companyId) ? await loadNorthmillDebtor(supabase, companyId, input.cashAccountId) : null
  const debtor = native ?? (await loadDebtor(supabase, companyId, input.cashAccountId))
  if (native?.ok) door = await openPaymentsDoor(ctx, 'northmill')
  if (!door.ok) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: door.reason } }
  if (!debtor.ok) return { ok: false, code: 'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE', details: { reason: debtor.reason } }
  if (needsPlusgiroAccount(payee.payee.type, debtor.debtor)) return plusgiroAccountRequired(supabase, companyId)

  // The bank takes a banking day from tomorrow on.
  const executionDate = executionDateFor(input.executionDate ?? earliestExecutionDateIso(input.today), input.today)
  const tooFarAhead = executionDateTooFarAhead(executionDate, input.today)
  if (tooFarAhead) return tooFarAhead
  const warnings: ManualPaymentWarning[] = []
  if (input.executionDate && executionDate !== input.executionDate) {
    warnings.push({ code: 'date_moved', from: input.executionDate, to: executionDate })
  }

  const p = payee.payee
  const writer = createServiceClient()
  const { data: rpc, error: rpcError } = await writer.rpc('create_manual_payment_order', {
    p_company_id: companyId,
    p_cash_account_id: input.cashAccountId,
    p_debtor_snapshot: debtor.debtor,
    p_amount: amount,
    p_requested_execution_date: executionDate,
    p_payee_type: p.type,
    p_payee_bankgiro: p.type === 'bankgiro' ? p.bankgiro : null,
    p_payee_plusgiro: p.type === 'plusgiro' ? p.plusgiro : null,
    p_payee_clearing: p.type === 'bank_account' ? p.clearing : null,
    p_payee_account: p.type === 'bank_account' ? p.account : null,
    p_payee_name: name,
    p_reference: message,
    p_counter_account: counterAccount,
    p_idempotency_key: input.idempotencyKey,
    p_user_id: userId,
  })
  if (rpcError) throw rpcError
  const result = rpc as { ok: boolean; code?: string; details?: unknown; order?: PaymentOrderRow }
  if (!result.ok || !result.order) {
    log.warn('create_manual_payment_order refused', { code: result.code })
    return {
      ok: false,
      code: RPC_CODES[result.code ?? ''] ?? 'UNKNOWN_ERROR',
      details: { rpc_code: result.code, rpc_details: result.details as Record<string, unknown> | undefined },
    }
  }
  log.info('manual payment order prepared', { orderId: result.order.id, payeeCheck: result.order.payee_check })
  return { ok: true, data: { order: result.order, warnings } }
}
