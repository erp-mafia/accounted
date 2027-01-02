/**
 * Salary-run lifecycle operations that used to be dashboard-only:
 *
 *   salary-runs.send-payslips         email each employee a secure payslip link,
 *                                     or the PDF to their Kivra or Billo mailbox
 *   salary-runs.revert                review   -> draft
 *   salary-runs.approve               review (or a calculated draft) -> approved,
 *                                     MCP only: v1 :approve keeps its hand-written
 *                                     route over the same service
 *   salary-runs.unapprove             approved -> review
 *   salary-runs.attach-expense-claims put open utlägg on a draft payslip
 *
 * The rest of the salary-run lifecycle (create, calculate, mark-paid, book,
 * correct, AGI) stays on its hand-written v1 routes. Rules live in
 * lib/salary/payslips/send.ts, lib/salary/run-status-recall.ts,
 * lib/salary/approve-run.ts and lib/salary/expense-claim-lines.ts; none of
 * them computes an amount, tax or avgift: they move a run between statuses,
 * email links, or copy a registered claim's amount onto the payslip.
 */
import { z } from 'zod'
import type { StructuredErrorRemediation } from '@/lib/errors/structured-errors'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { approveReviewedSalaryRun } from '@/lib/salary/approve-run'
import { effectiveNetPayout, type EffectiveNetInput } from '@/lib/salary/payment/effective-net'
import { paymentDatePassedRefusal, type PaymentDatePassedRefusal } from '@/lib/salary/payout-date'
import { sendPayslips } from '@/lib/salary/payslips/send'
import { FREE_EMAILS_PER_MONTH } from '@/lib/usage/kinds'
import { revertSalaryRunToDraft, unapproveSalaryRun } from '@/lib/salary/run-status-recall'
import { attachOpenExpenseClaims } from '@/lib/salary/expense-claim-lines'
import { defineOperation, type OperationOutcome } from './types'
import { stagedTitle } from '@/lib/pending-operations/staged-title'

const SALARY_RUN_ID = z.string().uuid().describe('The salary run id (from GET /salary-runs).')
const EMPLOYEE_ID = z.string().uuid().describe('The employee id (employees.id), not the salary_run_employees row id.')

const META = { request_id: 'req_…', api_version: '2026-05-12' }
const RUN_EXAMPLE_ID = 'run_a8f1…'

// ---------------------------------------------------------------------------
// Send payslips
// ---------------------------------------------------------------------------

const PAYSLIP_CHANNELS = ['email', 'kivra', 'billo'] as const

const PayslipDelivery = z.object({
  employee_id: z.string().uuid(),
  employee_name: z.string(),
  status: z.enum(['sent', 'failed', 'skipped']),
  channel: z
    .enum(PAYSLIP_CHANNELS)
    .describe('kivra or billo when the payslip reached the employee\'s mailbox there; email for the secure link (sent, failed or skipped).'),
  error: z.string().nullable().describe('Why the send failed or was skipped; null when sent.'),
})

const PayslipsSent = z.object({
  salary_run_id: z.string().uuid(),
  sent: z.number().int(),
  skipped: z.number().int().describe('Employees without an email address (logged as skipped).'),
  failed: z.number().int(),
  unconfirmed: z
    .number()
    .int()
    .optional()
    .describe('Of failed, the emails the provider gave no clear answer to: they may have arrived. Absent when there are none.'),
  total: z.number().int(),
  deliveries: z.array(PayslipDelivery),
})

