/**
 * Unit tests for lib/expenses/employee-expense-reports.ts: an expense an
 * employee reports is only a request, pinned to the link resolved from their
 * session, with its receipt archived and filed nowhere else, and what a login
 * can make the company store is bounded; approving registers one expense
 * claim through createExpenseClaim for the report's employee and receipt,
 * bound to the approval's own claim, a refusal there leaves the report
 * waiting, and a repeated or lost approval registers nothing twice;
 * rejecting and withdrawing register nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { receiptImage } from '@/tests/fixtures/receipt-images'
import {
  createEmployeeExpenseReport,
  decideEmployeeExpenseReport,
  employeeExpenseDecisionRefusalCode,
  employeeExpensesOffered,
  listOwnEmployeeExpenseReports,
  listPendingEmployeeExpenseReports,
  answerEmployeeExpenseReport,
  employeeExpenseDecisionNotice,
  employeeExpenseQuestion,
  employeeReceiptKind,
  MAX_OPEN_EMPLOYEE_EXPENSE_REPORTS,
  readEmployeeExpenseReceipt,
  receiptFigures,
  RECEIPT_READING_MAX_BYTES,
  RECEIPT_READING_MAX_PAGES,
  receiptReadingToKeep,
  receiptRefusalCode,
  withdrawEmployeeExpenseReport,
  type EmployeeExpenseDecision,
} from '@/lib/expenses/employee-expense-reports'
import { createExpenseClaim } from '@/lib/expenses/expense-claim-actions'
import { computeSHA256, deleteDocument, MAX_DOCUMENT_SIZE, uploadDocument } from '@/lib/core/documents/document-service'
import { APPROVAL_WRITE_WINDOW_MS } from '@/lib/salary/report-claim'
import { packageStartRefusal } from '@/lib/modules/package-gate'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { PDFDocument } from 'pdf-lib'
import { checkEmployeeReceiptRateLimit } from '@/lib/expenses/employee-receipt-rate-limit'

vi.mock('@/lib/modules/package-gate', () => ({
  packageStartRefusal: vi.fn(async () => null),
}))
vi.mock('@/lib/core/documents/document-service', () => ({
  MAX_DOCUMENT_SIZE: 10 * 1024 * 1024,
  computeSHA256: vi.fn(async () => 'sha-of-this-receipt'),
  uploadDocument: vi.fn(),
  deleteDocument: vi.fn(),
}))
vi.mock('@/lib/expenses/employee-receipt-rate-limit', () => ({
  checkEmployeeReceiptRateLimit: vi.fn(async () => ({ ok: true })),
}))
// Who is booking, and the mark a one press books under (withoutReview).
const actorMock = vi.hoisted(() => ({ getActor: vi.fn(), runWithActor: vi.fn() }))
vi.mock('@/lib/bookkeeping/actor-context', async (load) => ({
  ...(await load<typeof import('@/lib/bookkeeping/actor-context')>()),
  getActor: () => actorMock.getActor(),
}))
vi.mock('@/lib/bookkeeping/actor-context-node', () => ({
  runWithActor: (actor: unknown, fn: () => Promise<unknown>) => actorMock.runWithActor(actor, fn),
}))
// How each claim is being paid (lib/salary/expense-claim-payout-state.ts has its own tests).
const payoutStateMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/salary/expense-claim-payout-state', () => ({
  withExpenseClaimPayoutState: (...args: unknown[]) => payoutStateMock(...args),
}))
vi.mock('@/lib/expenses/expense-claim-actions', () => ({
  createExpenseClaim: vi.fn(),
}))
// The company has no document reading unless a test says so.
vi.mock('@/lib/entitlements/has-capability', () => ({
  hasCapability: vi.fn(async () => false),
}))


const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const DOCUMENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const CLAIM_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const REPORT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const EMPLOYER_ID = '22222222-2222-4222-8222-222222222222'

const SUBMITTER_ID = '99999999-9999-4999-8999-999999999999'

const employment = { id: LOGIN_ID, companyId: COMPANY_ID, employeeId: EMPLOYEE_ID }
/** The link of an association's member who is not employed there. */
const membership = { id: LOGIN_ID, companyId: COMPANY_ID, submitterId: SUBMITTER_ID }

/** As PostgREST answers it: numeric as a string. */
const storedRow = {
  id: REPORT_ID,
  expense_date: '2026-12-07',
  amount_sek: '349.50',
  description: 'Tågbiljett',
  status: 'pending',
  decided_at: null,
  decision_note: null,
  created_at: '2026-12-07T17:00:00Z',
  read_at: '2026-12-07T17:00:04Z',
}
/** As the module answers it: the receipt has been read, so nothing more is on its way. */
const { read_at: _readAt, ...readRow } = storedRow
const row = { ...readRow, decision_reason: null, amount_sek: 349.5, stated_amount_sek: null, merchant: null, receipt_kind: null, reading_pending: false, question: null, claim: null }

const pdf = (bytes = 1024) => ({ name: 'kvitto.pdf', type: 'application/pdf', buffer: new ArrayBuffer(bytes) })
const photo = (bytes = 1024) => ({ name: 'IMG_0001.jpg', type: 'image/jpeg', buffer: new ArrayBuffer(bytes) })
/** A real PDF of so many empty pages. */
async function pdfOfPages(pages: number) {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i++) doc.addPage()
  const bytes = await doc.save()
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return { name: 'kvitto.pdf', type: 'application/pdf', buffer }
}

/** An open report of this login, as the read before an upload finds it. */
const openReport = (n: number) => ({ ...storedRow, id: `open-${n}`, document_id: `doc-${n}` })

let mock: ReturnType<typeof createQueuedMockSupabase>
let client: SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  client = mock.supabase as unknown as SupabaseClient
})

describe('receiptRefusalCode', () => {
  it('takes a PDF or a photo of at most the archive limit', () => {
    expect(receiptRefusalCode({ name: 'kvitto.pdf', type: 'application/pdf', size: 1 })).toBeNull()
    expect(receiptRefusalCode({ name: 'kvitto.jpg', type: 'image/jpeg', size: MAX_DOCUMENT_SIZE })).toBeNull()
    // A phone photo the browser gave no type: read from its name.
    expect(receiptRefusalCode({ name: 'IMG_0001.HEIC', type: '', size: 5_000_000 })).toBeNull()
  })

  it('refuses an empty file, one over the limit and a type that is no receipt', () => {
    expect(receiptRefusalCode({ name: 'kvitto.pdf', type: 'application/pdf', size: 0 })).toBe('DOC_UPLOAD_EMPTY')
    expect(receiptRefusalCode({ name: 'kvitto.pdf', type: 'application/pdf', size: MAX_DOCUMENT_SIZE + 1 })).toBe(
      'DOC_UPLOAD_TOO_LARGE',
    )
    expect(
      receiptRefusalCode({
        name: 'kvitto.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: 1024,
      }),
    ).toBe('DOC_UPLOAD_UNSUPPORTED_TYPE')
  })
})

describe('employeeExpensesOffered', () => {
  const who = { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID }

  it('offers expenses where the employer takes them, without reading anything more', async () => {
    expect(await employeeExpensesOffered(client, who, USER_ID)).toBe(true)
    expect(packageStartRefusal).toHaveBeenCalledWith(client, COMPANY_ID, 'expenses')
    expect(mock.findCalls('employee_expense_reports', 'select')).toEqual([])
  })

  it('still offers them where the employer has stopped taking expenses but the person has sent some in', async () => {
    vi.mocked(packageStartRefusal).mockResolvedValueOnce({ code: 'PACKAGE_OFF' } as never)
    mock.enqueue({ data: [{ id: REPORT_ID }] })
    expect(await employeeExpensesOffered(client, who, USER_ID)).toBe(true)
    expect(mock.findCalls('employee_expense_reports', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['employee_id', EMPLOYEE_ID],
      ['requested_by', USER_ID],
    ])
  })

  it('offers nothing where the employer takes none and the person has none, or when that cannot be read', async () => {
    vi.mocked(packageStartRefusal).mockResolvedValueOnce({ code: 'PACKAGE_OFF' } as never)
    mock.enqueue({ data: [] })
    expect(await employeeExpensesOffered(client, who, USER_ID)).toBe(false)
    vi.mocked(packageStartRefusal).mockResolvedValueOnce({ code: 'PACKAGE_OFF' } as never)
    mock.enqueue({ data: null, error: { code: 'PGRST205', message: 'not in the schema cache' } })
    expect(await employeeExpensesOffered(client, who, USER_ID)).toBe(false)
  })
})

