/**
 * Prepare the bank payment of an employee's utlägg (Betala via banken on the
 * Utlägg page): one draft payment order of the claims a person picks, to the
 * account on the employee card, from one of the company's own accounts. The
 * draft is approved and signed with BankID under Betalningar like any other;
 * when the bank's debit arrives it books exactly these claims paid
 * (bank-payment-debit.ts). The payment holds the claims until they are paid:
 * no other payout, payslip line or deletion takes them (migration
 * 20261213235400). An executed payment whose debit never books them is let
 * go by an owner or admin (releaseExpensePayoutClaims).
 *
 * What is paid is never the caller's choice beyond the claims:
 * create_expense_payout_payment_order reads their total and the employee
 * card's account itself. This service reads the same rows first, so a
 * problem is named as a sentence rather than a refusal code.
 *
 * The attest rule (PAYMENT_ATTEST_GATE): a company whose attest policy
 * attests utlägg too pays only claims that are attested or need no attest
 * (lib/supplier-invoices/expense-claim-attest.ts). A company whose supplier
 * payments wait for an attest and whose utlägg do not gets no utlägg
 * payment, Ny betalning's rule (lib/payments/orders/prepare-manual.ts), since
 * nothing in it is attested; elsewhere the person who prepares it may
 * approve and sign it, the claimant included. A policy that cannot be read
 * refuses too.
 *
 * Only an employee's claims: an owner's utlägg (no employee card) has no
 * account on file and is paid another way.
 */

import { randomUUID } from 'node:crypto'
import { loadNorthmillDebtor } from '@/lib/payments/northmill/debtor'
import { northmillPaymentsEnabled } from '@/lib/payments/northmill/provider'
import { bookedEntryOf } from '@/lib/bookkeeping/booked-entry-of'
import { PAYMENT_ATTEST_GATE } from '@/lib/composition/payment-attest-gate'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { earliestExecutionDateIso, executionDateFor, executionDateTooFarAhead } from '@/lib/payments/bank-days'
import { describePayeeAccountProblems } from '@/lib/payments/bank-account'
import { giroMessage } from '@/lib/payments/supplier-payee'
import { bankPaymentAccountProblem } from '@/lib/payments/swedbank'
import { EXPENSE_PAYOUT_MAX_CLAIMS } from '@/lib/salary/expense-claim-bank-payment'
import { readClaimsPaidByOwnVerifikat, readLiveBankPaymentsForClaims, readPayslipLinesForClaims } from '@/lib/salary/expense-claim-payout-state'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { createServiceClient } from '@/lib/supabase/server'
import { loadDebtor } from '@/lib/payments/orders/debtor'
import { openPaymentsDoor } from '@/lib/payments/orders/switched-on'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { paidByOwnVerifikat } from './expense-payout-link'

/** The message the employee sees when nobody writes another. */
export const EXPENSE_PAYOUT_DEFAULT_MESSAGE = 'Utlägg'

export { EXPENSE_PAYOUT_MAX_CLAIMS }

export interface PrepareExpensePayoutInput {
  claimIds: string[]
  cashAccountId: string
  /** YYYY-MM-DD. Defaults to the earliest banking day the bank takes. */
  executionDate?: string | null
  /** The message the employee sees, cut to the giro message field; "Utlägg" when empty. */
  message?: string | null
  /** The dialog's own key: a second send of the same form returns the same draft. */
  idempotencyKey?: string
  /** YYYY-MM-DD in Stockholm; injected so tests and the route agree. */
  today: string
}

export interface ExpensePayoutWarning {
  /** date_moved: the day asked for is no banking day the bank takes, so it moved to the next one. */
  code: 'date_moved'
  from: string
  to: string
}

export interface PreparedExpensePayout {
  order: PaymentOrderRow
  warnings: ExpensePayoutWarning[]
}

const RPC_CODES: Record<string, string> = {
  sandbox: 'PAYMENTS_UNAVAILABLE',
  invalid_payload: 'VALIDATION_ERROR',
  idempotency_mismatch: 'EXPENSE_BANK_PAYMENT_ALREADY_CREATED',
  claims_not_found: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND',
  claim_not_registered: 'EXPENSE_PAYOUT_ALREADY_PAID',
  not_an_employee: 'EXPENSE_BANK_PAYMENT_NOT_AN_EMPLOYEE',
  mixed_claimants: 'EXPENSE_PAYOUT_MIXED_CLAIMANTS',
  on_payslip: 'EXPENSE_PAYOUT_ON_PAYSLIP',
  already_in_payment: 'EXPENSE_BANK_PAYMENT_ALREADY_IN_PAYMENT',
  employee_bank_missing: 'EXPENSE_BANK_PAYMENT_EMPLOYEE_BANK_MISSING',
}

