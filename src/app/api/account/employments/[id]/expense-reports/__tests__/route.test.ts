/**
 * The employee's expense doors: GET and POST
 * /api/account/employments/[id]/expense-reports, and DELETE and PATCH
 * .../[reportId].
 * Every call resolves the employment from the signed-in user id first: an id
 * that is another person's (or another company's) answers 404 and reaches
 * nothing; what follows is pinned to the resolved link and the same user.
 * The receipt travels in the request itself, and is read once the request
 * has been answered.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

// What the route leaves to run once it has answered (after): kept, so a test runs it by hand.
const afterMock = vi.hoisted(() => vi.fn())
vi.mock('next/server', async (load) => ({ ...(await load<typeof import('next/server')>()), after: afterMock }))
const readerMock = vi.fn()
vi.mock('../receipt-reading', () => ({
  receiptReaderFor: (...args: unknown[]) => readerMock(...args),
}))
const readingClient = { tag: 'reading-client' }
vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: vi.fn(() => readingClient),
}))

const service = { tag: 'service-client' }
const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: vi.fn(() => service),
}))
const resolveMock = vi.fn()
vi.mock('@/lib/salary/employee-logins', () => ({
  // The doors of an employee alone ask the other one: an expense door that did would turn a member away.
  resolveEmploymentForUser: vi.fn(async () => ({ ok: true, data: null })),
  resolveExpenseReporterForUser: (...args: unknown[]) => resolveMock(...args),
}))
const listMock = vi.fn()
const createMock = vi.fn()
const withdrawMock = vi.fn()
const answerMock = vi.fn()
const receiptRefusalMock = vi.fn()
const readReceiptMock = vi.fn()
vi.mock('@/lib/expenses/employee-expense-reports', () => ({
  readEmployeeExpenseReceipt: (...args: unknown[]) => readReceiptMock(...args),
  listOwnEmployeeExpenseReports: (...args: unknown[]) => listMock(...args),
  createEmployeeExpenseReport: (...args: unknown[]) => createMock(...args),
  withdrawEmployeeExpenseReport: (...args: unknown[]) => withdrawMock(...args),
  answerEmployeeExpenseReport: (...args: unknown[]) => answerMock(...args),
  receiptRefusalCode: (...args: unknown[]) => receiptRefusalMock(...args),
}))
const readUploadedFileMock = vi.fn()
vi.mock('@/lib/core/documents/staged-upload', () => ({
  readUploadedFile: (...args: unknown[]) => readUploadedFileMock(...args),
}))
vi.mock('@/lib/core/documents/document-service', () => ({
  MAX_DOCUMENT_SIZE: 10 * 1024 * 1024,
}))

import { GET, POST } from '../route'
import { DELETE, PATCH } from '../[reportId]/route'

const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const REPORT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const UPLOAD_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const employment = { id: LOGIN_ID, companyId: 'company-1', employeeId: 'emp-1' }
const params = { params: Promise.resolve({ id: LOGIN_ID }) }
const withdrawParams = { params: Promise.resolve({ id: LOGIN_ID, reportId: REPORT_ID }) }
const url = `/api/account/employments/${LOGIN_ID}/expense-reports`

const receipt = () => new File([new Uint8Array([1, 2, 3])], 'kvitto.pdf', { type: 'application/pdf' })

/** The report as the page posts it: a multipart form with the stated facts and the receipt. */
function reportRequest(fields: Record<string, string | File> = {}, omit: string[] = []): Request {
  const form = new FormData()
  const all: Record<string, string | File> = {
    description: 'Tågbiljett',
    file: receipt(),
    ...fields,
  }
  for (const [key, value] of Object.entries(all)) if (!omit.includes(key)) form.append(key, value)
  return new Request(`http://localhost:3000${url}`, { method: 'POST', body: form })
}