export const salaryRunsSendPayslips = defineOperation({
  id: 'salary-runs.send-payslips',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Send the employees on an approved salary run their payslip: a secure email link, or the PDF to their Kivra or Billo mailbox.',
    description:
      'Sends each employee on the run (or only those in employee_ids) an email with a secure link to their lönebesked (never a PDF attachment: salary data and personnummer must not sit in inboxes). Each send rotates the employee\'s link, so a link emailed earlier for the run stops working. With channel kivra or billo, the payslip PDF goes to each employee\'s mailbox there first, found by the employee\'s personnummer (Kivra: the employees Kivra matches as its users; Billo: everyone with a personnummer), and whoever it does not reach gets the email link; each delivery says which channel reached the employee. Every attempt, sent, failed or skipped for a missing email address, is written to the delivery log (salary_payslip_deliveries, BFL 7 kap.). One employee failing does not stop the others. Requires the run to be approved, paid or booked. Dry-runnable: the dry run lists the recipients and who lacks an email address, and sends nothing.',
    useWhen:
      'The run is approved (or paid/booked) and the employees should get their payslips, a group paid on its own day should get theirs (employee_ids), or a payslip should be re-sent after an employee\'s email address was corrected.',
    doNotUseFor:
      'Fetching the payslip document yourself (GET /salary-runs/{id}/payslips/{employeeId}/pdf) or reading payslip amounts (GET /salary-runs/{id}/employees/{employeeId}).',
    pitfalls: [
      'A draft or review run returns 400 SALARY_PAYSLIPS_SEND_INVALID_STATUS: approve it first.',
      'Re-sending emails everyone on the run (or in employee_ids) again and invalidates their links sent before.',
      'An employee_ids entry not on the run refuses the whole send with 400 SALARY_PAYSLIPS_EMPLOYEE_NOT_ON_RUN (details.employee_ids); nothing is sent.',
      'Employees without an email address are skipped and counted in `skipped`, not an error: fix the address with PATCH /employees/{id} and send again.',
      `Refused with 403 from the sandbox company (SALARY_PAYSLIPS_SEND_SANDBOX). Without a subscription a company sends ${FREE_EMAILS_PER_MONTH} emails a month, invoices and payslips together: a run with more employees with an address than are left is refused whole, dry run too (409 EMAIL_FREE_LIMIT_REACHED, details.left).`,
      'channel kivra or billo is refused before anything is sent while sending through that mailbox is not active for the company (409 DIGITAL_MAILBOX_SENDING_NOT_ACTIVE with details.state: off, switched on by a person under Settings, Sources; pending, waiting for the provider to approve; rejected, declined by the provider), while Kivra lacks the employer address, email and phone in the company settings (400 DIGITAL_MAILBOX_EMPLOYER_CONTACT_MISSING), and, for Kivra, which is priced per payslip, past what the month includes until the charge for more is open (409 USAGE_LIMIT_REACHED, or USAGE_SUBSCRIPTION_REQUIRED without a subscription): an owner or administrator of a paying company opens it under Settings, Subscription, Usage, at the price stated there, any other member asks there and support opens it, and an agent never opens it. The dry run applies the same refusals.',
      'A delivery counted in `unconfirmed` may have arrived although its status is failed: the mail provider gave no clear answer. Ask the employee before you send it again.',
      'Not idempotent towards the recipients: a replay with a new Idempotency-Key emails everyone again.',
      'The first send (or the first employee-copy PDF, whichever comes first) fixes which payslip sections the employee copy of this run prints, from salary_payslip_show_employer_cost / salary_payslip_show_breakdown at that moment. Changing those settings afterwards never changes a payslip of this run that employees already have; re-sending keeps the fixed sections.',
    ],
    example: {
      request: { channel: 'kivra' },
      response: {
        data: {
          salary_run_id: RUN_EXAMPLE_ID,
          sent: 2,
          skipped: 1,
          failed: 0,
          total: 3,
          deliveries: [
            { employee_id: 'emp_1…', employee_name: 'Anna Andersson', status: 'sent', channel: 'kivra', error: null },
            { employee_id: 'emp_2…', employee_name: 'Björn Berg', status: 'skipped', channel: 'email', error: 'Anställd saknar e-postadress' },
          ],
        },
        meta: META,
      },
    },
  },
  input: z.object({
    salary_run_id: SALARY_RUN_ID,
    // Named in the MCP description, so no describe() (catalog tokens).
    employee_ids: z.array(z.string().uuid()).min(1).optional(),
    channel: z.enum(PAYSLIP_CHANNELS).optional(),
  }),
  output: PayslipsSent,
  errorCodes: [
    'SALARY_RUN_NOT_FOUND',
    'SALARY_PAYSLIPS_SEND_INVALID_STATUS',
    'SALARY_PAYSLIPS_NO_EMPLOYEES',
    'SALARY_PAYSLIPS_EMPLOYEE_NOT_ON_RUN',
    'SALARY_PAYSLIPS_SEND_SANDBOX',
    'EMAIL_FREE_LIMIT_REACHED',
    'DIGITAL_MAILBOX_NOT_CONFIGURED',
    'DIGITAL_MAILBOX_SENDING_NOT_ACTIVE',
    'DIGITAL_MAILBOX_EMPLOYER_CONTACT_MISSING',
    'USAGE_LIMIT_REACHED',
    'USAGE_SUBSCRIPTION_REQUIRED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/salary-runs/:id/send-payslips',
    pathParams: { id: 'salary_run_id' },
  },
  mcp: {
    name: 'gnubok_send_payslips',
    title: 'Send Payslips',
    description:
      'Stage sending payslips (everyone or employee_ids) on an approved, paid or booked run: email links (replaces old links), or channel kivra/billo for the PDF in each employee\'s mailbox, email link for the rest.',
    keywords: ['skicka lönebesked', 'lönespecifikation', 'lönebesked e-post', 'maila lönebesked', 'payslip email', 'lönebesked kivra', 'kivra', 'billo'],
    stage: {
      pendingType: 'send_payslips',
      title: (input) =>
        input.channel === 'kivra' ? stagedTitle('send_payslips_kivra')`Skicka lönebesked till Kivra` : input.channel === 'billo' ? stagedTitle('send_payslips_billo')`Skicka lönebesked till Billo` : stagedTitle('send_payslips')`Skicka lönebesked`,
    },
  },
  run: async (ctx, { salary_run_id, employee_ids, channel }, { dryRun }) => {
    const outcome = await sendPayslips(ctx, salary_run_id, { dryRun, employeeIds: employee_ids, channel })
    if (!outcome.ok || outcome.dryRun) return outcome
    const { sent, skipped, failed, unconfirmed, total, deliveries } = outcome.data
    return {
      ok: true,
      data: { salary_run_id, sent, skipped, failed, ...(unconfirmed ? { unconfirmed } : {}), total, deliveries },
    }
  },
})

