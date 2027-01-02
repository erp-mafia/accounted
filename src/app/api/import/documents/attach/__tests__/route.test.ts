/**
 * Tests for POST /api/import/documents/attach: archives one underlag file and
 * links it to the SIE-migrated verifikat its filename names.
 *
 * The link is irreversible räkenskapsinformation (BFL 7 kap), so the guards
 * matter more than the happy path: the target must belong to the company, and
 * the automatic path must land where the preview said it would.
 */
import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { parseJsonResponse } from '@/tests/helpers'
import { dbError } from '@/lib/errors/db-error'

const PERIOD_OPEN = '44444444-4444-4444-8444-444444444444'
const PERIOD_OTHER = '55555555-5555-4555-8555-555555555555'

const PERIODS = [
  {
    id: PERIOD_OPEN,
    period_start: '2024-01-01',
    period_end: '2024-12-31',
    is_closed: false,
    locked_at: null,
  },
]

const TARGET_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '22222222-2222-4222-8222-222222222222'

const VOUCHER = {
  id: TARGET_ID,
  fiscal_period_id: PERIOD_OPEN,
  entry_date: '2024-03-14',
  description: 'Inköp kontorsmaterial',
  voucher_series: 'A',
  voucher_number: 47,
  source_voucher_series: 'A',
  source_voucher_number: 31,
}

/** The row the tenant-ownership lookup finds, or null for "not this company". */
let targetEntry: Record<string, unknown> | null = null
/** What the ledger holds for the filename's ref, as the plan would see it. */
let vouchers: Record<string, unknown>[] = []
/** Current underlag rows holding the uploaded bytes, as the content check reads them. */
let heldCopies: Record<string, unknown>[] = []
let heldCopiesError: { message: string } | null = null
/** Rows with those bytes on the target whose link a person has struck. */
let struckOnTarget: { id: string; link_struck_at: string }[] = []
/** The other verifikat the target's voucher was booked as, and which of them a person has struck the file from. */
let otherParts: Record<string, unknown>[] = []
let struckOnParts: string[] = []
/** The verifikat that correct one of them: its underlag went along to it. */
let corrections: { id: string; correction_of_id: string }[] = []
/** The verifikat those rows sit on. */
let holderEntries: Record<string, unknown>[] = []
/** Every `.eq()` the route sent, per table, so a test can read what a lookup keyed on. */
let eqFilters: { table: string; column: string; value: unknown }[] = []
/** And the column of every `.in()`. */
let inFilters: string[] = []

const supabase = {
  from(table: string) {
    const among = new Map<string, unknown[]>()
    let seriesWithDigit = false
    let withoutNumber = false
    let columns = ''
    /** Only what was asked for: a part is found by columns that a read can leave out. */
    const asSelected = (row: Record<string, unknown>) =>
      Object.fromEntries(columns.split(', ').filter((column) => column in row).map((column) => [column, row[column]]))

    const result = () => {
      if (seriesWithDigit) return { data: [], error: null }
      if (table === 'sie_imports') return { data: otherParts.length ? [{ id: 'import-1' }] : [], error: null }
      if (table === 'fiscal_periods') return { data: PERIODS, error: null, count: PERIODS.length }
      if (table === 'document_attachments') {
        if (heldCopiesError) return { data: null, error: heldCopiesError }
        const on = among.get('journal_entry_id')
        if (!on) return { data: heldCopies, error: null }
        const struck = [...(on.includes(TARGET_ID) ? struckOnTarget : []),
          ...struckOnParts.filter((id) => on.includes(id)).map((id) => ({ id: `struck-${id}`, link_struck_at: '2024-05-01T10:00:00Z' }))]
        return { data: [...struck, ...heldCopies.filter((copy) => on.includes(copy.journal_entry_id))], error: null }
      }
      if (table === 'journal_entry_rattelse_log') return { data: [], error: null }
      if (withoutNumber) return { data: otherParts.map(asSelected), error: null }
      const corrected = among.get('correction_of_id')
      if (corrected) return { data: corrections.filter((row) => corrected.includes(row.correction_of_id)), error: null }
      const ids = among.get('id')
      if (ids) return { data: [targetEntry, ...holderEntries].filter((row) => row !== null && ids.includes(row.id)).map((row) => asSelected(row!)), error: null }
      return { data: among.size > 0 ? vouchers : [], error: null, count: vouchers.length }
    }

    const chain: Record<string, unknown> = {}
    for (const method of ['not', 'order', 'limit']) {
      chain[method] = () => chain
    }
    chain.select = (selected: string) => {
      columns = selected
      return chain
    }
    chain.is = (column: string) => {
      withoutNumber ||= column === 'source_voucher_number'
      return chain
    }
    chain.eq = (column: string, value: unknown) => {
      eqFilters.push({ table, column, value })
      return chain
    }
    // The plan asks whether the year has a series with a digit, and for the other parts by their text.
    chain.filter = (column: string) => {
      seriesWithDigit ||= column === 'source_voucher_series'
      return chain
    }
    chain.in = (column: string, values: unknown[]) => {
      among.set(column, values)
      inFilters.push(column)
      return chain
    }
    chain.range = () => Promise.resolve(result())
    chain.then = (onFulfilled: (value: unknown) => unknown) =>
      Promise.resolve(result()).then(onFulfilled)
    return chain
  },
}

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

