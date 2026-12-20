import { createLogger } from '@/lib/logger'
import { fileResponse } from '@/lib/api/file-response'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { createTokenRateLimiter } from '@/lib/api/token-rate-limit'
import { dbError } from '@/lib/errors/db-error'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { employmentOfSignedInUser } from '@/lib/salary/employment-route'
import { loadPayslip, preparePayslip, renderPayslipPdf } from '@/lib/salary/payslips/load-payslip'
import { listOwnPayslips } from '@/lib/salary/payslips/own-payslips'

const log = createLogger('api/account/employments/payslips/pdf')

// As many a minute as the mailed link to the same PDF (/api/payslip/[token]/pdf), counted per person.
const rateLimiter = createTokenRateLimiter({ max: 20, windowMs: 60_000 })

/**
 * One of the signed-in person's own payslips as a PDF: the employee copy the
 * mailed link gives, through the same render path (load-payslip).
 *
 * The run id in the path opens nothing by itself: it has to be one of the
 * payslips this employer has sent this employee (listOwnPayslips), so an
 * unsent run, a replaced one and a colleague's are all the same 404.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string; runId: string }> }) {
  const { id, runId } = await params
  const resolved = await employmentOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, userId, employment } = resolved.context
  if (!rateLimiter.allow(userId)) return errorResponseFromCode('RATE_LIMITED', log)

  const own = await listOwnPayslips(service, employment)
  if (!own.ok) return errorResponseFromCode(own.code, log)
  if (!own.data.some((payslip) => payslip.salary_run_id === runId)) {
    return errorResponseFromCode('EMPLOYEE_PAYSLIP_NOT_FOUND', log)
  }

  const loaded = await loadPayslip(service, {
    companyId: employment.companyId,
    salaryRunId: runId,
    employeeId: employment.employeeId,
  })
  if (!loaded.ok) {
    return loaded.reason === 'db_error'
      ? errorResponseFromCode('INTERNAL_ERROR', log, { reason: dbError(loaded.error, 'payslip load failed').message })
      : errorResponseFromCode('EMPLOYEE_PAYSLIP_NOT_FOUND', log)
  }
  // The employer has sent this payslip, so reading it here hands the copy out
  // as the mailed link does: a run sent before sections were fixed gets them now.
  const prepared = await preparePayslip(service, loaded.payslip, {
    companyId: employment.companyId,
    audience: 'employee',
    mayIssue: true,
  })
  // Fail closed: the defaults could print sections the employer hides.
  if (!prepared.ok) {
    return errorResponseFromCode('INTERNAL_ERROR', log, {
      reason: dbError(prepared.error, 'payslip sections unavailable').message,
    })
  }
  const pdf = await renderPayslipPdf(prepared.data)
  return fileResponse(new Uint8Array(pdf), {
    filename: prepared.fileName,
    contentType: 'application/pdf',
    headers: PRIVATE_NO_STORE_HEADERS,
  })
}
