/**
 * Prepare the bank payment of an employee's utlägg (Betala via banken on the
 * Utlägg page): one draft payment order of the claims a person picks, to the
 * account on the employee card, from one of the company's own accounts. The
 * draft is approved and signed with BankID under Betalningar like any other;
 * when the bank's debit arrives it books exactly these claims paid
 * (bank-payment-debit.ts). While the payment is live the claims are held:
 * no other payout, payslip line or deletion takes them (migration
 * 20261213210000).
 *
 * What is paid is never the caller's choice beyond the claims:
 * create_expense_payout_payment_order reads their total and the employee
 * card's account itself. This service reads the same rows first, so a
 * problem is named as a sentence rather than a refusal code.
 *
 * The attest rule is Ny betalning's (lib/payments/orders/prepare-manual.ts): a company whose
 * supplier payments wait for an attest (PAYMENT_ATTEST_GATE) gets no utlägg
 * payment either, since nothing in it is attested; elsewhere the person who
 * prepares it may approve and sign it, the claimant included. A policy that
 * cannot be read refuses too.
 *
 * Only an employee's claims: an owner's utlägg (no employee card) has no
 * account on file and is paid another way.
 */

import { randomUUID } from 'node:crypto'
import { PAYMENT_ATTEST_GATE } from '@/lib/composition/payment-attest-gate'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { earliestExecutionDateIso, executionDateFor } from '@/lib/payments/bank-days'
import { describePayeeAccountProblems, payeeAccountProblem } from '@/lib/payments/bank-account'
import { giroMessage } from '@/lib/payments/supplier-payee'
import { readLiveBankPaymentsForClaims, readPayslipLinesForClaims } from '@/lib/salary/expense-claim-payout-state'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { createServiceClient } from '@/lib/supabase/server'
import { loadDebtor } from '@/lib/payments/orders/debtor'
import { openPaymentsDoor } from '@/lib/payments/orders/switched-on'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'

/** The message the employee sees when nobody writes another. */
export const EXPENSE_PAYOUT_DEFAULT_MESSAGE = 'Utlägg'

/** The most claims one payment pays: their ids are read in one request. */
export const EXPENSE_PAYOUT_MAX_CLAIMS = 100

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
  idempotency_mismatch: 'PAYMENT_ORDERS_IDEMPOTENCY_MISMATCH',
  claims_not_found: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND',
  claim_not_registered: 'EXPENSE_PAYOUT_ALREADY_PAID',
  not_an_employee: 'EXPENSE_BANK_PAYMENT_NOT_AN_EMPLOYEE',
  mixed_claimants: 'EXPENSE_PAYOUT_MIXED_CLAIMANTS',
  mixed_liability: 'EXPENSE_PAYOUT_MIXED_LIABILITY',
  on_payslip: 'EXPENSE_PAYOUT_ON_PAYSLIP',
  already_in_payment: 'EXPENSE_BANK_PAYMENT_ALREADY_IN_PAYMENT',
  employee_bank_missing: 'EXPENSE_BANK_PAYMENT_EMPLOYEE_BANK_MISSING',
}