// ---------------------------------------------------------------------------
// Revert (review -> draft)
// ---------------------------------------------------------------------------

const RunReverted = z.object({
  salary_run_id: z.string().uuid(),
  status: z.literal('draft'),
})

export const salaryRunsRevert = defineOperation({
  id: 'salary-runs.revert',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Send a salary run in review back to draft so it can be edited.',
    description:
      'Moves the run from `review` to `draft`. Nothing is booked: the calculated figures stay on the run until it is recalculated, and payslip lines, employees and salaries become editable again. An AGI generated from the run in review that is only generated is deleted, since the recalculation (or a new payment date, which moves the redovisningsperiod) replaces its figures; one Skatteverket has, is signing or holds the underlag of, one exported as a file, and one the tax was paid from are left as they are. Run POST /salary-runs/{id}/calculate afterwards to get back to review. Idempotent. Dry-runnable.',
    useWhen:
      'A calculated run needs a change before approval: a missing line, an employee added or removed, a corrected salary or absence in the deviation period.',
    doNotUseFor:
      'An approved run (POST /salary-runs/{id}/unapprove first) or a paid or booked run (POST /salary-runs/{id}/correct).',
    pitfalls: [
      'Only a run in `review` can be reverted: anything else returns 400 SALARY_RUN_REVERT_NOT_REVIEW with details.current_status.',
      'A run that moves on between the check and the write returns 409 SALARY_RUN_STATUS_CHANGED: read it again.',
    ],
    example: {
      response: { data: { salary_run_id: RUN_EXAMPLE_ID, status: 'draft' }, meta: META },
    },
  },
  input: z.object({ salary_run_id: SALARY_RUN_ID }),
  output: RunReverted,
  errorCodes: ['SALARY_RUN_NOT_FOUND', 'SALARY_RUN_REVERT_NOT_REVIEW', 'SALARY_RUN_STATUS_CHANGED'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/salary-runs/:id/revert',
    pathParams: { id: 'salary_run_id' },
  },
  mcp: {
    name: 'gnubok_revert_salary_run',
    title: 'Revert Salary Run To Draft',
    description:
      'Stage sending a salary run in review back to draft so its lines, employees and salaries can be edited; recalculate afterwards. Only for review; an approved run needs gnubok_unapprove_salary_run first.',
    keywords: ['återställ lönekörning', 'tillbaka till utkast', 'lås upp lönekörning', 'ändra lönekörning'],
    stage: { pendingType: 'revert_salary_run', title: () => stagedTitle('revert_salary_run')`Återställ lönekörning till utkast` },
  },
  run: async (ctx, { salary_run_id }, { dryRun }) => {
    const outcome = await revertSalaryRunToDraft(ctx, salary_run_id, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: { salary_run_id, status: 'draft' as const } }
  },
})