describe('createEmployeeExpenseReport', () => {
  const input = () => ({ description: '  Tågbiljett  ', receipt: pdf() })
  /** The reads and writes of a report that goes through: no open report, then the stamp and the insert. */
  const goesThrough = (stored: unknown = storedRow, settings?: { data: unknown; error?: unknown }) => {
    mock.enqueue({ data: [] }) // the login's open reports
    mock.enqueue({ data: null }) // the archive-only stamp
    // Asked only where the company has the document reading: is it a demo company?
    if (settings) mock.enqueue(settings)
    mock.enqueue({ data: stored }) // the report
  }
  const NO_DEMO = { data: { is_sandbox: false } }

  it('refuses while Utlägg is switched off for the company, and stores no file', async () => {
    vi.mocked(packageStartRefusal).mockResolvedValueOnce({ code: 'PACKAGE_OFF' } as never)
    const result = await createEmployeeExpenseReport(client, employment, USER_ID, input())
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSES_CLOSED' })
    expect(packageStartRefusal).toHaveBeenCalledWith(client, COMPANY_ID, 'expenses')
    expect(uploadDocument).not.toHaveBeenCalled()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('archives the receipt as an archive-only receipt of the employee, then makes the report with it', async () => {
    vi.mocked(uploadDocument).mockResolvedValueOnce({ id: DOCUMENT_ID } as never)
    goesThrough()
    const receipt = pdf()
    const result = await createEmployeeExpenseReport(client, employment, USER_ID, { ...input(), receipt })
    expect(result).toEqual({ ok: true, toRead: false, data: row })
    // The archive makes no reading of its own, and it is typed as the receipt it is: the
    // verifikat an approval posts takes the series a receipt's verifikat takes.
    expect(uploadDocument).toHaveBeenCalledWith(
      client,
      USER_ID,
      COMPANY_ID,
      { name: 'kvitto.pdf', buffer: receipt.buffer, type: 'application/pdf' },
      { upload_source: 'file_upload', extractionOwner: 'none', doc_type: 'receipt' },
    )
    // Nothing is filed in Underlag for it.
    const [stamp] = mock.findCall('document_attachments', 'update') as [Record<string, unknown>]
    expect(stamp).toEqual({ extracted_at: expect.any(String), extraction_model: 'skipped:archive_only' })
    expect(mock.findCalls('document_attachments', 'eq')).toEqual([
      ['id', DOCUMENT_ID],
      ['company_id', COMPANY_ID],
    ])
    const [payload] = mock.findCall('employee_expense_reports', 'insert') as [Record<string, unknown>]
    expect(payload).toEqual({
      company_id: COMPANY_ID,
      employee_id: EMPLOYEE_ID,
      login_id: LOGIN_ID,
      requested_by: USER_ID,
      // What the employee states, and nothing about the date or the amount.
      description: 'Tågbiljett',
      document_id: DOCUMENT_ID,
      // No document reading in this company: said at once, so nothing waits for one.
      read_at: expect.any(String),
    })
    // Counted against the company's own upload limit.
    expect(checkEmployeeReceiptRateLimit).toHaveBeenCalledWith(LOGIN_ID)
  })

  it("makes the report of someone who is not employed theirs, and no employee's", async () => {
    vi.mocked(uploadDocument).mockResolvedValueOnce({ id: DOCUMENT_ID } as never)
    goesThrough()
    const result = await createEmployeeExpenseReport(client, membership, USER_ID, { ...input(), receipt: pdf() })
    expect(result).toEqual({ ok: true, toRead: false, data: row })
    const [payload] = mock.findCall('employee_expense_reports', 'insert') as [Record<string, unknown>]
    expect(payload).toEqual({
      company_id: COMPANY_ID,
      submitter_id: SUBMITTER_ID,
      login_id: LOGIN_ID,
      requested_by: USER_ID,
      description: 'Tågbiljett',
      document_id: DOCUMENT_ID,
      read_at: expect.any(String),
    })
  })

  it('makes a report with the receipt alone: what it was for is said later, or never', async () => {
    for (const description of [undefined, null, '   ']) {
      vi.mocked(uploadDocument).mockResolvedValueOnce({ id: DOCUMENT_ID } as never)
      goesThrough({ ...storedRow, description: null })
      const result = await createEmployeeExpenseReport(client, employment, USER_ID, { receipt: pdf(), description })
      // Not read (the company has no document reading), so the system knows nothing: the purpose is asked.
      expect(result).toEqual({ ok: true, toRead: false, data: { ...row, description: null, question: 'purpose' } })
      const [made] = mock.findCalls('employee_expense_reports', 'insert').at(-1) as [{ description: string | null }]
      expect(made.description).toBeNull()
    }
  })

  it('answers the open report with this very receipt when the receipt is sent again alone, whatever that report says it was for', async () => {
    mock.enqueue({ data: [openReport(1)] })
    mock.enqueue({ data: [{ id: 'doc-1', sha256_hash: 'sha-of-this-receipt' }] })
    expect(await createEmployeeExpenseReport(client, employment, USER_ID, { receipt: pdf() })).toEqual({
      ok: true,
      existing: true,
      data: { ...row, id: 'open-1' },
    })
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('leaves the report to be read where the company has the document reading', async () => {
    vi.mocked(hasCapability).mockResolvedValueOnce(true)
    vi.mocked(uploadDocument).mockResolvedValueOnce({ id: DOCUMENT_ID } as never)
    goesThrough({ ...storedRow, expense_date: null, amount_sek: null, read_at: null }, NO_DEMO)
    const result = await createEmployeeExpenseReport(client, employment, USER_ID, { ...input(), receipt: photo() })
    expect(result).toEqual({
      ok: true,
      toRead: true,
      data: { ...row, expense_date: null, amount_sek: null, reading_pending: true },
    })
    expect(hasCapability).toHaveBeenCalledWith(client, COMPANY_ID, 'ai')
    expect(mock.findCalls('company_settings', 'eq')).toEqual([['company_id', COMPANY_ID]])
    const [payload] = mock.findCall('employee_expense_reports', 'insert') as [Record<string, unknown>]
    expect(payload.read_at).toBeNull()
  })

  describe('what is read', () => {
    const made = async (
      receipt: { name: string; type: string; buffer: ArrayBuffer },
      settings: { data: unknown; error?: unknown } | undefined = NO_DEMO,
    ) => {
      vi.mocked(uploadDocument).mockResolvedValueOnce({ id: DOCUMENT_ID } as never)
      goesThrough(storedRow, settings)
      return createEmployeeExpenseReport(client, employment, USER_ID, { ...input(), receipt })
    }
    beforeEach(() => {
      vi.mocked(hasCapability).mockResolvedValue(true)
    })
    afterEach(() => {
      vi.mocked(hasCapability).mockReset().mockResolvedValue(false)
    })

    it('a PDF of a receipt\'s few pages, and none longer: every page read is paid for', async () => {
      expect(await made(await pdfOfPages(RECEIPT_READING_MAX_PAGES))).toMatchObject({ ok: true, toRead: true })
      expect(await made(await pdfOfPages(RECEIPT_READING_MAX_PAGES + 1))).toMatchObject({ ok: true, toRead: false })
    })

    it('a photo its phone called a PDF: it has no pages to count', async () => {
      expect(await made({ ...pdf(), buffer: receiptImage('jpeg') })).toMatchObject({ ok: true, toRead: true })
    })

    it('no PDF whose pages cannot be counted', async () => {
      expect(await made(pdf())).toMatchObject({ ok: true, toRead: false })
    })

    it('no file larger than a receipt is, before anything is asked', async () => {
      expect(await made(photo(RECEIPT_READING_MAX_BYTES + 1), undefined)).toMatchObject({ ok: true, toRead: false })
    })

    it('nothing in a demo company, and nothing when that cannot be read', async () => {
      expect(await made(photo(), { data: { is_sandbox: true } })).toMatchObject({ ok: true, toRead: false })
      expect(await made(photo(), { data: null, error: { message: 'timeout' } })).toMatchObject({ ok: true, toRead: false })
    })

    it('nothing when the reading cannot be asked for', async () => {
      vi.mocked(hasCapability).mockReset().mockRejectedValueOnce(new Error('connection reset'))
      expect(await made(photo(), undefined)).toMatchObject({ ok: true, toRead: false })
    })
  })

  describe('a report made at the same moment as another: the database answers', () => {
    const refusedByTheDatabase = (message: string) => {
      vi.mocked(uploadDocument).mockResolvedValueOnce({ id: DOCUMENT_ID } as never)
      vi.mocked(deleteDocument).mockResolvedValueOnce({ ok: true } as never)
      mock.enqueue({ data: [] }) // no open report when this one looked
      mock.enqueue({ data: null }) // the stamp
      mock.enqueue({ data: null, error: { code: '23514', message } }) // the insert
    }

    it('the login has its share open after all: said so, and the receipt is taken out again', async () => {
      refusedByTheDatabase('EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_OPEN: the login has its share of reports open')
      expect(await createEmployeeExpenseReport(client, employment, USER_ID, input())).toEqual({
        ok: false,
        code: 'EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_OPEN',
        details: { max_open: MAX_OPEN_EMPLOYEE_EXPENSE_REPORTS },
      })
      expect(deleteDocument).toHaveBeenCalledWith(client, COMPANY_ID, DOCUMENT_ID)
    })

    it('the login has made its share of reports in the last 24 hours, whatever became of them: answered as the day limit, and the receipt is taken out again', async () => {
      refusedByTheDatabase('EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_TODAY: the login has made its share of reports in the last 24 hours')
      expect(await createEmployeeExpenseReport(client, employment, USER_ID, input())).toEqual({
        ok: false,
        code: 'RATE_LIMITED',
        details: { scope: 'day', retry_after_sec: 3600 },
      })
      expect(deleteDocument).toHaveBeenCalledWith(client, COMPANY_ID, DOCUMENT_ID)
    })

    it('the same expense reached it a moment before: answered with that report, as when it is found before the upload', async () => {
      refusedByTheDatabase('EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT: the file is the receipt of an open report')
      mock.enqueue({ data: [openReport(1)] }) // the open reports, read again
      mock.enqueue({ data: [{ id: 'doc-1', sha256_hash: 'sha-of-this-receipt' }] })
      expect(await createEmployeeExpenseReport(client, employment, USER_ID, input())).toEqual({
        ok: true,
        existing: true,
        data: { ...row, id: 'open-1' },
      })
      expect(deleteDocument).toHaveBeenCalledWith(client, COMPANY_ID, DOCUMENT_ID)
    })

    it('the same file for something else reached it a moment before: refused', async () => {
      refusedByTheDatabase('EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT: the file is the receipt of an open report')
      mock.enqueue({ data: [openReport(1)] })
      mock.enqueue({ data: [{ id: 'doc-1', sha256_hash: 'sha-of-this-receipt' }] })
      expect(
        await createEmployeeExpenseReport(client, employment, USER_ID, { ...input(), description: 'Lunch med kund' }),
      ).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT' })
    })
  })

  it('refuses a file that is no receipt before anything is read or stored', async () => {
    const result = await createEmployeeExpenseReport(client, employment, USER_ID, {
      ...input(),
      receipt: { name: 'kvitto.txt', type: 'text/plain', buffer: new ArrayBuffer(10) },
    })
    expect(result).toEqual({ ok: false, code: 'DOC_UPLOAD_UNSUPPORTED_TYPE' })
    expect(uploadDocument).not.toHaveBeenCalled()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  describe('what a login can make the company store', () => {
    it('answers the open report with this very receipt, for the same thing, and stores nothing: a send whose answer was lost', async () => {
      mock.enqueue({ data: [openReport(1), openReport(2)] })
      mock.enqueue({
        data: [
          { id: 'doc-1', sha256_hash: 'sha-of-another-receipt' },
          { id: 'doc-2', sha256_hash: 'sha-of-this-receipt' },
        ],
      })
      const receipt = pdf()
      const result = await createEmployeeExpenseReport(client, employment, USER_ID, { ...input(), receipt })
      expect(result).toEqual({ ok: true, existing: true, data: { ...row, id: 'open-2' } })
      expect(computeSHA256).toHaveBeenCalledWith(receipt.buffer)
      // The receipts of this login's open reports, of this company.
      expect(mock.findCalls('document_attachments', 'eq')).toEqual([['company_id', COMPANY_ID]])
      expect(mock.findCall('document_attachments', 'in')).toEqual(['id', ['doc-1', 'doc-2']])
      // No second copy of the file, no second report, and no upload counted.
      expect(uploadDocument).not.toHaveBeenCalled()
      expect(mock.findCall('employee_expense_reports', 'insert')).toBeUndefined()
      expect(checkEmployeeReceiptRateLimit).not.toHaveBeenCalled()
    })

    it('refuses another expense on a receipt that is the receipt of an open report already: nothing typed is dropped unsaid', async () => {
      mock.enqueue({ data: [openReport(1)] })
      mock.enqueue({ data: [{ id: 'doc-1', sha256_hash: 'sha-of-this-receipt' }] })
      const result = await createEmployeeExpenseReport(client, employment, USER_ID, { ...input(), description: 'Lunch med kund' })
      expect(result).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT' })
      expect(uploadDocument).not.toHaveBeenCalled()
      expect(mock.findCall('employee_expense_reports', 'insert')).toBeUndefined()
      expect(checkEmployeeReceiptRateLimit).not.toHaveBeenCalled()
    })

    it('answers that report also when the login is at its limit of open reports', async () => {
      const open = Array.from({ length: MAX_OPEN_EMPLOYEE_EXPENSE_REPORTS }, (_, n) => openReport(n))
      mock.enqueue({ data: open })
      mock.enqueue({ data: [{ id: 'doc-3', sha256_hash: 'sha-of-this-receipt' }] })
      const result = await createEmployeeExpenseReport(client, employment, USER_ID, input())
      expect(result).toMatchObject({ ok: true, existing: true, data: { id: 'open-3' } })
    })

    it('takes another receipt beside open reports with other receipts', async () => {
      vi.mocked(uploadDocument).mockResolvedValueOnce({ id: DOCUMENT_ID } as never)
      mock.enqueue({ data: [openReport(1)] })
      mock.enqueue({ data: [{ id: 'doc-1', sha256_hash: 'sha-of-another-receipt' }] })
      mock.enqueue({ data: null })
      mock.enqueue({ data: storedRow })
      expect(await createEmployeeExpenseReport(client, employment, USER_ID, input())).toEqual({ ok: true, toRead: false, data: row })
    })

    it('refuses a new report while the login has its share open, before any file is stored or counted', async () => {
      mock.enqueue({ data: Array.from({ length: MAX_OPEN_EMPLOYEE_EXPENSE_REPORTS }, (_, n) => openReport(n)) })
      mock.enqueue({ data: [] })
      const result = await createEmployeeExpenseReport(client, employment, USER_ID, input())
      expect(result).toEqual({
        ok: false,
        code: 'EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_OPEN',
        details: { max_open: MAX_OPEN_EMPLOYEE_EXPENSE_REPORTS },
      })
      expect(uploadDocument).not.toHaveBeenCalled()
      expect(checkEmployeeReceiptRateLimit).not.toHaveBeenCalled()
    })

    it("refuses past the login's own upload limit, and stores nothing", async () => {
      mock.enqueue({ data: [] })
      vi.mocked(checkEmployeeReceiptRateLimit).mockResolvedValueOnce({ ok: false, scope: 'minute', retryAfterSec: 42 })
      const result = await createEmployeeExpenseReport(client, employment, USER_ID, input())
      expect(result).toEqual({ ok: false, code: 'RATE_LIMITED', details: { scope: 'minute', retry_after_sec: 42 } })
      expect(uploadDocument).not.toHaveBeenCalled()
    })

    it('stores nothing when the open reports or their receipts cannot be read', async () => {
      mock.enqueue({ data: null, error: { message: 'boom' } })
      expect(await createEmployeeExpenseReport(client, employment, USER_ID, input())).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
      mock.enqueue({ data: [openReport(1)] })
      mock.enqueue({ data: null, error: { message: 'boom' } })
      expect(await createEmployeeExpenseReport(client, employment, USER_ID, input())).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
      expect(uploadDocument).not.toHaveBeenCalled()
    })
  })

  it('answers the archive refusal of bytes that are not the file they claim to be, and makes no report', async () => {
    vi.mocked(uploadDocument).mockRejectedValueOnce(Object.assign(new Error('not a pdf'), { code: 'DOC_UPLOAD_INVALID_CONTENT' }))
    mock.enqueue({ data: [] })
    const result = await createEmployeeExpenseReport(client, employment, USER_ID, input())
    expect(result).toEqual({ ok: false, code: 'DOC_UPLOAD_INVALID_CONTENT' })
    expect(mock.findCall('employee_expense_reports', 'insert')).toBeUndefined()
  })

  it('a failed upload answers a storage failure, never the storage text', async () => {
    vi.mocked(uploadDocument).mockRejectedValueOnce(new Error('bucket unreachable'))
    mock.enqueue({ data: [] })
    const result = await createEmployeeExpenseReport(client, employment, USER_ID, input())
    expect(result).toEqual({ ok: false, code: 'DOC_UPLOAD_STORAGE_FAILED' })
  })

  it('a receipt that could not be marked archive-only is taken out again, and no report is made', async () => {
    vi.mocked(uploadDocument).mockResolvedValueOnce({ id: DOCUMENT_ID } as never)
    vi.mocked(deleteDocument).mockResolvedValueOnce({ ok: true } as never)
    mock.enqueue({ data: [] })
    mock.enqueue({ data: null, error: { message: 'timeout' } })
    const result = await createEmployeeExpenseReport(client, employment, USER_ID, input())
    expect(result).toEqual({ ok: false, code: 'DOC_UPLOAD_STORAGE_FAILED' })
    expect(deleteDocument).toHaveBeenCalledWith(client, COMPANY_ID, DOCUMENT_ID)
    expect(mock.findCall('employee_expense_reports', 'insert')).toBeUndefined()
  })

  it('a report that could not be made takes its receipt out of the archive again', async () => {
    vi.mocked(uploadDocument).mockResolvedValueOnce({ id: DOCUMENT_ID } as never)
    vi.mocked(deleteDocument).mockResolvedValueOnce({ ok: true } as never)
    mock.enqueue({ data: [] })
    mock.enqueue({ data: null })
    mock.enqueue({ data: null, error: { code: '23514', message: 'check violation' } })
    const result = await createEmployeeExpenseReport(client, employment, USER_ID, input())
    expect(result).toEqual({ ok: false, code: 'VALIDATION_ERROR' })
    expect(deleteDocument).toHaveBeenCalledWith(client, COMPANY_ID, DOCUMENT_ID)
  })
})

describe('employeeExpenseQuestion', () => {
  const reading = (over: Record<string, unknown> = {}) =>
    ({
      supplier: { name: 'SJ AB', vatNumber: null, address: null },
      invoice: { invoiceDate: '2026-12-06', currency: 'SEK' },
      totals: { total: 340, vatAmount: 19.25 },
      merchantCategory: null,
      legibility: 'good',
      ...over,
    }) as never
  const waiting = { status: 'pending' as const, read_at: '2026-12-07T17:00:04Z', description: null, reading: reading() }

  it('asks nothing of a receipt that names its seller: the approver states what it is booked as', () => {
    expect(employeeExpenseQuestion(waiting)).toBeNull()
    for (const kind of ['parking', 'fuel', 'grocery', 'other']) {
      expect(employeeExpenseQuestion({ ...waiting, reading: reading({ merchantCategory: kind }) })).toBeNull()
    }
  })

  it('says what kind of receipt it is, for the page to offer an earlier answer of the same kind', () => {
    expect(employeeReceiptKind(null)).toBeNull()
    expect(employeeReceiptKind(reading({ merchantCategory: 'cafe' }))).toBe('meal')
    expect(employeeReceiptKind(reading({ merchantCategory: 'hotel' }))).toBe('trip')
    expect(employeeReceiptKind(reading({ merchantCategory: 'fuel' }))).toBe('other')
    expect(employeeReceiptKind(reading())).toBe('other')
  })

  it('asks who took part of a restaurant or café receipt, and what the trip was for of a taxi or hotel receipt', () => {
    for (const kind of ['restaurant', 'cafe']) {
      expect(employeeExpenseQuestion({ ...waiting, reading: reading({ merchantCategory: kind }) })).toBe('meal')
    }
    for (const kind of ['taxi', 'hotel']) {
      expect(employeeExpenseQuestion({ ...waiting, reading: reading({ merchantCategory: kind }) })).toBe('trip')
    }
  })

  it('asks what the purchase was for when the system knows nothing about it', () => {
    // Not read at all (the company has no document reading, or the reading failed).
    expect(employeeExpenseQuestion({ ...waiting, reading: null })).toBe('purpose')
    // Read, and neither a seller nor a kind of seller came of it.
    expect(
      employeeExpenseQuestion({ ...waiting, reading: reading({ supplier: { name: null, vatNumber: null, address: null } }) }),
    ).toBe('purpose')
  })

  it('asks for a new picture of one that cannot be read, whatever else is said', () => {
    const unreadable = reading({ legibility: 'unreadable' })
    expect(employeeExpenseQuestion({ ...waiting, reading: unreadable })).toBe('retake')
    expect(employeeExpenseQuestion({ ...waiting, description: 'Lunch', reading: unreadable })).toBe('retake')
  })

  it('asks nothing once the employee has said what it was for, while the reading is on its way, or of a report that no longer waits', () => {
    expect(employeeExpenseQuestion({ ...waiting, description: 'Kundmöte', reading: reading({ merchantCategory: 'taxi' }) })).toBeNull()
    expect(employeeExpenseQuestion({ ...waiting, read_at: null, reading: null })).toBeNull()
    for (const status of ['approving', 'approved', 'rejected', 'withdrawn'] as const) {
      expect(employeeExpenseQuestion({ ...waiting, status, reading: null })).toBeNull()
    }
  })
})

describe('employeeExpenseDecisionNotice', () => {
  const decided = {
    status: 'approved',
    decision_note: null,
    description: null,
    amount_sek: '445.00',
    stated_amount_sek: null,
    reading: { supplier: { name: 'Taxi Stockholm' } },
    login_id: LOGIN_ID,
    expense_claim_id: CLAIM_ID,
  }
  const read = (report: unknown, login: unknown = { email: ' anna@example.se ' }, company: unknown = { name: 'Bolaget AB' }, claim: unknown = { amount_sek: '459.00' }) => {
    mock.enqueue({ data: report })
    mock.enqueue({ data: login })
    mock.enqueue({ data: company })
    if ((report as { expense_claim_id?: string | null } | null)?.expense_claim_id) mock.enqueue({ data: claim })
  }
  const notice = () => employeeExpenseDecisionNotice(client, COMPANY_ID, REPORT_ID)

  it("tells apart a plain rejection and a receipt the company's own card paid", async () => {
    read({ ...decided, status: 'rejected', decision_reason: 'company_card', expense_claim_id: null })
    expect(await notice()).toMatchObject({ decision: 'company_card', what: 'Taxi Stockholm', amount: 445 })
    read({ ...decided, status: 'rejected', decision_reason: null, expense_claim_id: null })
    expect(await notice()).toMatchObject({ decision: 'rejected' })
  })

  it('tells an approval to the address of the employee\'s own login, with the amount that was registered', async () => {
    read(decided)
    expect(await notice()).toEqual({
      to: 'anna@example.se',
      companyName: 'Bolaget AB',
      decision: 'approved',
      // No words of the employee's own: the seller on the receipt names it.
      what: 'Taxi Stockholm',
      // The approver registered 459, not the 445 that was read.
      amount: 459,
      note: null,
    })
    expect(mock.findCalls('employee_logins', 'eq')).toEqual([['id', LOGIN_ID], ['company_id', COMPANY_ID]])
    expect(mock.findCalls('expense_claims', 'eq')).toEqual([['id', CLAIM_ID], ['company_id', COMPANY_ID]])
  })

  it('tells a rejection with the employer\'s own words, the employee\'s words for the expense and the amount on the report', async () => {
    read({ ...decided, status: 'rejected', decision_note: ' Kvittot går inte att läsa. ', description: 'Lunch med kund', stated_amount_sek: '495.00', expense_claim_id: null })
    expect(await notice()).toEqual({
      to: 'anna@example.se',
      companyName: 'Bolaget AB',
      decision: 'rejected',
      what: 'Lunch med kund',
      amount: 495,
      note: 'Kvittot går inte att läsa.',
    })
  })

  it('tells nothing of a report that is not decided, is not there, or whose login has no address', async () => {
    for (const status of ['pending', 'approving', 'withdrawn']) {
      mock.enqueue({ data: { ...decided, status } })
      expect(await notice()).toBeNull()
    }
    mock.enqueue({ data: null })
    expect(await notice()).toBeNull()
    read(decided, { email: null })
    expect(await notice()).toBeNull()
    read(decided, null)
    expect(await notice()).toBeNull()
  })

  it('tells nothing on a guess: a read that fails ends it', async () => {
    mock.enqueue({ data: null, error: { message: 'boom' } })
    expect(await notice()).toBeNull()
    mock.enqueue({ data: decided })
    mock.enqueue({ data: null, error: { message: 'boom' } })
    mock.enqueue({ data: { name: 'Bolaget AB' } })
    mock.enqueue({ data: { amount_sek: '459.00' } })
    expect(await notice()).toBeNull()
  })
})

describe('answerEmployeeExpenseReport', () => {
  const asked = { ...storedRow, description: null, stated_amount_sek: null, reading: null }
  const answer = (said: { description?: string; stated_amount_sek?: number }) =>
    answerEmployeeExpenseReport(client, employment, USER_ID, REPORT_ID, said)

  it('says what the expense was for, once, on the person\'s own waiting report', async () => {
    mock.enqueue({ data: asked }) // the report as it stands
    mock.enqueue({ data: null }) // the write
    mock.enqueue({ data: { ...asked, description: 'Kundmöte hos Kundbolaget' } }) // the report after
    expect(await answer({ description: '  Kundmöte hos Kundbolaget ' })).toEqual({
      ok: true,
      data: { ...row, description: 'Kundmöte hos Kundbolaget' },
    })
    expect(mock.findCalls('employee_expense_reports', 'update')).toEqual([[{ description: 'Kundmöte hos Kundbolaget' }]])
    // Pinned to the person, their employee, the company, and a report that still waits.
    expect(mock.findCalls('employee_expense_reports', 'eq').slice(4, 9)).toEqual([
      ['id', REPORT_ID],
      ['company_id', COMPANY_ID],
      ['employee_id', EMPLOYEE_ID],
      ['requested_by', USER_ID],
      ['status', 'pending'],
    ])
  })

  it('says the amount when the reading got it wrong, in whole öre', async () => {
    mock.enqueue({ data: { ...asked, description: 'Taxi' } })
    mock.enqueue({ data: null })
    mock.enqueue({ data: { ...asked, description: 'Taxi', stated_amount_sek: '495.13' } })
    const result = await answer({ stated_amount_sek: 495.125 })
    expect(result.ok && result.data.stated_amount_sek).toBe(495.13)
    expect(mock.findCalls('employee_expense_reports', 'update')).toEqual([[{ stated_amount_sek: 495.13 }]])
  })

  it('changes nothing that is said already: answered with the report as it stands, with no write', async () => {
    mock.enqueue({ data: { ...asked, description: 'Kundmöte', stated_amount_sek: '495.00' } })
    const result = await answer({ description: 'Något annat', stated_amount_sek: 100 })
    expect(result.ok && [result.data.description, result.data.stated_amount_sek]).toEqual(['Kundmöte', 495])
    expect(mock.findCalls('employee_expense_reports', 'update')).toEqual([])
  })

  it('refuses a report that is not this person\'s, and one the employer has begun to decide', async () => {
    mock.enqueue({ data: null })
    expect(await answer({ description: 'Kundmöte' })).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' })
    mock.enqueue({ data: { ...asked, status: 'approving' } })
    expect(await answer({ description: 'Kundmöte' })).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
    expect(mock.findCalls('employee_expense_reports', 'update')).toEqual([])
  })

  it('says so when the database refused the write: the employer began to decide meanwhile', async () => {
    mock.enqueue({ data: asked })
    mock.enqueue({ data: null, error: { code: '23514', message: 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE: said once' } })
    mock.enqueue({ data: { ...asked, status: 'approving' } })
    expect(await answer({ description: 'Kundmöte' })).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
  })

  it('stores both in one write when both are said, so neither is kept without the other', async () => {
    mock.enqueue({ data: asked })
    mock.enqueue({ data: null })
    mock.enqueue({ data: { ...asked, description: 'Kundmöte', stated_amount_sek: '495.00' } })
    const result = await answer({ description: 'Kundmöte', stated_amount_sek: 495 })
    expect(result.ok && [result.data.description, result.data.stated_amount_sek]).toEqual(['Kundmöte', 495])
    expect(mock.findCalls('employee_expense_reports', 'update')).toEqual([[{ description: 'Kundmöte', stated_amount_sek: 495 }]])
  })

  it('answers a value the column does not take as one that does not validate, not as a decided report', async () => {
    mock.enqueue({ data: asked })
    mock.enqueue({ data: null, error: { code: '23514', message: 'violates check constraint "employee_expense_reports_stated_amount_sek_check"' } })
    expect(await answer({ stated_amount_sek: 0.01 })).toEqual({ ok: false, code: 'VALIDATION_ERROR' })
  })

  it('answers an error of the database itself as one', async () => {
    mock.enqueue({ data: asked })
    mock.enqueue({ data: null, error: { code: '08006', message: 'connection failure' } })
    expect(await answer({ description: 'Kundmöte' })).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })
})

describe('listOwnEmployeeExpenseReports', () => {
  /** Nothing scheduled for any claim, unless a test says otherwise. */
  const unscheduled = (claims: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
    claims.map((claim) => ({ ...claim, awaits_payout: claim.status === 'registered', salary_run: null, bank_payment: null }))
  beforeEach(() => {
    payoutStateMock.mockReset().mockImplementation(async (_client: unknown, _companyId: string, claims: Array<Record<string, unknown>>) => unscheduled(claims))
  })

  it('reads only what this person reported for this employee and company', async () => {
    mock.enqueue({ data: [{ ...storedRow, expense_claim_id: null }] })
    const result = await listOwnEmployeeExpenseReports(client, employment, USER_ID)
    expect(result).toEqual({ ok: true, data: [row] })
    expect(mock.findCalls('employee_expense_reports', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['employee_id', EMPLOYEE_ID],
      ['requested_by', USER_ID],
    ])
    // No claim to read: one query.
    expect(mock.supabase.from).toHaveBeenCalledTimes(1)
  })

  it('says what an approved report was registered as and whether it is paid, read from the claim', async () => {
    const SECOND_CLAIM = '99999999-9999-4999-8999-999999999999'
    mock.enqueue({
      data: [
        { ...storedRow, id: 'r-paid', status: 'approved', expense_claim_id: CLAIM_ID },
        { ...storedRow, id: 'r-owed', status: 'approved', expense_claim_id: SECOND_CLAIM },
        { ...storedRow, id: 'r-waiting', expense_claim_id: null },
      ],
    })
    mock.enqueue({
      data: [
        { id: CLAIM_ID, amount_sek: '340.00', expense_date: '2026-12-06', status: 'paid', payout_batch_id: null },
        { id: SECOND_CLAIM, amount_sek: '349.50', expense_date: '2026-12-07', status: 'registered', payout_batch_id: null },
      ],
    })
    const result = await listOwnEmployeeExpenseReports(client, employment, USER_ID)
    expect(result.ok && result.data.map((r) => [r.id, r.claim])).toEqual([
      // The approver corrected the amount against the receipt: the claim's is what was registered.
      ['r-paid', { amount_sek: 340, expense_date: '2026-12-06', paid: true, paid_date: null, planned: null }],
      ['r-owed', { amount_sek: 349.5, expense_date: '2026-12-07', paid: false, paid_date: null, planned: null }],
      ['r-waiting', null],
    ])
    expect(mock.findCalls('expense_claims', 'eq')).toEqual([['company_id', COMPANY_ID]])
    expect(mock.findCall('expense_claims', 'in')).toEqual(['id', [CLAIM_ID, SECOND_CLAIM]])
    // Neither the claim's id nor the receipt's leaves with the list.
    expect(result.ok && Object.keys(result.data[0])).not.toContain('expense_claim_id')
  })

  it('says when a claim was paid, and how and when one that is not paid yet is scheduled', async () => {
    const ON_PAYSLIP = '99999999-9999-4999-8999-999999999991'
    const IN_BANK = '99999999-9999-4999-8999-999999999992'
    const BATCH_ID = '88888888-8888-4888-8888-888888888888'
    mock.enqueue({
      data: [
        { ...storedRow, id: 'r-paid', status: 'approved', expense_claim_id: CLAIM_ID },
        { ...storedRow, id: 'r-salary', status: 'approved', expense_claim_id: ON_PAYSLIP },
        { ...storedRow, id: 'r-bank', status: 'approved', expense_claim_id: IN_BANK },
      ],
    })
    mock.enqueue({
      data: [
        { id: CLAIM_ID, amount_sek: '340.00', expense_date: '2026-12-06', status: 'paid', payout_batch_id: BATCH_ID },
        { id: ON_PAYSLIP, amount_sek: '100.00', expense_date: '2026-12-07', status: 'registered', payout_batch_id: null },
        { id: IN_BANK, amount_sek: '200.00', expense_date: '2026-12-08', status: 'registered', payout_batch_id: null },
      ],
    })
    mock.enqueue({ data: [{ id: BATCH_ID, payout_date: '2026-12-10' }] })
    payoutStateMock.mockImplementation(async (_client: unknown, _companyId: string, claims: Array<Record<string, unknown>>) =>
      unscheduled(claims).map((claim) =>
        claim.id === ON_PAYSLIP
          ? { ...claim, awaits_payout: false, salary_run: { salary_run_id: 'run-1', status: 'draft', period_year: 2026, period_month: 12, payment_date: '2026-12-23' } }
          : claim.id === IN_BANK
            ? { ...claim, awaits_payout: false, bank_payment: { payment_order_id: 'po-1', status: 'draft', requested_execution_date: '2026-12-16', matched_transaction_id: null, claim_ids: [IN_BANK] } }
            : claim,
      ),
    )
    const result = await listOwnEmployeeExpenseReports(client, employment, USER_ID)
    expect(result.ok && result.data.map((r) => [r.id, r.claim?.paid, r.claim?.paid_date, r.claim?.planned])).toEqual([
      ['r-paid', true, '2026-12-10', null],
      ['r-salary', false, null, { with: 'salary', date: '2026-12-23' }],
      ['r-bank', false, null, { with: 'bank', date: '2026-12-16' }],
    ])
    // Asked for this company, on the same client; the batch is the company's own.
    expect(payoutStateMock.mock.calls[0][1]).toBe(COMPANY_ID)
    expect(mock.findCalls('expense_payout_batches', 'eq')).toEqual([['company_id', COMPANY_ID]])
    expect(mock.findCall('expense_payout_batches', 'in')).toEqual(['id', [BATCH_ID]])
  })

  it('promises no day for a claim whose bank payment the bank does not find', async () => {
    mock.enqueue({ data: [{ ...storedRow, id: 'r-bank', status: 'approved', expense_claim_id: CLAIM_ID }] })
    mock.enqueue({ data: [{ id: CLAIM_ID, amount_sek: '200.00', expense_date: '2026-12-08', status: 'registered', payout_batch_id: null }] })
    payoutStateMock.mockImplementationOnce(async (_client: unknown, _companyId: string, claims: Array<Record<string, unknown>>) =>
      unscheduled(claims).map((claim) => ({
        ...claim,
        awaits_payout: false,
        bank_payment: { payment_order_id: 'po-1', status: 'accepted', requested_execution_date: '2026-12-16', matched_transaction_id: null, claim_ids: [CLAIM_ID], not_found_at_bank: true },
      })),
    )
    const result = await listOwnEmployeeExpenseReports(client, employment, USER_ID)
    expect(result.ok && result.data[0].claim).toEqual({ amount_sek: 200, expense_date: '2026-12-08', paid: false, paid_date: null, planned: null })
  })

  it('still lists the reports when how the claims are paid cannot be read: no day is shown', async () => {
    mock.enqueue({ data: [{ ...storedRow, id: 'r-owed', status: 'approved', expense_claim_id: CLAIM_ID }] })
    mock.enqueue({ data: [{ id: CLAIM_ID, amount_sek: '340.00', expense_date: '2026-12-06', status: 'registered', payout_batch_id: null }] })
    payoutStateMock.mockRejectedValueOnce(new Error('boom'))
    const result = await listOwnEmployeeExpenseReports(client, employment, USER_ID)
    expect(result.ok && result.data[0].claim).toEqual({ amount_sek: 340, expense_date: '2026-12-06', paid: false, paid_date: null, planned: null })
  })

  it('a failed read answers INTERNAL_ERROR', async () => {
    mock.enqueue({ data: null, error: { message: 'boom' } })
    expect(await listOwnEmployeeExpenseReports(client, employment, USER_ID)).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })

  it.each(['42P01', 'PGRST205'])('lists nothing while the table is not in the database yet (%s)', async (code) => {
    mock.enqueue({ data: null, error: { code, message: 'no such table' } })
    expect(await listOwnEmployeeExpenseReports(client, employment, USER_ID)).toEqual({ ok: true, data: [] })
  })
})

describe('withdrawEmployeeExpenseReport', () => {
  it('withdraws a waiting report of the same person and takes its receipt out of the archive', async () => {
    mock.enqueue({ data: { id: REPORT_ID, document_id: DOCUMENT_ID } })
    vi.mocked(deleteDocument).mockResolvedValueOnce({ ok: true } as never)
    const result = await withdrawEmployeeExpenseReport(client, employment, USER_ID, REPORT_ID)
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID } })
    expect(mock.findCall('employee_expense_reports', 'update')).toEqual([{ status: 'withdrawn' }])
    expect(mock.findCalls('employee_expense_reports', 'eq')).toEqual([
      ['id', REPORT_ID],
      ['company_id', COMPANY_ID],
      ['employee_id', EMPLOYEE_ID],
      ['requested_by', USER_ID],
      // Only while it waits: a report being approved or decided is not reached.
      ['status', 'pending'],
    ])
    // Through the one deletion rule, which keeps a document something else holds.
    expect(deleteDocument).toHaveBeenCalledWith(client, COMPANY_ID, DOCUMENT_ID)
  })

  it('is withdrawn all the same when the receipt is kept or cannot be removed', async () => {
    mock.enqueue({ data: { id: REPORT_ID, document_id: DOCUMENT_ID } })
    vi.mocked(deleteDocument).mockResolvedValueOnce({ ok: false, reason: 'linked_to_entry' } as never)
    expect(await withdrawEmployeeExpenseReport(client, employment, USER_ID, REPORT_ID)).toEqual({
      ok: true,
      data: { id: REPORT_ID },
    })

    mock.enqueue({ data: { id: REPORT_ID, document_id: DOCUMENT_ID } })
    vi.mocked(deleteDocument).mockRejectedValueOnce(new Error('storage down'))
    expect(await withdrawEmployeeExpenseReport(client, employment, USER_ID, REPORT_ID)).toEqual({
      ok: true,
      data: { id: REPORT_ID },
    })
  })

  it('answers DECIDED for a handled report and NOT_FOUND for one that is not theirs, and removes no receipt', async () => {
    mock.enqueue({ data: null })
    mock.enqueue({ data: { id: REPORT_ID, status: 'rejected' } })
    expect(await withdrawEmployeeExpenseReport(client, employment, USER_ID, REPORT_ID)).toEqual({
      ok: false,
      code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED',
    })
    mock.enqueue({ data: null })
    mock.enqueue({ data: null })
    expect(await withdrawEmployeeExpenseReport(client, employment, USER_ID, REPORT_ID)).toEqual({
      ok: false,
      code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND',
    })
    expect(deleteDocument).not.toHaveBeenCalled()
  })

  it('says a report that is being approved cannot be withdrawn right now, which is not the same as decided', async () => {
    mock.enqueue({ data: null })
    mock.enqueue({ data: { id: REPORT_ID, status: 'approving' } })
    expect(await withdrawEmployeeExpenseReport(client, employment, USER_ID, REPORT_ID)).toEqual({
      ok: false,
      code: 'EMPLOYEE_EXPENSE_REPORT_WITHDRAW_WHILE_APPROVING',
    })
    expect(deleteDocument).not.toHaveBeenCalled()
  })
})

describe('listPendingEmployeeExpenseReports', () => {
  const waiting = {
    id: REPORT_ID,
    employee_id: EMPLOYEE_ID,
    expense_date: '2026-12-07',
    amount_sek: '349.50',
    description: 'Tågbiljett',
    document_id: DOCUMENT_ID,
    status: 'pending',
    created_at: '2026-12-07T17:00:00Z',
  }

  it('names the employee of each waiting report and carries its receipt', async () => {
    mock.enqueue({ data: [{ ...waiting, requested_by: USER_ID }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingEmployeeExpenseReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result).toEqual({
      ok: true,
      data: [{ ...waiting, amount_sek: 349.5, stated_amount_sek: null, own: false, employee_name: 'Anna Andersson' }],
    })
    // A report being approved is listed too, so a stopped approval is finished from here.
    expect(mock.findCall('employee_expense_reports', 'in')).toEqual(['status', ['pending', 'approving']])
  })

  it('carries what was read off the receipt for the approval form, and no figures for a receipt that was not read', async () => {
    const reading = { invoice: { invoiceDate: '2026-12-07', currency: 'SEK' }, totals: { total: 349.5, vatAmount: 19.78 } }
    mock.enqueue({
      data: [
        { ...waiting, reading, requested_by: USER_ID },
        { ...waiting, id: 'unread', expense_date: null, amount_sek: null, reading: null, requested_by: USER_ID },
      ],
    })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingEmployeeExpenseReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result.ok && result.data.map((r) => [r.id, r.amount_sek, r.expense_date, r.reading])).toEqual([
      [REPORT_ID, 349.5, '2026-12-07', reading],
      ['unread', null, null, null],
    ])
  })

  it("names an employee and a member who is not employed, each by the company's own name for them", async () => {
    mock.enqueue({
      data: [
        { ...waiting, requested_by: USER_ID },
        { ...waiting, id: 'of-a-member', employee_id: null, requested_by: USER_ID },
      ],
    })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    mock.enqueue({ data: [{ id: 'of-a-member', submitter_id: SUBMITTER_ID }] })
    mock.enqueue({ data: [{ id: SUBMITTER_ID, name: 'Mia Medlem' }] })
    const result = await listPendingEmployeeExpenseReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result.ok && result.data.map((r) => [r.employee_id, r.employee_name])).toEqual([
      [EMPLOYEE_ID, 'Anna Andersson'],
      [null, 'Mia Medlem'],
    ])
  })

  it("marks the reader's own report, which they do not decide, and gives out no user id", async () => {
    mock.enqueue({ data: [{ ...waiting, requested_by: EMPLOYER_ID }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingEmployeeExpenseReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result.ok && result.data[0].own).toBe(true)
    expect(result.ok && Object.keys(result.data[0])).not.toContain('requested_by')
  })

  it('a failed read answers INTERNAL_ERROR', async () => {
    mock.enqueue({ data: null, error: { message: 'boom' } })
    expect(await listPendingEmployeeExpenseReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })).toEqual({
      ok: false,
      code: 'INTERNAL_ERROR',
    })
  })

  it.each(['42P01', 'PGRST205'])('has nothing waiting while the table is not in the database yet (%s)', async (code) => {
    mock.enqueue({ data: null, error: { code, message: 'no such table' } })
    expect(await listPendingEmployeeExpenseReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })).toEqual({
      ok: true,
      data: [],
    })
  })
})

describe('employeeExpenseDecisionRefusalCode', () => {
  it('reads the registry code the function names first, and nothing else', () => {
    const code = (message: string) => employeeExpenseDecisionRefusalCode({ message })
    expect(code('EMPLOYEE_EXPENSE_REPORT_NOT_FOUND: report x not found')).toBe('EMPLOYEE_EXPENSE_REPORT_NOT_FOUND')
    expect(code('EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: the report is being approved')).toBe('EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS')
    expect(code('EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED: cannot be rejected yet')).toBe('EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED')
    expect(code('EMPLOYEE_EXPENSE_REPORT_DECIDED: the report is already rejected')).toBe('EMPLOYEE_EXPENSE_REPORT_DECIDED')
    expect(code('EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED: approve the report')).toBe('EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED')
    expect(code('EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED: the receipt is the underlag of a posted verifikat already')).toBe(
      'EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED',
    )
    expect(code('EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING: the report has no receipt')).toBe(
      'EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING',
    )
    expect(code('EMPLOYEE_EXPENSE_REPORT_OWN: the person who reported the expense does not decide it')).toBe(
      'EMPLOYEE_EXPENSE_REPORT_OWN',
    )
    expect(code('FORBIDDEN: no write access to company x')).toBe('FORBIDDEN')
    expect(code('relation "x" does not exist')).toBe('INTERNAL_ERROR')
    expect(employeeExpenseDecisionRefusalCode(null)).toBe('INTERNAL_ERROR')
  })
})

describe('receiptFigures', () => {
  const reading = (over: { currency?: string; total?: number | null; date?: string | null } = {}) =>
    ({
      invoice: { invoiceDate: over.date === undefined ? '2026-12-06' : over.date, currency: over.currency ?? 'SEK' },
      totals: { subtotal: null, vatAmount: 19.25, total: over.total === undefined ? 340.004 : over.total },
    }) as never

  it('takes the amount in whole öre and the date from a receipt in kronor', () => {
    expect(receiptFigures(reading(), '2026-12-07')).toEqual({ amount: 340, date: '2026-12-06' })
  })

  it('takes no amount from a receipt in another currency: what it cost in kronor is the approver\'s to state', () => {
    expect(receiptFigures(reading({ currency: 'eur' }), '2026-12-07')).toEqual({ amount: null, date: '2026-12-06' })
  })

  it('takes no amount that is nothing, missing, or more than the column holds', () => {
    for (const total of [0, -5, null, 1e14]) {
      expect(receiptFigures(reading({ total }), '2026-12-07').amount).toBeNull()
    }
  })

  it('takes no date that is after today, before 2000, missing or no date at all', () => {
    for (const date of ['2026-12-08', '1999-12-31', null, '06/12/2026', '2026-02-30', '2025-02-29']) {
      expect(receiptFigures(reading({ date }), '2026-12-07').date).toBeNull()
    }
    expect(receiptFigures(reading({ date: '2026-12-07' }), '2026-12-07').date).toBe('2026-12-07')
  })
})

describe('readEmployeeExpenseReceipt', () => {
  const args = () => ({ companyId: COMPANY_ID, reportId: REPORT_ID, receipt: pdf() })
  /** As the document reading answers it: more than the form opens with. */
  const read = {
    supplier: { name: '  SJ AB ', orgNumber: '5561234567', vatNumber: 'SE556123456701', address: 'Stockholm', bankgiro: '123-4567' },
    invoice: { invoiceNumber: 'A1', invoiceDate: '2026-12-06', dueDate: null, currency: 'sek' },
    totals: { subtotal: 320.75, vatAmount: 19.25, total: 340 },
    lineItems: [{ description: 'Biljett', amount: 340 }],
  }
  /** What of it is kept on the report. */
  const kept = {
    supplier: { name: 'SJ AB', vatNumber: 'SE556123456701', address: 'Stockholm' },
    invoice: { invoiceDate: '2026-12-06', currency: 'SEK' },
    totals: { total: 340, vatAmount: 19.25 },
    merchantCategory: null,
    legibility: null,
  }
  const foreign = { ...read, invoice: { invoiceDate: '2026-12-06', currency: 'EUR' } }

  /** The document reading, as the door hands it in. */
  const reader = vi.fn()

  it('sets the date, the amount and the reading on the report, once, while it waits', async () => {
    reader.mockResolvedValueOnce(read)
    mock.enqueue({ data: null })
    const reading = args()
    await readEmployeeExpenseReceipt(client, reading, reader)
    expect(reader).toHaveBeenCalledWith(reading.receipt)
    const [payload] = mock.findCall('employee_expense_reports', 'update') as [Record<string, unknown>]
    expect(payload).toEqual({ reading: kept, read_at: expect.any(String), amount_sek: 340, expense_date: '2026-12-06' })
    // Only this report, of this company, still waiting and not read before.
    expect(mock.findCalls('employee_expense_reports', 'eq')).toEqual([
      ['id', REPORT_ID],
      ['company_id', COMPANY_ID],
      ['status', 'pending'],
    ])
    expect(mock.findCall('employee_expense_reports', 'is')).toEqual(['read_at', null])
  })

  it('ends the wait with nothing read when no reading was made, or the reading threw', async () => {
    reader.mockResolvedValueOnce(null)
    mock.enqueue({ data: null })
    await readEmployeeExpenseReceipt(client, args(), reader)
    reader.mockRejectedValueOnce(new Error('timeout'))
    mock.enqueue({ data: null })
    await readEmployeeExpenseReceipt(client, args(), reader)
    const payloads = mock.findCalls('employee_expense_reports', 'update').map(([payload]) => payload)
    // The figures are written as they are on a report not yet read: empty.
    expect(payloads).toEqual([
      { reading: null, amount_sek: null, expense_date: null, read_at: expect.any(String) },
      { reading: null, amount_sek: null, expense_date: null, read_at: expect.any(String) },
    ])
  })

  it('keeps the reading and sets no amount for a receipt in another currency', async () => {
    reader.mockResolvedValueOnce(foreign)
    mock.enqueue({ data: null })
    await readEmployeeExpenseReceipt(client, args(), reader)
    const [payload] = mock.findCall('employee_expense_reports', 'update') as [Record<string, unknown>]
    expect(payload).toEqual({
      reading: { ...kept, invoice: { invoiceDate: '2026-12-06', currency: 'EUR' } },
      read_at: expect.any(String),
      // Not kronor: the amount stays empty, for the approver to state.
      amount_sek: null,
      expense_date: '2026-12-06',
    })
  })

  it('ends the wait also when the reading could not be saved: the report is marked read, with nothing read', async () => {
    reader.mockResolvedValueOnce(read)
    mock.enqueue({ data: null, error: { message: 'unsupported Unicode escape sequence' } })
    mock.enqueue({ data: null })
    await expect(readEmployeeExpenseReceipt(client, args(), reader)).resolves.toBeUndefined()
    const payloads = mock.findCalls('employee_expense_reports', 'update').map(([payload]) => payload)
    expect(payloads).toEqual([
      { reading: kept, read_at: expect.any(String), amount_sek: 340, expense_date: '2026-12-06' },
      { read_at: expect.any(String) },
    ])
  })

  it('never throws when the report cannot be written at all', async () => {
    reader.mockResolvedValueOnce(read)
    mock.enqueue({ data: null, error: { message: 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE' } })
    mock.enqueue({ data: null, error: { message: 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE' } })
    await expect(readEmployeeExpenseReceipt(client, args(), reader)).resolves.toBeUndefined()
  })
})

describe('receiptReadingToKeep', () => {
  it('keeps only the fields the approval form opens with, each of its kind and of a sane length', () => {
    const kept = receiptReadingToKeep({
      supplier: { name: 'x'.repeat(5000), vatNumber: 42, address: `<script>alert(1)</script>${' '.repeat(3)}${'y'.repeat(900)}` },
      invoice: { invoiceDate: '2026-02-30', currency: 'kronor' },
      totals: { total: 'mycket', vatAmount: Number.NaN },
      merchantCategory: 'casino',
      lineItems: Array.from({ length: 5000 }, () => ({ description: 'x'.repeat(500) })),
      prominentAmounts: [1, 2, 3],
    } as never)
    expect(kept).toEqual({
      // Text is text, cut; a page renders it as text. The address keeps room for the country at its end.
      supplier: { name: 'x'.repeat(200), vatNumber: null, address: `<script>alert(1)</script>${' '.repeat(3)}${'y'.repeat(900)}`.slice(0, 500) },
      // A day that does not exist is no date; a currency that is no code is unknown, never kronor.
      invoice: { invoiceDate: null, currency: 'XXX' },
      totals: { total: null, vatAmount: null },
      // Only a kind of seller the reading knows.
      merchantCategory: null,
      legibility: null,
    })
  })

  it('keeps how well the picture could be read, when the reading says it in its own words', () => {
    const of = (legibility: unknown) => receiptReadingToKeep({ legibility } as never).legibility
    expect(of('unreadable')).toBe('unreadable')
    expect(of('good')).toBe('good')
    expect(of('blurry')).toBeNull()
    expect(of(undefined)).toBeNull()
  })

  it('takes kronor when the reading names no currency, the code when it names one, and a known kind of seller', () => {
    const of = (currency: unknown, merchantCategory?: unknown) =>
      receiptReadingToKeep({ invoice: { invoiceDate: null, currency }, merchantCategory } as never)
    expect(of(null).invoice.currency).toBe('SEK')
    expect(of(' eur ').invoice.currency).toBe('EUR')
    // Never read as kronor: the amount of such a receipt is the approver's to state.
    for (const odd of ['SEK/EUR', 'SEKK', 'kr']) {
      expect(of(odd).invoice.currency).toBe('XXX')
      expect(receiptFigures({ invoice: { invoiceDate: null, currency: of(odd).invoice.currency }, totals: { total: 100, vatAmount: null } }).amount).toBeNull()
    }
    expect(of('SEK', 'taxi').merchantCategory).toBe('taxi')
  })
})

describe('decideEmployeeExpenseReport', () => {
  const CLAIMED_AT = '2026-12-07T10:00:00.123456+00:00'
  /** The report as the approver's session reads it, before anything is claimed. */
  const found = { id: REPORT_ID, employee_id: EMPLOYEE_ID, document_id: DOCUMENT_ID, status: 'pending' }
  /** What the function answers after 'claim': amounts as JSON numbers. */
  const claimed = {
    id: REPORT_ID,
    employee_id: EMPLOYEE_ID,
    document_id: DOCUMENT_ID,
    expense_date: '2026-12-07',
    amount_sek: 349.5,
    description: 'Tågbiljett',
    status: 'approving',
    decided_at: CLAIMED_AT,
    decided_by: EMPLOYER_ID,
    took_over: false,
    expense_claim_id: null,
    claim_state: 'none',
  }
  const approvedRow = { ...claimed, status: 'approved', expense_claim_id: CLAIM_ID, claim_state: 'registered' }
  const approval: EmployeeExpenseDecision = {
    decision: 'approve',
    description: 'Tågbiljett Stockholm',
    expense_date: '2026-12-06',
    amount: 340,
    vat_amount: 19.25,
    expense_account: '5800',
  }
  let service: ReturnType<typeof createQueuedMockSupabase>
  let serviceClient: SupabaseClient
  let ctx: { supabase: SupabaseClient; companyId: string; userId: string; log: Record<string, ReturnType<typeof vi.fn>> }

  const decide = (decision: EmployeeExpenseDecision) =>
    decideEmployeeExpenseReport(ctx as never, serviceClient, { reportId: REPORT_ID, decision })
  const step = (action: string, extra: Record<string, unknown> = {}) => [
    'decide_employee_expense_report',
    {
      p_company_id: COMPANY_ID,
      p_report_id: REPORT_ID,
      p_actor: EMPLOYER_ID,
      p_action: action,
      p_claimed_at: null,
      p_note: null,
      ...extra,
    },
  ]
  const refusedBy = (code: string) => ({ data: null, error: { message: `${code}: refused` } })
  const registered = () => vi.mocked(createExpenseClaim).mockResolvedValueOnce({ ok: true, data: { id: CLAIM_ID } } as never)
  const approved = { ok: true, data: { id: REPORT_ID, status: 'approved', expense_claim_id: CLAIM_ID } }
  /** The approver's own read of the report, on their session. */
  const reads = (report: unknown = found) => mock.enqueue({ data: report })

  beforeEach(() => {
    service = createQueuedMockSupabase()
    serviceClient = service.supabase as unknown as SupabaseClient
    ctx = {
      supabase: client,
      companyId: COMPANY_ID,
      userId: EMPLOYER_ID,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('rejects a pending report through the locked decision, with the note, and registers nothing', async () => {
    service.enqueue({ data: { ...claimed, status: 'rejected' } })
    const result = await decide({ decision: 'reject', note: ' Privat inköp ' })
    // Made by this request: the employee is told once.
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'rejected', expense_claim_id: null, decided_now: true } })
    expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
    expect(service.supabase.rpc).toHaveBeenCalledWith(...step('reject', { p_note: 'Privat inköp' }))
    expect(createExpenseClaim).not.toHaveBeenCalled()
  })

  it("says the company's own card paid through the same locked decision, as a reject with its reason, and registers nothing", async () => {
    service.enqueue({ data: { ...claimed, status: 'rejected', decision_reason: 'company_card' } })
    const result = await decide({ decision: 'company_card', note: ' Tack! ' })
    expect(result).toEqual({
      ok: true,
      data: { id: REPORT_ID, status: 'rejected', decision_reason: 'company_card', expense_claim_id: null, decided_now: true },
    })
    expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
    expect(service.supabase.rpc).toHaveBeenCalledWith(...step('company_card', { p_note: 'Tack!' }))
    expect(createExpenseClaim).not.toHaveBeenCalled()
  })

  it('answers a report that was decided meanwhile, or has no receipt, with the refusal of the decision', async () => {
    for (const code of ['EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING', 'EMPLOYEE_EXPENSE_REPORT_OWN']) {
      service.enqueue(refusedBy(code))
      expect(await decide({ decision: 'company_card' })).toEqual({ ok: false, code })
    }
    // Rejected or approved by a colleague, or not readable: the refusal stands.
    for (const read of [{ data: { decision_reason: null } }, { data: null, error: { message: 'boom' } }]) {
      service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_DECIDED'))
      mock.enqueue(read)
      expect(await decide({ decision: 'company_card' })).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
    }
  })

  it('answers the company card said again as it stands, without the mark of having decided', async () => {
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_DECIDED'))
    mock.enqueue({ data: { decision_reason: 'company_card' } })
    expect(await decide({ decision: 'company_card' })).toEqual({
      ok: true,
      data: { id: REPORT_ID, status: 'rejected', decision_reason: 'company_card', expense_claim_id: null },
    })
  })

  it('answers a reject of a report that is being approved with its own refusal', async () => {
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED'))
    expect(await decide({ decision: 'reject' })).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED' })
  })

  it("approving claims first, registers the claim on the member session for the report's employee and receipt, bound to that claim, then approves", async () => {
    reads()
    service.enqueue({ data: claimed })
    registered()
    service.enqueue({ data: approvedRow })
    const result = await decide({ ...approval, note: 'Ok' })
    expect(result).toEqual(approved)
    // Read on the approver's own session, by id and company.
    expect(mock.findCalls('employee_expense_reports', 'eq')).toEqual([
      ['id', REPORT_ID],
      ['company_id', COMPANY_ID],
    ])
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(1, ...step('claim'))
    // What the approver read off the receipt, and the booking input; SEK; the
    // report and the approval claim it is registered under.
    expect(createExpenseClaim).toHaveBeenCalledTimes(1)
    expect(createExpenseClaim).toHaveBeenCalledWith(ctx, {
      description: 'Tågbiljett Stockholm',
      expense_date: '2026-12-06',
      amount: 340,
      vat_amount: 19.25,
      currency: 'SEK',
      expense_account: '5800',
      employee_id: EMPLOYEE_ID,
      document_id: DOCUMENT_ID,
      inbox_item_id: undefined,
      // With the approval's own clock, which the registration asks again before it posts.
      employee_expense_report: { id: REPORT_ID, claimed_at: CLAIMED_AT, stillOnTime: expect.any(Function) },
    })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('approve', { p_note: 'Ok' }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('takes the employee and the receipt from the report, whatever the request says about either', async () => {
    reads()
    service.enqueue({ data: claimed })
    registered()
    service.enqueue({ data: approvedRow })
    await decide({
      ...approval,
      employee_id: '33333333-3333-4333-8333-333333333333',
      document_id: '44444444-4444-4444-8444-444444444444',
      inbox_item_id: '55555555-5555-4555-8555-555555555555',
      claimant_name: 'Någon annan',
      currency: 'EUR',
      employee_expense_report: { id: '66666666-6666-4666-8666-666666666666', claimed_at: 'x' },
    } as never)
    const sent = vi.mocked(createExpenseClaim).mock.calls[0][1]
    expect(sent).toMatchObject({
      employee_id: EMPLOYEE_ID,
      document_id: DOCUMENT_ID,
      currency: 'SEK',
      employee_expense_report: { id: REPORT_ID, claimed_at: CLAIMED_AT },
    })
    expect(sent.inbox_item_id).toBeUndefined()
    expect(sent.claimant_name).toBeUndefined()
  })

  it('registers the claim of someone who is not employed as owed to them by name, and to no employee', async () => {
    reads({ ...found, employee_id: null })
    mock.enqueue({ data: [{ id: REPORT_ID, submitter_id: SUBMITTER_ID }] })
    mock.enqueue({ data: [{ id: SUBMITTER_ID, name: 'Mia Medlem' }] })
    service.enqueue({ data: { ...claimed, employee_id: null } })
    registered()
    service.enqueue({ data: { ...approvedRow, employee_id: null } })
    expect(await decide({ ...approval, claimant_name: 'Någon annan', employee_id: EMPLOYEE_ID } as never)).toEqual(approved)
    const sent = vi.mocked(createExpenseClaim).mock.calls[0][1]
    expect(sent).toMatchObject({ claimant_name: 'Mia Medlem', document_id: DOCUMENT_ID })
    expect(sent.employee_id).toBeUndefined()
  })

  it('holds nothing and registers nothing when who reported it cannot be read', async () => {
    reads({ ...found, employee_id: null })
    mock.enqueue({ data: null, error: { message: 'boom' } })
    expect(await decide(approval)).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    expect(service.supabase.rpc).not.toHaveBeenCalled()
    expect(createExpenseClaim).not.toHaveBeenCalled()
  })

  it('answers 404 for a report the approver cannot read, and asks the database for nothing more', async () => {
    reads(null)
    expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' })
    expect(service.supabase.rpc).not.toHaveBeenCalled()
    expect(createExpenseClaim).not.toHaveBeenCalled()
  })

  it('a claim the schema refuses across its fields never takes the approval claim: the report is not held for it', async () => {
    reads()
    const result = await decide({ ...approval, vat_amount: 340 })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'vat_amount' } })
    expect(result.ok === false && result.messageSv).toBe('Momsen måste vara mindre än totalbeloppet.')
    expect(service.supabase.rpc).not.toHaveBeenCalled()
    expect(createExpenseClaim).not.toHaveBeenCalled()
  })

  it('a report whose receipt is gone is refused by the database with its own answer, not as a claim that does not validate', async () => {
    reads({ ...found, document_id: null })
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING'))
    expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING' })
    expect(createExpenseClaim).not.toHaveBeenCalled()
  })

  it("the reporter's own report is refused before anything is registered", async () => {
    reads()
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_OWN'))
    expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_OWN' })
    expect(createExpenseClaim).not.toHaveBeenCalled()
    expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
  })

  it('a report whose receipt is the underlag of another posted verifikat is refused before it is claimed, and nothing is registered', async () => {
    reads()
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED'))
    expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED' })
    expect(createExpenseClaim).not.toHaveBeenCalled()
    expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
  })

  it('race: the employee withdrew or a colleague rejected first, so nothing is registered', async () => {
    reads()
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_DECIDED'))
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_DECIDED'))
    expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
    expect(createExpenseClaim).not.toHaveBeenCalled()
  })

  it('a refusal of the registration releases the claim, so the report waits again, and comes back as it is', async () => {
    const refusal = { ok: false as const, code: 'PERIOD_LOCKED', details: { date: '2026-12-06', reason: 'lock_date' } }
    reads()
    service.enqueue({ data: claimed })
    vi.mocked(createExpenseClaim).mockResolvedValueOnce(refusal)
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    expect(await decide(approval)).toEqual(refusal)
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    // Never approved after a refusal.
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  describe('one press on a proposed booking (review_shown false)', () => {
    const actor = { type: 'user', id: EMPLOYER_ID }
    beforeEach(() => {
      actorMock.getActor.mockReset().mockReturnValue(actor)
      actorMock.runWithActor.mockReset().mockImplementation((_actor: unknown, fn: () => Promise<unknown>) => fn())
    })

    it('registers the claim as a booking nobody reviewed, with the same input as the form', async () => {
      reads()
      service.enqueue({ data: claimed })
      registered()
      service.enqueue({ data: approvedRow })
      expect(await decide({ ...approval, review_shown: false })).toEqual(approved)
      expect(actorMock.runWithActor).toHaveBeenCalledTimes(1)
      expect(actorMock.runWithActor.mock.calls[0][0]).toEqual({ ...actor, withoutReview: true })
      // The mark is the approval's: the claim's own input never carries it.
      expect(vi.mocked(createExpenseClaim).mock.calls[0][1]).not.toHaveProperty('review_shown')
      expect(vi.mocked(createExpenseClaim).mock.calls[0][1]).toMatchObject({ amount: 340, vat_amount: 19.25, expense_account: '5800' })
    })

    it('an approval made in the form is registered as the person reviewing it', async () => {
      for (const reviewShown of [undefined, true]) {
        reads()
        service.enqueue({ data: claimed })
        registered()
        service.enqueue({ data: approvedRow })
        expect(await decide({ ...approval, review_shown: reviewShown })).toEqual(approved)
      }
      expect(actorMock.runWithActor).not.toHaveBeenCalled()
    })

    it('a booking review rule that stops the one press releases the report and answers its own refusal', async () => {
      reads()
      service.enqueue({ data: claimed })
      vi.mocked(createExpenseClaim).mockResolvedValueOnce({ ok: false, code: 'BOOKING_REVIEW_REQUIRED' })
      service.enqueue({ data: { ...claimed, status: 'pending' } })
      expect(await decide({ ...approval, review_shown: false })).toEqual({ ok: false, code: 'BOOKING_REVIEW_REQUIRED' })
      // Claimed, then released: the report waits again, for the form.
      expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
      expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
    })

    it('registers plainly where no actor is bound (a door without one)', async () => {
      actorMock.getActor.mockReturnValue(undefined)
      reads()
      service.enqueue({ data: claimed })
      registered()
      service.enqueue({ data: approvedRow })
      expect(await decide({ ...approval, review_shown: false })).toEqual(approved)
      expect(actorMock.runWithActor).not.toHaveBeenCalled()
    })
  })

  it('a registration whose answer was lost approves the report: the database releases none that a registered claim names', async () => {
    reads()
    service.enqueue({ data: claimed })
    vi.mocked(createExpenseClaim).mockResolvedValueOnce({ ok: false, code: 'UNKNOWN_ERROR', error: new Error('socket hang up') })
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED'))
    service.enqueue({ data: approvedRow })
    expect(await decide(approval)).toEqual(approved)
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(3, ...step('approve'))
    expect(createExpenseClaim).toHaveBeenCalledTimes(1)
  })

  it("a claim row the database would not take, with the report in someone else's hands by then, says that", async () => {
    reads()
    service.enqueue({ data: claimed })
    vi.mocked(createExpenseClaim).mockResolvedValueOnce({ ok: false, code: 'EXPENSE_CLAIM_SAVE_FAILED' })
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS'))
    expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS' })
  })

  it('any other refusal of the registration is answered as it is, also when the release was refused', async () => {
    const refusal = { ok: false as const, code: 'ACCOUNTS_NOT_IN_CHART' }
    reads()
    service.enqueue({ data: claimed })
    vi.mocked(createExpenseClaim).mockResolvedValueOnce(refusal)
    service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS'))
    expect(await decide(approval)).toEqual(refusal)
  })

  it('registers only within a minute of asking for the claim: past it, nothing is registered and the report is released', async () => {
    const now = vi.spyOn(performance, 'now')
    now.mockReturnValueOnce(1_000)
    reads()
    service.enqueue({ data: claimed })
    now.mockReturnValue(1_000 + APPROVAL_WRITE_WINDOW_MS)
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_APPROVAL_TIMED_OUT' })
    expect(createExpenseClaim).not.toHaveBeenCalled()
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
  })

  it('a registration that throws is a refused one: the report is released and waits again', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    reads()
    service.enqueue({ data: claimed })
    vi.mocked(createExpenseClaim).mockRejectedValueOnce(new Error('connection reset'))
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    expect(await decide(approval)).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    logged.mockRestore()
  })

  it('says the approval ran out of time when the registration stopped itself at the clock, not that the claim could not be saved', async () => {
    const now = vi.spyOn(performance, 'now')
    now.mockReturnValue(1_000)
    reads()
    service.enqueue({ data: claimed })
    vi.mocked(createExpenseClaim).mockImplementationOnce(async () => {
      // The registration asked the clock right before posting, past the window.
      now.mockReturnValue(1_000 + APPROVAL_WRITE_WINDOW_MS)
      return { ok: false, code: 'EXPENSE_CLAIM_SAVE_FAILED' } as never
    })
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_APPROVAL_TIMED_OUT' })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
  })

  describe('a repeated decision', () => {
    it('answers an approved report approved again, with its claim: the first answer never reached the approver', async () => {
      reads({ ...found, status: 'approved' })
      service.enqueue({ data: approvedRow })
      expect(await decide(approval)).toEqual(approved)
      // Nothing is claimed and nothing is registered.
      expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
      expect(service.supabase.rpc).toHaveBeenCalledWith(...step('approve'))
      expect(createExpenseClaim).not.toHaveBeenCalled()
    })

    it('tells anyone else that an approved report is decided: the values they sent were not used', async () => {
      reads({ ...found, status: 'approved' })
      service.enqueue({ data: { ...approvedRow, decided_by: USER_ID } })
      expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
      expect(createExpenseClaim).not.toHaveBeenCalled()
    })

    it('says decided, not in progress, when a colleague approved the report while this one asked for the claim', async () => {
      reads({ ...found, status: 'approving' })
      service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS'))
      service.enqueue({ data: { ...approvedRow, decided_by: USER_ID } })
      expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
    })

    it('tells the person who finishes a colleague\'s registration that it is approved now, with the colleague\'s figures', async () => {
      reads({ ...found, status: 'approving' })
      service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS'))
      // This request made the approval; the database names the colleague, whose registration stands.
      service.enqueue({ data: { ...approvedRow, decided_by: USER_ID, approved_now: true } })
      expect(await decide(approval)).toEqual({ ok: true, data: { ...approved.data, others_figures: true, decided_now: true } })
      expect(createExpenseClaim).not.toHaveBeenCalled()
    })

    it('tells whoever finishes an approval with a used claim that the verifikat is missing, also when the registration was a colleague\'s', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      reads({ ...found, status: 'approving' })
      service.enqueue({ data: { ...claimed, took_over: true, claim_state: 'used' } })
      service.enqueue({ data: { ...approvedRow, claim_state: 'used', decided_by: USER_ID, approved_now: true } })
      expect(await decide(approval)).toEqual({
        ok: true,
        data: { ...approved.data, verifikat_missing: true, others_figures: true, decided_now: true },
      })
      logged.mockRestore()
    })

    it('approves with a claim that was paid out or put on a payslip before its verifikat was posted, and says so in the log', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      reads({ ...found, status: 'approving' })
      service.enqueue({ data: { ...claimed, took_over: true, claim_state: 'used' } })
      service.enqueue({ data: { ...approvedRow, claim_state: 'used' } })
      // Approved, and said to be without its verifikat: never an ordinary success.
      expect(await decide(approval)).toEqual({ ok: true, data: { ...approved.data, verifikat_missing: true } })
      // Nothing new is registered beside the claim that stays.
      expect(createExpenseClaim).not.toHaveBeenCalled()
      expect(logged.mock.calls.map((call) => String(call[0])).join('\n')).toContain('no posted verifikat')
      logged.mockRestore()
    })

    it('answers approved when the report was approved between the read and the claim', async () => {
      reads()
      service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_DECIDED'))
      service.enqueue({ data: approvedRow })
      expect(await decide(approval)).toEqual(approved)
      expect(createExpenseClaim).not.toHaveBeenCalled()
    })

    it('finds the claim an earlier approval registered and approves with it, registering nothing', async () => {
      // The earlier approval's claim lapsed: this one took over and the database says a claim is registered.
      reads({ ...found, status: 'approving' })
      service.enqueue({ data: { ...claimed, took_over: true, claim_state: 'registered' } })
      service.enqueue({ data: approvedRow })
      expect(await decide(approval)).toEqual(approved)
      expect(createExpenseClaim).not.toHaveBeenCalled()
      expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('approve'))
      expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
    })

    it('finishes at once an approval that registered the claim and still holds the report', async () => {
      reads({ ...found, status: 'approving' })
      service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS'))
      service.enqueue({ data: approvedRow })
      expect(await decide(approval)).toEqual(approved)
      expect(createExpenseClaim).not.toHaveBeenCalled()
      expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('approve'))
    })

    it('leaves a report alone while an approval that has registered nothing yet holds it', async () => {
      reads({ ...found, status: 'approving' })
      service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS'))
      service.enqueue(refusedBy('EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED'))
      expect(await decide(approval)).toEqual({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS' })
      expect(createExpenseClaim).not.toHaveBeenCalled()
    })

    it("the holder's own claim taken again registers under its new time: a refusal is corrected and sent again at once", async () => {
      const NEW_CLAIM = '2026-12-07T10:00:30.654321+00:00'
      reads({ ...found, status: 'approving' })
      service.enqueue({ data: { ...claimed, took_over: true, decided_at: NEW_CLAIM } })
      registered()
      service.enqueue({ data: approvedRow })
      expect(await decide(approval)).toEqual(approved)
      expect(vi.mocked(createExpenseClaim).mock.calls[0][1].employee_expense_report).toMatchObject({ id: REPORT_ID, claimed_at: NEW_CLAIM })
    })
  })

  describe('a claim that took over a lapsed one', () => {
    const tookOver = { ...claimed, took_over: true }
    const claimState = (state: string) => service.enqueue({ data: { expense_claim_id: state === 'none' ? null : CLAIM_ID, state } })
    const stateRead = ['employee_expense_report_claim_state', { p_company_id: COMPANY_ID, p_report_id: REPORT_ID }]

    it('is never released: a refused registration leaves the report approving and answers the refusal', async () => {
      const refusal = { ok: false as const, code: 'PERIOD_LOCKED', details: { date: '2026-12-06' } }
      reads({ ...found, status: 'approving' })
      service.enqueue({ data: tookOver })
      vi.mocked(createExpenseClaim).mockResolvedValueOnce(refusal)
      claimState('none')
      expect(await decide(approval)).toEqual(refusal)
      expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...stateRead)
      expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
      expect(service.supabase.rpc).not.toHaveBeenCalledWith(...step('release', { p_claimed_at: CLAIMED_AT }))
    })

    it('approves when a registered claim names the report after all', async () => {
      reads({ ...found, status: 'approving' })
      service.enqueue({ data: tookOver })
      vi.mocked(createExpenseClaim).mockResolvedValueOnce({ ok: false, code: 'EXPENSE_CLAIM_SAVE_FAILED' })
      claimState('registered')
      service.enqueue({ data: approvedRow })
      expect(await decide(approval)).toEqual(approved)
      expect(createExpenseClaim).toHaveBeenCalledTimes(1)
    })

    it('answers the refusal while a claim row without a posted verifikat names the report: nothing is approved on it', async () => {
      const refusal = { ok: false as const, code: 'EXPENSE_CLAIM_SAVE_FAILED' }
      reads({ ...found, status: 'approving' })
      service.enqueue({ data: tookOver })
      vi.mocked(createExpenseClaim).mockResolvedValueOnce(refusal)
      claimState('incomplete')
      expect(await decide(approval)).toEqual(refusal)
      expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
    })
  })
})