interface ClaimRow {
  id: string
  status: string
  employee_id: string | null
  liability_account: string
  amount_sek: number | string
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
  const door = await openPaymentsDoor(ctx)
  if (!door.ok) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: door.reason } }
  // Never from the sandbox: a demo visitor must not reach a real bank.
  if (await isSandboxCompany(supabase, companyId)) {
    return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'sandbox' } }
  }
  // Ny betalning's rule: an attest step before supplier payments has nothing
  // to attest here, so the payment is refused rather than let past it. A
  // failed read answers true.
  if (await PAYMENT_ATTEST_GATE.attestsSupplierInvoices(supabase, companyId)) {
    return { ok: false, code: 'EXPENSE_BANK_PAYMENT_ATTEST_POLICY' }
  }
  if (input.executionDate && input.executionDate < input.today) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'execution_date', reason: 'in_the_past' } }
  }
  const claimIds = [...new Set(input.claimIds)]
  if (claimIds.length === 0) return { ok: false, code: 'EXPENSE_PAYOUT_NO_CLAIMS' }
  if (claimIds.length > EXPENSE_PAYOUT_MAX_CLAIMS) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'claim_ids', reason: 'too_many', max: EXPENSE_PAYOUT_MAX_CLAIMS } }
  }
  const message = giroMessage(input.message?.trim() || EXPENSE_PAYOUT_DEFAULT_MESSAGE)
  if (!message) return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'message', reason: 'missing' } }

  // A second send of the same form (a lost answer, a retry): the draft it
  // made holds the claims, so the checks below would refuse it. The database
  // function answers the key alone.
  const replay = input.idempotencyKey ? await readOrderByKey(supabase, companyId, input.idempotencyKey) : null
  if (replay) {
    if (replay.purpose !== 'expense_payout') {
      return { ok: false, code: 'PAYMENT_ORDERS_IDEMPOTENCY_MISMATCH', details: { payment_order_id: replay.id } }
    }
    return { ok: true, data: { order: replay, warnings: [] } }
  }

  // The claims, read first so each refusal names what is wrong; the
  // database function checks every one of these again under a lock.
  const { data: claimData, error: claimError } = await supabase
    .from('expense_claims')
    .select('id, status, employee_id, liability_account, amount_sek')
    .eq('company_id', companyId)
    .in('id', claimIds)
  if (claimError) throw claimError
  const claims = (claimData ?? []) as ClaimRow[]
  if (claims.length !== claimIds.length) return { ok: false, code: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND' }
  const notOpen = claims.find((c) => c.status !== 'registered')
  if (notOpen) return { ok: false, code: 'EXPENSE_PAYOUT_ALREADY_PAID', details: { claim_id: notOpen.id } }
  // An owner's claim has no employee card; one on the owner's own account
  // (enskild firma) is refused by the database function too.
  const owners = claims.find((c) => !c.employee_id)
  if (owners) return { ok: false, code: 'EXPENSE_BANK_PAYMENT_NOT_AN_EMPLOYEE', details: { claim_id: owners.id } }
  const employeeId = claims[0].employee_id as string
  if (claims.some((c) => c.employee_id !== employeeId)) return { ok: false, code: 'EXPENSE_PAYOUT_MIXED_CLAIMANTS' }
  // The payout that books the debit takes one liability account.
  if (new Set(claims.map((c) => c.liability_account)).size > 1) return { ok: false, code: 'EXPENSE_PAYOUT_MIXED_LIABILITY' }

  const payslipLines = await readPayslipLinesForClaims(supabase, companyId, claimIds)
  const onPayslip = claimIds.find((id) => payslipLines.has(id))
  if (onPayslip) return { ok: false, code: 'EXPENSE_PAYOUT_ON_PAYSLIP', details: { claim_id: onPayslip } }

  const held = await readLiveBankPaymentsForClaims(supabase, companyId, claimIds)
  const heldId = claimIds.find((id) => held.has(id))
  if (heldId) {
    return {
      ok: false,
      code: 'EXPENSE_BANK_PAYMENT_ALREADY_IN_PAYMENT',
      details: { claim_id: heldId, payment_order_id: held.get(heldId)?.payment_order_id ?? null },
    }
  }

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
  const accountProblem = payeeAccountProblem(employee.clearing_number, employee.bank_account_number)
  if (accountProblem) {
    return {
      ok: false,
      code: 'SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_INVALID',
      messageSv: describePayeeAccountProblems([{ name: name || '-', problem: accountProblem }]),
      details: { employees: [{ employee_id: employeeId, name, problem: accountProblem }] },
    }
  }

  // An account in another currency is not payable (not_sek): kronor only.
  const debtor = await loadDebtor(supabase, companyId, input.cashAccountId)
  if (!debtor.ok) return { ok: false, code: 'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE', details: { reason: debtor.reason } }

  // The bank takes a banking day from tomorrow on.
  const executionDate = executionDateFor(input.executionDate ?? earliestExecutionDateIso(input.today), input.today)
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

/** The payment a form's idempotency key already made, if any. */
async function readOrderByKey(
  supabase: OperationContext['supabase'],
  companyId: string,
  idempotencyKey: string,
): Promise<PaymentOrderRow | null> {
  const { data, error } = await supabase
    .from('payment_orders')
    .select('*')
    .eq('company_id', companyId)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle()
  if (error) throw error
  return (data ?? null) as PaymentOrderRow | null
}