// ---------------------------------------------------------------------------
// Approve (review or a calculated draft -> approved), MCP only
// ---------------------------------------------------------------------------

const RunApproved = z.object({
  salary_run_id: z.string().uuid(),
  status: z.literal('approved'),
  approved_at: z.string(),
  warnings: z
    .array(z.string())
    .describe('Remarks that do not stop the approval: an employee without an email address, F-skatt not verified.'),
})

type RunApprovedT = z.infer<typeof RunApproved>

/** The next step when the approval rules refuse: every issue is the user's to fix first. */
const APPROVAL_ISSUES_FIX: StructuredErrorRemediation = {
  description:
    'Fix every entry in details.issues, then stage gnubok_approve_salary_run again: a missing or invalid bank account on the employee card (gnubok_update_employee); a calculation missing or out of date (gnubok_calculate_salary_run on the draft; a run in review goes back with gnubok_revert_salary_run first); a negative net pay (lower the nettolöneavdrag on the draft and calculate); an utlägg that is paid already (delete its line on the draft with gnubok_delete_payslip_line and calculate).',
}

/** The way out of Godkänn's payday question: move the date (the run page's walk), or keep it when the pay already left. */
function paymentDatePassedFix(
  salaryRunId: string,
  status: string,
  { payment_date, suggested_payment_date }: PaymentDatePassedRefusal['details'],
): StructuredErrorRemediation {
  const keep = `To keep ${payment_date}, only when the salaries have already been paid: stage again with confirm_payment_date_passed: true.`
  return status === 'review'
    ? {
        description: `Ask the user. To move the payment date: gnubok_revert_salary_run, gnubok_update_salary_run with payment_date ${suggested_payment_date} or later, gnubok_calculate_salary_run, then stage the approval again. ${keep}`,
        tool: 'gnubok_revert_salary_run',
        args: { salary_run_id: salaryRunId },
      }
    : {
        description: `Ask the user. To move the payment date: gnubok_update_salary_run with payment_date ${suggested_payment_date} or later, gnubok_calculate_salary_run, then stage the approval again. ${keep}`,
        tool: 'gnubok_update_salary_run',
        args: { salary_run_id: salaryRunId, payment_date: suggested_payment_date },
      }
}