interface ClaimRow {
  id: string
  status: string
  employee_id: string | null
  amount_sek: number | string
  journal_entry_id: string | null
}

interface EmployeeRow {
  id: string
  first_name: string | null
  last_name: string | null
  clearing_number: string | null
  bank_account_number: string | null
}

export async function prepareExpensePayoutOrder(
  ctx: OperationContext,
  input: PrepareExpensePayoutInput,
): Promise<OperationOutcome<PreparedExpensePayout>> {
  const { supabase, companyId, userId, log } = ctx
  // A Northmill account pays without Open Payments (the supplier-payment rule, prepare.ts).
  let door = await openPaymentsDoor(ctx)
  if (!door.ok && !northmillPaymentsEnabled(companyId)) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: door.reason } }
  // Never from the sandbox: a demo visitor must not reach a real bank.
  if (await isSandboxCompany(supabase, companyId)) {
    return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'sandbox' } }
  }
  // Ny betalning's rule: an attest step before supplier payments has nothing
  // to attest here unless the policy attests utlägg too, so the payment is
  // refused rather than let past it. A failed read answers true.
  const claimsAttested = await PAYMENT_ATTEST_GATE.attestsExpenseClaims(supabase, companyId)
  if (!claimsAttested && (await PAYMENT_ATTEST_GATE.attestsSupplierInvoices(supabase, companyId))) {
    return { ok: false, code: 'EXPENSE_BANK_PAYMENT_ATTEST_POLICY' }
  }
  const claimIds = [...new Set(input.claimIds)]
  if (claimIds.length === 0) return { ok: false, code: 'EXPENSE_PAYOUT_NO_CLAIMS' }
  if (claimIds.length > EXPENSE_PAYOUT_MAX_CLAIMS) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'claim_ids', reason: 'too_many', max: EXPENSE_PAYOUT_MAX_CLAIMS } }
  }
  const message = giroMessage(input.message?.trim() || EXPENSE_PAYOUT_DEFAULT_MESSAGE)
  if (!message) return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'message', reason: 'missing' } }
  const instruction: ExpensePayoutInstruction = { claimIds, cashAccountId: input.cashAccountId, message }

  // A second send of the same form (a lost answer, a retry): the draft it
  // made holds the claims, so the checks below would refuse it. Asked before
  // the day, which may have passed since the first send.
  const replay = input.idempotencyKey ? await replayOfKey(supabase, companyId, input.idempotencyKey, instruction) : null
  if (replay) return replay

  if (input.executionDate && input.executionDate < input.today) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'execution_date', reason: 'in_the_past' } }
  }

  // The claims, read first so each refusal names what is wrong; the
  // database function checks every one of these again under a lock.
  const { data: claimData, error: claimError } = await supabase
    .from('expense_claims')
    .select('id, status, employee_id, amount_sek, journal_entry_id')
    .eq('company_id', companyId)
    .in('id', claimIds)
  if (claimError) throw claimError
  const claims = (claimData ?? []) as ClaimRow[]
  if (claims.length !== claimIds.length) return { ok: false, code: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND' }
  const notOpen = claims.find((c) => c.status !== 'registered')
  if (notOpen) return { ok: false, code: 'EXPENSE_PAYOUT_ALREADY_PAID', details: { claim_id: notOpen.id } }
  // A claim that names no verifikat may never have been booked (its booking
  // failed and the books could not be read): no money leaves for it until it
  // is settled. One whose verifikat stands only lacks the link.
  for (const claim of claims) {
    if (claim.journal_entry_id !== null) continue
    const booked = await bookedEntryOf(supabase, companyId, 'expense_claim', claim.id)
    if (booked?.status !== 'posted') return { ok: false, code: 'EXPENSE_CLAIM_KEPT_UNREAD', details: { expense_claim_id: claim.id } }
  }
  // An owner's claim has no employee card; one on the owner's own account
  // (enskild firma) is refused by the database function too.
  const owners = claims.find((c) => !c.employee_id)
  if (owners) return { ok: false, code: 'EXPENSE_BANK_PAYMENT_NOT_AN_EMPLOYEE', details: { claim_id: owners.id } }
  const employeeId = claims[0].employee_id as string
  if (claims.some((c) => c.employee_id !== employeeId)) return { ok: false, code: 'EXPENSE_PAYOUT_MIXED_CLAIMANTS' }
  // A claim the policy requires attest for is paid once it has it.
  if (claimsAttested) {
    const waiting = await PAYMENT_ATTEST_GATE.blockedExpenseClaimIds(supabase, companyId, claimIds)
    const unattested = claimIds.find((id) => waiting.has(id))
    if (unattested) return { ok: false, code: 'EXPENSE_CLAIM_AWAITS_ATTEST', details: { claim_id: unattested } }
  }

  const payslipLines = await readPayslipLinesForClaims(supabase, companyId, claimIds)
  const onPayslip = claimIds.find((id) => payslipLines.has(id))
  if (onPayslip) return { ok: false, code: 'EXPENSE_PAYOUT_ON_PAYSLIP', details: { claim_id: onPayslip } }

  const held = await readLiveBankPaymentsForClaims(supabase, companyId, claimIds)
  const heldId = claimIds.find((id) => held.has(id))
  if (heldId) {
    // Two sends of the same form that crossed: the first one's draft holds
    // the claims by now, and it is this form's answer.
    const crossed = input.idempotencyKey ? await replayOfKey(supabase, companyId, input.idempotencyKey, instruction) : null
    if (crossed) return crossed
    return {
      ok: false,
      code: 'EXPENSE_BANK_PAYMENT_ALREADY_IN_PAYMENT',
      details: { claim_id: heldId, payment_order_id: held.get(heldId)?.payment_order_id ?? null },
    }
  }
  // Nor does money leave for a claim the company paid itself, as its verifikat
  // says. The database function does not ask; approval and signing do.
  const [paidByOwn] = await readClaimsPaidByOwnVerifikat(supabase, companyId, claimIds)
  if (paidByOwn) return paidByOwnVerifikat(...paidByOwn)

  const { data: employeeData, error: employeeError } = await supabase
    .from('employees')
    .select('id, first_name, last_name, clearing_number, bank_account_number')
    .eq('company_id', companyId)
    .eq('id', employeeId)
    .maybeSingle()
  if (employeeError) throw employeeError
  const employee = (employeeData ?? null) as EmployeeRow | null
  const name = `${employee?.first_name ?? ''} ${employee?.last_name ?? ''}`.trim()
  if (!employee?.clearing_number || !employee.bank_account_number) {
    return { ok: false, code: 'EXPENSE_BANK_PAYMENT_EMPLOYEE_BANK_MISSING', details: { employee_id: employeeId, name } }
  }
  // An account in another currency is not payable (not_sek): kronor only.
  const native = northmillPaymentsEnabled(companyId) ? await loadNorthmillDebtor(supabase, companyId, input.cashAccountId) : null
  const debtor = native ?? await loadDebtor(supabase, companyId, input.cashAccountId)
  if (native?.ok) door = await openPaymentsDoor(ctx, 'northmill')
  if (!door.ok) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: door.reason } }
  if (!debtor.ok) return { ok: false, code: 'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE', details: { reason: debtor.reason } }
  const accountProblem = bankPaymentAccountProblem(employee.clearing_number, employee.bank_account_number, debtor.debtor.bic)
  if (accountProblem) {
    const payee = [{ name: name || '-', problem: accountProblem }]
    return {
      ok: false,
      code: 'SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_INVALID',
      messageSv: describePayeeAccountProblems(payee),
      messageEn: describePayeeAccountProblems(payee, 'en'),
      details: { employees: [{ employee_id: employeeId, name, problem: accountProblem }] },
    }
  }

  // The bank takes a banking day from tomorrow on.
  const executionDate = executionDateFor(input.executionDate ?? earliestExecutionDateIso(input.today), input.today)
  const tooFarAhead = executionDateTooFarAhead(executionDate, input.today)
  if (tooFarAhead) return tooFarAhead
  const warnings: ExpensePayoutWarning[] = []
  if (input.executionDate && executionDate !== input.executionDate) {
    warnings.push({ code: 'date_moved', from: input.executionDate, to: executionDate })
  }

  const writer = createServiceClient()
  const { data: rpc, error: rpcError } = await writer.rpc('create_expense_payout_payment_order', {
    p_company_id: companyId,
    p_claim_ids: claimIds,
    p_cash_account_id: input.cashAccountId,
    p_debtor_snapshot: debtor.debtor,
    p_requested_execution_date: executionDate,
    p_reference: message,
    p_idempotency_key: input.idempotencyKey ?? randomUUID(),
    p_user_id: userId,
  })
  if (rpcError) throw rpcError
  const result = rpc as { ok: boolean; code?: string; details?: unknown; order?: PaymentOrderRow }
  if (!result.ok || !result.order) {
    log.warn('create_expense_payout_payment_order refused', { code: result.code })
    return {
      ok: false,
      code: RPC_CODES[result.code ?? ''] ?? 'UNKNOWN_ERROR',
      details: { rpc_code: result.code, rpc_details: result.details as Record<string, unknown> | undefined },
    }
  }
  log.info('expense payout order prepared', { orderId: result.order.id, claimCount: claimIds.length, payeeCheck: result.order.payee_check })
  return { ok: true, data: { order: result.order, warnings } }
}