// Guideline mock: no real Supabase client may ever be constructed in a route
// test, even though this suite injects its double through requireAuth.
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(supabase),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const getCompanyRoleMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  getCompanyRole: (...args: unknown[]) => getCompanyRoleMock(...args),
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

const uploadDocumentMock = vi.fn()
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/documents/document-service')>()
  return {
    ...actual,
    uploadDocument: (...args: unknown[]) => uploadDocumentMock(...args),
  }
})

// The service-role Storage client readUploadedFile reads a staged upload with.
const stagedDownload = vi.fn()
const stagedRemove = vi.fn()
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    createServiceClientNoCookies: () => ({
      storage: { from: () => ({ download: stagedDownload, remove: stagedRemove }) },
    }),
  }
})

import { POST } from '../route'

const STAGED_UPLOAD_ID = '33333333-3333-4333-8333-333333333333'

const emptyParams = { params: Promise.resolve({}) }

function makeRequest(options: {
  fileName?: string
  journalEntryId?: string | null
  /** The year the plan was built against, as the wizard echoes it back. */
  declaredPeriodId?: string | null
  override?: boolean
  withFile?: boolean
  mimeType?: string
  /** Sent straight to Storage first: the form carries the reference, not the bytes. */
  staged?: boolean
  /** The other parts of the voucher that the preview named. */
  otherPartIds?: string[]
}) {
  const form = new FormData()
  for (const id of options.otherPartIds ?? []) form.append('other_part_id', id)
  if (options.staged) {
    form.append('upload_id', STAGED_UPLOAD_ID)
    form.append('file_name', options.fileName ?? 'A31_8c2db060.pdf')
    form.append('mime_type', options.mimeType ?? 'application/pdf')
  } else if (options.withFile !== false) {
    form.append(
      'file',
      new File(['%PDF-1.4 underlag'], options.fileName ?? 'A31_8c2db060.pdf', {
        type: options.mimeType ?? 'application/pdf',
      }),
    )
  }
  if (options.journalEntryId !== null) {
    form.append('journal_entry_id', options.journalEntryId ?? TARGET_ID)
  }
  if (options.declaredPeriodId !== null) {
    form.append('fiscal_period_id', options.declaredPeriodId ?? PERIOD_OPEN)
  }
  if (options.override) form.append('override', 'true')

  return new Request('http://localhost:3000/api/import/documents/attach', {
    method: 'POST',
    body: form,
  })
}