export const salaryRunsApprove = defineOperation({
  id: 'salary-runs.approve',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Approve a calculated salary run for payment, without booking or paying it.',
    description:
      "Moves a calculated salary run to approved and records the approver: the run page's Godkänn. Nothing is booked or paid: the net pay is then prepared as bank payments (gnubok_prepare_salary_payments) or a payment file, and the run is booked on payday (gnubok_book_salary_run). A draft whose calculation is current is approved as well, as the book tool takes it. The rules are the v1 :approve verb's (lib/salary/approve-run.ts): every employee needs a current calculation, every employee with a payout a payable bank account, and no net pay may be negative. A refusal lists every problem at once, and bank details are never overridden. A payment date that is today or has passed needs confirm_payment_date_passed, the question Godkänn asks: the salaries cannot leave the bank that day.",
    useWhen:
      'The calculated run is checked and should be approved now and booked later: approve, prepare the bank payments, book on payday.',
    doNotUseFor:
      'Booking the run (gnubok_book_salary_run approves a calculated run on its way to booked). Recalling an approval (gnubok_unapprove_salary_run).',
    pitfalls: [
      'Only a run in review or a draft: any other status returns SALARY_RUN_APPROVE_NOT_REVIEW with details.current_status.',
      'SALARY_RUN_APPROVE_VALIDATION_FAILED: details.issues lists every blocking problem and every missing or invalid bank account across the employees, details.warnings the rest. Fix them all, then stage again.',
      'SALARY_RUN_PAYMENT_DATE_PASSED_UNCONFIRMED: the payment date is today or has passed. Ask the user: move the date (details.suggested_payment_date is the first banking day), or, only when the salaries have already been paid, stage again with confirm_payment_date_passed: true.',
      'No period-lock check here: the booking checks the period of the payment date.',
    ],
    example: {
      request: { salary_run_id: RUN_EXAMPLE_ID },
      response: {
        data: {
          salary_run_id: RUN_EXAMPLE_ID,
          status: 'approved',
          approved_at: '2026-05-20T09:00:00Z',
          warnings: ['Anna Andersson: E-post saknas, lönebesked kan inte skickas'],
        },
        meta: META,
      },
    },
  },
  input: z.object({
    salary_run_id: SALARY_RUN_ID,
    // Explained by the refusal it answers and the pitfall above.
    confirm_payment_date_passed: z.boolean().optional(),
  }),
  output: RunApproved,
  errorCodes: [
    'SALARY_RUN_NOT_FOUND',
    'SALARY_RUN_APPROVE_NOT_REVIEW',
    'SALARY_RUN_APPROVE_VALIDATION_FAILED',
    'SALARY_RUN_PAYMENT_DATE_PASSED_UNCONFIRMED',
  ],
  mcp: {
    name: 'gnubok_approve_salary_run',
    title: 'Approve Salary Run',
    description:
      'Stage approving a calculated salary run and stop there: nothing is booked or paid. Next gnubok_prepare_salary_payments, then gnubok_book_salary_run on payday. Lists every problem at once; a payment date today or passed needs confirm_payment_date_passed.',
    keywords: ['godkänn lönekörning', 'godkänn lön', 'attestera lön', 'attestera lönekörning', 'godkänn utan att bokföra', 'approve payroll'],
    stage: {
      pendingType: 'approve_salary_run',
      title: (_input, preview) =>
        stagedTitle('approve_salary_run')`Godkänn lönekörning ${String(preview?.period ?? '')}: ${String(preview?.employee_count ?? 0)} anställda, netto ${String(preview?.total_net ?? 0)} kr`,
      extras: (_input, preview) => ({
        next: {
          description:
            'Once approved nothing is booked or paid yet: prepare the net pay as bank payments with gnubok_prepare_salary_payments (cash_account_id from gnubok_get_payments_availability) or use a payment file, and book the run on payday with gnubok_book_salary_run.',
          tool: 'gnubok_prepare_salary_payments',
          ...(typeof preview.salary_run_id === 'string' ? { args: { salary_run_id: preview.salary_run_id } } : {}),
        },
      }),
    },
  },
  run: async (ctx, { salary_run_id, confirm_payment_date_passed }, { dryRun }): Promise<OperationOutcome<RunApprovedT>> => {
    const { supabase, companyId, userId, log } = ctx
    const { data: existing, error } = await supabase
      .from('salary_runs')
      .select('id, status, period_year, period_month, payment_date')
      .eq('id', salary_run_id)
      .eq('company_id', companyId)
      .maybeSingle()
    // A read that fails before anything is written keeps the proposal.
    if (error) return { ok: false, code: 'UNKNOWN_ERROR', error, returnToPending: true }
    if (!existing) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
    const run = existing as { status: string; period_year: number; period_month: number; payment_date: string | null }

    // The net the bank pays, review-step tax overrides included
    // (effectiveNetPayout), not the stored total: what the approver approves,
    // and whether anything leaves the bank at all.
    let rows: EffectiveNetInput[]
    try {
      rows = await fetchAllRows<EffectiveNetInput>(({ from, to }) =>
        supabase
          .from('salary_run_employees')
          .select('id, net_salary, tax_withheld, tax_withheld_override')
          .eq('salary_run_id', salary_run_id)
          .eq('company_id', companyId)
          .order('id')
          .range(from, to),
      )
    } catch (rosterError) {
      return { ok: false, code: 'UNKNOWN_ERROR', error: rosterError, returnToPending: true }
    }
    const payout = {
      payment_date: run.payment_date,
      total_net: rows.reduce((sum, row) => roundOre(sum + effectiveNetPayout(row)), 0),
    }

    // Godkänn's payday question (lib/salary/payout-date.ts), asked as a
    // refusal, for a run this step would approve. It never moves the date.
    const approvable = run.status === 'draft' || run.status === 'review'
    const passed = approvable ? paymentDatePassedRefusal(payout, confirm_payment_date_passed) : null
    if (passed) return { ...passed, remediation: paymentDatePassedFix(salary_run_id, run.status, passed.details) }

    // The rules and the step are lib/salary/approve-run.ts, shared with the
    // dashboard and v1; as on v1, bank details are never overridden here.
    const result = await approveReviewedSalaryRun(
      supabase,
      { companyId, userId, salaryRunId: salary_run_id, log },
      { dryRun, fromDraft: true, columns: 'id, status, approved_at' },
    )
    if (!result.ok) {
      if (result.dbError) return { ok: false, code: 'UNKNOWN_ERROR', error: result.dbError, returnToPending: result.readFailed }
      // Every problem across every employee, as v1 answers it.
      if (result.verdict) {
        return {
          ok: false,
          code: 'SALARY_RUN_APPROVE_VALIDATION_FAILED',
          details: {
            issues: [...result.verdict.blocking, ...result.verdict.bankDetails],
            warnings: result.verdict.warnings,
          },
          remediation: APPROVAL_ISSUES_FIX,
        }
      }
      return { ok: false, code: result.code, details: result.details }
    }

    if (dryRun) {
      const warnings = [...result.data.warnings]
      if (confirm_payment_date_passed === true && paymentDatePassedRefusal(payout, false)) {
        warnings.push(
          `Utbetalningsdagen ${run.payment_date} har redan kommit: lönekörningen godkänns med den dagen, eftersom lönen redan har betalats ut.`,
        )
      }
      return {
        ok: true,
        dryRun: true,
        preview: {
          salary_run_id,
          period: `${run.period_year}-${String(run.period_month).padStart(2, '0')}`,
          payment_date: run.payment_date,
          employee_count: rows.length,
          total_net: payout.total_net,
          would_advance_status_from: run.status,
          would_advance_status_to: 'approved',
          ...(warnings.length > 0 ? { warnings } : {}),
          note: 'Approves the run for payment. Nothing is booked or paid: the net pay is paid through the bank or with a payment file, and the run is booked on payday.',
        },
      }
    }

    const approved = result.data.run as { approved_at: string }
    return {
      ok: true,
      data: { salary_run_id, status: 'approved' as const, approved_at: approved.approved_at, warnings: result.data.warnings },
    }
  },
})