/** What a form asks to pay: the same three make the same payment. */
interface ExpensePayoutInstruction {
  claimIds: string[]
  cashAccountId: string
  /** As stored on the order (giroMessage). */
  message: string
}

/**
 * The answer to a form whose idempotency key already made a payment: that
 * draft when it is the same payment (an utlägg payment of exactly these
 * claims, from the same account, with the same message), a refusal when the
 * form changed since (the first payment stands as it was made), and null when
 * the key made nothing yet. create_expense_payout_payment_order holds the
 * same rule.
 */
async function replayOfKey(
  supabase: OperationContext['supabase'],
  companyId: string,
  idempotencyKey: string,
  instruction: ExpensePayoutInstruction,
): Promise<OperationOutcome<PreparedExpensePayout> | null> {
  const { data, error } = await supabase
    .from('payment_orders')
    .select('*')
    .eq('company_id', companyId)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle()
  if (error) throw error
  const order = (data ?? null) as PaymentOrderRow | null
  if (!order) return null
  if (order.purpose === 'expense_payout' && order.cash_account_id === instruction.cashAccountId && order.reference === instruction.message) {
    const { data: links, error: linkError } = await supabase
      .from('payment_order_expense_claims')
      .select('expense_claim_id')
      .eq('company_id', companyId)
      .eq('payment_order_id', order.id)
    if (linkError) throw linkError
    const paid = new Set(((links ?? []) as Array<{ expense_claim_id: string }>).map((row) => row.expense_claim_id))
    if (paid.size === instruction.claimIds.length && instruction.claimIds.every((id) => paid.has(id))) {
      return { ok: true, data: { order, warnings: [] } }
    }
  }
  return { ok: false, code: 'EXPENSE_BANK_PAYMENT_ALREADY_CREATED', details: { payment_order_id: order.id } }
}

