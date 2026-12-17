import { NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { expenseReporterOfSignedInUser, isUuid } from '@/lib/salary/employment-route'
import { AnswerEmployeeExpenseReportSchema } from '@/lib/api/schemas'
import { answerEmployeeExpenseReport, withdrawEmployeeExpenseReport } from '@/lib/expenses/employee-expense-reports'

const log = createLogger('api/account/employments/expense-reports/report')

type Params = { params: Promise<{ id: string; reportId: string }> }

/**
 * DELETE /api/account/employments/[id]/expense-reports/[reportId]: withdraw
 * an expense report while it waits. The row stays, marked withdrawn, and its
 * receipt leaves the archive when nothing else holds it. Only the person who
 * reported it, through their own live link, reaches it; anything else is a
 * 404.
 */
export async function DELETE(_request: Request, { params }: Params) {
  const { id, reportId } = await params
  const resolved = await expenseReporterOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, employment, userId } = resolved.context
  if (!isUuid(reportId)) return errorResponseFromCode('EMPLOYEE_EXPENSE_REPORT_NOT_FOUND', log)

  const result = await withdrawEmployeeExpenseReport(service, employment, userId, reportId)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: { id: result.data.id, status: 'withdrawn' } }, { headers: PRIVATE_NO_STORE_HEADERS })
}

/**
 * PATCH /api/account/employments/[id]/expense-reports/[reportId]: what the
 * employee adds to a report of theirs that waits, each once: `description`
 * (what the expense was for, when the receipt does not say it) and
 * `stated_amount_sek` (the amount, when the reading got it wrong). Answers
 * the report as it then stands. An answer to what is already said changes
 * nothing; one on a report the employer has begun to decide is refused.
 * Only the person who reported it, through their own live link, reaches it.
 */
export async function PATCH(request: Request, { params }: Params) {
  const { id, reportId } = await params
  const resolved = await expenseReporterOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, employment, userId } = resolved.context
  if (!isUuid(reportId)) return errorResponseFromCode('EMPLOYEE_EXPENSE_REPORT_NOT_FOUND', log)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    // Not JSON at all: answered as a body that does not validate.
    return errorResponseFromCode('VALIDATION_ERROR', log)
  }
  const answer = AnswerEmployeeExpenseReportSchema.safeParse(body)
  if (!answer.success) {
    return errorResponseFromCode('VALIDATION_ERROR', log, {
      details: { fields: answer.error.issues.map((issue) => issue.path.join('.')) },
    })
  }

  const result = await answerEmployeeExpenseReport(service, employment, userId, reportId, answer.data)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: result.data }, { headers: PRIVATE_NO_STORE_HEADERS })
}
