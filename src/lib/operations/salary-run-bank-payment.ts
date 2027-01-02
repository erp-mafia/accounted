/**
 * A salary run's net pay as draft bank payments, over REST
 * (POST /salary-runs/{id}/payment-orders) and staged by an agent
 * (gnubok_prepare_salary_payments): the preparation the run page's Betala
 * via banken makes (lib/salary/payment/pay-via-bank.ts), one draft per
 * employee with a payout, to the account on the employee card. Nothing
 * reaches the bank: the drafts are approved and a person signs them with
 * BankID, like supplier payments.
 *
 * Whether the net pay already left another way (a run that is paid or
 * booked, one with a payment file, or one with a payment that did not go
 * through) is never the caller's to answer: the input has no field for it, so
 * a direct REST call for such a run is refused and staged instead. The
 * person answers it when they approve the proposal in the app, where the
 * approval is refused with
 * SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED, kept pending
 * (fixable-refusals.ts), and sent again with that code confirmed. The
 * confirmation is read from the approval (OperationContext.acknowledgedWarnings),
 * never from the staged params, so no other door can give it. Any other
 * approver (an API key, MCP, the bulk approval) is refused the same way and
 * the proposal stays pending for the person (returnToPending), instead of
 * being used up by an approval that could never carry the answer.
 *
 * The run page has its own route (POST /api/salary/runs/:id/payment/pay-via-bank)
 * over the same service.
 */
import { z } from 'zod'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { isoDateSchema } from '@/lib/invariants/zod'
import { payeesAsReadBy } from '@/lib/payments/orders/readable-payee'
import { prepareSalaryBankPayment } from '@/lib/salary/payment/pay-via-bank'
import { OrderOut, paymentsPageUrl, toOrderOut } from './payment-orders'
import { defineOperation, type OperationOutcome } from './types'
import { stagedTitle } from '@/lib/pending-operations/staged-title'

/** The refusal a person answers at approval: the net pay has not left another way. */
export const SALARY_UNPAID_CONFIRMATION = 'SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED'

const STAGE_FOR_CONFIRMATION = {
  description:
    'Send the same request with ?stage=true and a new Idempotency-Key. A person approves the proposal under Att göra in Accounted and confirms there that the salaries have not been paid another way; no API call can.',
}

const META = { request_id: 'req_…', api_version: '2026-05-12' }
const RUN_EXAMPLE_ID = 'run_a8f1…'

const Warning = z.object({
  code: z
    .enum(['after_payday', 'date_moved'])
    .describe('after_payday: the money reaches the employees after payday. date_moved: the day asked for is no banking day, so it moved.'),
  payday: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
})

const Output = z.object({
  salary_run_id: z.string().uuid(),
  payment_orders: z.array(OrderOut).describe('One draft per employee with a payout, to the account on the employee card.'),
  total: z.number(),
  replaced_draft_ids: z.array(z.string().uuid()).describe('Drafts of the run nobody approved, replaced by these.'),
  warnings: z.array(Warning),
  next: z.object({
    sign_in_app: z.string().describe('The Betalningar page where a person approves the drafts and signs them with BankID.'),
  }),
})

type OutputT = z.infer<typeof Output>