/** What the page sends when the employee answers a question about a report, or says the amount. */
function answerRequest(body: unknown): Request {
  return new Request(`http://localhost:3000${url}/${REPORT_ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const unauthorized = {
  user: null,
  supabase: {},
  error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
}

describe('employee expense doors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    readerMock.mockReturnValue(vi.fn())
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase: {} })
    resolveMock.mockResolvedValue({ ok: true, data: employment })
    receiptRefusalMock.mockReturnValue(null)
    readUploadedFileMock.mockImplementation(async (form: FormData) => {
      const file = form.get('file')
      return file instanceof File ? { ok: true, file } : { ok: false, code: 'DOC_UPLOAD_NO_FILE' }
    })
  })

  it('return 401 without a session and resolve nothing', async () => {
    requireAuthMock.mockResolvedValue(unauthorized)
    expect((await GET(createMockRequest(url), params)).status).toBe(401)
    expect((await POST(reportRequest(), params)).status).toBe(401)
    expect((await DELETE(createMockRequest(`${url}/${REPORT_ID}`, { method: 'DELETE' }), withdrawParams)).status).toBe(401)
    expect((await PATCH(answerRequest({ description: 'Kundmöte' }), withdrawParams)).status).toBe(401)
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('answer 404 for an employment of another person, and read, store or write nothing', async () => {
    resolveMock.mockResolvedValue({ ok: true, data: null })
    const listed = await parseJsonResponse<{ error: { code: string } }>(await GET(createMockRequest(url), params))
    expect(listed.status).toBe(404)
    expect(listed.body.error.code).toBe('EMPLOYMENT_NOT_FOUND')
    expect((await POST(reportRequest(), params)).status).toBe(404)
    expect((await DELETE(createMockRequest(`${url}/${REPORT_ID}`, { method: 'DELETE' }), withdrawParams)).status).toBe(404)
    expect((await PATCH(answerRequest({ description: 'Kundmöte' }), withdrawParams)).status).toBe(404)
    expect(answerMock).not.toHaveBeenCalled()
    expect(resolveMock).toHaveBeenCalledWith(service, 'user-1', LOGIN_ID)
    expect(listMock).not.toHaveBeenCalled()
    expect(createMock).not.toHaveBeenCalled()
    expect(readUploadedFileMock).not.toHaveBeenCalled()
    expect(withdrawMock).not.toHaveBeenCalled()
  })

  it('answer 404 for an id that is not an id at all', async () => {
    const response = await GET(createMockRequest('/api/account/employments/x/expense-reports'), {
      params: Promise.resolve({ id: 'x' }),
    })
    expect(response.status).toBe(404)
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('list what the person reported, pinned to the resolved link and their user id', async () => {
    listMock.mockResolvedValue({ ok: true, data: [{ id: REPORT_ID }] })
    const response = await GET(createMockRequest(url), params)
    const { status, body } = await parseJsonResponse<{ data: unknown[] }>(response)
    expect(status).toBe(200)
    expect(body.data).toHaveLength(1)
    expect(listMock).toHaveBeenCalledWith(service, employment, 'user-1')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  describe('POST: report an expense', () => {
    it('returns 400 for a report that says what it was for in more than 300 characters', async () => {
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await POST(reportRequest({ description: 'x'.repeat(301) }), params),
      )
      expect(status).toBe(400)
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(readUploadedFileMock).not.toHaveBeenCalled()
      expect(createMock).not.toHaveBeenCalled()
    })

    it('takes the receipt alone: what it was for is not asked for here, and an empty field is no field', async () => {
      for (const alone of [reportRequest({}, ['description']), reportRequest({ description: '   ' })]) {
        createMock.mockResolvedValueOnce({ ok: true, toRead: false, data: { id: REPORT_ID } })
        expect((await POST(alone, params)).status).toBe(201)
        const [, , , input] = createMock.mock.calls.at(-1) as [unknown, unknown, unknown, { description?: string }]
        expect(input.description).toBeUndefined()
      }
    })

    it('returns 400 for a body that is no form at all', async () => {
      const response = await POST(createMockRequest(url, { method: 'POST', body: { amount: 1 } }), params)
      expect(response.status).toBe(400)
      expect(createMock).not.toHaveBeenCalled()
    })

    it('returns 400 without a receipt', async () => {
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await POST(reportRequest({}, ['file']), params),
      )
      expect(status).toBe(400)
      expect(body.error.code).toBe('DOC_UPLOAD_NO_FILE')
      expect(createMock).not.toHaveBeenCalled()
    })

    it('refuses a file that is no receipt, and one over the limit with its size and the limit, before reading its bytes', async () => {
      receiptRefusalMock.mockReturnValueOnce('DOC_UPLOAD_UNSUPPORTED_TYPE')
      const unsupported = await parseJsonResponse<{ error: { code: string } }>(await POST(reportRequest(), params))
      expect(unsupported.status).toBe(400)
      expect(unsupported.body.error.code).toBe('DOC_UPLOAD_UNSUPPORTED_TYPE')

      receiptRefusalMock.mockReturnValueOnce('DOC_UPLOAD_TOO_LARGE')
      const tooLarge = await parseJsonResponse<{ error: { code: string; message: string } }>(
        await POST(reportRequest(), params),
      )
      expect(tooLarge.status).toBe(400)
      expect(tooLarge.body.error.message).toMatch(/gränsen är 10,0 MB/)
      expect(receiptRefusalMock).toHaveBeenLastCalledWith({ name: 'kvitto.pdf', type: 'application/pdf', size: 3 })
      expect(createMock).not.toHaveBeenCalled()
    })

    it('takes a receipt with neither a type nor an extension as what its content shows', async () => {
      createMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'pending' } })
      const scan = new File(['%PDF-1.4 kvitto'], 'Kvitto nr. 12', { type: '' })
      expect((await POST(reportRequest({ file: scan }), params)).status).toBe(201)
      expect(receiptRefusalMock).toHaveBeenLastCalledWith({ name: 'Kvitto nr. 12', type: 'application/pdf', size: scan.size })
      const [, , , input] = createMock.mock.calls.at(-1) as [unknown, unknown, unknown, { receipt: { type: string } }]
      expect(input.receipt.type).toBe('application/pdf')
    })

    it('reads the receipt for the resolved company and the signed-in person, and reports the expense as pending', async () => {
      createMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'pending' } })
      const response = await POST(reportRequest(), params)
      const { status, body } = await parseJsonResponse<{ data: { status: string } }>(response)
      expect(status).toBe(201)
      expect(body.data.status).toBe('pending')
      // The file is read for this company and this user only.
      expect(readUploadedFileMock).toHaveBeenCalledWith(expect.any(FormData), 'company-1', 'user-1')
      expect(createMock).toHaveBeenCalledTimes(1)
      const [client, resolved, userId, input] = createMock.mock.calls[0] as [unknown, unknown, string, Record<string, unknown>]
      expect(client).toBe(service)
      expect(resolved).toEqual(employment)
      expect(userId).toBe('user-1')
      // What it was for and the receipt: no date and no amount are sent or asked for.
      expect(Object.keys(input).sort()).toEqual(['description', 'receipt'])
      expect(input.description).toBe('Tågbiljett')
      const sent = input.receipt as { name: string; type: string; buffer: ArrayBuffer }
      expect(sent.name).toBe('kvitto.pdf')
      expect(sent.type).toBe('application/pdf')
      expect(new Uint8Array(sent.buffer)).toEqual(new Uint8Array([1, 2, 3]))
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    })

    it('takes no receipt named by an upload id: an employee is handed no upload link, so none is read back', async () => {
      const request = reportRequest({ upload_id: UPLOAD_ID, file_name: 'kvitto.jpg', mime_type: 'image/jpeg' }, ['file'])
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await POST(request, params))
      expect(status).toBe(400)
      expect(body.error.code).toBe('VALIDATION_ERROR')
      // Also with a file beside it: the staged object is never looked for.
      expect((await POST(reportRequest({ upload_id: UPLOAD_ID }), params)).status).toBe(400)
      expect(readUploadedFileMock).not.toHaveBeenCalled()
      expect(createMock).not.toHaveBeenCalled()
    })

    it('answers 409 while the company has Utlägg switched off', async () => {
      createMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_EXPENSES_CLOSED' })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await POST(reportRequest(), params))
      expect(status).toBe(409)
      expect(body.error.code).toBe('EMPLOYEE_EXPENSES_CLOSED')
    })

    it('answers 200 with the report that is already there when the same receipt is sent again, not 201', async () => {
      createMock.mockResolvedValue({ ok: true, existing: true, data: { id: REPORT_ID, status: 'pending' } })
      const { status, body } = await parseJsonResponse<{ data: { id: string } }>(await POST(reportRequest(), params))
      expect(status).toBe(200)
      expect(body.data.id).toBe(REPORT_ID)
    })

    it('answers 409 for another expense on a receipt that is with the employer already', async () => {
      createMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT' })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await POST(reportRequest(), params))
      expect(status).toBe(409)
      expect(body.error.code).toBe('EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT')
    })

    it('answers 409 for a login with its share of reports open already', async () => {
      createMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_OPEN', details: { max_open: 20 } })
      const { status, body } = await parseJsonResponse<{ error: { code: string; details?: { max_open?: number } } }>(
        await POST(reportRequest(), params),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_OPEN')
      expect(body.error.details?.max_open).toBe(20)
    })

    it("answers 429 past the login's own upload limit, with when to come back", async () => {
      createMock.mockResolvedValue({ ok: false, code: 'RATE_LIMITED', details: { scope: 'day', retry_after_sec: 3600 } })
      const response = await POST(reportRequest(), params)
      const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details?: { retry_after?: number } } }>(response)
      expect(status).toBe(429)
      expect(body.error.code).toBe('RATE_LIMITED')
      expect(body.error.message).toBe('Dagsgränsen för uppladdningar är nådd. Försök igen imorgon.')
      expect(body.error.details?.retry_after).toBe(3600)
      expect(response.headers.get('Retry-After')).toBe('3600')
    })

    it('reads the receipt once it has answered, for the report it made, on a client of its own', async () => {
      createMock.mockResolvedValue({ ok: true, toRead: true, data: { id: REPORT_ID, status: 'pending', reading_pending: true } })
      const response = await POST(reportRequest(), params)
      expect(response.status).toBe(201)
      // Nothing is read before the answer.
      expect(readReceiptMock).not.toHaveBeenCalled()
      expect(afterMock).toHaveBeenCalledTimes(1)
      await (afterMock.mock.calls[0][0] as () => Promise<void>)()
      expect(readReceiptMock).toHaveBeenCalledTimes(1)
      const [client, reading, reader] = readReceiptMock.mock.calls[0] as [
        unknown,
        { companyId: string; reportId: string; receipt: { name: string } },
        unknown,
      ]
      expect(client).toBe(readingClient)
      expect(reading).toMatchObject({ companyId: 'company-1', reportId: REPORT_ID, receipt: { name: 'kvitto.pdf' } })
      // The company's own document reading, on the same client.
      expect(readerMock).toHaveBeenCalledWith(readingClient, 'company-1')
      expect(reader).toBe(readerMock.mock.results[0].value)
    })

    it('reads nothing for a report whose receipt is not to be read, nor for one that was there already or was refused', async () => {
      createMock.mockResolvedValueOnce({ ok: true, toRead: false, data: { id: REPORT_ID, status: 'pending' } })
      await POST(reportRequest(), params)
      createMock.mockResolvedValueOnce({ ok: true, existing: true, data: { id: REPORT_ID, status: 'pending' } })
      await POST(reportRequest(), params)
      createMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSES_CLOSED' })
      await POST(reportRequest(), params)
      expect(afterMock).not.toHaveBeenCalled()
    })
  })

  describe('DELETE: withdraw', () => {
    const withdraw = () => DELETE(createMockRequest(`${url}/${REPORT_ID}`, { method: 'DELETE' }), withdrawParams)

    it('withdraws a waiting report of the same person', async () => {
      withdrawMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID } })
      const { status, body } = await parseJsonResponse<{ data: { id: string; status: string } }>(await withdraw())
      expect(status).toBe(200)
      expect(body.data).toEqual({ id: REPORT_ID, status: 'withdrawn' })
      expect(withdrawMock).toHaveBeenCalledWith(service, employment, 'user-1', REPORT_ID)
    })

    it('answers 404 for a report id that is not an id, without asking', async () => {
      const response = await DELETE(createMockRequest(`${url}/nope`, { method: 'DELETE' }), {
        params: Promise.resolve({ id: LOGIN_ID, reportId: 'nope' }),
      })
      expect(response.status).toBe(404)
      expect(withdrawMock).not.toHaveBeenCalled()
    })

    it('answers 404 for a report that is not theirs and 409 for one already handled', async () => {
      withdrawMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' })
      expect((await withdraw()).status).toBe(404)
      withdrawMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await withdraw())
      expect(status).toBe(409)
      expect(body.error.code).toBe('EMPLOYEE_EXPENSE_REPORT_DECIDED')
    })

    it('answers 409 with its own sentence for a report that is being approved', async () => {
      withdrawMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_WITHDRAW_WHILE_APPROVING' })
      const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(await withdraw())
      expect(status).toBe(409)
      expect(body.error.message).toBe('Utlägget håller på att godkännas och kan inte återkallas just nu.')
    })
  })

  describe('PATCH: what the employee adds to a waiting report', () => {
    const answer = (body: unknown) => PATCH(answerRequest(body), withdrawParams)

    it('says what the expense was for, pinned to the resolved link and the same person', async () => {
      answerMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, description: 'Kundmöte', question: null } })
      const response = await answer({ description: ' Kundmöte ' })
      const { status, body } = await parseJsonResponse<{ data: { description: string } }>(response)
      expect(status).toBe(200)
      expect(body.data.description).toBe('Kundmöte')
      expect(answerMock).toHaveBeenCalledWith(service, employment, 'user-1', REPORT_ID, { description: 'Kundmöte' })
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    })

    it('says the amount when the reading got it wrong', async () => {
      answerMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, stated_amount_sek: 495 } })
      expect((await answer({ stated_amount_sek: 495 })).status).toBe(200)
      expect(answerMock).toHaveBeenCalledWith(service, employment, 'user-1', REPORT_ID, { stated_amount_sek: 495 })
    })

    it('returns 400 for an answer that says nothing, an amount that is none, and a body that is no JSON', async () => {
      // 0.004 kr is no amount: in whole öre it is nothing.
      for (const bad of [{}, { description: '   ' }, { stated_amount_sek: 0 }, { stated_amount_sek: 0.004 }, { stated_amount_sek: -5 }, { stated_amount_sek: '495' }, 'not json']) {
        const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await answer(bad))
        expect(status).toBe(400)
        expect(body.error.code).toBe('VALIDATION_ERROR')
      }
      expect(answerMock).not.toHaveBeenCalled()
    })

    it('answers 404 for a report id that is not an id, without asking', async () => {
      const response = await PATCH(answerRequest({ description: 'Kundmöte' }), {
        params: Promise.resolve({ id: LOGIN_ID, reportId: 'nope' }),
      })
      expect(response.status).toBe(404)
      expect(answerMock).not.toHaveBeenCalled()
    })

    it('answers 404 for a report that is not theirs and 409 for one the employer has begun to decide', async () => {
      answerMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' })
      expect((await answer({ description: 'Kundmöte' })).status).toBe(404)
      answerMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
      expect((await answer({ description: 'Kundmöte' })).status).toBe(409)
    })
  })
})