describe('POST /api/import/documents/attach', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    targetEntry = { id: TARGET_ID, fiscal_period_id: PERIOD_OPEN, status: 'posted', source_voucher_series: 'A', source_voucher_number: 31 }
    vouchers = [VOUCHER]
    heldCopies = []
    heldCopiesError = null
    struckOnTarget = []
    otherParts = []
    struckOnParts = []
    corrections = []
    holderEntries = []
    eqFilters = []
    inFilters = []
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    getCompanyRoleMock.mockResolvedValue({ ok: true, role: 'owner', companyId: 'company-1' })
    uploadDocumentMock.mockResolvedValue({ id: 'doc-1', file_name: 'A31_8c2db060.pdf' })
  })

  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const res = await POST(makeRequest({}), emptyParams)

    expect(res.status).toBe(401)
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  // The active company switched in another tab after the door let the
  // request in: the document insert is refused by its policy (42501).
  it('answers ACTIVE_COMPANY_CHANGED when the database refuses the session the write', async () => {
    uploadDocumentMock.mockRejectedValueOnce(
      dbError({ code: '42501', message: 'new row violates row-level security policy for table "document_attachments"' }),
    )

    const res = await POST(makeRequest({}), emptyParams)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('ACTIVE_COMPANY_CHANGED')
  })

  it('returns 400 when no file was sent', async () => {
    const res = await POST(makeRequest({ withFile: false }), emptyParams)

    expect(res.status).toBe(400)
  })

  // Cluster B of the 2026-10 replay review: a scan over the 4.5 MB body cap
  // died as a platform 413 in "Koppla underlag". It now arrives staged.
  it('attaches a file staged in Storage through the same checks as an inline one', async () => {
    const bytes = new TextEncoder().encode('%PDF-1.4 large scanned underlag')
    stagedDownload.mockResolvedValue({ data: new Blob([bytes]), error: null })
    stagedRemove.mockResolvedValue({ data: [], error: null })

    const res = await POST(makeRequest({ staged: true }), emptyParams)

    expect(res.status).toBe(200)
    expect(stagedDownload).toHaveBeenCalledWith(
      `documents/company-1/user-1/pending/${STAGED_UPLOAD_ID}_A31_8c2db060.pdf`,
    )
    const [, , , file] = uploadDocumentMock.mock.calls[0]
    expect(file).toEqual(expect.objectContaining({ name: 'A31_8c2db060.pdf', type: 'application/pdf' }))
    expect(new Uint8Array(file.buffer)).toEqual(bytes)
  })

  it('returns 404 when the staged file never reached Storage', async () => {
    stagedDownload.mockResolvedValue({ data: null, error: { message: 'Object not found' } })

    const res = await POST(makeRequest({ staged: true }), emptyParams)

    expect(res.status).toBe(404)
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('returns 400 when journal_entry_id is missing or not a uuid', async () => {
    expect((await POST(makeRequest({ journalEntryId: null }), emptyParams)).status).toBe(400)
    expect((await POST(makeRequest({ journalEntryId: 'A31' }), emptyParams)).status).toBe(400)
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the target entry belongs to another company', async () => {
    targetEntry = null

    const res = await POST(makeRequest({}), emptyParams)

    expect(res.status).toBe(404)
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  describe('a voucher the import booked as one verifikat per month', () => {
    const PARTS = ['66666666-6666-4666-8666-666666666666', '77777777-7777-4777-8777-777777777777']
    const booked = { fiscal_period_id: PERIOD_OPEN, status: 'posted', import_batch_id: 'import-1' }
    beforeEach(() => {
      targetEntry = { ...VOUCHER, ...booked, description: 'Hyra (del 1 av 3)' }
      otherParts = PARTS.map((id, index) => ({ ...VOUCHER, ...booked, id, voucher_number: 90 + index, source_voucher_number: null,
        description: `Hyra (A31 i filen, daterad 2024-03-14, del ${index + 2} av 3)` }))
    })
    const attachedTo = () => uploadDocumentMock.mock.calls.map((call) => call[4].journal_entry_id)
    /** The file as the wizard sends it: with every part its preview named, unless a test says otherwise. */
    const attach = async (options: Parameters<typeof makeRequest>[0] = {}) =>
      parseJsonResponse<{ data: { id: string }; struck_on?: string[]; error?: { code: string } }>(
        await POST(makeRequest({ otherPartIds: PARTS, ...options }), emptyParams))

    it('gets the file on every part, each a document of its own', async () => {
      const { status, body } = await attach()

      expect(status).toBe(200)
      expect(body).toEqual({ data: { id: 'doc-1', file_name: 'A31_8c2db060.pdf' } })
      expect(attachedTo()).toEqual([TARGET_ID, ...PARTS])
      // The same evidence on all, and a key per verifikat: a new run finds the same rows.
      const options = uploadDocumentMock.mock.calls.map((call) => call[4])
      expect(options.map((option) => option.idempotency_key)).toEqual([TARGET_ID, ...PARTS])
      expect(new Set(options.map((option) => JSON.stringify(option.linkBasis))).size).toBe(1)
    })

    it('is completed by a new run where one stopped between the parts, and nothing is attached twice', async () => {
      heldCopies = [TARGET_ID, PARTS[0]].map((id) => ({ id: `doc-${id}`, journal_entry_id: id, link_evidence: null }))

      const { status, body } = await attach()

      expect(status).toBe(200)
      expect(body.data.id).toBe(`doc-${TARGET_ID}`)
      expect(attachedTo()).toEqual([PARTS[1]])
    })

    it('is not refused for the file being on a part of it already, put there by hand', async () => {
      heldCopies = [{ id: 'doc-by-hand', journal_entry_id: PARTS[1], link_evidence: null }]
      holderEntries = [otherParts[1]]

      expect((await attach()).status).toBe(200)
      expect(attachedTo()).toEqual([TARGET_ID, PARTS[0]])
    })

    it.each([
      ['a tab from before the parts were shown', []],
      ['a part the preview did not find', [PARTS[0]]],
      ['a part that is no longer one', [...PARTS, OTHER_ID]],
      ['another verifikat in a part\'s place', [PARTS[0], OTHER_ID]],
    ])('is linked to nothing when the person approved other parts: %s', async (_case, otherPartIds) => {
      const { status, body } = await attach({ otherPartIds })

      expect([status, body.error?.code]).toEqual([409, 'UNDERLAG_PARTS_CHANGED'])
      expect(uploadDocumentMock).not.toHaveBeenCalled()
      // Nor by hand: the person saw the same preview.
      expect((await attach({ otherPartIds, override: true, fileName: 'kvitto.pdf' })).status).toBe(409)
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })

    it('refuses parts for a verifikat that has none, and one that is no id', async () => {
      otherParts = []
      expect((await attach()).body.error?.code).toBe('UNDERLAG_PARTS_CHANGED')
      expect((await attach({ otherPartIds: ['A90'] })).status).toBe(400)
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })

    it('says which part a person has struck the file from, and leaves it off there', async () => {
      struckOnParts = [PARTS[0]]

      const { status, body } = await attach()

      expect([status, body.struck_on]).toEqual([200, ['A90']])
      expect(attachedTo()).toEqual([TARGET_ID, PARTS[1]])
    })

    it('goes on every part by hand too, but back on none it was struck from other than the one that was typed', async () => {
      struckOnTarget = [{ id: 'doc-struck', link_struck_at: '2026-12-01T08:00:00Z' }]
      struckOnParts = [PARTS[0]]

      const { status, body } = await attach({ override: true, fileName: 'kvitto.pdf' })

      expect([status, body.struck_on]).toEqual([200, ['A90']])
      expect(attachedTo()).toEqual([TARGET_ID, PARTS[1]])
      // On the typed one a document of its own beside the struck one.
      const keys = uploadDocumentMock.mock.calls.map((call) => call[4].idempotency_key)
      expect(keys).toEqual([`${TARGET_ID}:after:doc-struck`, PARTS[1]])
    })

    it('says that the file is on some of them when a part does not take it, and that it was not saved when the first does not', async () => {
      uploadDocumentMock.mockResolvedValueOnce({ id: 'doc-1' }).mockRejectedValueOnce(new Error('Storage upload failed'))
      const { status, body } = await attach()
      expect([status, body.error?.code]).toEqual([500, 'UNDERLAG_PARTS_INCOMPLETE'])
      expect(attachedTo()).toEqual([TARGET_ID, PARTS[0]])

      uploadDocumentMock.mockRejectedValueOnce(new Error('Storage upload failed'))
      expect((await attach()).body.error?.code).toBe('DOC_UPLOAD_STORAGE_FAILED')
    })

    it('is completed when a part, and the first, have been corrected since: the file went along to what corrects them', async () => {
      targetEntry = { ...targetEntry, status: 'reversed' }
      otherParts[0].status = 'reversed'
      corrections = [{ id: 'corrects-the-first', correction_of_id: TARGET_ID }, { id: 'corrects-a-part', correction_of_id: PARTS[0] },
        { id: 'corrects-that', correction_of_id: 'corrects-a-part' }]
      heldCopies = ['corrects-the-first', 'corrects-that'].map((id) => ({ id: `doc-${id}`, journal_entry_id: id, link_evidence: null }))
      holderEntries = heldCopies.map(({ journal_entry_id: id }) => ({ ...VOUCHER, id, source_voucher_number: null, status: 'posted' }))

      for (const override of [false, true]) {
        uploadDocumentMock.mockClear()
        const { status, body } = await attach({ override })
        expect([status, body.data?.id]).toEqual([200, 'doc-corrects-the-first'])
        expect(attachedTo()).toEqual([PARTS[1]])
      }
    })
  })

  it('asks for no corrections of a voucher that is one verifikat', async () => {
    targetEntry = { ...VOUCHER, fiscal_period_id: PERIOD_OPEN, status: 'reversed' }
    expect((await POST(makeRequest({}), emptyParams)).status).toBe(200)
    expect(inFilters).not.toContain('correction_of_id')
  })

  it('refuses a target the filename does not resolve to', async () => {
    // The entry exists and is ours, but A31 belongs to a different verifikat:
    // a stale plan in the browser must not scatter underlag permanently.
    vouchers = [{ ...VOUCHER, id: OTHER_ID }]

    const res = await POST(makeRequest({}), emptyParams)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('UNDERLAG_REF_MISMATCH')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('resolves the basename when the browser sends a folder-relative multipart filename', async () => {
    // Chrome fills the multipart `filename` with webkitRelativePath for files
    // picked through a folder selection, so the server sees the Fortnox export
    // tree (<year>/<month>/<type>/<file>) while the preview, built from
    // File.name, saw only the basename. The check must run on the name the
    // user reviewed, and the archived document must carry that name, not the
    // path. Long exporter suffixes after the ref are part of the same shape.
    const res = await POST(
      makeRequest({
        fileName:
          '2026/06/Leverantörsfakturor/A31_90493_62864442_Hetzner_2026-05-13_089000921156.pdf',
      }),
      emptyParams,
    )

    expect(res.status).toBe(200)
    const [, , , file] = uploadDocumentMock.mock.calls[0]
    expect(file).toMatchObject({
      name: 'A31_90493_62864442_Hetzner_2026-05-13_089000921156.pdf',
    })
  })

  it('still refuses a folder-relative filename whose basename points elsewhere', async () => {
    // Normalizing the path must not loosen the guard: the basename is checked
    // exactly as a bare filename would be.
    vouchers = [{ ...VOUCHER, id: OTHER_ID }]

    const res = await POST(
      makeRequest({ fileName: '2026/06/Leverantörsfakturor/A31_kvitto.pdf' }),
      emptyParams,
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('UNDERLAG_REF_MISMATCH')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('attaches several underlag to the same verifikat, one request each', async () => {
    // Fortnox exports one file per attachment, so a verifikat with six
    // receipts is six files sharing a prefix. Each lands on the same target
    // under the same entry-scoped idempotency key; the content hash keeps
    // them apart as separate documents.
    for (const fileName of ['A31_90470_1_faktura.pdf', 'A31_90470_2_kvitto.pdf']) {
      expect((await POST(makeRequest({ fileName }), emptyParams)).status).toBe(200)
    }

    expect(uploadDocumentMock).toHaveBeenCalledTimes(2)
    for (const call of uploadDocumentMock.mock.calls) {
      expect(call[4]).toMatchObject({ journal_entry_id: TARGET_ID, idempotency_key: TARGET_ID })
    }
  })

  it('returns 400 when the declared fiscal year is missing or not a uuid', async () => {
    expect((await POST(makeRequest({ declaredPeriodId: null }), emptyParams)).status).toBe(400)
    expect((await POST(makeRequest({ declaredPeriodId: '2024' }), emptyParams)).status).toBe(400)
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('refuses a target outside the fiscal year the batch declared', async () => {
    // The user reviewed a plan for one year; this target lives in another.
    // Nothing about the filename can make that acceptable.
    const res = await POST(makeRequest({ declaredPeriodId: PERIOD_OTHER }), emptyParams)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('UNDERLAG_PERIOD_MISMATCH')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('enforces the declared year even on a manual override', async () => {
    // An override is a statement about WHICH verifikat, never about which
    // year, so it must not widen the batch across fiscal years.
    const res = await POST(
      makeRequest({ declaredPeriodId: PERIOD_OTHER, override: true, fileName: 'kvitto.pdf' }),
      emptyParams,
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('UNDERLAG_PERIOD_MISMATCH')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('explains a target that never came from a SIE import', async () => {
    targetEntry = { id: TARGET_ID, fiscal_period_id: PERIOD_OPEN, status: 'posted', source_voucher_series: null, source_voucher_number: null }

    const res = await POST(makeRequest({}), emptyParams)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('UNDERLAG_ENTRY_NOT_MIGRATED')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('refuses a target that is not posted, overrides included', async () => {
    // The SIE import posts entries inside its own transaction, so a draft with
    // a source ref should be unreachable. This route does not lean on an
    // invariant enforced in another file: underlag references a verifikation
    // (BFL 5 kap 6-7 §), so the target must BE one.
    targetEntry = { ...targetEntry!, status: 'draft' }

    const auto = await POST(makeRequest({}), emptyParams)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(auto)
    expect(status).toBe(409)
    expect(body.error.code).toBe('UNDERLAG_ENTRY_NOT_POSTED')

    const overridden = await POST(
      makeRequest({ fileName: 'kvitto ica.pdf', override: true }),
      emptyParams,
    )
    expect(overridden.status).toBe(409)
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('accepts a REVERSED target: a storno original keeps its underlag', async () => {
    targetEntry = { ...targetEntry!, status: 'reversed' }

    const res = await POST(makeRequest({}), emptyParams)

    expect(res.status).toBe(200)
    expect(uploadDocumentMock).toHaveBeenCalledOnce()
  })

  it('refuses an override for a filename that resolves to a DIFFERENT target', async () => {
    // The server honors override only for filenames it leaves to a person. A31.pdf
    // resolves cleanly to another verifikat, so a lying client cannot use
    // override to scatter it.
    vouchers = [{ ...VOUCHER, id: OTHER_ID }]

    const res = await POST(makeRequest({ override: true }), emptyParams)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('UNDERLAG_REF_MISMATCH')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('allows a manual assignment of a bare-number filename whose number finds another verifikat', async () => {
    // The number may be the supplier invoice's own, not a verifikat's.
    vouchers = [{ ...VOUCHER, id: OTHER_ID }]
    const fileName = `${VOUCHER.source_voucher_number}_12345678_faktura.pdf`

    const byName = await POST(makeRequest({ fileName }), emptyParams)
    expect(byName.status).toBe(409)
    expect(uploadDocumentMock).not.toHaveBeenCalled()

    const byHand = await POST(makeRequest({ fileName, override: true }), emptyParams)
    expect(byHand.status).toBe(200)
    expect(uploadDocumentMock.mock.calls[0][4]).toMatchObject({ journal_entry_id: TARGET_ID, linkBasis: { link_basis: 'user_confirmed' } })
  })

  it('allows an explicit manual assignment to skip the filename check', async () => {
    targetEntry = { id: TARGET_ID, fiscal_period_id: PERIOD_OPEN, status: 'posted', source_voucher_series: null, source_voucher_number: null }

    const res = await POST(
      makeRequest({ fileName: 'kvitto ica.pdf', override: true }),
      emptyParams,
    )

    expect(res.status).toBe(200)
    expect(uploadDocumentMock).toHaveBeenCalledOnce()
  })

  it('archives and links the file, scoping idempotency to the verifikat', async () => {
    const res = await POST(makeRequest({}), emptyParams)
    const { status, body } = await parseJsonResponse<{ data: { id: string } }>(res)

    expect(status).toBe(200)
    expect(body.data.id).toBe('doc-1')

    const [, userId, companyId, file, metadata] = uploadDocumentMock.mock.calls[0]
    expect(userId).toBe('user-1')
    expect(companyId).toBe('company-1')
    expect(file).toMatchObject({ name: 'A31_8c2db060.pdf', type: 'application/pdf' })
    expect(metadata).toMatchObject({
      journal_entry_id: TARGET_ID,
      // The same bytes the export lists under another verifikat too archive
      // separately there, so the key is the entry, not the bytes.
      idempotency_key: TARGET_ID,
      upload_source: 'file_upload',
      // The verifikat is already booked: no per-file model pass (#2188).
      extractionOwner: 'none',
    })
  })

  describe('a file whose bytes are already underlag on another verifikat', () => {
    /** sha256 of the bytes makeRequest uploads. */
    const UPLOADED_HASH = createHash('sha256').update('%PDF-1.4 underlag').digest('hex')

    /** A31 of the other year: the verifikat the file's own name meant. */
    const OTHER_YEAR_A31 = {
      id: OTHER_ID,
      fiscal_period_id: PERIOD_OTHER,
      entry_date: '2023-03-14',
      voucher_series: 'A',
      voucher_number: 12,
      source_voucher_series: 'A',
      source_voucher_number: 31,
    }

    it('refuses it and names the verifikat that holds it: a folder with files from two fiscal years', async () => {
      // The reported case. Numbering restarts every year and a filename carries
      // no year, so A31 from the other year's export resolves to A31 of the
      // year picked. The provider migration had already carried the file onto
      // its own verifikat, and the second link would have been permanent.
      targetEntry = { ...targetEntry!, entry_date: '2024-03-14', voucher_series: 'A', voucher_number: 47 }
      heldCopies = [
        { id: 'doc-held', journal_entry_id: OTHER_ID, link_evidence: { source_system: 'fortnox' }, created_at: '2026-11-29T08:00:00Z' },
      ]
      holderEntries = [OTHER_YEAR_A31]

      const res = await POST(makeRequest({}), emptyParams)
      const { status, body } = await parseJsonResponse<{
        error: { code: string; message: string; message_en: string; details: Record<string, unknown> }
      }>(res)

      expect(status).toBe(409)
      expect(body.error.code).toBe('UNDERLAG_ALREADY_ELSEWHERE')
      // Both verifikat, with their dates: the years are what tell them apart.
      expect(body.error.message).toBe(
        'Filen är redan underlag på verifikation A12 (2023-03-14) och kopplas därför inte till A47 (2024-03-14). ' +
          'Hör filen till båda, öppna A47 och lägg till filen med Lägg till underlag.',
      )
      // What the wizard shows on the file's row, and an English reader gets the named sentence too.
      expect(getErrorMessage(body)).toBe(body.error.message)
      expect(body.error.message_en).toContain('verifikat A12 (2023-03-14), so it was not attached to A47 (2024-03-14)')
      expect(getErrorMessage(body, { locale: 'en' })).toBe(body.error.message_en)
      expect(body.error.details).toMatchObject({
        voucher: 'A12',
        journal_entry_id: OTHER_ID,
        entry_date: '2023-03-14',
        document_id: 'doc-held',
      })
      expect(uploadDocumentMock).not.toHaveBeenCalled()
      // The check reads the bytes that arrived, inside the company.
      const keyedOn = eqFilters.filter((f) => f.table === 'document_attachments')
      expect(keyedOn).toEqual(
        expect.arrayContaining([
          { table: 'document_attachments', column: 'company_id', value: 'company-1' },
          { table: 'document_attachments', column: 'sha256_hash', value: UPLOADED_HASH },
          { table: 'document_attachments', column: 'is_current_version', value: true },
        ]),
      )
    })

    it('refuses the same number in another year when this import placed it there too', async () => {
      heldCopies = [
        {
          id: 'doc-held',
          journal_entry_id: OTHER_ID,
          link_evidence: { rule_id: 'underlag_filename_reference', reference: 'A31_8c2db060.pdf' },
          created_at: '2026-11-29T08:00:00Z',
        },
      ]
      holderEntries = [OTHER_YEAR_A31]

      const res = await POST(makeRequest({}), emptyParams)
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

      expect(status).toBe(409)
      expect(body.error.code).toBe('UNDERLAG_ALREADY_ELSEWHERE')
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })

    it('refuses a bare supplier invoice number whose bytes this import already put on their verifikat', async () => {
      // 42_y.pdf names supplier invoice 42, not a verifikat: confirmed against
      // A42, while the same invoice already sits on D17 from D17_x.pdf.
      targetEntry = { ...targetEntry!, source_voucher_number: 42 }
      vouchers = [{ ...VOUCHER, source_voucher_number: 42 }]
      heldCopies = [
        {
          id: 'doc-held',
          journal_entry_id: OTHER_ID,
          link_evidence: { rule_id: 'underlag_filename_reference', reference: 'D17_x.pdf' },
          created_at: '2026-11-29T08:00:00Z',
        },
      ]
      holderEntries = [{ ...OTHER_YEAR_A31, fiscal_period_id: PERIOD_OPEN, source_voucher_series: 'D', source_voucher_number: 17 }]

      const res = await POST(makeRequest({ fileName: '42_y.pdf' }), emptyParams)
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

      expect(status).toBe(409)
      expect(body.error.code).toBe('UNDERLAG_ALREADY_ELSEWHERE')
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })

    it('still attaches a file the export lists under two verifikat, such as an invoice and its payment', async () => {
      // The old system had the file on A57 too and exported it once per
      // verifikat, each copy named after its own: both are its word.
      heldCopies = [
        {
          id: 'doc-held',
          journal_entry_id: OTHER_ID,
          link_evidence: { rule_id: 'underlag_filename_reference', reference: 'A57_8c2db060.pdf' },
          created_at: '2026-11-29T08:00:00Z',
        },
      ]
      holderEntries = [{ ...OTHER_YEAR_A31, fiscal_period_id: PERIOD_OPEN, entry_date: '2024-04-02', source_voucher_number: 57 }]

      const res = await POST(makeRequest({}), emptyParams)

      expect(res.status).toBe(200)
      expect(uploadDocumentMock).toHaveBeenCalledOnce()
    })

    it('answers with the row already there when the bytes are on this very verifikat, by name or by hand', async () => {
      // A re-run of the same import, or a file that came there another way (a
      // struck link's copy): a second row would be the same underlag twice.
      heldCopies = [
        { id: 'doc-here', journal_entry_id: TARGET_ID, link_evidence: { rule_id: 'underlag_filename_reference' }, created_at: '2026-11-29T07:00:00Z' },
        { id: 'doc-held', journal_entry_id: OTHER_ID, link_evidence: { source_system: 'fortnox' }, created_at: '2026-11-29T08:00:00Z' },
      ]
      holderEntries = [OTHER_YEAR_A31]

      for (const request of [{}, { fileName: 'kvitto ica.pdf', override: true }]) {
        const { status, body } = await parseJsonResponse<{ data: { id: string } }>(await POST(makeRequest(request), emptyParams))
        expect(status).toBe(200)
        expect(body.data.id).toBe('doc-here')
      }
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })

    it('refuses a file placed by hand whose bytes the import already put on another verifikat', async () => {
      // A hand-picked target is the person's word about which verifikat,
      // made without knowing the file already has one.
      targetEntry = { id: TARGET_ID, fiscal_period_id: PERIOD_OPEN, status: 'posted', source_voucher_series: null, source_voucher_number: null }
      heldCopies = [
        {
          id: 'doc-held',
          journal_entry_id: OTHER_ID,
          link_evidence: { rule_id: 'underlag_filename_reference', reference: 'A57_8c2db060.pdf' },
          created_at: '2026-11-29T08:00:00Z',
        },
      ]
      holderEntries = [{ ...OTHER_YEAR_A31, fiscal_period_id: PERIOD_OPEN, source_voucher_number: 57 }]

      const res = await POST(makeRequest({ fileName: 'kvitto ica.pdf', override: true }), emptyParams)
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

      expect(status).toBe(409)
      expect(body.error.code).toBe('UNDERLAG_ALREADY_ELSEWHERE')
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })

    it('puts a file back where its link was struck only when a person places it there by hand', async () => {
      // On the plain key the upload answers with the struck row, and the file
      // reads as attached while the verifikat has no underlag.
      struckOnTarget = [{ id: 'doc-struck', link_struck_at: '2026-12-01T08:00:00Z' }]

      const byName = await parseJsonResponse<{ error: { code: string; message: string } }>(await POST(makeRequest({}), emptyParams))
      expect(byName.status).toBe(409)
      expect(byName.body.error.code).toBe('DOC_STRIKE_ALREADY_STRUCK')
      expect(byName.body.error.message).toContain('kopplades inte')
      expect(uploadDocumentMock).not.toHaveBeenCalled()

      const byHand = await POST(makeRequest({ fileName: 'kvitto ica.pdf', override: true }), emptyParams)
      expect(byHand.status).toBe(200)
      expect(uploadDocumentMock.mock.calls[0][4]).toMatchObject({ idempotency_key: `${TARGET_ID}:after:doc-struck` })
    })

    it('attaches nothing when the content lookup fails', async () => {
      heldCopiesError = { message: 'connection reset' }

      const res = await POST(makeRequest({}), emptyParams)
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

      expect(status).toBe(500)
      expect(body.error.code).toBe('DOC_LINK_FAILED')
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })
  })

  it('maps the period-lock trigger to a usable error instead of a 500', async () => {
    uploadDocumentMock.mockRejectedValue(
      new Error('Cannot attach documents to entries in a locked/closed fiscal period'),
    )

    const res = await POST(makeRequest({}), emptyParams)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('DOC_UPLOAD_PERIOD_LOCKED')
  })

  it('does not leak storage internals when the archive write fails', async () => {
    uploadDocumentMock.mockRejectedValue(new Error('bucket s3://internal-prod-bucket exploded'))

    const res = await POST(makeRequest({}), emptyParams)
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      res,
    )

    expect(status).toBe(500)
    expect(body.error.code).toBe('DOC_UPLOAD_STORAGE_FAILED')
    expect(body.error.message).not.toContain('internal-prod-bucket')
  })
})