export const salaryRunsPrepareBankPayment = defineOperation({
  id: 'salary-runs.prepare-bank-payment',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: "Prepare a salary run's net pay as draft bank payments, one per employee, to be signed with BankID.",
    description:
      'Creates one draft payment order per employee with a payout: the run\'s payable amount (for a correction run only the ' +
      'difference against what the corrected run paid) to the account on the employee card, from one of the company\'s own bank ' +
      'accounts, on the banking day before payday unless execution_date is given. Nothing reaches the bank: the drafts are approved ' +
      '(POST /payment-orders/approve, or on the Betalningar page) and then signed with BankID by a person, on that page or through a ' +
      'signing link (POST /payments/signing-links), like supplier payments. An approved run moves to paid once the bank ' +
      'has executed every payment. Employees whose payment is approved, at the bank or executed are left out; drafts nobody approved ' +
      'are replaced. For a run that is paid or booked, has a payment file or had a payment that did not go through, a person confirms ' +
      'that the net pay has not already left another way: stage the request (?stage=true), and whoever approves the proposal in ' +
      'Accounted confirms it. An API call or an agent never answers that. Dry-runnable: ?dry_run=true answers each payment (payees, ' +
      'with the account masked), the total and the day, and creates nothing.',
    useWhen: 'The user wants the salaries of an approved or booked salary run paid from the bank in Accounted instead of a payment file.',
    doNotUseFor:
      'Supplier invoices or the skattekonto (POST /payment-orders, gnubok_prepare_payments). A payment file (POST /salary-runs/{id}/payment-file). Signing: no API or MCP door signs.',
    pitfalls: [
      'payroll:write prepares the payments. Who each one pays takes payroll:read: without it the name is "Anställd" and the account "****". So it is in the dry run and in details.correction of SALARY_RUN_BANK_PAYMENT_NOTHING_TO_PAY, where employee_id is null too.',
      'SALARY_RUN_BANK_PAYMENT_NOT_READY: the run is not approved, paid or booked yet (details.current_status).',
      'SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED: the run is paid or booked, has a payment file or had a payment that did not go through. Send the request with ?stage=true: only the person approving the proposal in Accounted (Att göra) can confirm the net pay has not left another way, and an approval by API key is refused with the same code. The preview\'s confirmation_required says so beforehand.',
      'SALARY_RUN_EARLIER_PAY_UNKNOWN: a correction run whose earlier run was not paid in full by bank payments made here: one was refused, failed or cancelled, or there was none (details.employees). A person answers on the correction\'s page in Accounted how much of the salary each of them has received; an agent never does. preview.correction.open names earlier payments the bank has not carried out yet, which the correction counts as paid.',
      'SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_MISSING or _INVALID: an employee card lacks a usable clearing and account number (details.employees by name).',
      'SALARY_RUN_BANK_PAYMENT_NOTHING_TO_PAY: nobody is left to pay. Every employee with a payout already has a bank payment (details.in_payment counts them), nobody has a payout, or a correction leaves no difference.',
      'PAYMENTS_UNAVAILABLE: bank payments are not switched on for the company. PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE: the account cannot pay (details.reason).',
      'Approving the drafts is its own right: POST /payment-orders/approve needs suppliers:write. The first salary to an employee account has payee.check unchecked, later ones known. A key a person created approves both; an agent connection\'s token approves known only.',
      'execution_date may not be in the past; a day that is no banking day moves to the next one (warnings date_moved).',
      'PAYMENT_DATE_TOO_FAR_AHEAD: the day is more than twelve months ahead, which the bank refuses; details.latest_execution_date is the last day it takes.',
    ],
    example: {
      request: { cash_account_id: '41b0…' },
      response: {
        data: {
          salary_run_id: RUN_EXAMPLE_ID,
          payment_orders: [],
          total: 44697.99,
          replaced_draft_ids: [],
          warnings: [],
          next: { sign_in_app: 'https://app.accounted.se/payments' },
        },
        meta: META,
      },
    },
  },
  input: z.object({
    salary_run_id: z.string().uuid().describe('The salary run (salary_run_id from GET /salary-runs or gnubok_list_salary_runs): approved, paid or booked.'),
    cash_account_id: z
      .string()
      .uuid()
      .describe('The company bank account to pay from (cash_account_id from GET /payment-orders/availability or gnubok_get_payments_availability, payable true).'),
    execution_date: isoDateSchema
      .optional()
      .describe('YYYY-MM-DD the bank pays; defaults to the banking day before payday. Never in the past, and at most twelve months ahead.'),
  }),
  output: Output,
  errorCodes: [
    'PAYMENTS_UNAVAILABLE',
    'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE',
    'PAYMENT_DATE_TOO_FAR_AHEAD',
    'SALARY_RUN_NOT_FOUND',
    'SALARY_RUN_BANK_PAYMENT_NOT_READY',
    'SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED',
    'SALARY_RUN_EARLIER_PAY_UNKNOWN',
    'SALARY_RUN_BANK_PAYMENT_NOTHING_TO_PAY',
    'SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_MISSING',
    'SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_INVALID',
    'SALARY_RUN_BANK_PAYMENT_ALREADY_IN_PAYMENT',
    'VALIDATION_ERROR',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/salary-runs/:id/payment-orders',
    pathParams: { id: 'salary_run_id' },
    replaysToSameScopes: true,
  },
  mcp: {
    name: 'gnubok_prepare_salary_payments',
    title: 'Prepare Salary Bank Payments',
    description:
      "Stage a salary run's net pay as draft bank payments, one per employee, for BankID signing on Betalningar. For a paid or " +
      'booked run the person approving in Accounted confirms the pay has not left another way. Agents prepare, never sign.',
    keywords: [
      'betala lön',
      'lön via banken',
      'betala löner',
      'nettolön',
      'löneutbetalning',
      'betala via banken',
      'bankbetalning lön',
      'bankid lön',
    ],
    stage: {
      pendingType: 'prepare_salary_payment_orders',
      title: (_input, preview) =>
        typeof preview?.period === 'string'
          ? stagedTitle('prepare_salary_payment_orders_period')`Förbered bankbetalning av lönerna för ${preview.period}`
          : stagedTitle('prepare_salary_payment_orders')`Förbered bankbetalning av lönerna`,
      extras: (_input, preview) => ({
        next: {
          description:
            'After approval the payments wait as drafts on Betalningar: stage gnubok_approve_payment_orders for the payments to accounts ' +
            'paid salary before, and gnubok_request_payment_approval for the rest, one proposal per account, which only a person approves (with their own BankID ' +
            'through its link, or on Betalningar). Then a person signs with BankID (gnubok_request_payment_signature).',
          tool: 'gnubok_approve_payment_orders',
        },
        // Shown to the person on the proposal (compliance_warning), in
        // Swedish as every note there, and to the agent in the staging answer.
        ...(preview.confirmation_required
          ? {
              complianceNote:
                'Lönekörningen är betald eller bokförd, har en betalfil eller en betalning som inte gick igenom: den som godkänner förslaget i Accounted bekräftar att lönen inte redan har betalats ut på annat sätt. Ingen API-nyckel kan godkänna det.',
            }
          : {}),
      }),
    },
  },
  run: async (ctx, input, { dryRun }): Promise<OperationOutcome<OutputT>> => {
    // Only a person's approval in the app carries the confirmation, and only
    // the commit of a staged proposal reads it.
    const confirmedUnpaid =
      ctx.pendingOperationId !== undefined && (ctx.acknowledgedWarnings ?? []).includes(SALARY_UNPAID_CONFIRMATION)
    const outcome = await prepareSalaryBankPayment(ctx, {
      salaryRunId: input.salary_run_id,
      cashAccountId: input.cash_account_id,
      executionDate: input.execution_date ?? null,
      today: todayIsoStockholm(),
      confirmedUnpaid,
      dryRun,
    })
    if (!outcome.ok) {
      if (outcome.code !== SALARY_UNPAID_CONFIRMATION) {
        // A correction with nobody left to pay says whom the earlier run paid, and how much.
        const correction = outcome.details?.correction
        return correction ? { ...outcome, details: { ...outcome.details, correction: payeesAsReadBy(ctx.keyScopes, correction) } } : outcome
      }
      return {
        ...outcome,
        // Refused after reads only, and only a person approving in the app can
        // answer it: an approval at any other door leaves the proposal for them.
        returnToPending: true,
        messageSv:
          'Lönekörningen är betald eller bokförd, har en betalfil eller en betalning som inte gick igenom: personen som godkänner förslaget i Accounted bekräftar att lönen inte redan har betalats ut på annat sätt.',
        messageEn:
          'The run is paid or booked, has a payment file or a payment that did not go through: the person approving the proposal in Accounted confirms that the salaries have not already been paid another way.',
        // A direct REST call has no proposal yet: staging it is what reaches that person.
        ...(ctx.pendingOperationId ? {} : { remediation: STAGE_FOR_CONFIRMATION }),
      }
    }
    if (outcome.dryRun) return outcome
    return {
      ok: true,
      created: true,
      data: {
        salary_run_id: input.salary_run_id,
        payment_orders: payeesAsReadBy(ctx.keyScopes, outcome.data.orders.map((order) => toOrderOut(order))),
        total: outcome.data.total,
        replaced_draft_ids: outcome.data.replaced_draft_ids,
        warnings: outcome.data.warnings,
        next: { sign_in_app: paymentsPageUrl(outcome.data.orders.map((order) => order.id)) },
      },
    }
  },
})