export interface ReleasedExpensePayoutClaims {
  payment_order_id: string
  /** The claims the payment held until now: owed like any other again. */
  claim_ids: string[]
}

const RELEASE_CODES: Record<string, string> = {
  not_found: 'PAYMENT_ORDER_NOT_FOUND',
  not_executed: 'EXPENSE_BANK_PAYMENT_RELEASE_NOT_EXECUTED',
  already_released: 'EXPENSE_BANK_PAYMENT_RELEASE_NOTHING_HELD',
  nothing_held: 'EXPENSE_BANK_PAYMENT_RELEASE_NOTHING_HELD',
}

/**
 * Let the claims of an executed utlägg payment go (Släpp on the Utlägg page):
 * the bank has paid, but its debit never booked them (a fee on the same row,
 * a debit that could not be linked, a row booked some other way). An owner
 * or admin, who has checked the bank, releases them, and they are owed like
 * any other claim again: booked paid from the bank row or with Betala ut.
 * Nothing else releases them while they are unpaid, so they are never paid
 * twice. release_expense_payout_claims checks the role, the payment and its
 * claims under a lock, and records who released them and when, on the order
 * and as a 'claims_released' event.
 */
export async function releaseExpensePayoutClaims(
  ctx: OperationContext,
  input: { orderId: string },
): Promise<OperationOutcome<ReleasedExpensePayoutClaims>> {
  const writer = createServiceClient()
  const { data, error } = await writer.rpc('release_expense_payout_claims', {
    p_company_id: ctx.companyId,
    p_payment_order_id: input.orderId,
    p_user_id: ctx.userId,
  })
  if (error) throw error
  const result = data as { ok: boolean; code?: string; details?: Record<string, unknown>; payment_order_id?: string; claim_ids?: string[] }
  if (!result.ok || !result.payment_order_id) {
    ctx.log.info('release_expense_payout_claims refused', { orderId: input.orderId, code: result.code })
    return {
      ok: false,
      code: RELEASE_CODES[result.code ?? ''] ?? 'UNKNOWN_ERROR',
      details: { rpc_code: result.code, ...(result.details ?? {}) },
    }
  }
  ctx.log.info('expense payout claims released', { orderId: result.payment_order_id, claimCount: result.claim_ids?.length ?? 0 })
  return { ok: true, data: { payment_order_id: result.payment_order_id, claim_ids: result.claim_ids ?? [] } }
}