// ---------------------------------------------------------------------------
// Unapprove (approved -> review)
// ---------------------------------------------------------------------------

const RunUnapproved = z.object({
  salary_run_id: z.string().uuid(),
  status: z.literal('review'),
  deleted_agi_declaration_id: z
    .string()
    .uuid()
    .nullable()
    .describe('The generated but unfiled AGI declaration removed as stale, or null.'),
})

export const salaryRunsUnapprove = defineOperation({
  id: 'salary-runs.unapprove',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Recall the approval of a salary run (approved back to review).',
    description:
      'Moves an approved run back to `review` and clears the approver, the AGI generation stamp, the payment-file tracking and the calculation: what the run reads can have changed while it was approved, so it is calculated again before it can be approved. A generated AGI declaration that never reached Skatteverket is deleted, because its amounts may change; one whose underlag Skatteverket holds, or that the tax was paid from, is kept. Refused once the AGI is being signed, has been filed or was exported as a file (which may have been filed by hand): the period is then changed with a corrected AGI. A paid or booked run is never unapproved: a paid run nothing has booked is first taken back to approved in the app (Ångra betald), a booked one is corrected. Payslips already emailed are not recalled. Idempotent. Dry-runnable: the dry run names the AGI declaration it would delete, whether a payment file was generated and how many payslips were sent.',
    useWhen:
      'An approved run turns out wrong before it was paid and before the AGI was filed, and must be recalculated.',
    doNotUseFor:
      'A paid or booked run (POST /salary-runs/{id}/correct) or a period whose AGI was filed (file a corrected AGI).',
    pitfalls: [
      'Only an `approved` run: anything else returns 400 SALARY_RUN_UNAPPROVE_NOT_APPROVED.',
      'An AGI in pending_signature, exported, submitted or accepted (or agi_submitted_at set) returns 409 SALARY_RUN_UNAPPROVE_AGI_FILED.',
      'A payment file generated for the run may already be with the bank: the API cannot know. Check before recalling, or salaries may be paid on the old amounts.',
      'The run cannot be approved again as it is: revert it to draft (POST /salary-runs/{id}/revert), change what was wrong, calculate it (POST /salary-runs/{id}/calculate) and approve it.',
    ],
    example: {
      response: {
        data: { salary_run_id: RUN_EXAMPLE_ID, status: 'review', deleted_agi_declaration_id: null },
        meta: META,
      },
    },
  },
  input: z.object({ salary_run_id: SALARY_RUN_ID }),
  output: RunUnapproved,
  errorCodes: [
    'SALARY_RUN_NOT_FOUND',
    'SALARY_RUN_UNAPPROVE_NOT_APPROVED',
    'SALARY_RUN_UNAPPROVE_AGI_FILED',
    'SALARY_RUN_STATUS_CHANGED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/salary-runs/:id/unapprove',
    pathParams: { id: 'salary_run_id' },
  },
  mcp: {
    name: 'gnubok_unapprove_salary_run',
    title: 'Unapprove Salary Run',
    description:
      'Stage recalling an approved salary run to review: clears approval, calculation and payment-file tracking and deletes an unfiled AGI draft. Revert to draft and calculate before approving again. Refused once the AGI is filed or the run is paid or booked (use the correction flow).',
    keywords: ['återkalla godkännande', 'lås upp godkänd lönekörning', 'ångra godkännande lön'],
    stage: { pendingType: 'unapprove_salary_run', title: () => stagedTitle('unapprove_salary_run')`Återkalla godkännandet av lönekörningen` },
  },
  run: async (ctx, { salary_run_id }, { dryRun }) => {
    const outcome = await unapproveSalaryRun(ctx, salary_run_id, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      data: {
        salary_run_id,
        status: 'review' as const,
        deleted_agi_declaration_id: outcome.data.deletedAgiDeclarationId,
      },
    }
  },
})

