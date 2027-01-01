import { after, NextResponse } from 'next/server'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createLogger } from '@/lib/logger'
import { CreateEmployeeExpenseReportSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { PRIVATE_NO_STORE_HEADERS } from '@/lib/api/private-no-store'
import { readUploadedFile } from '@/lib/core/documents/staged-upload'
import { uploadedFileType } from '@/lib/documents/uploaded-file-type'
import { expenseReporterOfSignedInUser } from '@/lib/salary/employment-route'
import { employeeExpenseRefusalResponse, receiptRefusalResponse } from '@/lib/expenses/employee-expense-door-response'
import {
  createEmployeeExpenseReport,
  listOwnEmployeeExpenseReports,
  readEmployeeExpenseReceipt,
  receiptRefusalCode,
} from '@/lib/expenses/employee-expense-reports'

import { receiptReaderFor } from './receipt-reading'

const log = createLogger('api/account/employments/expense-reports')

// The receipt is read after the answer (after): the reading's own time limit, with room.
export const maxDuration = 300

type Params = { params: Promise<{ id: string }> }

/**
 * The signed-in person's expense reports (utlägg) to one employer.
 *
 * GET: what they reported, with the employer's decision and, for an approved
 * one, what was registered and whether it has been paid out. POST: report an
 * expense with its receipt; it waits for the employer's approval and nothing
 * is booked before that.
 *
 * The employee sends the receipt and nothing else. Where the company has the
 * document reading, the receipt's seller, date and amount are read off it
 * once the request has been answered, and show on the report when the
 * reading is done (reading_pending until then); otherwise the approver
 * states them. What the expense was for is asked afterwards, only when the
 * receipt does not say it (`question` on the report), and answered on the
 * report itself (PATCH on its own path).
 *
 * POST is a multipart form: the receipt as `file`, and optionally
 * `description` (what the expense was for, said at once). Only as
 * a file in the request: an employee is handed no upload link of their own,
 * so nothing is stored for a person before the bounds below have been asked
 * (a photo too large for a request is made smaller in the browser first).
 *
 * What a login can make the company store is bounded in the library: a
 * number of open reports at a time, and the login's own upload limit, which
 * is never the company's. The same expense sent again while its report is
 * open answers that report (200, not 201) and stores nothing; another
 * expense on the same receipt is refused (409).
 *
 * The employment id in the path is checked against the signed-in user id
 * before anything else (expenseReporterOfSignedInUser): another person's id, a
 * revoked login or an archived company is a 404. Everything after runs on
 * the service client pinned to that link.
 */
export async function GET(_request: Request, { params }: Params) {
  const { id } = await params
  const resolved = await expenseReporterOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, employment, userId } = resolved.context

  const result = await listOwnEmployeeExpenseReports(service, employment, userId)
  if (!result.ok) return errorResponseFromCode(result.code, log)
  return NextResponse.json({ data: result.data }, { headers: PRIVATE_NO_STORE_HEADERS })
}

export async function POST(request: Request, { params }: Params) {
  const { id } = await params
  const resolved = await expenseReporterOfSignedInUser(id, log)
  if (resolved.response) return resolved.response
  const { service, employment, userId } = resolved.context

  let formData: FormData
  try {
    formData = await request.formData()
  } catch (err) {
    // Not a form at all: answered as a body that does not validate.
    log.warn('expense report body could not be read as a form', { reason: err instanceof Error ? err.message : String(err) })
    return errorResponseFromCode('VALIDATION_ERROR', log)
  }
  // What the expense was for is seldom sent with the receipt: an empty field is no field.
  const stated = formData.get('description')
  const fields = CreateEmployeeExpenseReportSchema.safeParse({
    description: typeof stated === 'string' && stated.trim() !== '' ? stated : undefined,
  })
  if (!fields.success) {
    return errorResponseFromCode('VALIDATION_ERROR', log, {
      details: { fields: fields.error.issues.map((issue) => issue.path.join('.')) },
    })
  }

  // A receipt named by an upload id is a staged upload, which this door hands out none of.
  if (formData.has('upload_id')) return errorResponseFromCode('VALIDATION_ERROR', log, { details: { fields: ['file'] } })
  const uploaded = await readUploadedFile(formData, employment.companyId, userId)
  if (!uploaded.ok) return errorResponseFromCode(uploaded.code, log)
  const { file } = uploaded
  // Before the whole file is read into memory: its size, and the type its first bytes show.
  const type = await uploadedFileType(file)
  const refused = receiptRefusalCode({ name: file.name, type, size: file.size })
  if (refused) return receiptRefusalResponse(refused, file.size, log)

  const receipt = { name: file.name, type, buffer: await file.arrayBuffer() }
  const result = await createEmployeeExpenseReport(service, employment, userId, { ...fields.data, receipt })
  if (!result.ok) return employeeExpenseRefusalResponse(result, log)
  if (result.toRead) {
    // The receipt is read once the employee has their answer: sending never
    // waits for the reading, and the date and amount show in the list when it
    // is done. On a client of its own: the request's is gone by then.
    const reading = { companyId: employment.companyId, reportId: result.data.id, receipt }
    after(() => {
      const client = createServiceClientNoCookies()
      return readEmployeeExpenseReceipt(client, reading, receiptReaderFor(client, reading.companyId))
    })
  }
  return NextResponse.json({ data: result.data }, { status: result.existing ? 200 : 201, headers: PRIVATE_NO_STORE_HEADERS })
}
