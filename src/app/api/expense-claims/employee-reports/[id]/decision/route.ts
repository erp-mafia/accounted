import { after, NextResponse } from 'next/server'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { withRouteContext } from '@/lib/api/with-route-context'
import { createServiceClient } from '@/lib/supabase/server'
import { validateBody } from '@/lib/api/validate'
import { DecideEmployeeExpenseReportSchema } from '@/lib/api/schemas'
import { decideEmployeeExpenseReport, employeeExpenseDecisionNotice } from '@/lib/expenses/employee-expense-reports'
import { sendEmployeeExpenseDecisionMail } from '@/lib/email/send-employee-expense-decision'
import { fileCompanyCardReceipt } from '@/lib/operations/company-card-receipt'
import { proposeBankMatchForInboxItem } from '@/lib/operations/inbox-bank-match'
import { sessionFailureResponse } from '@/lib/operations/session'

type Params = { params: Promise<{ id: string }> }

/**
 * POST /api/expense-claims/employee-reports/[id]/decision: approve or reject
 * an expense an employee reported, after withRouteContext's write gate
 * (owner, admin or member).
 *
 *   { decision: 'reject', note? }
 *   { decision: 'company_card', note? }: the company's own card paid, so
 *     nobody is owed. Nothing is booked; the receipt is filed in Underlag
 *     (lib/operations/company-card-receipt.ts), and the answer's `underlag`
 *     says whether it was: filed, already_there or not_filed. Said again of
 *     a report decided so already, it files the receipt if it was not
 *   { decision: 'approve', note?, description, expense_date, amount,
 *     vat_amount, expense_account, dimensions?, reverse_charge?, lines? }
 *
 * Approving registers an expense claim with those fields, as
 * POST /api/expense-claims does (the period lock, the underlag check, the
 * booking review and the verifikat are that route's), for the report's
 * employee and with the report's receipt: neither is read from the request.
 * A refusal of the registration is answered as it is and leaves the report
 * waiting. The decision runs through decide_employee_expense_report on the
 * service client (server only; it locks the report and checks the person
 * again). One report becomes at most one claim, also when this is called
 * twice or an earlier call lost its answer. See
 * lib/expenses/employee-expense-reports.ts.
 *
 * The employee is told by mail, once, by the call that made the decision,
 * after it has answered: the mail never delays or fails a decision.
 */
// The approval claim lapses after 2 minutes, after which a colleague may take
// it over or reject the report; the database refuses a claim registered for
// a report whose approval is no longer held. Vercel ends a request at
// maxDuration; a self-hosted `node server.js` enforces no deadline, so the
// approval also stops on its own once 60 s have passed since it asked for the
// claim (APPROVAL_WRITE_WINDOW_MS).
export const maxDuration = 60

export const POST = withRouteContext<Params>(
  'expense_claims.employee_reports.decide',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, DecideEmployeeExpenseReportSchema, {
      log,
      operation: 'expense_claims.employee_reports.decide',
    })
    if (!validation.success) return validation.response

    const result = await decideEmployeeExpenseReport(
      { supabase, companyId, userId: user.id, log },
      createServiceClient(),
      { reportId: id, decision: validation.data },
    )
    if (!result.ok) return sessionFailureResponse(result, log, requestId)
    if (result.data.decided_now) {
      // On a client of its own: the request's is gone by then.
      after(async () => {
        const notice = await employeeExpenseDecisionNotice(createServiceClientNoCookies(), companyId, id)
        if (notice) await sendEmployeeExpenseDecisionMail({ companyId, ...notice, log })
      })
    }
    if (result.data.decision_reason !== 'company_card') {
      // The utlägg is booked all the same: what the approver should know about it.
      const warnings = (result.warnings ?? []).map((w) => ({ code: w.code, message: w.message_sv, message_en: w.message_en }))
      return NextResponse.json({ data: result.data, ...(warnings.length > 0 ? { warnings } : {}) })
    }

    const filing = await fileCompanyCardReceipt(supabase, createServiceClientNoCookies(), { companyId, userId: user.id, reportId: id }, log)
    if (filing.outcome === 'filed') {
      // The card purchase is looked for once this has answered: a proposal is a hint.
      after(() => proposeBankMatchForInboxItem(createServiceClientNoCookies(), companyId, filing.itemId))
    }
    return NextResponse.json({ data: { ...result.data, underlag: filing.outcome } })
  },
  { requireWrite: true, uuidParams: { id: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' } },
)