// ---------------------------------------------------------------------------
// Attach open expense claims to a payslip
// ---------------------------------------------------------------------------

const ExpenseClaimLine = z.object({
  salary_line_id: z.string().uuid(),
  expense_claim_id: z.string().uuid(),
  description: z.string(),
  amount: z.number(),
  account_number: z.string().nullable().describe('The claim\'s liability account (e.g. "2820"), as a string.'),
})

const ExpenseClaimsAttached = z.object({
  salary_run_id: z.string().uuid(),
  employee_id: z.string().uuid(),
  claim_count: z.number().int(),
  total_sek: z.number(),
  lines: z.array(ExpenseClaimLine),
  awaiting_attest_count: z
    .number()
    .int()
    .describe('Open claims left off because they wait for their attest (the attest policy attests utlägg); 0 when none.'),
})

export const salaryRunsAttachExpenseClaims = defineOperation({
  id: 'salary-runs.attach-expense-claims',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Repay an employee\'s open expense claims (utlägg) with this salary run.',
    description:
      'Adds one tax-free expense_reimbursement line to the employee\'s payslip on a draft run for every registered expense claim of theirs that is not already on a payslip. The amount and liability account are copied from each claim (the server resolves them; nothing about amounts is sent). The lines raise the net payout only: no tax, no arbetsgivaravgifter, outside the AGI. Booking the run debits the liability account and marks exactly these claims paid. Recalculate the run afterwards. Dry-runnable: the dry run lists the claims that would be added.',
    useWhen:
      'The employee paid a business expense privately, the claim is registered, and it should be repaid with the salary instead of a separate bank transfer.',
    doNotUseFor:
      'Registering the expense claim itself (the expense-claims flow books it), taxable allowances (add a payslip line), or repaying by bank transfer.',
    pitfalls: [
      'Draft runs only: a run past draft returns 400 SALARY_RUN_LINE_NOT_DRAFT (revert it first).',
      'The employee must be on the run: otherwise 404 SALARY_RUN_EMPLOYEE_NOT_FOUND.',
      'No open claims returns 404 SALARY_RUN_NO_OPEN_EXPENSE_CLAIMS; a claim that lands on another payslip concurrently returns 409 EXPENSE_CLAIM_ALREADY_ON_PAYSLIP.',
      'Adds all open claims of the employee at once; remove a line you do not want with DELETE /salary-runs/{id}/lines/{lineId}.',
      'Where the company attests utlägg (Inställningar > Attest), a claim that waits for its attest is left off and counted in awaiting_attest_count; when every open claim waits, 409 SALARY_RUN_EXPENSE_CLAIMS_AWAIT_ATTEST.',
      'An open claim whose own verifikat is reversed returns 404 EXPENSE_PAYOUT_CLAIMS_NOT_FOUND with details.claim_id, and nothing is added: nothing is owed on it, so remove the claim first.',
      'Run POST /salary-runs/{id}/calculate afterwards so the totals include the lines.',
      'The claims keep status registered until the run is booked. Until then GET /expense-claims names this run in their salary_run_id: they are paid with the salary and are no payout to make.',
    ],
    example: {
      response: {
        data: {
          salary_run_id: RUN_EXAMPLE_ID,
          employee_id: 'emp_1…',
          claim_count: 1,
          total_sek: 450,
          lines: [
            {
              salary_line_id: 'line_1…',
              expense_claim_id: 'claim_1…',
              description: 'Utlägg: Tågbiljett (2026-09-03)',
              amount: 450,
              account_number: '2820',
            },
          ],
          awaiting_attest_count: 0,
        },
        meta: META,
      },
    },
  },
  input: z.object({ salary_run_id: SALARY_RUN_ID, employee_id: EMPLOYEE_ID }),
  output: ExpenseClaimsAttached,
  errorCodes: [
    'SALARY_RUN_NOT_FOUND',
    'SALARY_RUN_LINE_NOT_DRAFT',
    'SALARY_RUN_EMPLOYEE_NOT_FOUND',
    'SALARY_RUN_NO_OPEN_EXPENSE_CLAIMS',
    'SALARY_RUN_EXPENSE_CLAIMS_AWAIT_ATTEST',
    'EXPENSE_CLAIM_ALREADY_ON_PAYSLIP',
    'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/salary-runs/:id/employees/:employeeId/expense-claims',
    pathParams: { id: 'salary_run_id', employeeId: 'employee_id' },
  },
  mcp: {
    name: 'gnubok_attach_salary_expense_claims',
    title: 'Attach Expense Claims To Payslip',
    description:
      'Stage putting an employee\'s open registered expense claims (utlägg) on their payslip in a draft salary run as tax-free reimbursement lines; amounts come from the claims. Recalculate the run afterwards.',
    keywords: ['utlägg på lön', 'betala ut utlägg via lön', 'utlägg lönebesked', 'kostnadsersättning utlägg'],
    stage: { pendingType: 'attach_salary_expense_claims', title: () => stagedTitle('attach_salary_expense_claims')`Lägg utlägg på lönebeskedet` },
  },
  run: async (ctx, { salary_run_id, employee_id }, { dryRun }) => {
    const outcome = await attachOpenExpenseClaims(ctx, { salaryRunId: salary_run_id, employeeId: employee_id }, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    const { claim_count, total_sek, lines, awaiting_attest_count } = outcome.data
    return {
      ok: true,
      created: true,
      data: {
        salary_run_id,
        employee_id,
        claim_count,
        total_sek,
        lines: lines.map((line) => ({
          salary_line_id: line.id,
          expense_claim_id: line.source_expense_claim_id as string,
          description: line.description,
          amount: line.amount,
          account_number: line.account_number,
        })),
        awaiting_attest_count,
      },
    }
  },
})
