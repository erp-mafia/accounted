import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { StorageApiError, type SupabaseClient } from '@supabase/supabase-js'

import { resolveConsent } from '@/lib/providers/resolve-consent'
import {
  fetchBokioUploads,
  fetchBokioVoucherIndex,
  downloadBokioUpload,
  downloadBokioSalesDocumentPdf,
  type BokioVoucherRef,
} from '@/lib/providers/bokio/attachments'
import { FortnoxApiError } from '@/lib/providers/fortnox/client'
import {
  downloadFortnoxArchiveFile,
  fetchFortnoxFileConnections,
  fetchFortnoxFinancialYears,
  fetchFortnoxInvoiceBookingVoucher,
  fetchFortnoxInvoicePreview,
  fetchFortnoxSupplierInvoiceFileConnections,
  type FortnoxFileConnection,
  type FortnoxFinancialYear,
} from '@/lib/providers/fortnox/attachments'
import {
  uploadDocument,
  computeSHA256,
  deleteDocument,
  detectFileMagic,
  isArchivedForOwnJournalEntry,
} from '@/lib/core/documents/document-service'
import {
  fetchInvoicesWithImportedCopy,
  recordImportedInvoiceDelivery,
} from '@/lib/invoices/invoice-deliveries'
import { BokioApiError } from '@/lib/providers/bokio/client'
import { VismaApiError } from '@/lib/providers/visma/client'
import { fetchVismaInvoicePdf, VismaFileDownloadError } from '@/lib/providers/visma/attachments'
import { ProviderCallError } from '@/lib/providers/with-provider-call'
import {
  FortnoxDocumentScopesRequiredError,
  importProviderDocuments,
  ProviderConnectionRefusedError,
} from '../lib/import-documents'
import { MAX_FAILED_SAMPLES } from '../lib/document-import-run'
import { ExecutionBudgetExceeded, withExecutionDeadline } from '@/lib/http/execution-budget'
import { dbError } from '@/lib/errors/db-error'
import { isOutage } from '@/lib/errors/outage'
import { receiptImage } from '@/tests/fixtures/receipt-images'

// The Bokio client is constructed but never called directly (the attachments
// module is mocked), so a bare stub avoids touching real config/rate-limiter.
// The error class stays real: a refused Bokio token is told apart by it.
vi.mock('@/lib/providers/bokio/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/providers/bokio/client')>()
  return { ...actual, BokioClient: class {} }
})
vi.mock('@/lib/providers/fortnox/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/providers/fortnox/client')>()
  return { ...actual, FortnoxClient: class {} }
})
vi.mock('@/lib/providers/visma/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/providers/visma/client')>()
  return { ...actual, VismaClient: class {} }
})
vi.mock('@/lib/providers/visma/attachments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/providers/visma/attachments')>()
  return { ...actual, fetchVismaInvoicePdf: vi.fn() }
})
vi.mock('@/lib/providers/resolve-consent', () => ({ resolveConsent: vi.fn() }))
vi.mock('@/lib/providers/bokio/attachments', () => ({
  fetchBokioUploads: vi.fn(),
  fetchBokioVoucherIndex: vi.fn(),
  downloadBokioUpload: vi.fn(),
  downloadBokioSalesDocumentPdf: vi.fn(),
}))
vi.mock('@/lib/providers/fortnox/attachments', () => ({
  fetchFortnoxFinancialYears: vi.fn(),
  fetchFortnoxFileConnections: vi.fn(),
  downloadFortnoxArchiveFile: vi.fn(),
  // Supplier-invoice files have their own suite against Fortnox HTTP shapes
  // (import-documents-fortnox-supplier-invoices.test.ts); here the register is empty.
  fetchFortnoxSupplierInvoiceFileConnections: vi.fn(async () => []),
  fetchFortnoxSupplierInvoiceBookings: vi.fn(async () => new Map()),
  fetchFortnoxSupplierInvoiceBookingVoucher: vi.fn(async () => null),
  fetchFortnoxInvoiceBookingVoucher: vi.fn(async () => null),
  fetchFortnoxInvoicePreview: vi.fn(),
}))
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  fetchInvoicesWithImportedCopy: vi.fn(async () => new Set()),
  recordImportedInvoiceDelivery: vi.fn(),
}))
const { mockRecordDocumentArrival } = vi.hoisted(() => ({ mockRecordDocumentArrival: vi.fn() }))
vi.mock('@/lib/intake/arrivals', () => ({ recordDocumentArrival: mockRecordDocumentArrival }))
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: vi.fn(),
  computeSHA256: vi.fn(),
  deleteDocument: vi.fn(),
  detectFileMagic: vi.fn(),
  isArchivedForOwnJournalEntry: vi.fn(),
  // The content check is import-documents-file-types.test.ts's, against the real archive.
  validateDocumentMagicBytes: () => null,
  resolveStoredMimeType: (_bytes: ArrayBuffer, type: string | undefined) => type ?? null,
  ALLOWED_DOCUMENT_TYPES: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'],
}))

const mockResolveConsent = vi.mocked(resolveConsent)
const mockFetchUploads = vi.mocked(fetchBokioUploads)
const mockFetchVoucherIndex = vi.mocked(fetchBokioVoucherIndex)
const mockDownload = vi.mocked(downloadBokioUpload)
const mockFetchFortnoxFinancialYears = vi.mocked(fetchFortnoxFinancialYears)
const mockFetchFortnoxFileConnections = vi.mocked(fetchFortnoxFileConnections)
const mockDownloadFortnoxArchiveFile = vi.mocked(downloadFortnoxArchiveFile)
const mockUpload = vi.mocked(uploadDocument)
const mockSha256 = vi.mocked(computeSHA256)
const mockDetectMagic = vi.mocked(detectFileMagic)
const mockArchivedForOwnEntry = vi.mocked(isArchivedForOwnJournalEntry)
const mockInvoiceBookingVoucher = vi.mocked(fetchFortnoxInvoiceBookingVoucher)
const mockInvoicePreview = vi.mocked(fetchFortnoxInvoicePreview)
const mockDeleteDocument = vi.mocked(deleteDocument)
const mockInvoicesWithImportedCopy = vi.mocked(fetchInvoicesWithImportedCopy)
const mockRecordImportedDelivery = vi.mocked(recordImportedInvoiceDelivery)
const mockVismaInvoicePdf = vi.mocked(fetchVismaInvoicePdf)
const mockBokioSalesDocumentPdf = vi.mocked(downloadBokioSalesDocumentPdf)

const COMPANY = 'company-1'
const USER = 'user-1'

/**
 * Supabase mock whose chained `.range()` (an offset page) or `.limit()` (a
 * keyset page) resolves to the rows for that table. Fewer rows than a page,
 * so a read ends at its first page. `.maybeSingle()` answers the row with
 * the id asked for, read when it is asked.
 */
function rangeMockSupabase(byTable: Record<string, unknown[]>): SupabaseClient {
  const builder = (table: string) => {
    let id: unknown
    const node = {
      select: () => node,
      eq: vi.fn((column: string, value: unknown) => {
        if (column === 'id') id = value
        return node
      }),
      maybeSingle: () =>
        Promise.resolve({
          data: (byTable[table] ?? []).find((row) => (row as { id?: unknown }).id === id) ?? null,
          error: null,
        }),
      gt: () => node,
      not: () => node,
      in: () => node,
      or: () => node,
      order: () => node,
      range: () => Promise.resolve({ data: byTable[table] ?? [], error: null }),
      limit: () => Promise.resolve({ data: byTable[table] ?? [], error: null }),
    }
    return node
  }
  return { from: vi.fn((table: string) => builder(table)), rpc: vi.fn().mockResolvedValue({ data: null, error: null }) } as unknown as SupabaseClient
}

function bytesOf(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer
}

/**
 * What uploadDocument throws once the session's active company is another
 * than the run's: document_attachments_insert refuses the row, and the
 * SQLSTATE is kept (dbError), as the production log recorded it.
 */
function refusedByInsertPolicy(): Error {
  return dbError(
    { code: '42501', message: 'new row violates row-level security policy for table "document_attachments"' },
    'Failed to create document record',
  )
}

/**
 * What uploadDocument throws while an SIE import in the company holds the
 * verifikat's fiscal year row: guard_sie_held_attachment's FOR SHARE NOWAIT
 * gives up at once (55P03), the code kept by dbError, as production logged it.
 */
function refusedByHeldPeriodRow(): Error {
  return dbError(HELD_PERIOD_ROW, 'Failed to create document record')
}
const HELD_PERIOD_ROW = { code: '55P03', message: 'could not obtain lock on row in relation "fiscal_periods"' }

/** What uploadDocument throws while storage has no database connection left, as the production log recorded it. */
function storageWithoutConnections(): Error {
  const answer = new StorageApiError('Too many connections issued to the database', 429, '429')
  return new Error(`Failed to upload document: ${answer.message}`, { cause: answer })
}

/** What uploadDocument throws when the insert got no answer: PostgREST's error without a code or a message. */
function insertWithoutAnswer(): Error {
  return dbError({ message: '' }, 'Failed to create document record')
}

const UPLOAD_CONFLICT = { data: null, error: { message: 'BOKIO_UPLOAD_IDENTITY_CONFLICT', code: 'P0001' } }

/**
 * record_bokio_upload as the database runs it for an upload an earlier run
 * recorded: that same document again is accepted while it is on a verifikat
 * (refused as invalid once its link is gone), any other is refused.
 */
function keepsRecordedDocument(supabase: SupabaseClient, recordedDocumentId: string, opts: { unlinked?: boolean } = {}) {
  vi.mocked(supabase.rpc).mockImplementation((async (_fn: string, args: { p_document_id: string }) =>
    args.p_document_id !== recordedDocumentId
      ? UPLOAD_CONFLICT
      : opts.unlinked
        ? { data: null, error: { message: 'BOKIO_UPLOAD_INVALID', code: 'P0001' } }
        : { data: null, error: null }) as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  // Default: a Bokio consent.
  mockResolveConsent.mockResolvedValue({
    consent: { provider: 'bokio' },
    accessToken: 'tok',
    providerCompanyId: 'bokio-co',
  } as never)
  // Default: sha256 derived from the bytes so dedup is deterministic.
  mockSha256.mockImplementation(async (buf: ArrayBuffer) => 'sha-' + Buffer.from(buf).toString('utf8'))
  // Default: no recognisable signature, so the declared contentType is used.
  mockDetectMagic.mockReturnValue(null)
  mockUpload.mockResolvedValue({ id: 'doc-1' } as never)
  // Default: no existing document was archived by this import.
  mockArchivedForOwnEntry.mockResolvedValue(false)
})

// A receipt linked to Bokio entry "V33", dated inside FY2021.
const VOUCHER_REF: BokioVoucherRef = { series: 'V', number: 33, date: '2021-03-01' }
// Every row carries the lock columns, as fetchFiscalPeriods selects them:
// a row without them would read as locked under the trigger's predicate.
type PeriodFixture = { id: string; period_start: string; period_end: string; is_closed: boolean; locked_at: string | null }
const PERIODS: PeriodFixture[] = [
  { id: 'fp-2021', period_start: '2021-02-04', period_end: '2021-12-31', is_closed: false, locked_at: null },
]
const GNUBOK_VOUCHERS = [
  { id: 'je-1', fiscal_period_id: 'fp-2021', entry_date: '2021-03-01', source_voucher_series: 'V', source_voucher_number: 33 },
]
const UPLOAD = { id: 'up-1', description: 'Kvitto', contentType: 'application/pdf', journalEntryId: 'bokio-je-1' }
const FORTNOX_YEAR: FortnoxFinancialYear = {
  id: 3,
  fromDate: '2021-02-04',
  toDate: '2021-12-31',
}
const FORTNOX_CONNECTION: FortnoxFileConnection = {
  fileId: 'fortnox-file-1',
  name: 'kvitto.pdf',
  series: 'A',
  number: 12,
  financialYearId: 3,
}

interface ExistingAttachment {
  id: string
  sha256_hash: string
  journal_entry_id: string | null
  upload_source?: string | null
}

function wireBokio(
  opts: { existingAttachments?: ExistingAttachment[]; voucherRef?: BokioVoucherRef; periods?: PeriodFixture[]; archivedUploads?: { source_id: string; target_id: string }[] } = {},
) {
  mockFetchUploads.mockResolvedValue([UPLOAD] as never)
  mockFetchVoucherIndex.mockResolvedValue(new Map([['bokio-je-1', opts.voucherRef ?? VOUCHER_REF]]))
  mockDownload.mockResolvedValue({ bytes: bytesOf('PDFBYTES'), contentType: 'application/octet-stream' })
  return rangeMockSupabase({
    fiscal_periods: opts.periods ?? PERIODS,
    journal_entries: GNUBOK_VOUCHERS,
    document_attachments: opts.existingAttachments ?? [],
    migration_source_records: opts.archivedUploads ?? [],
  })
}

function wireFortnox(
  opts: {
    years?: FortnoxFinancialYear[]
    connections?: FortnoxFileConnection[]
    periods?: typeof PERIODS
    vouchers?: typeof GNUBOK_VOUCHERS
    providerCompanyId?: string
    existingAttachments?: ExistingAttachment[]
    /** What earlier runs' arrivals say: the document each Fortnox file was stored as. */
    arrivals?: { source_ref: string; attachment_id: string | null }[]
  } = {},
) {
  mockResolveConsent.mockResolvedValue({
    consent: { provider: 'fortnox' },
    accessToken: 'fortnox-token',
    providerCompanyId: opts.providerCompanyId,
  } as never)
  mockFetchFortnoxFinancialYears.mockResolvedValue(opts.years ?? [FORTNOX_YEAR])
  mockFetchFortnoxFileConnections.mockResolvedValue(
    opts.connections ?? [FORTNOX_CONNECTION],
  )
  mockDownloadFortnoxArchiveFile.mockResolvedValue({
    bytes: bytesOf('FORTNOX-PDF'),
    contentType: 'application/pdf',
  })
  return rangeMockSupabase({
    fiscal_periods: opts.periods ?? PERIODS,
    journal_entries:
      opts.vouchers ??
      [
        {
          id: 'je-1',
          fiscal_period_id: 'fp-2021',
          entry_date: '2021-03-01',
          source_voucher_series: 'A',
          source_voucher_number: 12,
        },
      ],
    document_attachments: opts.existingAttachments ?? [],
    arrivals: opts.arrivals ?? [],
  })
}

describe('importProviderDocuments', () => {
  it('resolves a receipt to its verifikat and archives it linked via upload_source=api', async () => {
    const supabase = wireBokio()

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ provider: 'bokio', scanned: 1, linked: 1, skipped: 0, unmatched: 0, failed: 0 })
    expect(mockUpload).toHaveBeenCalledTimes(1)
    const [, userId, companyId, file, metadata] = mockUpload.mock.calls[0]
    expect(userId).toBe(USER)
    expect(companyId).toBe(COMPANY)
    expect(file).toMatchObject({ name: 'Kvitto.pdf', type: 'application/pdf' })
    // extractionOwner 'none': the file arrives linked to its posted
    // verifikat, so no paid model pass (it was the inline extraction that
    // blew the hosted function budget on a 113-file import).
    expect(metadata).toEqual({
      upload_source: 'api',
      journal_entry_id: 'je-1',
      linkBasis: { link_basis: 'import_carried_over', link_evidence: { source_system: 'provider_migration' } },
      idempotency_key: 'je-1',
      extractionOwner: 'none',
    })
    expect(result).toMatchObject({ total: 1, partial: false, nextCursor: null })
    // How it came in: a 'migration' arrival pointing at the archived document.
    expect(mockRecordDocumentArrival).toHaveBeenCalledWith(supabase, {
      companyId: COMPANY,
      source: 'migration',
      documentId: 'doc-1',
      fetchedBy: { type: 'user', user_id: USER, label: 'bokio-migration' },
      sourceMeta: { provider: 'bokio', provider_attachment_id: 'up-1', journal_entry_id: 'je-1' },
    })
  })

  it('skips a receipt already archived on the same verifikat (sha256 + journal entry idempotency)', async () => {
    const supabase = wireBokio({
      existingAttachments: [
        { id: 'existing-doc', sha256_hash: 'sha-PDFBYTES', journal_entry_id: 'je-1', upload_source: 'api' },
      ],
    })
    mockArchivedForOwnEntry.mockResolvedValue(true)

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ scanned: 1, linked: 0, skipped: 1 })
    expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', {
      p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'existing-doc',
    })
    expect(mockDownload).toHaveBeenCalledTimes(1)
    expect(mockUpload).not.toHaveBeenCalled()
    expect(mockRecordDocumentArrival).not.toHaveBeenCalled()
  })

  describe('a Bokio upload an earlier run recorded against its file', () => {
    const ARCHIVED = { id: 'earlier-doc', sha256_hash: 'sha-PDFBYTES', journal_entry_id: 'je-1', upload_source: 'api' }
    const rateLimited = () => new BokioApiError('Bokio API error: 429 Too Many Requests', 429, '')

    function wireRecorded(
      opts: { existing?: ExistingAttachment[]; periods?: PeriodFixture[]; vouchers?: typeof GNUBOK_VOUCHERS } = {},
    ) {
      mockFetchUploads.mockResolvedValue([UPLOAD] as never)
      mockFetchVoucherIndex.mockResolvedValue(new Map([['bokio-je-1', VOUCHER_REF]]))
      mockDownload.mockResolvedValue({ bytes: bytesOf('PDFBYTES'), contentType: 'application/pdf' })
      mockArchivedForOwnEntry.mockResolvedValue(true)
      return rangeMockSupabase({
        fiscal_periods: opts.periods ?? PERIODS,
        journal_entries: opts.vouchers ?? GNUBOK_VOUCHERS,
        document_attachments: opts.existing ?? [ARCHIVED],
        migration_source_records: [{ id: 'record-1', source_id: 'up-1', target_id: 'earlier-doc' }],
      })
    }

    it('is already there on a re-run while Bokio rate-limits downloads, not a file that could not be fetched', async () => {
      const supabase = wireRecorded()
      mockDownload.mockRejectedValue(rateLimited())

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ scanned: 1, linked: 0, skipped: 1, failed: 0, failedSamples: [] })
      expect(mockDownload).not.toHaveBeenCalled()
      expect(mockUpload).not.toHaveBeenCalled()
      // Still told to the database: a supplier invoice that came in since
      // gets its document from the same record.
      expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', {
        p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'earlier-doc',
      })
    })

    it('counts as already there in the dry run, not as a file to fetch', async () => {
      const supabase = wireRecorded()

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun: true })

      expect(result).toMatchObject({ scanned: 1, linked: 0, skipped: 1 })
      expect(supabase.rpc).not.toHaveBeenCalled()
    })

    it('is already there in a year locked since, without a download', async () => {
      const supabase = wireRecorded({ periods: [{ ...PERIODS[0], is_closed: true }] })
      mockDownload.mockRejectedValue(rateLimited())

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ skipped: 1, locked: 0, failed: 0 })
      expect(mockDownload).not.toHaveBeenCalled()
    })

    it('is fetched for the live verifikat when the recorded file sits on its reversed copy', async () => {
      const reversedCopy = { ...GNUBOK_VOUCHERS[0], id: 'je-reversed', status: 'reversed' }
      const supabase = wireRecorded({
        existing: [{ ...ARCHIVED, journal_entry_id: 'je-reversed' }],
        vouchers: [reversedCopy, ...GNUBOK_VOUCHERS],
      })
      // The database keeps an upload's first document and refuses the new one.
      keepsRecordedDocument(supabase, 'earlier-doc')

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 1, skipped: 0, failed: 0 })
      expect(mockDownload).toHaveBeenCalledTimes(1)
      expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-1' })
    })

    it('is already there when a re-sync left the record on the reversed copy and the live one holds the same file', async () => {
      const reversedCopy = { ...GNUBOK_VOUCHERS[0], id: 'je-reversed', status: 'reversed' }
      const supabase = wireRecorded({
        existing: [{ ...ARCHIVED, journal_entry_id: 'je-reversed' }, { ...ARCHIVED, id: 'live-doc' }],
        vouchers: [reversedCopy, ...GNUBOK_VOUCHERS],
      })
      keepsRecordedDocument(supabase, 'earlier-doc')
      mockDownload.mockRejectedValue(rateLimited())

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 0, skipped: 1, failed: 0, failedSamples: [] })
      expect(mockDownload).not.toHaveBeenCalled()
    })

    it('is fetched when the recorded file is gone, and a refused download still counts as failed', async () => {
      const supabase = wireRecorded({ existing: [] })
      mockDownload.mockRejectedValue(new BokioApiError('Bokio API error: 404 Not Found', 404, ''))

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 0, skipped: 0, failed: 1 })
      expect(result.failedSamples).toEqual([
        { uploadId: 'up-1', kind: 'voucher', label: 'V33', date: '2021-03-01', journalEntryId: 'je-1' },
      ])
    })

    // Bokio moves an upload onto the verifikat that corrects the one it was
    // first on, and a storno correction carries the first file onto its
    // correction. The record keeps naming that first document, which stays
    // where it is, and the database refuses any other document for it.
    describe('listed on another verifikat than the one its recorded file is on', () => {
      const onFirstVerifikat = { ...ARCHIVED, journal_entry_id: 'je-first' }

      it('is archived on this verifikat too and counts as linked, not failed', async () => {
        const supabase = wireRecorded({ existing: [onFirstVerifikat] })
        keepsRecordedDocument(supabase, 'earlier-doc')

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ linked: 1, skipped: 0, failed: 0, failedSamples: [] })
        expect(mockUpload).toHaveBeenCalledTimes(1)
        expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-1', idempotency_key: 'je-1' })
        // Recorded as its first document again: the record stays as it is.
        expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', {
          p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'earlier-doc',
        })
        // How it came in is still kept for the new copy.
        expect(mockRecordDocumentArrival).toHaveBeenCalledTimes(1)
        expect(mockRecordDocumentArrival.mock.calls[0][1]).toMatchObject({
          documentId: 'doc-1',
          sourceMeta: { provider: 'bokio', provider_attachment_id: 'up-1', journal_entry_id: 'je-1' },
        })
      })

      it('is archived on the live copy when a storno correction carries the recorded file and the migration ran again', async () => {
        // The reversed copy holds no file: the correction (no source ref) has it.
        const reversedCopy = { ...GNUBOK_VOUCHERS[0], id: 'je-reversed', status: 'reversed' }
        const supabase = wireRecorded({
          existing: [{ ...ARCHIVED, journal_entry_id: 'je-correction' }],
          vouchers: [reversedCopy, ...GNUBOK_VOUCHERS],
        })
        keepsRecordedDocument(supabase, 'earlier-doc')

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ linked: 1, failed: 0 })
        expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-1' })
      })

      it('is already there on the next run, without a download or a failure', async () => {
        const supabase = wireRecorded({
          existing: [onFirstVerifikat, { ...ARCHIVED, id: 'copy-here', journal_entry_id: 'je-1' }],
        })
        keepsRecordedDocument(supabase, 'earlier-doc')
        mockDownload.mockRejectedValue(rateLimited())

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ linked: 0, skipped: 1, failed: 0, failedSamples: [] })
        expect(mockDownload).not.toHaveBeenCalled()
        expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', {
          p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'earlier-doc',
        })
      })

      it('is already there in a year locked since, not reported as locked', async () => {
        const supabase = wireRecorded({
          existing: [onFirstVerifikat, { ...ARCHIVED, id: 'copy-here', journal_entry_id: 'je-1' }],
          periods: [{ ...PERIODS[0], is_closed: true }],
        })
        keepsRecordedDocument(supabase, 'earlier-doc')

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ skipped: 1, locked: 0, failed: 0 })
        expect(mockDownload).not.toHaveBeenCalled()
      })

      // A reset or undone year, or a duplicate taken off its verifikat, leaves
      // the recorded document without a link; its record stays.
      describe('when the recorded file has left its verifikat', () => {
        const unlinked = { ...ARCHIVED, journal_entry_id: null }

        it('is archived on this verifikat and counts as linked, not failed', async () => {
          const supabase = wireRecorded({ existing: [unlinked] })
          keepsRecordedDocument(supabase, 'earlier-doc', { unlinked: true })

          const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

          expect(result).toMatchObject({ linked: 1, failed: 0, failedSamples: [] })
          expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-1' })
          // Not the unlinked document: the database would refuse it as invalid.
          expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', {
            p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'doc-1',
          })
          expect(mockRecordDocumentArrival).toHaveBeenCalledTimes(1)
        })

        it('is already there on the next run, without a download or a failure', async () => {
          const supabase = wireRecorded({ existing: [unlinked, { ...ARCHIVED, id: 'copy-here', journal_entry_id: 'je-1' }] })
          keepsRecordedDocument(supabase, 'earlier-doc', { unlinked: true })
          mockDownload.mockRejectedValue(rateLimited())

          const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

          expect(result).toMatchObject({ linked: 0, skipped: 1, failed: 0 })
          expect(mockDownload).not.toHaveBeenCalled()
        })

        it('still counts as failed when it held other content', async () => {
          const supabase = wireRecorded({ existing: [{ ...unlinked, sha256_hash: 'sha-OTHER-CONTENT' }] })
          keepsRecordedDocument(supabase, 'earlier-doc', { unlinked: true })

          const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

          expect(result).toMatchObject({ linked: 0, failed: 1 })
        })
      })

      it('still counts as failed when the recorded file holds other content', async () => {
        const supabase = wireRecorded({ existing: [{ ...onFirstVerifikat, sha256_hash: 'sha-OTHER-CONTENT' }] })
        keepsRecordedDocument(supabase, 'earlier-doc')

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ linked: 0, failed: 1 })
        expect(mockRecordDocumentArrival).not.toHaveBeenCalled()
      })

      it('still counts as failed when the database holds a record this run did not read', async () => {
        // The same file sits on another verifikat, but the listing knew of no
        // record for the upload: nothing tells which document the database keeps.
        const supabase = wireBokio({ existingAttachments: [onFirstVerifikat] })
        vi.mocked(supabase.rpc).mockResolvedValue(UPLOAD_CONFLICT as never)

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ linked: 0, failed: 1 })
        expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', {
          p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'doc-1',
        })
      })
    })
  })

  it.each([true, false])('uses retained Bokio upload identity before download (dryRun=%s)', async dryRun => {
    const supabase = wireBokio({
      existingAttachments: [{ id: 'existing-doc', sha256_hash: 'sha-PDFBYTES', journal_entry_id: 'je-1', upload_source: 'api' }],
      archivedUploads: [{ source_id: 'up-1', target_id: 'existing-doc' }],
    })
    mockArchivedForOwnEntry.mockResolvedValue(true)
    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun })
    expect(result).toMatchObject({ scanned: 1, linked: 0, skipped: 1, total: 1 })
    expect(mockDownload).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
    // A real run records the upload again (a supplier invoice that came in since takes its document from it).
    if (dryRun) expect(supabase.rpc).not.toHaveBeenCalled()
    else expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', expect.objectContaining({ p_upload_id: 'up-1', p_document_id: 'existing-doc' }))
    const from = vi.mocked(supabase.from)
    // Other resources (sales invoices) are read from the same table: pick the uploads read.
    const builder = from.mock.calls
      .map((args, i) => (args[0] === 'migration_source_records' ? from.mock.results[i].value : null))
      .find((b) => b?.eq.mock.calls.some((call: unknown[]) => call[0] === 'resource' && call[1] === 'uploads'))
    expect(builder?.eq.mock.calls).toEqual([
      ['company_id', COMPANY], ['provider', 'bokio'], ['account_key', 'bokio-co'], ['resource', 'uploads'],
    ])
  })

  it('still imports a new file on a voucher with a previously imported file', async () => {
    const supabase = wireBokio({
      existingAttachments: [{ id: 'existing-doc', sha256_hash: 'different-content', journal_entry_id: 'je-1', upload_source: 'api' }],
      archivedUploads: [{ source_id: 'up-1', target_id: 'existing-doc' }],
    })
    mockArchivedForOwnEntry.mockResolvedValue(true)
    mockFetchUploads.mockResolvedValue([UPLOAD, { ...UPLOAD, id: 'up-2' }] as never)
    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })
    expect(result).toMatchObject({ scanned: 2, linked: 1, skipped: 1 })
    expect(mockDownload).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'tok', 'bokio-co', 'up-2')
    expect(mockUpload).toHaveBeenCalledTimes(1)
  })

  it.each(['missing-doc', 'other-voucher'])('does not trust stale upload mappings: %s', async stale => {
    const supabase = wireBokio({
      existingAttachments: [{ id: 'existing-doc', sha256_hash: 'different-content', journal_entry_id: 'je-other', upload_source: 'api' }],
      archivedUploads: [{ source_id: 'up-1', target_id: stale === 'missing-doc' ? stale : 'existing-doc' }],
    })
    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })
    expect(result).toMatchObject({ linked: 1, skipped: 0 })
    expect(mockDownload).toHaveBeenCalledTimes(1)
  })

  it('reports an already archived document as complete even when its period is now locked', async () => {
    mockFetchUploads.mockResolvedValue([UPLOAD] as never)
    mockFetchVoucherIndex.mockResolvedValue(new Map([['bokio-je-1', VOUCHER_REF]]))
    mockArchivedForOwnEntry.mockResolvedValue(true)
    const supabase = rangeMockSupabase({
      fiscal_periods: PERIODS.map(p => ({ ...p, is_closed: true })), journal_entries: GNUBOK_VOUCHERS,
      document_attachments: [{ id: 'existing-doc', journal_entry_id: 'je-1', upload_source: 'api' }],
      migration_source_records: [{ source_id: 'up-1', target_id: 'existing-doc' }],
    })
    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun: true })
    expect(result).toMatchObject({ skipped: 1, locked: 0, linked: 0 })
    expect(mockDownload).not.toHaveBeenCalled()
  })

  it('still archives content already attached to a DIFFERENT verifikat (same contract, several vouchers)', async () => {
    const supabase = wireBokio({
      existingAttachments: [{ id: 'existing-doc', sha256_hash: 'sha-PDFBYTES', journal_entry_id: 'je-other' }],
    })

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ scanned: 1, linked: 1, skipped: 0 })
    expect(mockUpload).toHaveBeenCalledTimes(1)
  })

  // A re-run used to download every file of the archive to compare its
  // content: as long as the first run, for the few files that were missing.
  describe('a Fortnox file an earlier run stored', () => {
    const STORED = { id: 'earlier-doc', sha256_hash: 'sha-FORTNOX-PDF', journal_entry_id: 'je-1', upload_source: 'api' }
    const ARRIVAL = { source_ref: 'earlier-doc', attachment_id: FORTNOX_CONNECTION.fileId }
    const A13 = { ...GNUBOK_VOUCHERS[0], id: 'je-2', source_voucher_series: 'A', source_voucher_number: 13 }
    const A12 = { ...A13, id: 'je-1', source_voucher_number: 12 }

    beforeEach(() => {
      mockArchivedForOwnEntry.mockResolvedValue(true)
    })

    it('is already there on a re-run: only the file that is missing is downloaded', async () => {
      const supabase = wireFortnox({
        connections: [FORTNOX_CONNECTION, { ...FORTNOX_CONNECTION, fileId: 'fortnox-file-2' }],
        existingAttachments: [STORED],
        arrivals: [ARRIVAL],
      })
      mockDownloadFortnoxArchiveFile.mockResolvedValue({ bytes: bytesOf('NEW-PDF'), contentType: 'application/pdf' })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ scanned: 2, linked: 1, skipped: 1, failed: 0 })
      expect(mockDownloadFortnoxArchiveFile.mock.calls.map((call) => call[2])).toEqual(['fortnox-file-2'])
    })

    it('counts as already there in the dry run, not as a file to fetch', async () => {
      const supabase = wireFortnox({ existingAttachments: [STORED], arrivals: [ARRIVAL] })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun: true })

      expect(result).toMatchObject({ scanned: 1, linked: 0, skipped: 1 })
    })

    it('is already there in a year locked since, without a download', async () => {
      const supabase = wireFortnox({
        periods: [{ ...PERIODS[0], is_closed: true }],
        existingAttachments: [STORED],
        arrivals: [ARRIVAL],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ skipped: 1, locked: 0 })
      expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
    })

    it('is fetched for the verifikat that lacks it when it is attached to several', async () => {
      const supabase = wireFortnox({
        connections: [FORTNOX_CONNECTION, { ...FORTNOX_CONNECTION, number: 13 }],
        vouchers: [A12, A13],
        existingAttachments: [STORED],
        arrivals: [ARRIVAL],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ scanned: 2, linked: 1, skipped: 1, failed: 0 })
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(1)
      expect(mockUpload.mock.calls.map((call) => call[4]?.journal_entry_id)).toEqual(['je-2'])
    })

    it('is already there on each of its verifikat, whichever of its documents the arrivals name last', async () => {
      const onBoth = [STORED, { ...STORED, id: 'other-doc', journal_entry_id: 'je-2' }]
      const supabase = wireFortnox({
        connections: [FORTNOX_CONNECTION, { ...FORTNOX_CONNECTION, number: 13 }],
        vouchers: [A12, A13],
        existingAttachments: onBoth,
        arrivals: [ARRIVAL, { ...ARRIVAL, source_ref: 'other-doc' }],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ scanned: 2, linked: 0, skipped: 2 })
      expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
    })

    it('is fetched again once its document is gone from the archive', async () => {
      const supabase = wireFortnox({ existingAttachments: [], arrivals: [ARRIVAL] })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 1, skipped: 0 })
    })

    it('is told by its content when it was stored before arrivals were recorded', async () => {
      const supabase = wireFortnox({ existingAttachments: [STORED], arrivals: [] })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 0, skipped: 1 })
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(1)
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('is known from the company\'s own migration arrivals, read page after page', async () => {
      const base = wireFortnox({ existingAttachments: [STORED] })
      const requests: unknown[] = []
      // A full page of other files first: the stored one is on the next page.
      const others = Array.from({ length: 1000 }, (_, i) => ({ source_ref: `doc-${String(i).padStart(4, '0')}`, attachment_id: `other-${i}` }))
      const supabase = {
        rpc: base.rpc,
        from(table: string) {
          if (table !== 'arrivals') return base.from(table)
          const filters: Record<string, unknown> = {}
          const node = {
            select: () => node,
            eq: (column: string, value: unknown) => Object.assign(node, { _: (filters[column] = value) }),
            gt: (column: string, value: unknown) => Object.assign(node, { _: (filters[`after ${column}`] = value) }),
            order: (column: string, { ascending }: { ascending: boolean }) => Object.assign(node, { _: (filters.order = [column, ascending]) }),
            limit: (count: number) => {
              requests.push({ ...filters, limit: count })
              return Promise.resolve({ data: filters['after source_ref'] ? [ARRIVAL] : others, error: null })
            },
          }
          return node
        },
      } as unknown as SupabaseClient

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 0, skipped: 1 })
      expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
      const page = { company_id: COMPANY, source: 'migration', order: ['source_ref', true], limit: 1000 }
      expect(requests).toEqual([page, { ...page, 'after source_ref': 'doc-0999' }])
    })
  })

  describe('the read of the documents a company already has, over several pages', () => {
    type StoredAttachment = ExistingAttachment & { company_id: string }

    /**
     * document_attachments as PostgREST answers this read: the company's rows
     * after `gt('id', ...)`, in the order asked for, cut at the page and at
     * max-rows (1000). Answers an offset page (`.range()`) and a keyset page
     * (`.limit()`) alike, so a result checked here holds for either read.
     * `ignoreAfter` answers as a server that drops the keyset filter would.
     */
    function pagedAttachments(
      rows: StoredAttachment[],
      { failOnPage, ignoreAfter = false }: { failOnPage?: number; ignoreAfter?: boolean } = {},
    ) {
      const requests: { after: string | null; order: unknown[]; offset: number; limit: number }[] = []
      const base = wireBokio()
      const supabase = {
        from(table: string) {
          if (table !== 'document_attachments') return base.from(table)
          let company: string | null = null
          let after: string | null = null
          let order: unknown[] = []
          const page = (offset: number, limit: number) => {
            requests.push({ after, order, offset, limit })
            if (failOnPage === requests.length) {
              return Promise.resolve({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
            }
            const ascending = (order[1] as { ascending?: boolean } | undefined)?.ascending !== false
            const data = rows
              .filter((row) => row.company_id === company && (ignoreAfter || after === null || row.id > after))
              .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * (ascending ? 1 : -1))
              .slice(offset, offset + Math.min(limit, 1000))
              .map(({ company_id: _company, ...row }) => row)
            return Promise.resolve({ data, error: null })
          }
          const node = {
            select: () => node,
            eq: (column: string, value: string) => {
              if (column === 'company_id') company = value
              return node
            },
            gt: (column: string, value: string) => {
              if (column === 'id') after = value
              return node
            },
            order: (...args: unknown[]) => {
              order = args
              return node
            },
            range: (from: number, to: number) => page(from, to - from + 1),
            limit: (count: number) => page(0, count),
          }
          return node
        },
        rpc: base.rpc,
      } as unknown as SupabaseClient
      return { supabase, requests }
    }

    /**
     * `size` rows (3 000 unless given), a quarter of them another company's,
     * interleaved in id order. The company's rows carry no verifikat except
     * its last one, this import's own copy of the receipt on je-1: found only
     * by a read that reaches the last page.
     */
    function archive(size = 3000): StoredAttachment[] {
      const rows: StoredAttachment[] = Array.from({ length: size }, (_, index) => ({
        id: `att-${String(index).padStart(5, '0')}`,
        company_id: index % 4 === 3 ? 'company-2' : COMPANY,
        sha256_hash: `sha-${index}`,
        journal_entry_id: null,
        upload_source: 'file_upload',
      }))
      const last = rows.filter((row) => row.company_id === COMPANY).at(-1)!
      Object.assign(last, { sha256_hash: 'sha-PDFBYTES', journal_entry_id: 'je-1', upload_source: 'api' })
      return rows
    }

    it('finds the receipt an earlier run archived on the last page and skips it', async () => {
      const { supabase } = pagedAttachments(archive())
      mockArchivedForOwnEntry.mockResolvedValue(true)

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ scanned: 1, linked: 0, skipped: 1, failed: 0 })
      expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', {
        p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'att-02998',
      })
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('asks each page for the thousand ids after the last one read, never for an offset', async () => {
      const { supabase, requests } = pagedAttachments(archive())
      mockArchivedForOwnEntry.mockResolvedValue(true)

      await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      // The company's 1000th and 2000th ids in id order (every fourth id is
      // the other company's): each page starts after the last row of the one
      // before, so it reads its own rows and no others. Ascending id order is
      // what makes "after the last id" the next page.
      const ascendingById = ['id', { ascending: true }]
      expect(requests).toEqual([
        { after: null, order: ascendingById, offset: 0, limit: 1000 },
        { after: 'att-01332', order: ascendingById, offset: 0, limit: 1000 },
        { after: 'att-02665', order: ascendingById, offset: 0, limit: 1000 },
      ])
    })

    it('ends on the empty page after a last page that was exactly full', async () => {
      // 2 000 of the company's rows: two full pages, then nothing.
      const { supabase, requests } = pagedAttachments(archive(2666))
      mockArchivedForOwnEntry.mockResolvedValue(true)

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(requests.map(({ after }) => after)).toEqual([null, 'att-01332', 'att-02665'])
      expect(result).toMatchObject({ scanned: 1, linked: 0, skipped: 1 })
      expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', {
        p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'att-02665',
      })
    })

    it('stops with an error instead of asking for the same full page again', async () => {
      const { supabase, requests } = pagedAttachments(archive(), { ignoreAfter: true })

      await expect(importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })).rejects.toThrow(
        'a full page gave no id to continue after',
      )
      expect(requests).toHaveLength(2)
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('keeps the statement timeout code when a page fails', async () => {
      const { supabase } = pagedAttachments(archive(), { failOnPage: 2 })

      await expect(importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })).rejects.toMatchObject({
        message: 'canceling statement due to statement timeout',
        code: '57014',
      })
      expect(mockUpload).not.toHaveBeenCalled()
    })
  })

  describe('a verifikat that already carries underlag from another path (crm#200)', () => {
    it('is left untouched, without a download, when the underlag wizard attached a file', async () => {
      const supabase = wireBokio({
        existingAttachments: [
          { id: 'wizard-doc', sha256_hash: 'sha-MERGED', journal_entry_id: 'je-1', upload_source: 'file_upload' },
        ],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ scanned: 1, linked: 0, skipped: 1, unmatched: 0, failed: 0 })
      expect(mockDownload).not.toHaveBeenCalled()
      expect(mockUpload).not.toHaveBeenCalled()
      expect(supabase.rpc).not.toHaveBeenCalled()
    })

    it('is left untouched when an API client uploaded the file (upload_source api, not keyed to the verifikat)', async () => {
      const supabase = wireBokio({
        existingAttachments: [
          { id: 'script-doc', sha256_hash: 'sha-MERGED', journal_entry_id: 'je-1', upload_source: 'api' },
        ],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 0, skipped: 1 })
      expect(mockArchivedForOwnEntry).toHaveBeenCalledWith(COMPANY, expect.objectContaining({ id: 'script-doc' }))
      expect(mockDownload).not.toHaveBeenCalled()
    })

    it('does not count a wizard file as this import even though it is keyed to the verifikat', async () => {
      const supabase = wireBokio({
        existingAttachments: [
          { id: 'wizard-doc', sha256_hash: 'sha-MERGED', journal_entry_id: 'je-1', upload_source: 'file_upload' },
        ],
      })
      mockArchivedForOwnEntry.mockResolvedValue(true)

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 0, skipped: 1 })
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('still lets a re-run add the rest of a verifikat whose only files came from this import', async () => {
      const supabase = wireBokio({
        existingAttachments: [
          { id: 'first-upload', sha256_hash: 'sha-FIRST', journal_entry_id: 'je-1', upload_source: 'api' },
        ],
      })
      mockArchivedForOwnEntry.mockResolvedValue(true)

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 1, skipped: 0 })
      expect(mockUpload).toHaveBeenCalledTimes(1)
    })

    it('reports the untouched verifikat as skipped in the dry run, not as a would-link', async () => {
      const supabase = wireBokio({
        existingAttachments: [
          { id: 'wizard-doc', sha256_hash: 'sha-MERGED', journal_entry_id: 'je-1', upload_source: 'file_upload' },
        ],
      })

      const result = await importProviderDocuments({
        supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun: true,
      })

      expect(result).toMatchObject({ dryRun: true, scanned: 1, linked: 0, skipped: 1 })
    })

    it('applies to Fortnox too: the adapter is shared', async () => {
      const supabase = wireFortnox({
        existingAttachments: [
          { id: 'manual-doc', sha256_hash: 'sha-OTHER', journal_entry_id: 'je-1', upload_source: 'file_upload' },
        ],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ provider: 'fortnox', linked: 0, skipped: 1 })
      expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
    })

    it('ignores unlinked archive documents', async () => {
      const supabase = wireBokio({
        existingAttachments: [
          { id: 'inbox-doc', sha256_hash: 'sha-OTHER', journal_entry_id: null, upload_source: 'file_upload' },
        ],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 1, skipped: 0 })
    })
  })

  it('does not link a Bokio receipt whose Bokio entry date differs from the verifikat date', async () => {
    // Same fiscal year, series and number, but Bokio dates the entry a day
    // later than the migrated verifikat: not provably the same voucher.
    const supabase = wireBokio({ voucherRef: { series: 'V', number: 33, date: '2021-03-02' } })

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ scanned: 1, linked: 0, unmatched: 1, failed: 0 })
    expect(result.unmatchedSamples[0]).toMatchObject({ voucher: 'V33', date: '2021-03-02' })
    expect(mockDownload).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('accepts a Bokio entry date that carries a time part', async () => {
    const supabase = wireBokio({ voucherRef: { series: 'V', number: 33, date: '2021-03-01T00:00:00' } })

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ linked: 1, unmatched: 0 })
  })

  it('counts a receipt as unmatched when no Accounted verifikat resolves', async () => {
    // Accounted has the number in a DIFFERENT fiscal period: must not match.
    const supabase = rangeMockSupabase({
      fiscal_periods: PERIODS,
      journal_entries: [
        { id: 'je-x', fiscal_period_id: 'fp-2020', source_voucher_series: 'V', source_voucher_number: 33 },
      ],
      document_attachments: [],
    })
    mockFetchUploads.mockResolvedValue([UPLOAD] as never)
    mockFetchVoucherIndex.mockResolvedValue(new Map([['bokio-je-1', VOUCHER_REF]]))

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ scanned: 1, linked: 0, unmatched: 1 })
    expect(result.unmatchedSamples[0]).toMatchObject({ voucher: 'V33', date: '2021-03-01' })
    expect(mockDownload).not.toHaveBeenCalled()
  })

  it('dry run resolves the plan without downloading or writing', async () => {
    const supabase = wireBokio()

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun: true })

    expect(result).toMatchObject({ dryRun: true, scanned: 1, linked: 1 })
    expect(mockDownload).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('imports a Fortnox receipt with its real filename and no provider company id', async () => {
    const supabase = wireFortnox()

    const result = await importProviderDocuments({
      supabase,
      companyId: COMPANY,
      userId: USER,
      consentId: 'c1',
    })

    expect(result).toMatchObject({
      provider: 'fortnox',
      scanned: 1,
      linked: 1,
      skipped: 0,
      unmatched: 0,
      failed: 0,
    })
    expect(mockFetchFortnoxFinancialYears).toHaveBeenCalledWith(
      expect.anything(),
      'fortnox-token',
    )
    expect(mockFetchFortnoxFileConnections).toHaveBeenCalledWith(
      expect.anything(),
      'fortnox-token',
      [3],
    )
    const [, , , file, metadata] = mockUpload.mock.calls[0]
    expect(file).toMatchObject({ name: 'kvitto.pdf', type: 'application/pdf' })
    expect(metadata).toEqual({
      upload_source: 'api',
      journal_entry_id: 'je-1',
      linkBasis: { link_basis: 'import_carried_over', link_evidence: { source_system: 'provider_migration' } },
      idempotency_key: 'je-1',
      extractionOwner: 'none',
    })
  })

  it('is a no-op for unsupported providers', async () => {
    mockResolveConsent.mockResolvedValue({
      consent: { provider: 'visma' },
      accessToken: 'tok',
      providerCompanyId: 'co',
    } as never)

    const result = await importProviderDocuments({ supabase: rangeMockSupabase({}), companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ provider: 'visma', scanned: 0, linked: 0 })
    expect(mockFetchUploads).not.toHaveBeenCalled()
    expect(mockFetchFortnoxFinancialYears).not.toHaveBeenCalled()
  })

  it('counts a Fortnox connection with an unknown financial year as unmatched', async () => {
    const supabase = wireFortnox({
      connections: [{ ...FORTNOX_CONNECTION, financialYearId: 99 }],
    })

    const result = await importProviderDocuments({
      supabase,
      companyId: COMPANY,
      userId: USER,
      consentId: 'c1',
    })

    expect(result).toMatchObject({ scanned: 1, linked: 0, unmatched: 1, failed: 0 })
    expect(result.unmatchedSamples[0]).toEqual({
      uploadId: 'fortnox-file-1',
      voucher: '(unresolved)',
      date: '',
      reason: 'no_voucher_ref',
      fileName: 'kvitto.pdf',
    })
    expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
  })

  it('counts a Fortnox financial year outside every local period as unmatched', async () => {
    const supabase = wireFortnox({
      years: [{ id: 3, fromDate: '2020-01-01', toDate: '2020-12-31' }],
    })

    const result = await importProviderDocuments({
      supabase,
      companyId: COMPANY,
      userId: USER,
      consentId: 'c1',
    })

    expect(result).toMatchObject({ scanned: 1, linked: 0, unmatched: 1, failed: 0 })
    expect(result.unmatchedSamples[0]).toMatchObject({ voucher: 'A12', date: '2020-01-01' })
    expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
  })

  it('dry-runs Fortnox matches without downloading or writing', async () => {
    const supabase = wireFortnox()

    const result = await importProviderDocuments({
      supabase,
      companyId: COMPANY,
      userId: USER,
      consentId: 'c1',
      dryRun: true,
    })

    expect(result).toMatchObject({ dryRun: true, scanned: 1, linked: 1, failed: 0 })
    expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('matches a Fortnox voucher by its booking date across split local periods', async () => {
    const supabase = wireFortnox({
      periods: [
        { id: 'fp-2021-h1', period_start: '2021-02-04', period_end: '2021-06-30', is_closed: false, locked_at: null },
        { id: 'fp-2021-h2', period_start: '2021-07-01', period_end: '2021-12-31', is_closed: false, locked_at: null },
      ],
      vouchers: [
        {
          id: 'je-h2',
          fiscal_period_id: 'fp-2021-h2',
          entry_date: '2021-09-15',
          source_voucher_series: 'A',
          source_voucher_number: 12,
        },
      ],
    })

    const result = await importProviderDocuments({
      supabase,
      companyId: COMPANY,
      userId: USER,
      consentId: 'c1',
      dryRun: true,
    })

    expect(result).toMatchObject({ scanned: 1, linked: 1, unmatched: 0 })
  })

  describe('verifikat in a klarmarkerat or locked year (crm#251)', () => {
    // A broken first year and a calendar year after it, as a migrated
    // company's books look. The second Fortnox file belongs to 2024.
    const BROKEN_YEAR: PeriodFixture = {
      id: 'fp-2023', period_start: '2022-12-29', period_end: '2023-12-31', is_closed: false, locked_at: null,
    }
    const OPEN_YEAR: PeriodFixture = {
      id: 'fp-2024', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false, locked_at: null,
    }
    const TWO_YEARS = {
      years: [
        { id: 7, fromDate: '2022-12-29', toDate: '2023-12-31' },
        { id: 8, fromDate: '2024-01-01', toDate: '2024-12-31' },
      ],
      connections: [
        { ...FORTNOX_CONNECTION, fileId: 'file-a', number: 12, financialYearId: 7 },
        { ...FORTNOX_CONNECTION, fileId: 'file-b', number: 3, financialYearId: 8 },
      ],
      vouchers: [
        { id: 'je-2023', fiscal_period_id: 'fp-2023', entry_date: '2023-05-02', source_voucher_series: 'A', source_voucher_number: 12 },
        { id: 'je-2024', fiscal_period_id: 'fp-2024', entry_date: '2024-02-01', source_voucher_series: 'A', source_voucher_number: 3 },
      ],
    }

    it('reports a receipt in a klarmarkerat year as locked, without a download, and links the rest', async () => {
      const supabase = wireFortnox({
        ...TWO_YEARS,
        periods: [
          { ...BROKEN_YEAR, is_closed: true, locked_at: '2026-09-30T11:52:22Z' },
          OPEN_YEAR,
        ],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      // Not a failure: the period-lock trigger would refuse the link, so a
      // retry cannot help until the year is reopened.
      expect(result).toMatchObject({ scanned: 2, linked: 1, locked: 1, failed: 0, lockedPeriods: ['2022/2023'] })
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(1)
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledWith(expect.anything(), 'fortnox-token', 'file-b')
      expect(mockUpload).toHaveBeenCalledTimes(1)
      expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-2024' })
    })

    it('treats a locked year that is not closed (locked_at only) as locked too', async () => {
      const supabase = wireFortnox({
        ...TWO_YEARS,
        periods: [BROKEN_YEAR, { ...OPEN_YEAR, locked_at: '2026-09-30T12:00:00Z' }],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 1, locked: 1, failed: 0, lockedPeriods: ['2024'] })
      expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-2023' })
    })

    it('counts locked receipts apart from would-link ones in the dry run, oldest year first', async () => {
      const supabase = wireFortnox({
        ...TWO_YEARS,
        periods: [
          { ...OPEN_YEAR, is_closed: true, locked_at: '2026-09-30T11:52:23Z' },
          { ...BROKEN_YEAR, is_closed: true, locked_at: '2026-09-30T11:52:22Z' },
        ],
      })

      const result = await importProviderDocuments({
        supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun: true,
      })

      expect(result).toMatchObject({
        dryRun: true, scanned: 2, linked: 0, locked: 2, failed: 0, lockedPeriods: ['2022/2023', '2024'],
      })
      expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
    })

    it('leaves a locked verifikat that already carries other underlag as skipped, not locked', async () => {
      const supabase = wireFortnox({
        ...TWO_YEARS,
        periods: [{ ...BROKEN_YEAR, is_closed: true, locked_at: '2026-09-30T11:52:22Z' }, OPEN_YEAR],
        existingAttachments: [
          { id: 'doc-manual', sha256_hash: 'sha-other', journal_entry_id: 'je-2023', upload_source: 'upload' },
        ],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 1, skipped: 1, locked: 0, lockedPeriods: [] })
    })

    describe('a year locked after an earlier run reached it (crm#1410)', () => {
      // The earlier run put file-a on je-2023 while the year was open; the
      // year was klarmarkerat afterwards. Its stored hash is the content the
      // Fortnox mock serves.
      const OWN_FILE: ExistingAttachment = {
        id: 'doc-own', sha256_hash: 'sha-FORTNOX-PDF', journal_entry_id: 'je-2023', upload_source: 'api',
      }
      const LOCKED_BROKEN_YEAR = { ...BROKEN_YEAR, is_closed: true, locked_at: '2026-10-21T20:13:00Z' }

      beforeEach(() => {
        mockArchivedForOwnEntry.mockImplementation(async (_company, row) => row.id === 'doc-own')
      })

      it('counts a file already on its verifikat as already there, not as locked', async () => {
        const supabase = wireFortnox({
          ...TWO_YEARS,
          periods: [LOCKED_BROKEN_YEAR, OPEN_YEAR],
          existingAttachments: [OWN_FILE],
        })

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ scanned: 2, linked: 1, skipped: 1, locked: 0, lockedPeriods: [] })
        // The locked verifikat's file is read only to compare its content; it
        // is never written again.
        expect(mockUpload).toHaveBeenCalledTimes(1)
        expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-2024' })
      })

      it('still reports a file that never reached the verifikat as locked', async () => {
        const supabase = wireFortnox({
          ...TWO_YEARS,
          periods: [LOCKED_BROKEN_YEAR, OPEN_YEAR],
          existingAttachments: [{ ...OWN_FILE, sha256_hash: 'sha-another-file' }],
        })

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ linked: 1, skipped: 0, locked: 1, lockedPeriods: ['2022/2023'] })
        expect(mockUpload).toHaveBeenCalledTimes(1)
      })

      it('keeps a file locked when its content cannot be read', async () => {
        const supabase = wireFortnox({
          ...TWO_YEARS,
          periods: [LOCKED_BROKEN_YEAR, OPEN_YEAR],
          existingAttachments: [OWN_FILE],
        })
        mockDownloadFortnoxArchiveFile.mockRejectedValueOnce(new Error('socket hang up'))

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ linked: 1, locked: 1, failed: 0 })
      })

      it('stops before a file whose content gets no answer, instead of saying that it waits for the year', async () => {
        const supabase = wireFortnox({
          ...TWO_YEARS,
          // The open year's file first, so the slice has got through one.
          connections: [
            { ...FORTNOX_CONNECTION, fileId: 'file-a', number: 3, financialYearId: 8 },
            { ...FORTNOX_CONNECTION, fileId: 'file-b', number: 12, financialYearId: 7 },
          ],
          periods: [LOCKED_BROKEN_YEAR, OPEN_YEAR],
          existingAttachments: [OWN_FILE],
        })
        mockDownloadFortnoxArchiveFile
          .mockResolvedValueOnce({ bytes: bytesOf('ANOTHER-PDF'), contentType: 'application/pdf' })
          .mockRejectedValueOnce(new FortnoxApiError('Fortnox API error: 503 Service Unavailable', 503))

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ scanned: 1, linked: 1, locked: 0, lockedPeriods: [], failed: 0, partial: true, nextCursor: 'file-a' })
      })

      it('takes them as already there in the dry run, without a download', async () => {
        const supabase = wireFortnox({
          ...TWO_YEARS,
          periods: [LOCKED_BROKEN_YEAR, OPEN_YEAR],
          existingAttachments: [OWN_FILE],
        })

        const result = await importProviderDocuments({
          supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun: true,
        })

        expect(result).toMatchObject({ dryRun: true, linked: 1, skipped: 1, locked: 0 })
        expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
      })

      it('still reports a locked verifikat without files from this import as locked, without a download', async () => {
        const supabase = wireFortnox({
          ...TWO_YEARS,
          periods: [LOCKED_BROKEN_YEAR, OPEN_YEAR],
          existingAttachments: [{ ...OWN_FILE, journal_entry_id: 'je-2024' }],
        })

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ locked: 1, lockedPeriods: ['2022/2023'] })
        expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalledWith(expect.anything(), 'fortnox-token', 'file-a')
      })
    })

    describe('a year closed in the middle of a slice', () => {
      const CLOSED = { is_closed: true, locked_at: '2026-12-01T20:29:44Z' }
      const VOUCHERS = [
        ...TWO_YEARS.vouchers,
        { id: 'je-2023-b', fiscal_period_id: 'fp-2023', entry_date: '2023-06-02', source_voucher_series: 'A', source_voucher_number: 13 },
        { id: 'je-2023-c', fiscal_period_id: 'fp-2023', entry_date: '2023-07-02', source_voucher_series: 'A', source_voucher_number: 14 },
      ]
      // One file per verifikat: three in the first year, one in the year after.
      const CONNECTIONS = [
        { ...FORTNOX_CONNECTION, fileId: 'file-a', number: 12, financialYearId: 7 },
        { ...FORTNOX_CONNECTION, fileId: 'file-b', number: 13, financialYearId: 7 },
        { ...FORTNOX_CONNECTION, fileId: 'file-c', number: 14, financialYearId: 7 },
        { ...FORTNOX_CONNECTION, fileId: 'file-d', number: 3, financialYearId: 8 },
      ]

      /**
       * The books as the database keeps them between runs: a stored file is
       * there for the next run, and a file on a verifikat in a locked year is
       * refused the way enforce_period_lock_documents refuses it.
       */
      function books() {
        const periods = [BROKEN_YEAR, OPEN_YEAR]
        const documents: ExistingAttachment[] = []
        const supabase = wireFortnox({ ...TWO_YEARS, connections: CONNECTIONS, vouchers: VOUCHERS, periods, existingAttachments: documents })
        const fetched: string[] = []
        let onFetch: (fileId: string) => void = () => {}
        mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, id) => {
          fetched.push(id)
          onFetch(id)
          return { bytes: bytesOf('PDF-' + id), contentType: 'application/pdf' }
        })
        mockArchivedForOwnEntry.mockResolvedValue(true)
        mockUpload.mockImplementation((async (
          _supabase: unknown, _user: unknown, _company: unknown,
          file: { buffer: ArrayBuffer }, metadata: { journal_entry_id: string },
        ) => {
          const entry = VOUCHERS.find((v) => v.id === metadata.journal_entry_id)!
          const year = periods.find((p) => p.id === entry.fiscal_period_id)!
          if (year.is_closed || year.locked_at) {
            throw dbError(
              { code: 'P0001', message: 'Cannot attach documents to entries in a locked/closed fiscal period' },
              'Failed to create document record',
            )
          }
          const id = 'doc-' + (documents.length + 1)
          documents.push({ id, sha256_hash: 'sha-' + Buffer.from(file.buffer).toString('utf8'), journal_entry_id: entry.id, upload_source: 'api' })
          return { id }
        }) as never)
        return {
          supabase,
          documents,
          fetched,
          whenFetching: (id: string, act: () => void) => { onFetch = (fetchedId) => { if (fetchedId === id) act() } },
          // A new row, as a new read answers it: what the slice read first stays as it was.
          close: () => { periods[0] = { ...BROKEN_YEAR, ...CLOSED } },
          open: () => { periods[0] = BROKEN_YEAR },
        }
      }
      const sweep = (supabase: SupabaseClient) =>
        importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      it('counts the files the closed year refused as locked, names the year, and fetches no more of them', async () => {
        const { supabase, whenFetching, close, fetched } = books()
        whenFetching('file-b', close)

        const result = await sweep(supabase)

        // Not "could not be fetched": trying again does nothing until the year is opened.
        expect(result).toMatchObject({ scanned: 4, linked: 2, locked: 2, failed: 0, lockedPeriods: ['2022/2023'] })
        expect(result.failedSamples).toEqual([])
        expect(fetched).toEqual(['file-a', 'file-b', 'file-d'])
      })

      it('places exactly the missing files when the year is opened and the run is made again', async () => {
        const { supabase, documents, whenFetching, close, open } = books()
        whenFetching('file-b', close)
        await sweep(supabase)
        expect(documents.map((d) => d.journal_entry_id)).toEqual(['je-2023', 'je-2024'])

        // With the year still closed nothing moves, and the count is the same.
        expect(await sweep(supabase)).toMatchObject({ linked: 0, skipped: 2, locked: 2, failed: 0, lockedPeriods: ['2022/2023'] })

        whenFetching('', () => {})
        open()
        expect(await sweep(supabase)).toMatchObject({ linked: 2, skipped: 2, locked: 0, failed: 0, lockedPeriods: [] })
        expect(documents.map((d) => d.journal_entry_id)).toEqual(['je-2023', 'je-2024', 'je-2023-b', 'je-2023-c'])
      })

      // The file is on its verifikat: opening the year is not what it waits for.
      it('counts a stored file whose record was refused as failed, also when its year has closed since', async () => {
        const periods = [PERIODS[0]]
        const supabase = wireBokio({ periods })
        vi.mocked(supabase.rpc).mockImplementation((async () => {
          periods[0] = { ...PERIODS[0], ...CLOSED }
          return { data: null, error: { message: 'BOKIO_UPLOAD_INVALID', code: 'P0001' } }
        }) as never)

        const result = await sweep(supabase)

        expect(mockUpload).toHaveBeenCalledTimes(1)
        expect(result).toMatchObject({ scanned: 1, linked: 0, locked: 0, failed: 1, lockedPeriods: [] })
        expect(result.failedSamples).toEqual([expect.objectContaining({ uploadId: 'up-1', journalEntryId: 'je-1' })])
      })
    })
  })

  it('leaves a stored file whose record got no answer to the next try, which finds it and records it', async () => {
    const documents: ExistingAttachment[] = []
    const supabase = wireBokio({ existingAttachments: documents })
    mockArchivedForOwnEntry.mockResolvedValue(true)
    mockUpload.mockImplementation((async () => {
      documents.push({ id: 'doc-1', sha256_hash: 'sha-PDFBYTES', journal_entry_id: 'je-1', upload_source: 'api' })
      return { id: 'doc-1' }
    }) as never)
    vi.mocked(supabase.rpc).mockResolvedValueOnce({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } } as never)
    const sweep = () => importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    await expect(sweep()).rejects.toThrow('BOKIO_UPLOAD_MAPPING_FAILED')

    expect(await sweep()).toMatchObject({ scanned: 1, linked: 0, skipped: 1, failed: 0, partial: false })
    expect(mockUpload).toHaveBeenCalledTimes(1)
    expect(supabase.rpc).toHaveBeenLastCalledWith('record_bokio_upload', {
      p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'doc-1',
    })
  })

  it('keeps a dotted Bokio description as a basename and appends the effective extension', async () => {
    const supabase = wireBokio()
    mockFetchUploads.mockResolvedValue([{ ...UPLOAD, description: 'Kvitto 1.2' }] as never)

    await importProviderDocuments({
      supabase,
      companyId: COMPANY,
      userId: USER,
      consentId: 'c1',
    })

    const [, , , file] = mockUpload.mock.calls[0]
    expect(file).toMatchObject({ name: 'Kvitto 1.2.pdf', type: 'application/pdf' })
  })

  it('sanitizes an extensionless Fortnox filename and appends the effective extension', async () => {
    const supabase = wireFortnox({
      connections: [{ ...FORTNOX_CONNECTION, name: '../A12' }],
    })

    await importProviderDocuments({
      supabase,
      companyId: COMPANY,
      userId: USER,
      consentId: 'c1',
    })

    const [, , , file] = mockUpload.mock.calls[0]
    expect(file).toMatchObject({ name: 'A12.pdf', type: 'application/pdf' })
  })

  it('re-resolves consent once after a Fortnox 401 and retries the same attachment', async () => {
    const supabase = wireFortnox()
    mockResolveConsent
      .mockResolvedValueOnce({
        consent: { provider: 'fortnox' },
        accessToken: 'expired-token',
      } as never)
      .mockResolvedValueOnce({
        consent: { provider: 'fortnox' },
        accessToken: 'fresh-token',
      } as never)
    mockDownloadFortnoxArchiveFile
      .mockRejectedValueOnce(new FortnoxApiError('unauthorized', 401))
      .mockResolvedValueOnce({ bytes: bytesOf('FORTNOX-PDF'), contentType: 'application/pdf' })

    const result = await importProviderDocuments({
      supabase,
      companyId: COMPANY,
      userId: USER,
      consentId: 'c1',
    })

    expect(result).toMatchObject({ scanned: 1, linked: 1, failed: 0 })
    expect(mockResolveConsent).toHaveBeenCalledTimes(2)
    // A real refresh of the refused token, not a re-read that hands it back.
    expect(mockResolveConsent).toHaveBeenLastCalledWith(COMPANY, 'c1', { rejectedAccessToken: 'expired-token' })
    expect(mockDownloadFortnoxArchiveFile).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      'expired-token',
      'fortnox-file-1',
    )
    expect(mockDownloadFortnoxArchiveFile).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      'fresh-token',
      'fortnox-file-1',
    )
  })

  describe('a connection the provider refuses (B11)', () => {
    const THREE_FILES: FortnoxFileConnection[] = [
      { ...FORTNOX_CONNECTION, fileId: 'f-1' },
      { ...FORTNOX_CONNECTION, fileId: 'f-2' },
      { ...FORTNOX_CONNECTION, fileId: 'f-3' },
    ]
    const tokens = (...accessTokens: string[]) => {
      for (const accessToken of accessTokens) {
        mockResolveConsent.mockResolvedValueOnce({ consent: { provider: 'fortnox' }, accessToken } as never)
      }
    }
    const run = (supabase: SupabaseClient) =>
      importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    it('stops the sweep once, without trying the files left, when the refreshed token is refused too', async () => {
      const supabase = wireFortnox({ connections: THREE_FILES })
      tokens('expired-token', 'refused-token')
      mockDownloadFortnoxArchiveFile.mockRejectedValue(new FortnoxApiError('unauthorized', 401))

      const error = await run(supabase).catch((e) => e)

      expect(error).toBeInstanceOf(ProviderConnectionRefusedError)
      expect(error).toMatchObject({ provider: 'fortnox', code: 'PROVIDER_AUTH_EXPIRED', providerStatus: 401 })
      // The first file and its one retry; f-2 and f-3 are never asked for.
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(2)
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('outlives the token expiring mid-slice: the rest of the files come in on the new token', async () => {
      // The hourly pattern in production: Fortnox retires the token while our
      // clock still calls it valid, and every later file of the slice failed.
      const supabase = wireFortnox({ connections: THREE_FILES })
      tokens('old-token', 'new-token')
      const pdf = { bytes: bytesOf('FORTNOX-PDF'), contentType: 'application/pdf' }
      mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, token, fileId) => {
        if (token === 'old-token' && fileId !== 'f-1') throw new FortnoxApiError('unauthorized', 401)
        return { ...pdf, bytes: bytesOf(`PDF-${fileId}`) }
      })

      const result = await run(supabase)

      expect(result).toMatchObject({ scanned: 3, linked: 3, failed: 0 })
      expect(mockResolveConsent).toHaveBeenCalledTimes(2)
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenLastCalledWith(expect.anything(), 'new-token', 'f-3')
    })

    it('reads a later 401 on the refreshed token as a refused connection, without refreshing again', async () => {
      const supabase = wireFortnox({ connections: THREE_FILES })
      tokens('old-token', 'new-token')
      mockDownloadFortnoxArchiveFile
        .mockRejectedValueOnce(new FortnoxApiError('unauthorized', 401))
        .mockResolvedValueOnce({ bytes: bytesOf('PDF-1'), contentType: 'application/pdf' })
        .mockRejectedValue(new FortnoxApiError('unauthorized', 401))

      await expect(run(supabase)).rejects.toBeInstanceOf(ProviderConnectionRefusedError)

      expect(mockResolveConsent).toHaveBeenCalledTimes(2)
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(3)
      expect(mockUpload).toHaveBeenCalledTimes(1)
    })

    it('stops on a grant the refresh is refused (consent expired)', async () => {
      const supabase = wireFortnox({ connections: THREE_FILES })
      tokens('old-token')
      const dead = new ProviderCallError('PROVIDER_AUTH_EXPIRED', 'fortnox', 'refresh refused', { providerCode: 'invalid_grant' })
      mockResolveConsent.mockRejectedValueOnce(dead)
      mockDownloadFortnoxArchiveFile.mockRejectedValue(new FortnoxApiError('unauthorized', 401))

      await expect(run(supabase)).rejects.toBe(dead)
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(1)
    })

    it('ends the slice on a refresh that failed transiently, so the page retries it whole', async () => {
      const supabase = wireFortnox({ connections: THREE_FILES })
      tokens('old-token')
      const blink = new ProviderCallError('PROVIDER_UPSTREAM_ERROR', 'fortnox', 'refresh 503', { status: 503 })
      mockResolveConsent.mockRejectedValueOnce(blink)
      mockDownloadFortnoxArchiveFile.mockRejectedValue(new FortnoxApiError('unauthorized', 401))

      await expect(run(supabase)).rejects.toBe(blink)
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(1)
    })

    it('ends the slice on a refresh that timed out, instead of failing every file left', async () => {
      const supabase = wireFortnox({ connections: THREE_FILES })
      tokens('old-token')
      const timeout = new Error('credential refresh timed out')
      mockResolveConsent.mockRejectedValueOnce(timeout)
      mockDownloadFortnoxArchiveFile.mockRejectedValue(new FortnoxApiError('unauthorized', 401))

      await expect(run(supabase)).rejects.toBe(timeout)
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(1)
    })

    it('refreshes and lists again when the token died before the listing', async () => {
      const supabase = wireFortnox()
      tokens('old-token', 'new-token')
      mockFetchFortnoxFinancialYears.mockRejectedValueOnce(new FortnoxApiError('unauthorized', 401))

      const result = await run(supabase)

      expect(result).toMatchObject({ scanned: 1, linked: 1, failed: 0 })
      expect(mockResolveConsent).toHaveBeenLastCalledWith(COMPANY, 'c1', { rejectedAccessToken: 'old-token' })
    })

    it('still counts a file that fails for its own reason and carries on', async () => {
      const supabase = wireFortnox({ connections: THREE_FILES })
      mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, fileId) => {
        if (fileId === 'f-2') throw new FortnoxApiError('not found', 404)
        return { bytes: bytesOf(`PDF-${fileId}`), contentType: 'application/pdf' }
      })

      const result = await run(supabase)

      expect(result).toMatchObject({ scanned: 3, linked: 2, failed: 1 })
      expect(mockResolveConsent).toHaveBeenCalledTimes(1)
      // Named by the verifikat it was meant for, so the page can say which.
      expect(result.failedSamples).toEqual([
        { uploadId: expect.any(String), kind: 'voucher', label: 'A12', date: '2021-03-01', journalEntryId: 'je-1' },
      ])
    })

    it('names no more failed files than the cap, while the count goes on', async () => {
      const many: FortnoxFileConnection[] = Array.from({ length: MAX_FAILED_SAMPLES + 3 }, (_, i) => ({
        ...FORTNOX_CONNECTION,
        fileId: `f-${String(i).padStart(4, '0')}`,
      }))
      const supabase = wireFortnox({ connections: many })
      mockDownloadFortnoxArchiveFile.mockRejectedValue(new FortnoxApiError('not found', 404))

      const result = await run(supabase)

      expect(result.failed).toBe(MAX_FAILED_SAMPLES + 3)
      expect(result.failedSamples).toHaveLength(MAX_FAILED_SAMPLES)
    })

    it('stops at a Bokio token the provider refuses: it cannot be refreshed', async () => {
      const supabase = wireBokio()
      mockFetchUploads.mockResolvedValue([UPLOAD, { ...UPLOAD, id: 'up-2' }] as never)
      mockDownload.mockRejectedValue(new BokioApiError('Bokio API error: 401 Unauthorized', 401))

      const error = await run(supabase).catch((e) => e)

      expect(error).toMatchObject({ provider: 'bokio', code: 'PROVIDER_AUTH_EXPIRED', providerStatus: 401 })
      expect(mockDownload).toHaveBeenCalledTimes(1)
      expect(mockResolveConsent).toHaveBeenCalledTimes(1)
    })

    it('stops at a Bokio listing refused for lack of rights', async () => {
      const supabase = wireBokio()
      mockFetchUploads.mockRejectedValue(new BokioApiError('Bokio API error: 403 Forbidden', 403))

      await expect(run(supabase)).rejects.toMatchObject({ code: 'PROVIDER_RESOURCE_FORBIDDEN', providerStatus: 403 })
      expect(mockDownload).not.toHaveBeenCalled()
    })
  })

  it('explains that a Fortnox 403 requires reconnecting with attachment scopes', async () => {
    const supabase = wireFortnox()
    mockFetchFortnoxFinancialYears.mockRejectedValue(
      new FortnoxApiError('forbidden', 403),
    )

    await expect(
      importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
      }),
    ).rejects.toThrow('Fortnox consent lacks archive/connectfile scope: reconnect required')
  })

  // Six companies hit exactly this between 2026-08-13 and 08-19 and were told
  // "kunde inte importera underlag, försök igen", with a retry that could not
  // work: Fortnox answers an unscoped attachment listing with 400 plus a
  // behörighet message, not only with 403.
  it('treats a Fortnox 400 that names the missing permission as the same failure', async () => {
    const supabase = wireFortnox()
    mockFetchFortnoxFinancialYears.mockRejectedValue(
      new FortnoxApiError(
        'bad request',
        400,
        JSON.stringify({
          ErrorInformation: {
            error: 1,
            message: 'Otillräcklig behörighet för att utföra anropet',
            code: 2000663,
          },
        }),
      ),
    )

    await expect(
      importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
      }),
    ).rejects.toThrow('Fortnox consent lacks archive/connectfile scope: reconnect required')
  })

  // The error says "reconnect" for every refusal. What Fortnox answered rides
  // along for the log: the only thing that tells a token without the scopes
  // from a company without the licence, which no reconnect changes.
  it('keeps what Fortnox answered on the refusal, for the listing and for a download', async () => {
    const licence = new FortnoxApiError(
      'bad request',
      400,
      JSON.stringify({
        ErrorInformation: { error: 1, message: 'Det finns ingen aktiv licens för önskat scope', code: 2001101 },
      }),
    )
    const run = (supabase: SupabaseClient) =>
      importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' }).catch(
        (error: unknown) => error,
      )

    const listing = wireFortnox()
    mockFetchFortnoxFinancialYears.mockRejectedValue(licence)
    const refusedListing = await run(listing)
    expect(refusedListing).toBeInstanceOf(FortnoxDocumentScopesRequiredError)
    expect((refusedListing as FortnoxDocumentScopesRequiredError).refusal).toEqual({
      providerStatus: 400,
      providerCode: '2001101',
      providerMessage: 'Det finns ingen aktiv licens för önskat scope',
      reason: 'license',
    })

    const download = wireFortnox()
    mockDownloadFortnoxArchiveFile.mockRejectedValue(new FortnoxApiError('forbidden', 403))
    const refusedDownload = await run(download)
    expect((refusedDownload as FortnoxDocumentScopesRequiredError).refusal).toEqual({
      providerStatus: 403,
      providerCode: null,
      providerMessage: null,
      reason: 'permission',
    })
  })

  it('explains that a Fortnox archive-download 403 requires reconnecting', async () => {
    const supabase = wireFortnox()
    mockDownloadFortnoxArchiveFile.mockRejectedValue(
      new FortnoxApiError('forbidden', 403),
    )

    await expect(
      importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
      }),
    ).rejects.toThrow('Fortnox consent lacks archive/connectfile scope: reconnect required')
  })

  it('does not WORM-link a receipt when the local source voucher identity is ambiguous', async () => {
    const supabase = wireFortnox({
      vouchers: [
        {
          id: 'je-1',
          fiscal_period_id: 'fp-2021',
          entry_date: '2021-03-01',
          source_voucher_series: 'A',
          source_voucher_number: 12,
        },
        {
          id: 'je-duplicate',
          fiscal_period_id: 'fp-2021',
          entry_date: '2021-03-01',
          source_voucher_series: 'A',
          source_voucher_number: 12,
        },
      ],
    })

    const result = await importProviderDocuments({
      supabase,
      companyId: COMPANY,
      userId: USER,
      consentId: 'c1',
    })

    expect(result).toMatchObject({ scanned: 1, linked: 0, unmatched: 1, failed: 0 })
    expect(result.unmatchedSamples[0]).toMatchObject({ voucher: 'A12', reason: 'several_posted' })
    expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
  })

  describe('a re-synced year: a reversed copy of each verifikat beside the live one (PH 163)', () => {
    // Replacing a year by an SIE re-sync reverses the first import's copy and
    // imports the year again: both copies carry the same source ref (A12).
    const liveCopy = { id: 'je-live', fiscal_period_id: 'fp-2021', entry_date: '2021-03-01', source_voucher_series: 'A', source_voucher_number: 12, status: 'posted' }
    const firstCopy = { ...liveCopy, id: 'je-first-copy', status: 'reversed' }

    it('links the Fortnox file to the live copy, never to the reversed one', async () => {
      const supabase = wireFortnox({ vouchers: [firstCopy, liveCopy] })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ scanned: 1, linked: 1, unmatched: 0, failed: 0 })
      expect(mockUpload).toHaveBeenCalledTimes(1)
      expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-live', idempotency_key: 'je-live' })
    })

    it('counts the live copy as a would-link in the dry run', async () => {
      const supabase = wireFortnox({ vouchers: [firstCopy, liveCopy] })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun: true })

      expect(result).toMatchObject({ dryRun: true, linked: 1, unmatched: 0 })
      expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
    })

    it('links a Bokio receipt to the live copy too: the sweep is shared', async () => {
      mockFetchUploads.mockResolvedValue([UPLOAD] as never)
      mockFetchVoucherIndex.mockResolvedValue(new Map([['bokio-je-1', VOUCHER_REF]]))
      mockDownload.mockResolvedValue({ bytes: bytesOf('PDFBYTES'), contentType: 'application/pdf' })
      const bokioLive = { ...liveCopy, source_voucher_series: 'V', source_voucher_number: 33 }
      const supabase = rangeMockSupabase({
        fiscal_periods: PERIODS,
        journal_entries: [{ ...bokioLive, id: 'je-first-copy', status: 'reversed' }, bokioLive],
        document_attachments: [],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ provider: 'bokio', linked: 1, unmatched: 0 })
      expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-live' })
    })

    it('leaves a ref only reversed copies carry unmatched, with its reason and without a download', async () => {
      const supabase = wireFortnox({ vouchers: [firstCopy] })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ scanned: 1, linked: 0, unmatched: 1, failed: 0 })
      expect(result.unmatchedSamples).toEqual([
        { uploadId: 'fortnox-file-1', voucher: 'A12', date: '2021-02-04', reason: 'only_reversed', fileName: 'kvitto.pdf' },
      ])
      expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('still refuses two live copies beside a reversed one', async () => {
      const supabase = wireFortnox({ vouchers: [firstCopy, liveCopy, { ...liveCopy, id: 'je-live-2' }] })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 0, unmatched: 1 })
      expect(result.unmatchedSamples[0]).toMatchObject({ voucher: 'A12', reason: 'several_posted' })
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('reports the live copy in a klarmarkerat year as locked, without a download', async () => {
      const supabase = wireFortnox({
        vouchers: [firstCopy, liveCopy],
        periods: [{ ...PERIODS[0], is_closed: true, locked_at: '2026-09-30T11:52:22Z' }],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 0, locked: 1, unmatched: 0, failed: 0 })
      expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
    })

    it('leaves the live copy alone when it already carries underlag from another path', async () => {
      const supabase = wireFortnox({
        vouchers: [firstCopy, liveCopy],
        existingAttachments: [{ id: 'manual-doc', sha256_hash: 'sha-OTHER', journal_entry_id: 'je-live', upload_source: 'file_upload' }],
      })

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 0, skipped: 1, unmatched: 0 })
      expect(mockDownloadFortnoxArchiveFile).not.toHaveBeenCalled()
    })

    it('links the live copy although the reversed copy kept the file an earlier run linked', async () => {
      // The earlier run's document stays on the reversed copy (it cannot be
      // removed), and the live verifikat in the books gets its own.
      const supabase = wireFortnox({
        vouchers: [firstCopy, liveCopy],
        existingAttachments: [{ id: 'earlier-run', sha256_hash: 'sha-FORTNOX-PDF', journal_entry_id: 'je-first-copy', upload_source: 'api' }],
      })
      mockArchivedForOwnEntry.mockResolvedValue(true)

      const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

      expect(result).toMatchObject({ linked: 1, skipped: 0 })
      expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-live' })
    })

    // The run before the re-run recorded each Bokio upload against the file
    // it put on the first copy, and record_bokio_upload keeps that document:
    // the live copy's document for the same upload is refused as a conflict
    // (#51). The file is on the live verifikat by then, so the upload is
    // recorded as the first copy's document again and nothing failed.
    describe('a Bokio upload recorded against its file on the reversed copy (#51)', () => {
      const bokioLive = { ...liveCopy, source_voucher_series: 'V', source_voucher_number: 33 }
      const bokioFirstCopy = { ...bokioLive, id: 'je-first-copy', status: 'reversed' }
      const onFirstCopy = { id: 'earlier-run', sha256_hash: 'sha-PDFBYTES', journal_entry_id: 'je-first-copy', upload_source: 'api' }

      function wireBokioResync(existingAttachments: ExistingAttachment[]) {
        mockFetchUploads.mockResolvedValue([UPLOAD] as never)
        mockFetchVoucherIndex.mockResolvedValue(new Map([['bokio-je-1', VOUCHER_REF]]))
        mockDownload.mockResolvedValue({ bytes: bytesOf('PDFBYTES'), contentType: 'application/pdf' })
        mockArchivedForOwnEntry.mockResolvedValue(true)
        return rangeMockSupabase({
          fiscal_periods: PERIODS,
          journal_entries: [bokioFirstCopy, bokioLive],
          document_attachments: existingAttachments,
          // What the run before the re-run recorded: the file on the first copy.
          migration_source_records: [{ id: 'record-1', source_id: 'up-1', target_id: 'earlier-run' }],
        })
      }

      it('links the file to the live copy and counts it linked, not failed', async () => {
        const supabase = wireBokioResync([onFirstCopy])
        keepsRecordedDocument(supabase, 'earlier-run')

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ provider: 'bokio', linked: 1, skipped: 0, failed: 0 })
        expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'je-live' })
        // Recorded as the document on the first copy again, which the database keeps.
        expect(supabase.rpc).toHaveBeenCalledWith('record_bokio_upload', {
          p_company_id: COMPANY, p_consent_id: 'c1', p_upload_id: 'up-1', p_document_id: 'earlier-run',
        })
        expect(mockRecordDocumentArrival).toHaveBeenCalledTimes(1)
      })

      it('skips it on the next run without a failure', async () => {
        const supabase = wireBokioResync([
          onFirstCopy,
          { id: 'live-doc', sha256_hash: 'sha-PDFBYTES', journal_entry_id: 'je-live', upload_source: 'api' },
        ])
        keepsRecordedDocument(supabase, 'earlier-run')

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ linked: 0, skipped: 1, failed: 0 })
        expect(mockUpload).not.toHaveBeenCalled()
      })

      it('still counts a conflict as failed when the recorded file holds other content', async () => {
        const supabase = wireBokioResync([
          { ...onFirstCopy, sha256_hash: 'sha-OTHER-CONTENT' },
        ])
        keepsRecordedDocument(supabase, 'earlier-run')

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ linked: 0, failed: 1 })
        expect(mockRecordDocumentArrival).not.toHaveBeenCalled()
      })
    })
  })

  it('counts a receipt as unmatched when its journalEntryId is not in the Bokio voucher index', async () => {
    // e.g. an unparseable journalEntryNumber: must be reported, not dropped.
    const supabase = wireBokio()
    mockFetchVoucherIndex.mockResolvedValue(new Map<string, BokioVoucherRef>())

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ scanned: 1, linked: 0, unmatched: 1 })
    expect(result.unmatchedSamples[0]).toMatchObject({ uploadId: 'up-1', voucher: '(unresolved)' })
    expect(mockDownload).not.toHaveBeenCalled()
  })

  it('handles a company with no uploads as an all-zero no-op', async () => {
    const supabase = wireBokio()
    mockFetchUploads.mockResolvedValue([] as never)

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ scanned: 0, linked: 0, skipped: 0, unmatched: 0, failed: 0 })
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('is best-effort: a failed receipt is counted, not thrown, and the sweep continues', async () => {
    const upload2 = { id: 'up-2', description: 'Faktura', contentType: 'application/pdf', journalEntryId: 'bokio-je-2' }
    const supabase = rangeMockSupabase({
      fiscal_periods: PERIODS,
      journal_entries: [
        { id: 'je-1', fiscal_period_id: 'fp-2021', entry_date: '2021-03-01', source_voucher_series: 'V', source_voucher_number: 33 },
        { id: 'je-2', fiscal_period_id: 'fp-2021', entry_date: '2021-04-01', source_voucher_series: 'V', source_voucher_number: 34 },
      ],
      document_attachments: [],
    })
    mockFetchUploads.mockResolvedValue([UPLOAD, upload2] as never)
    mockFetchVoucherIndex.mockResolvedValue(
      new Map<string, BokioVoucherRef>([
        ['bokio-je-1', VOUCHER_REF],
        ['bokio-je-2', { series: 'V', number: 34, date: '2021-04-01' }],
      ]),
    )
    // First download fails, second succeeds.
    mockDownload
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ bytes: bytesOf('OK'), contentType: 'application/octet-stream' })

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ scanned: 2, linked: 1, failed: 1 })
    expect(mockUpload).toHaveBeenCalledTimes(1)
  })

  it('archives identical content onto each of several verifikat within one run', async () => {
    const upload2 = { id: 'up-2', description: 'Kontrakt', contentType: 'application/pdf', journalEntryId: 'bokio-je-2' }
    const supabase = rangeMockSupabase({
      fiscal_periods: PERIODS,
      journal_entries: [
        { id: 'je-1', fiscal_period_id: 'fp-2021', entry_date: '2021-03-01', source_voucher_series: 'V', source_voucher_number: 33 },
        { id: 'je-2', fiscal_period_id: 'fp-2021', entry_date: '2021-04-01', source_voucher_series: 'V', source_voucher_number: 34 },
      ],
      document_attachments: [],
    })
    mockFetchUploads.mockResolvedValue([UPLOAD, upload2] as never)
    mockFetchVoucherIndex.mockResolvedValue(
      new Map<string, BokioVoucherRef>([
        ['bokio-je-1', VOUCHER_REF],
        ['bokio-je-2', { series: 'V', number: 34, date: '2021-04-01' }],
      ]),
    )
    // Both uploads are the same file content (one arrende contract, two vouchers).
    mockDownload.mockResolvedValue({ bytes: bytesOf('PDFBYTES'), contentType: 'application/octet-stream' })

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ scanned: 2, linked: 2, skipped: 0 })
    expect(mockUpload).toHaveBeenCalledTimes(2)
    const targets = mockUpload.mock.calls.map((c) => (c[4] as { journal_entry_id: string }).journal_entry_id)
    expect(targets).toEqual(['je-1', 'je-2'])
  })

  it('trusts sniffed magic bytes over a wrong declared contentType', async () => {
    const supabase = wireBokio()
    // Bokio's uploads list says PNG but the actual bytes are a JPEG.
    mockFetchUploads.mockResolvedValue([{ ...UPLOAD, contentType: 'image/png' }] as never)
    mockDownload.mockResolvedValue({ bytes: receiptImage('jpeg'), contentType: 'application/octet-stream' })

    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

    expect(result).toMatchObject({ scanned: 1, linked: 1, failed: 0 })
    const [, , , file] = mockUpload.mock.calls[0]
    expect(file).toMatchObject({ name: 'Kvitto.jpg', type: 'image/jpeg' })
  })

  it('resolves the current import without an undone or replaced predecessor blocking the file', async () => {
    wireBokio()
    const supabase=rangeMockSupabase({fiscal_periods:PERIODS,
      journal_entries:[
        {...GNUBOK_VOUCHERS[0],id:'old',status:'reversed',reversed_by_id:'storno',import_batch_id:'old-import'},
        {...GNUBOK_VOUCHERS[0],id:'current',status:'posted',reversed_by_id:null,import_batch_id:'new-import'},
      ],sie_imports:[{id:'old-import'}]})
    const result=await importProviderDocuments({supabase,companyId:COMPANY,userId:USER,consentId:'c1'})
    expect(result).toMatchObject({linked:1,unmatched:0})
    expect(mockUpload).toHaveBeenCalledWith(expect.anything(),USER,COMPANY,expect.anything(),expect.objectContaining({journal_entry_id:'current'}))
  })

  it('does not select a retired import when there is no current source voucher', async () => {
    wireBokio()
    const supabase=rangeMockSupabase({fiscal_periods:PERIODS,
      journal_entries:[{...GNUBOK_VOUCHERS[0],import_batch_id:'old-import'}],sie_imports:[{id:'old-import'}]})
    const result=await importProviderDocuments({supabase,companyId:COMPANY,userId:USER,consentId:'c1',review:{offset:0,limit:25}})
    expect(result).toMatchObject({linked:0,unmatched:1,unmatchedReview:{reasonCounts:{missing_voucher:1}}})
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('still refuses multiple current candidates without changing any document', async () => {
    wireBokio()
    const supabase=rangeMockSupabase({fiscal_periods:PERIODS,
      journal_entries:[{...GNUBOK_VOUCHERS[0],id:'one',import_batch_id:'current-import'},
        {...GNUBOK_VOUCHERS[0],id:'two',import_batch_id:'another-current-import'}]})
    const result=await importProviderDocuments({supabase,companyId:COMPANY,userId:USER,consentId:'c1',review:{offset:0,limit:25}})
    expect(result).toMatchObject({linked:0,unmatched:1,unmatchedReview:{reasonCounts:{ambiguous:1}}})
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('publishes completed-file counters while a later download is still in flight',async()=>{
    const supabase=wireBokio()
    mockFetchUploads.mockResolvedValue(Array.from({length:11},(_,i)=>({...UPLOAD,id:`file-${String(i).padStart(2,'0')}`})))
    let release!:()=>void
    const waiting=new Promise<void>(resolve=>{release=resolve});let calls=0
    mockDownload.mockImplementation(async()=>{if(++calls===11)await waiting;return {bytes:bytesOf('PDFBYTES'),contentType:'application/pdf'}})
    const progress=vi.fn();let finished=false
    const task=importProviderDocuments({supabase,companyId:COMPANY,userId:USER,consentId:'c1',onProgress:progress}).then(value=>{finished=true;return value})
    await vi.waitFor(()=>expect(progress).toHaveBeenCalledWith(expect.objectContaining({scanned:10,total:11})))
    expect(finished).toBe(false);release()
    expect(await task).toMatchObject({scanned:11,linked:1,skipped:10})
    expect(progress.mock.calls.some(([value])=>value.scanned===10)).toBe(true)
  })

  it('reviews all unmatched files without downloads, writes or the 20-sample limit', async () => {
    mockFetchUploads.mockResolvedValue(Array.from({length:55},(_,i)=>({...UPLOAD,id:`file-${String(i).padStart(2,'0')}`})) as never)
    mockFetchVoucherIndex.mockResolvedValue(new Map([['bokio-je-1',VOUCHER_REF]]))
    const supabase=rangeMockSupabase({fiscal_periods:PERIODS,journal_entries:[]})
    const result=await importProviderDocuments({supabase,companyId:COMPANY,userId:USER,consentId:'c1',
      dryRun:false,timeBudgetMs:0,review:{offset:25,limit:25}})
    expect(result).toMatchObject({dryRun:true,unmatched:55,partial:false,
      unmatchedReview:{total:55,filteredTotal:55,offset:25,reasonCounts:{missing_voucher:55}}})
    expect(result.unmatchedReview?.items).toHaveLength(25)
    expect(result.unmatchedReview?.items[0]).toMatchObject({uploadId:'file-25',fileName:'Kvitto',voucher:'V33',reason:'missing_voucher'})
    expect(result.unmatchedSamples).toHaveLength(20)
    expect(mockDownload).not.toHaveBeenCalled();expect(mockUpload).not.toHaveBeenCalled();expect(supabase.rpc).not.toHaveBeenCalled()
  })

  describe('time budget and cursor (resumable sweep)', () => {
    const THREE_CONNECTIONS: FortnoxFileConnection[] = [
      { ...FORTNOX_CONNECTION, fileId: 'file-c', name: 'c.pdf' },
      { ...FORTNOX_CONNECTION, fileId: 'file-a', name: 'a.pdf' },
      { ...FORTNOX_CONNECTION, fileId: 'file-b', name: 'b.pdf' },
    ]

    it('stops after the attachment in flight once the budget is spent and hands back a cursor', async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
      // Each download "costs" 100 ms of wall clock; the budget allows one.
      let clock = 0
      mockDownloadFortnoxArchiveFile.mockImplementation(async () => {
        clock += 100
        return { bytes: bytesOf('FORTNOX-PDF-' + clock), contentType: 'application/pdf' }
      })

      const first = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        timeBudgetMs: 50,
        now: () => clock,
      })

      expect(first).toMatchObject({
        total: 3,
        scanned: 1,
        linked: 1,
        partial: true,
        nextCursor: 'file-a',
      })
      // Sorted by provider id, so the first slice is file-a, not file-c.
      expect(mockUpload.mock.calls[0][3]).toMatchObject({ name: 'a.pdf' })

      const second = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        cursor: first.nextCursor,
        timeBudgetMs: 1_000_000,
        now: () => clock,
      })

      expect(second).toMatchObject({ total: 3, scanned: 2, linked: 2, partial: false, nextCursor: null })
      expect(mockUpload.mock.calls.map((call) => (call[3] as { name: string }).name)).toEqual([
        'a.pdf',
        'b.pdf',
        'c.pdf',
      ])
    })

    it('spends the budget on attachments only, not on listing the provider archive', async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
      // Listing "costs" 1000 ms, each download 100 ms; the budget fits two downloads.
      let clock = 0
      mockFetchFortnoxFileConnections.mockImplementation(async () => {
        clock += 1_000
        return THREE_CONNECTIONS
      })
      mockDownloadFortnoxArchiveFile.mockImplementation(async () => {
        clock += 100
        return { bytes: bytesOf('FORTNOX-PDF-' + clock), contentType: 'application/pdf' }
      })

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        timeBudgetMs: 150,
        now: () => clock,
      })

      expect(result).toMatchObject({ total: 3, scanned: 2, linked: 2, partial: true, nextCursor: 'file-b' })
    })

    it('stops at an absolute sweep deadline the listing already counts against (crm#1581)', async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
      // The listing "costs" 1000 ms and each download 100 ms. The server's
      // slice sweeps to its function's deadline: 1150 ms from the start fits
      // two downloads after the listing, however large the budget.
      let clock = 0
      mockFetchFortnoxFileConnections.mockImplementation(async () => {
        clock += 1_000
        return THREE_CONNECTIONS
      })
      mockDownloadFortnoxArchiveFile.mockImplementation(async () => {
        clock += 100
        return { bytes: bytesOf('FORTNOX-PDF-' + clock), contentType: 'application/pdf' }
      })

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        timeBudgetMs: 1_000_000,
        sweepDeadline: 1_150,
        now: () => clock,
      })

      expect(result).toMatchObject({ total: 3, scanned: 2, linked: 2, partial: true, nextCursor: 'file-b' })
    })

    it('always processes at least one attachment per call even when the budget is already spent', async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        timeBudgetMs: 0,
        now: () => 0,
      })

      expect(result).toMatchObject({ scanned: 1, linked: 1, partial: true, nextCursor: 'file-a' })
    })

    it('treats a cursor past the last id as a complete, empty slice', async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        cursor: 'file-z',
      })

      expect(result).toMatchObject({ total: 3, scanned: 0, linked: 0, partial: false, nextCursor: null })
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('starts a retried slice at the point the saved run reached, not at the tab cursor (crm#1581)', async () => {
      // The server folded the slice that handled file-b, but the tab lost the
      // answer and retries from file-a: file-b is not downloaded again.
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        cursor: 'file-a',
        savedRun: { provider: 'fortnox', complete: false, nextCursor: 'file-b' },
      })

      expect(result).toMatchObject({ total: 3, scanned: 1, linked: 1, partial: false, nextCursor: null })
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(1)
      expect(mockUpload.mock.calls.map((call) => (call[3] as { name: string }).name)).toEqual(['c.pdf'])
    })

    it('names the provider before it reads anything from it', async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
      const onStart = vi.fn(async () => {
        expect(mockFetchFortnoxFileConnections).not.toHaveBeenCalled()
      })

      await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        onStart,
      })

      expect(onStart.mock.calls).toEqual([['fortnox']])
      expect(mockFetchFortnoxFileConnections).toHaveBeenCalled()
    })

    it("keeps the tab cursor when the saved run is another provider's", async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
      mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, id) => ({
        bytes: bytesOf('PDF-' + id),
        contentType: 'application/pdf',
      }))

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        cursor: 'file-a',
        savedRun: { provider: 'bokio', complete: false, nextCursor: 'file-b' },
      })

      expect(result).toMatchObject({ total: 3, scanned: 2, linked: 2, partial: false })
    })

    it('resumes after the last handled id even when the provider list changed in between', async () => {
      // Slice 1 handled file-a. Before slice 2, Fortnox gained a file sorting
      // BEFORE the resume point (file-0) and lost file-b. An index cursor
      // would now skip one; an id cursor continues with everything > file-a.
      const supabase = wireFortnox({
        connections: [
          { ...FORTNOX_CONNECTION, fileId: 'file-0', name: '0.pdf' },
          { ...FORTNOX_CONNECTION, fileId: 'file-a', name: 'a.pdf' },
          { ...FORTNOX_CONNECTION, fileId: 'file-c', name: 'c.pdf' },
          { ...FORTNOX_CONNECTION, fileId: 'file-d', name: 'd.pdf' },
        ],
      })
      // Distinct bytes per file: the default mock returns the same bytes for
      // every download, and identical content on the same verifikat is
      // (correctly) deduped, which is not what this test is about.
      mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, id) => ({
        bytes: bytesOf('PDF-' + id),
        contentType: 'application/pdf',
      }))

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        cursor: 'file-a',
      })

      expect(result).toMatchObject({ total: 4, scanned: 2, linked: 2, partial: false })
      expect(mockUpload.mock.calls.map((call) => (call[3] as { name: string }).name)).toEqual([
        'c.pdf',
        'd.pdf',
      ])
    })

    it('retries the file in flight when the execution budget is cut, without counting it as failed', async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
      mockDownloadFortnoxArchiveFile
        .mockResolvedValueOnce({ bytes: bytesOf('PDF-file-a'), contentType: 'application/pdf' })
        .mockRejectedValueOnce(new ExecutionBudgetExceeded('underlag-test'))

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
      })

      // The retried file is scanned once, by the slice that finishes it.
      expect(result).toMatchObject({ partial: true, nextCursor: 'file-a', failed: 0, linked: 1, scanned: 1 })
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(2)
    })

    it('counts a file the hard stop cut as the first of its slice as failed and moves past it', async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
      mockDownloadFortnoxArchiveFile
        .mockRejectedValueOnce(new ExecutionBudgetExceeded('underlag-test'))
        .mockResolvedValue({ bytes: bytesOf('PDF-file-b'), contentType: 'application/pdf' })

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
      })

      // A fresh slice could not finish it: retrying it again would never advance.
      expect(result).toMatchObject({ failed: 1, partial: false })
      expect(mockDownloadFortnoxArchiveFile.mock.calls.length).toBeGreaterThan(1)
    })

    describe('when the listing ran past the sweep deadline', () => {
      // The listing "costs" 1000 ms and ends past the server's 900 ms sweep
      // deadline: the first file only has the time up to the hard stop.
      const lateSlice = (supabase: SupabaseClient) => {
        let clock = 0
        mockFetchFortnoxFileConnections.mockImplementation(async () => {
          clock += 1_000
          return THREE_CONNECTIONS
        })
        return importProviderDocuments({
          supabase,
          companyId: COMPANY,
          userId: USER,
          consentId: 'c1',
          timeBudgetMs: 1_000_000,
          sweepDeadline: 900,
          now: () => clock,
        })
      }

      it('ends the slice out of time, without counting the file failed, when the hard stop cuts it', async () => {
        const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
        mockDownloadFortnoxArchiveFile.mockRejectedValue(new ExecutionBudgetExceeded('underlag-test'))

        // It counted file-a failed and moved the run past it, as a file a
        // whole sweep could not finish, though it never had one.
        await expect(lateSlice(supabase)).rejects.toBeInstanceOf(ExecutionBudgetExceeded)
        expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(1)
      })

      it('still moves the run by the one file when that file finishes before the hard stop', async () => {
        const supabase = wireFortnox({ connections: THREE_CONNECTIONS })

        const result = await lateSlice(supabase)

        expect(result).toMatchObject({ scanned: 1, linked: 1, failed: 0, partial: true, nextCursor: 'file-a' })
      })
    })

    it('stops before the next file when the continuation loses the run or connection', async () => {
      const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
      const shouldContinue = vi.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)

      const result = await importProviderDocuments({
        supabase,
        companyId: COMPANY,
        userId: USER,
        consentId: 'c1',
        shouldContinue,
      })

      expect(result).toMatchObject({ partial: true, nextCursor: 'file-a', failed: 0, linked: 1 })
      expect(shouldContinue).toHaveBeenCalledTimes(2)
      expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(1)
    })

    describe('the active company switched in another tab mid-run', () => {
      // Distinct bytes per file, so no file is skipped as already archived.
      const wireThreeFiles = () => {
        const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
        mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, id) => ({
          bytes: bytesOf('PDF-' + id),
          contentType: 'application/pdf',
        }))
        return supabase
      }

      it('stops at the first refused file, leaves it next in line and counts no file failed', async () => {
        const supabase = wireThreeFiles()
        // file-a goes in; the switch lands before file-b.
        mockUpload.mockResolvedValueOnce({ id: 'doc-a' } as never).mockRejectedValue(refusedByInsertPolicy())

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({
          total: 3,
          scanned: 1,
          linked: 1,
          failed: 0,
          partial: true,
          nextCursor: 'file-a',
          companyContextRefused: true,
        })
        // file-c is never fetched: it would be refused the same way.
        expect(mockUpload).toHaveBeenCalledTimes(2)
        expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(2)
      })

      it('hands back the cursor it started from when the first file of the slice is refused', async () => {
        const supabase = wireThreeFiles()
        mockUpload.mockRejectedValue(refusedByInsertPolicy())

        const result = await importProviderDocuments({
          supabase,
          companyId: COMPANY,
          userId: USER,
          consentId: 'c1',
          cursor: 'file-a',
        })

        expect(result).toMatchObject({
          scanned: 0,
          linked: 0,
          failed: 0,
          partial: true,
          nextCursor: 'file-a',
          companyContextRefused: true,
        })
        expect(mockUpload).toHaveBeenCalledTimes(1)
      })

      it('still counts a file the database refuses for its own reason and carries on', async () => {
        const supabase = wireThreeFiles()
        mockUpload
          .mockResolvedValueOnce({ id: 'doc-a' } as never)
          .mockRejectedValueOnce(
            dbError({ code: 'P0001', message: 'Cannot attach documents to entries in a locked/closed fiscal period' }),
          )
          .mockResolvedValueOnce({ id: 'doc-c' } as never)

        const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })

        expect(result).toMatchObject({ scanned: 3, linked: 2, failed: 1, partial: false, nextCursor: null })
        expect(result.companyContextRefused).toBeUndefined()
      })
    })

    describe('an SIE import in the company holds the verifikat\'s year for a moment (55P03)', () => {
      // Distinct bytes per file, so no file is skipped as already archived.
      const wireThreeFiles = () => {
        const supabase = wireFortnox({ connections: THREE_CONNECTIONS })
        mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, id) => ({
          bytes: bytesOf('PDF-' + id),
          contentType: 'application/pdf',
        }))
        return supabase
      }
      const sweep = (supabase: SupabaseClient, cursor: string | null = null) =>
        importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1', cursor, timeBudgetMs: 10 * 60_000 })

      beforeEach(() => {
        vi.useFakeTimers()
      })
      afterEach(() => {
        vi.useRealTimers()
      })

      it('writes the file once the lock frees, instead of counting it failed', async () => {
        const supabase = wireThreeFiles()
        mockUpload
          .mockResolvedValueOnce({ id: 'doc-a' } as never)
          .mockRejectedValueOnce(refusedByHeldPeriodRow())
          .mockRejectedValueOnce(refusedByHeldPeriodRow())
          .mockResolvedValueOnce({ id: 'doc-b' } as never)
          .mockResolvedValueOnce({ id: 'doc-c' } as never)

        const running = sweep(supabase)
        await vi.runAllTimersAsync()
        const result = await running

        expect(result).toMatchObject({ scanned: 3, linked: 3, failed: 0, partial: false, nextCursor: null })
        expect(result.failedSamples).toEqual([])
        // file-b's bytes are fetched once and written on the third try.
        expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(3)
        expect(mockUpload).toHaveBeenCalledTimes(5)
        expect(mockUpload.mock.calls.map((call) => (call[3] as { name: string }).name)).toEqual([
          'a.pdf',
          'b.pdf',
          'b.pdf',
          'b.pdf',
          'c.pdf',
        ])
      })

      it('counts the file failed after a bounded number of tries when the lock never frees, and carries on', async () => {
        const supabase = wireThreeFiles()
        mockUpload.mockImplementation((async (_supabase: unknown, _user: unknown, _company: unknown, file: { name: string }) => {
          if (file.name === 'b.pdf') throw refusedByHeldPeriodRow()
          return { id: 'doc-' + file.name }
        }) as never)

        const running = sweep(supabase)
        await vi.runAllTimersAsync()
        const result = await running

        expect(result).toMatchObject({ scanned: 3, linked: 2, failed: 1, partial: false, nextCursor: null })
        expect(result.failedSamples).toEqual([expect.objectContaining({ uploadId: 'file-b', kind: 'voucher', journalEntryId: 'je-1' })])
        // One write and five more after waits: never an endless wait on one file.
        expect(mockUpload.mock.calls.filter((call) => (call[3] as { name: string }).name === 'b.pdf')).toHaveLength(6)
      })

      it('writes nothing after the wait when the import that held the year reversed the verifikat', async () => {
        // A re-sync's lock: when it lets go, je-1 is the reversed copy, and
        // a file on it could never be moved to the live one.
        const entry = { id: 'je-1', fiscal_period_id: 'fp-2021', entry_date: '2021-03-01', source_voucher_series: 'A', source_voucher_number: 12, status: 'posted' }
        const supabase = wireFortnox({ connections: THREE_CONNECTIONS, vouchers: [entry] })
        mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, id) => ({
          bytes: bytesOf('PDF-' + id),
          contentType: 'application/pdf',
        }))
        mockUpload.mockImplementation((async (_supabase: unknown, _user: unknown, _company: unknown, file: { name: string }) => {
          if (file.name === 'b.pdf') {
            entry.status = 'reversed'
            throw refusedByHeldPeriodRow()
          }
          return { id: 'doc-' + file.name }
        }) as never)

        const running = sweep(supabase)
        await vi.runAllTimersAsync()
        const result = await running

        expect(result.failedSamples).toEqual([expect.objectContaining({ uploadId: 'file-b', journalEntryId: 'je-1' })])
        expect(mockUpload.mock.calls.filter((call) => (call[3] as { name: string }).name === 'b.pdf')).toHaveLength(1)
      })

      it('leaves the file next in line when the wait does not fit the hard stop, and the next slice attaches it', async () => {
        const supabase = wireThreeFiles()
        mockUpload
          .mockResolvedValueOnce({ id: 'doc-a' } as never)
          .mockRejectedValueOnce(refusedByHeldPeriodRow())

        // Half a second to the server's hard stop: no room for the first wait.
        const cut = await withExecutionDeadline(Date.now() + 500, 'underlag-test', () => sweep(supabase))

        expect(cut).toMatchObject({ scanned: 1, linked: 1, failed: 0, partial: true, nextCursor: 'file-a' })
        expect(cut.failedSamples).toEqual([])

        mockUpload.mockImplementation((async (_supabase: unknown, _user: unknown, _company: unknown, file: { name: string }) => ({
          id: 'doc-' + file.name,
        })) as never)
        const next = await sweep(supabase, cut.nextCursor)

        expect(next).toMatchObject({ scanned: 2, linked: 2, failed: 0, partial: false, nextCursor: null })
        expect(mockUpload.mock.calls.map((call) => (call[3] as { name: string }).name)).toEqual(['a.pdf', 'b.pdf', 'b.pdf', 'c.pdf'])
      })
    })

    describe('the storage, the database or Fortnox does not answer for a while', () => {
      const nameOf = (call: unknown[]) => (call[3] as { name: string }).name
      const uploads = (name: string) => mockUpload.mock.calls.filter((call) => nameOf(call) === name)
      const stored: ExistingAttachment[] = []
      /** The files of which each write fails, and with what; a write that goes through is there for the next run. */
      let away: Record<string, (() => Error) | undefined> = {}

      // Three files with bytes of their own, all on the verifikat je-1.
      const wireBooks = () => {
        const supabase = wireFortnox({ connections: THREE_CONNECTIONS, existingAttachments: stored })
        mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, id) => ({
          bytes: bytesOf('PDF-' + id),
          contentType: 'application/pdf',
        }))
        mockArchivedForOwnEntry.mockResolvedValue(true)
        mockUpload.mockImplementation((async (
          _supabase: unknown, _user: unknown, _company: unknown,
          file: { name: string; buffer: ArrayBuffer }, metadata: { journal_entry_id: string },
        ) => {
          const failure = away[file.name]
          if (failure) throw failure()
          const id = 'doc-' + file.name
          stored.push({ id, sha256_hash: 'sha-' + Buffer.from(file.buffer).toString('utf8'), journal_entry_id: metadata.journal_entry_id, upload_source: 'api' })
          return { id }
        }) as never)
        return supabase
      }
      const slice = async (
        supabase: SupabaseClient,
        { hardStopMs = 20 * 60_000, ...opts }: { cursor?: string | null; lastTry?: boolean; timeBudgetMs?: number; hardStopMs?: number } = {},
      ) => {
        const running = withExecutionDeadline(Date.now() + hardStopMs, 'slice', () =>
          importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1', timeBudgetMs: 10 * 60_000, ...opts }))
        // Handled before the timers run, so a slice that throws is no unhandled rejection.
        const settled = running.then((result) => ({ result, error: null }), (error: unknown) => ({ result: null, error }))
        await vi.runAllTimersAsync()
        return settled
      }

      beforeEach(() => {
        stored.length = 0
        away = {}
        vi.useFakeTimers()
      })
      afterEach(() => {
        vi.useRealTimers()
      })

      const CASES: [string, () => Error][] = [
        ['storage has no connection left', storageWithoutConnections],
        ['the insert gets no answer', insertWithoutAnswer],
        ['a gateway page answers for the database', () => dbError({ message: 'Supabase answered HTTP 522 without JSON: Connection timed out' }, 'Failed to create document record')],
      ]

      it.each(CASES)('writes the file once the service is back, instead of giving it up: %s', async (_case, failure) => {
        const supabase = wireBooks()
        let tries = 0
        away = { get 'b.pdf'() { return ++tries <= 2 ? failure : undefined } }

        const { result } = await slice(supabase)

        expect(result).toMatchObject({ scanned: 3, linked: 3, failed: 0, failedSamples: [], partial: false, nextCursor: null })
        // Fetched from Fortnox once, written on the third try.
        expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(3)
        expect(uploads('b.pdf')).toHaveLength(3)
      })

      it.each(CASES)('stops before the file when the service stays away, and the next slice begins with it: %s', async (_case, failure) => {
        const supabase = wireBooks()
        away = { 'b.pdf': failure, 'c.pdf': failure }

        const { result } = await slice(supabase)

        // Not a finished run with two failures: an unfinished one with none.
        expect(result).toMatchObject({ scanned: 1, linked: 1, failed: 0, failedSamples: [], partial: true, nextCursor: 'file-a' })
        // The file after it would have met the same: it is not asked for.
        expect(mockDownloadFortnoxArchiveFile).toHaveBeenCalledTimes(2)

        away = {}
        const next = await slice(supabase, { cursor: result!.nextCursor })
        expect(next.result).toMatchObject({ scanned: 2, linked: 2, failed: 0, partial: false, nextCursor: null })
        expect(stored.map((row) => row.id)).toEqual(['doc-a.pdf', 'doc-b.pdf', 'doc-c.pdf'])
      })

      it('stops before a file Fortnox does not hand out for now, and passes one it refuses', async () => {
        const supabase = wireBooks()
        const answers: Record<string, unknown> = {
          'file-b': new FortnoxApiError('Fortnox API error: 404 Not Found', 404),
          'file-c': new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
        }
        mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, id) => {
          if (answers[id]) throw answers[id]
          return { bytes: bytesOf('PDF-' + id), contentType: 'application/pdf' }
        })

        const { result } = await slice(supabase)

        expect(result).toMatchObject({ scanned: 2, linked: 1, failed: 1, partial: true, nextCursor: 'file-b' })
        expect(result!.failedSamples).toEqual([expect.objectContaining({ uploadId: 'file-b' })])
      })

      it('ends in the error when the slice began with the file, so whoever drives the run tries it again', async () => {
        const supabase = wireBooks()
        away = { 'b.pdf': storageWithoutConnections }

        const { result, error } = await slice(supabase, { cursor: 'file-a' })

        expect(result).toBeNull()
        expect((error as Error).message).toBe('Failed to upload document: Too many connections issued to the database')
        expect(uploads('c.pdf')).toHaveLength(0)
      })

      // Five tries of a minute each: the last wait no longer fits the slice.
      it.each([false, true])('is no slow file when the hard stop ends the waits for the service (last try: %s)', async (lastTry) => {
        const supabase = wireBooks()
        mockUpload.mockImplementation((async () => {
          await new Promise((resolve) => setTimeout(resolve, 60_000))
          throw storageWithoutConnections()
        }) as never)

        const { result, error } = await slice(supabase, { cursor: 'file-a', lastTry, hardStopMs: 320_000 })

        expect(result).toBeNull()
        expect(error).toBeInstanceOf(ExecutionBudgetExceeded)
        expect(isOutage(error)).toBe(true)
      })

      describe("on the server's last try", () => {
        it('passes the one file that never gets an answer, when the files after it do', async () => {
          const supabase = wireBooks()
          away = { 'b.pdf': storageWithoutConnections }

          const { result } = await slice(supabase, { cursor: 'file-a', lastTry: true })

          expect(result).toMatchObject({ scanned: 2, linked: 1, failed: 1, partial: false, nextCursor: null })
          expect(result!.failedSamples).toEqual([expect.objectContaining({ uploadId: 'file-b' })])
        })

        it('passes none while the outage lasts: the run stays unfinished', async () => {
          const supabase = wireBooks()
          away = { 'b.pdf': storageWithoutConnections, 'c.pdf': insertWithoutAnswer }

          const { result, error } = await slice(supabase, { cursor: 'file-a', lastTry: true })

          expect(result).toBeNull()
          expect((error as Error).message).toBe('Failed to upload document: Too many connections issued to the database')
          expect(stored).toEqual([])
        })

        it('does not pass the last file of the list: nothing after it shows that the outage is over', async () => {
          const supabase = wireBooks()
          away = { 'c.pdf': insertWithoutAnswer }

          const { result, error } = await slice(supabase, { cursor: 'file-b', lastTry: true })

          expect(result).toBeNull()
          expect((error as Error).message).toBe('Failed to create document record: no message from the database driver')
        })

        it('passes none when the slice is out of time before another file got through', async () => {
          const supabase = wireBooks()
          away = { 'b.pdf': storageWithoutConnections }

          const { result, error } = await slice(supabase, { cursor: 'file-a', lastTry: true, timeBudgetMs: 10_000 })

          expect(result).toBeNull()
          expect((error as Error).message).toBe('Failed to upload document: Too many connections issued to the database')
        })

        describe('a file Fortnox answers 500 for', () => {
          const wireFortnoxFailing = (failing: string[], inPlace: string[] = [], refused: string[] = []) => {
            for (const id of inPlace) stored.push({ id: 'doc-' + id, sha256_hash: 'sha-PDF-' + id, journal_entry_id: 'je-1', upload_source: 'api' })
            const supabase = wireBooks()
            mockDownloadFortnoxArchiveFile.mockImplementation(async (_client, _token, id) => {
              if (failing.includes(id)) throw new FortnoxApiError('Fortnox API error: 500', 500)
              if (refused.includes(id)) throw new FortnoxApiError('Fortnox API error: 404', 404)
              return { bytes: bytesOf('PDF-' + id), contentType: 'application/pdf' }
            })
            return supabase
          }

          it('is passed when Fortnox hands out another one, also when nothing is left to store', async () => {
            const supabase = wireFortnoxFailing(['file-b'], ['file-a', 'file-c'])

            const { result } = await slice(supabase, { cursor: 'file-a', lastTry: true })

            expect(result).toMatchObject({ scanned: 2, linked: 0, skipped: 1, failed: 1, partial: false, nextCursor: null })
            expect(result!.failedSamples).toEqual([expect.objectContaining({ uploadId: 'file-b' })])
          })

          it('is passed when Fortnox refuses the others one by one: it does answer', async () => {
            const supabase = wireFortnoxFailing(['file-b'], ['file-a'], ['file-a', 'file-c'])

            const { result } = await slice(supabase, { cursor: 'file-a', lastTry: true })

            expect(result).toMatchObject({ scanned: 2, linked: 0, failed: 2, partial: false, nextCursor: null })
          })

          it('does not take the next such file along: that one gets tries of its own', async () => {
            const supabase = wireFortnoxFailing(['file-b', 'file-c'], ['file-a'])

            const { result } = await slice(supabase, { cursor: 'file-a', lastTry: true })

            expect(result).toMatchObject({ scanned: 1, failed: 1, partial: true, nextCursor: 'file-b' })
          })

          it('is not passed while Fortnox hands out none', async () => {
            const supabase = wireFortnoxFailing(['file-a', 'file-b', 'file-c'])

            const { result, error } = await slice(supabase, { cursor: 'file-a', lastTry: true })

            expect(result).toBeNull()
            expect(error).toMatchObject({ statusCode: 500 })
          })
        })

        it('stops before a file that meets an outage of its own later in the slice', async () => {
          const supabase = wireBooks()
          away = { 'a.pdf': storageWithoutConnections, 'c.pdf': insertWithoutAnswer }

          const { result } = await slice(supabase, { lastTry: true })

          expect(result).toMatchObject({ scanned: 2, linked: 1, failed: 1, partial: true, nextCursor: 'file-b' })
        })
      })

      // What an outage left behind while it still counted as the file's own
      // failure: the run is complete, and the files have no document at all.
      it('a new run brings in the files an earlier run gave up, and only those', async () => {
        const refused = () => dbError({ code: 'P0001', message: 'refused' }, 'Failed to create document record')
        const supabase = wireBooks()
        away = { 'b.pdf': refused, 'c.pdf': refused }
        expect((await slice(supabase)).result).toMatchObject({ linked: 1, failed: 2, partial: false, nextCursor: null })

        away = {}
        mockUpload.mockClear()
        const { result } = await slice(supabase)

        // From the top: the file that is there is recognised by its content, and not stored again.
        expect(result).toMatchObject({ scanned: 3, linked: 2, skipped: 1, failed: 0, partial: false, nextCursor: null })
        expect(mockUpload.mock.calls.map(nameOf)).toEqual(['b.pdf', 'c.pdf'])
        expect(stored.map((row) => row.id)).toEqual(['doc-a.pdf', 'doc-b.pdf', 'doc-c.pdf'])
      })
    })
  })
})

describe('Fortnox customer invoice copies (#165)', () => {
  interface ImportedInvoiceRow {
    id: string
    status: string
    journal_entry_id: string | null
    invoice_number?: string
    total?: number
    credited_invoice_id?: string | null
  }

  /**
   * The Fortnox wiring plus the migration's records: one salesInvoices source
   * record per invoice (document number 1001 unless given), the invoice rows,
   * and the anchoring update on document_attachments.
   */
  function withCustomerInvoices(
    base: SupabaseClient,
    invoices: ImportedInvoiceRow[],
    opts: {
      documentNumbers?: Record<string, string>
      existingAttachments?: ExistingAttachment[]
      anchorRefused?: boolean
      /** The first tries of the anchoring update meet a held fiscal year row (55P03), or anchorAwayWith. */
      anchorLockedTries?: number
      anchorAwayWith?: { code?: string; message: string }
      /** The stored customer_invoice_copy_refusals value, as an earlier run left it. */
      copyRefusals?: unknown
    } = {},
  ) {
    const anchors: { id: string; values: Record<string, unknown> }[] = []
    let lockedTriesLeft = opts.anchorLockedTries ?? 0
    // extension_data, the one key this import reads and writes.
    const kept: { value: unknown; writes: number } = { value: opts.copyRefusals ?? null, writes: 0 }
    const supabase = {
      from(table: string) {
        if (table === 'migration_source_records') {
          const node = {
            select: () => node,
            eq: () => node,
            order: () => node,
            range: () =>
              Promise.resolve({
                data: invoices.map((invoice, index) => ({
                  id: `msr-${index}`,
                  source_id: opts.documentNumbers?.[invoice.id] ?? '1001',
                  target_id: invoice.id,
                })),
                error: null,
              }),
          }
          return node
        }
        if (table === 'extension_data') {
          const node = {
            select: () => node,
            eq: () => node,
            maybeSingle: () => Promise.resolve({ data: kept.value === null ? null : { value: kept.value }, error: null }),
            upsert: (row: { value: unknown }) => {
              kept.value = row.value
              kept.writes++
              return Promise.resolve({ error: null })
            },
          }
          return node
        }
        if (table === 'invoices') {
          let ids: string[] = []
          const node = {
            select: () => node,
            eq: () => node,
            in: (_column: string, values: string[]) => {
              ids = values
              return node
            },
            order: () => node,
            range: () => Promise.resolve({ data: invoices.filter((invoice) => ids.includes(invoice.id)), error: null }),
          }
          return node
        }
        if (table === 'document_attachments') {
          let updating: Record<string, unknown> | null = null
          let documentId = ''
          const node = {
            select: (): unknown => {
              if (!updating) return node
              if (opts.anchorRefused) {
                return Promise.resolve({
                  data: null,
                  error: { code: 'P0001', message: 'Cannot attach documents to entries in a locked/closed fiscal period' },
                })
              }
              if (lockedTriesLeft > 0) {
                lockedTriesLeft--
                return Promise.resolve({ data: null, error: opts.anchorAwayWith ?? HELD_PERIOD_ROW })
              }
              anchors.push({ id: documentId, values: updating })
              return Promise.resolve({ data: [{ id: documentId }], error: null })
            },
            update: (values: Record<string, unknown>) => {
              updating = values
              return node
            },
            eq: (column: string, value: unknown) => {
              if (column === 'id') documentId = value as string
              return node
            },
            is: () => node,
            not: () => node,
            in: () => node,
            gt: () => node,
            order: () => node,
            limit: () => Promise.resolve({ data: opts.existingAttachments ?? [], error: null }),
          }
          return node
        }
        return base.from(table)
      },
      rpc: base.rpc,
    } as unknown as SupabaseClient
    return { supabase, anchors, kept }
  }

  const ENTRY_B7 = { id: 'je-b7', fiscal_period_id: 'fp-2021', entry_date: '2021-03-05', source_voucher_series: 'B', source_voucher_number: 7 }
  const PAID: ImportedInvoiceRow = { id: 'inv-1', status: 'paid', journal_entry_id: 'je-b7' }

  function wireCustomerInvoices(vouchers: typeof GNUBOK_VOUCHERS = [ENTRY_B7], periods: typeof PERIODS = PERIODS) {
    // No voucher files: only the customer invoice copies are swept.
    return wireFortnox({ connections: [], vouchers, periods })
  }

  async function run(supabase: SupabaseClient, dryRun = false) {
    return importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1', dryRun })
  }

  beforeEach(() => {
    mockDetectMagic.mockReturnValue('application/pdf')
    mockInvoicePreview.mockResolvedValue({ bytes: bytesOf('FORTNOX-PREVIEW'), contentType: 'application/pdf' })
    mockInvoiceBookingVoucher.mockResolvedValue(null)
    mockInvoicesWithImportedCopy.mockResolvedValue(new Set())
    mockRecordImportedDelivery.mockResolvedValue('delivery-1')
    mockDeleteDocument.mockResolvedValue({ ok: true } as never)
  })

  it('stores the copy unlinked, records the delivery, then anchors it on the verifikat the migration linked', async () => {
    const { supabase, anchors } = withCustomerInvoices(wireCustomerInvoices(), [PAID])

    const result = await run(supabase)

    expect(result.customerInvoicePdfs).toEqual({ scanned: 1, linked: 1, invoiceOnly: 0, skipped: 0, locked: 0, failed: 0, refused: 0 })
    expect(result).toMatchObject({ scanned: 1, linked: 1, unmatched: 0, failed: 0 })
    // The invoice's own link is a live migrated verifikat: Fortnox is not asked.
    expect(mockInvoiceBookingVoucher).not.toHaveBeenCalled()
    expect(mockInvoicePreview).toHaveBeenCalledWith(expect.anything(), 'fortnox-token', '1001')
    const [, , , file, metadata] = mockUpload.mock.calls[0]
    expect(file).toMatchObject({ name: 'Faktura 1001.pdf', type: 'application/pdf' })
    expect(metadata).toEqual({ upload_source: 'api', idempotency_key: 'je-b7', extractionOwner: 'none' })
    expect(mockRecordImportedDelivery).toHaveBeenCalledWith({
      companyId: COMPANY,
      userId: USER,
      invoiceId: 'inv-1',
      provider: 'fortnox',
      providerMessageId: 'invoice:1001:inv-1',
      documentId: 'doc-1',
    })
    expect(anchors).toEqual([
      {
        id: 'doc-1',
        values: {
          journal_entry_id: 'je-b7',
          link_basis: 'import_carried_over',
          link_evidence: { source_system: 'provider_migration' },
        },
      },
    ])
    // The delivery holds the file before it reaches the verifikat.
    expect(mockUpload.mock.invocationCallOrder[0]).toBeLessThan(mockRecordImportedDelivery.mock.invocationCallOrder[0])
    expect(mockDeleteDocument).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'a paid invoice', status: 'paid' },
    { label: 'an unpaid invoice', status: 'sent' },
    { label: 'a credit note', status: 'credited' },
  ])('archives $label', async ({ status }) => {
    const { supabase } = withCustomerInvoices(wireCustomerInvoices(), [{ ...PAID, status }])

    const result = await run(supabase)

    expect(result.customerInvoicePdfs).toMatchObject({ linked: 1 })
    expect(mockRecordImportedDelivery).toHaveBeenCalledTimes(1)
  })

  it('leaves out drafts and cancelled invoices: never issued, nothing to keep', async () => {
    const { supabase } = withCustomerInvoices(
      wireCustomerInvoices(),
      [
        { id: 'inv-draft', status: 'draft', journal_entry_id: null },
        { id: 'inv-cancelled', status: 'cancelled', journal_entry_id: null },
      ],
    )

    const result = await run(supabase)

    expect(result).toMatchObject({ total: 0, scanned: 0 })
    expect(mockInvoicePreview).not.toHaveBeenCalled()
  })

  describe('an invoice without a live verifikat link', () => {
    const UNLINKED: ImportedInvoiceRow = { id: 'inv-1', status: 'sent', journal_entry_id: null }

    it('resolves the verifikat from the series, number and financial year Fortnox names, never the invoice number', async () => {
      const { supabase, anchors } = withCustomerInvoices(
        wireCustomerInvoices([
          // The invoice number read as a voucher number: must never be picked.
          { id: 'je-a1001', fiscal_period_id: 'fp-2021', entry_date: '2021-03-05', source_voucher_series: 'A', source_voucher_number: 1001 },
          ENTRY_B7,
          // B7 again in the next year: the financial year tells them apart.
          { id: 'je-b7-2022', fiscal_period_id: 'fp-2022', entry_date: '2022-03-05', source_voucher_series: 'B', source_voucher_number: 7 },
        ]),
        [UNLINKED],
      )
      mockInvoiceBookingVoucher.mockResolvedValue({ series: 'B', number: 7, financialYearId: 3 })

      const result = await run(supabase)

      expect(mockInvoiceBookingVoucher).toHaveBeenCalledWith(expect.anything(), 'fortnox-token', '1001')
      expect(result.customerInvoicePdfs).toMatchObject({ linked: 1, invoiceOnly: 0 })
      expect(anchors.map((anchor) => anchor.values.journal_entry_id)).toEqual(['je-b7'])
    })

    it('asks Fortnox when the invoice links a reversed copy, and anchors on the live one', async () => {
      const { supabase, anchors } = withCustomerInvoices(
        wireCustomerInvoices([
          { ...ENTRY_B7, id: 'je-b7-reversed', status: 'reversed' } as (typeof GNUBOK_VOUCHERS)[number],
          ENTRY_B7,
        ]),
        [{ ...UNLINKED, journal_entry_id: 'je-b7-reversed' }],
      )
      mockInvoiceBookingVoucher.mockResolvedValue({ series: 'B', number: 7, financialYearId: 3 })

      const result = await run(supabase)

      expect(result.customerInvoicePdfs).toMatchObject({ linked: 1 })
      expect(anchors.map((anchor) => anchor.values.journal_entry_id)).toEqual(['je-b7'])
    })

    it.each([
      {
        label: 'two live verifikat carry the voucher in that year',
        vouchers: [ENTRY_B7, { ...ENTRY_B7, id: 'je-b7-twin' }],
        booking: { series: 'B', number: 7, financialYearId: 3 },
      },
      { label: 'no migrated verifikat carries it', vouchers: [], booking: { series: 'B', number: 7, financialYearId: 3 } },
      { label: 'Fortnox names no voucher (never booked)', vouchers: [ENTRY_B7], booking: null },
      { label: 'the financial year is not one Fortnox lists', vouchers: [ENTRY_B7], booking: { series: 'B', number: 7, financialYearId: 99 } },
    ])('archives it on the invoice only when $label', async ({ vouchers, booking }) => {
      const { supabase, anchors } = withCustomerInvoices(wireCustomerInvoices(vouchers), [UNLINKED])
      mockInvoiceBookingVoucher.mockResolvedValue(booking)

      const result = await run(supabase)

      expect(result.customerInvoicePdfs).toMatchObject({ linked: 0, invoiceOnly: 1, failed: 0 })
      expect(result).toMatchObject({ linked: 1, unmatched: 0 })
      // On the invoice, never on a guessed verifikat.
      expect(mockRecordImportedDelivery).toHaveBeenCalledTimes(1)
      expect(anchors).toEqual([])
      const [, , , , metadata] = mockUpload.mock.calls[0]
      expect(metadata).toEqual({ upload_source: 'api', extractionOwner: 'none' })
    })

    it('stops asking Fortnox after the invoice register is refused, and reports it once', async () => {
      const { supabase } = withCustomerInvoices(
        wireCustomerInvoices(),
        [UNLINKED, { ...UNLINKED, id: 'inv-2' }],
        { documentNumbers: { 'inv-1': '1001', 'inv-2': '1002' } },
      )
      mockInvoiceBookingVoucher.mockRejectedValue(new FortnoxApiError('forbidden', 403))

      const result = await run(supabase)

      expect(mockInvoiceBookingVoucher).toHaveBeenCalledTimes(1)
      expect(result.unreachableSources).toEqual([
        expect.objectContaining({ source: 'customer_invoice_files', scope: 'invoice', reason: 'permission' }),
      ])
      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 2, failed: 0 })
      expect(mockUpload).not.toHaveBeenCalled()
    })
  })

  // An ordinary Fortnox connect asks for neither Arkiv nor Koppla fil (only
  // the underlag reconnect does), so Fortnox refuses the voucher files. The
  // copies need only the invoice scope: they used to wait for that reconnect.
  describe('a connection without Arkiv and Koppla fil', () => {
    const scopeRefusal = () =>
      new FortnoxApiError(
        'bad request',
        400,
        JSON.stringify({ ErrorInformation: { error: 1, message: 'Har inte behörighet för scope.', code: 2000663 } }),
      )

    it('brings the copies and reports the files on the verifikat it held back', async () => {
      const { supabase, anchors } = withCustomerInvoices(wireCustomerInvoices(), [PAID])
      mockFetchFortnoxFileConnections.mockRejectedValue(scopeRefusal())

      const result = await run(supabase)

      expect(result).toMatchObject({ total: 1, scanned: 1, linked: 1, failed: 0, partial: false })
      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, linked: 1 })
      expect(anchors).toHaveLength(1)
      expect(result.unreachableSources).toEqual([
        { source: 'voucher_files', scope: 'connectfile', reason: 'permission', providerMessage: 'Har inte behörighet för scope.' },
      ])
      // The supplier-invoice files are Koppla fil too: not asked, not reported twice.
      expect(vi.mocked(fetchFortnoxSupplierInvoiceFileConnections)).not.toHaveBeenCalled()
    })

    it('counts the copies in the dry run, with the same note', async () => {
      const { supabase } = withCustomerInvoices(wireCustomerInvoices(), [PAID])
      mockFetchFortnoxFileConnections.mockRejectedValue(scopeRefusal())

      const result = await run(supabase, true)

      expect(result).toMatchObject({ dryRun: true, total: 1, scanned: 1 })
      expect(result.unreachableSources).toEqual([expect.objectContaining({ source: 'voucher_files', reason: 'permission' })])
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('still asks for the reconnect when the migration brought no invoice to copy', async () => {
      const { supabase } = withCustomerInvoices(wireCustomerInvoices(), [])
      mockFetchFortnoxFileConnections.mockRejectedValue(scopeRefusal())

      await expect(run(supabase)).rejects.toBeInstanceOf(FortnoxDocumentScopesRequiredError)
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('still stops at a voucher listing that fails for another reason', async () => {
      const { supabase } = withCustomerInvoices(wireCustomerInvoices(), [PAID])
      mockFetchFortnoxFileConnections.mockRejectedValue(new FortnoxApiError('unavailable', 503))

      await expect(run(supabase)).rejects.toMatchObject({ statusCode: 503 })
      expect(mockInvoicePreview).not.toHaveBeenCalled()
    })
  })

  it('reports a verifikat in a locked year as locked, without downloading', async () => {
    const { supabase } = withCustomerInvoices(
      wireCustomerInvoices([ENTRY_B7], [{ ...PERIODS[0], locked_at: '2021-04-01T00:00:00Z' }]),
      [PAID],
    )

    const result = await run(supabase)

    expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, linked: 0, locked: 1 })
    expect(result.lockedPeriods).toEqual(['2021'])
    expect(mockInvoicePreview).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('leaves the copy to a later run when its verifikat\'s year closes in the middle of the slice', async () => {
    const periods = [PERIODS[0]]
    const { supabase, anchors } = withCustomerInvoices(wireCustomerInvoices([ENTRY_B7], periods), [PAID])
    mockInvoicePreview.mockImplementation(async () => {
      periods[0] = { ...PERIODS[0], is_closed: true, locked_at: '2026-12-01T20:29:44Z' }
      return { bytes: bytesOf('FORTNOX-PREVIEW'), contentType: 'application/pdf' }
    })

    const result = await run(supabase)

    expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, linked: 0, invoiceOnly: 0, locked: 1, failed: 0 })
    expect(result).toMatchObject({ linked: 0, locked: 1, lockedPeriods: ['2021'] })
    // Nothing is kept: an invoice that holds its copy is skipped by every later
    // run, so the copy would never reach the verifikat.
    expect(mockUpload).not.toHaveBeenCalled()
    expect(mockRecordImportedDelivery).not.toHaveBeenCalled()
    expect(anchors).toEqual([])
  })

  it('puts the copy on the invoice only when the verifikat carries underlag from another path', async () => {
    const { supabase, anchors } = withCustomerInvoices(wireCustomerInvoices(), [PAID], {
      existingAttachments: [{ id: 'wizard-doc', sha256_hash: 'sha-OTHER', journal_entry_id: 'je-b7', upload_source: 'file_upload' }],
    })

    const result = await run(supabase)

    expect(result.customerInvoicePdfs).toMatchObject({ linked: 0, invoiceOnly: 1 })
    expect(anchors).toEqual([])
    expect(mockRecordImportedDelivery).toHaveBeenCalledTimes(1)
  })

  it('skips an invoice that already holds its imported copy before any Fortnox call or write', async () => {
    mockInvoicesWithImportedCopy.mockResolvedValue(new Set(['inv-1']))
    const { supabase } = withCustomerInvoices(wireCustomerInvoices(), [{ ...PAID, journal_entry_id: null }])

    const result = await run(supabase)

    expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, skipped: 1, linked: 0, invoiceOnly: 0 })
    expect(result.skipped).toBe(1)
    expect(mockInvoiceBookingVoucher).not.toHaveBeenCalled()
    expect(mockInvoicePreview).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
    expect(mockRecordImportedDelivery).not.toHaveBeenCalled()
  })

  it('discards its unlinked copy when another run recorded the invoice first', async () => {
    mockRecordImportedDelivery.mockResolvedValue(null)
    const { supabase, anchors } = withCustomerInvoices(wireCustomerInvoices(), [PAID])

    const result = await run(supabase)

    expect(mockDeleteDocument).toHaveBeenCalledWith(supabase, COMPANY, 'doc-1')
    expect(result.customerInvoicePdfs).toMatchObject({ skipped: 1, linked: 0, failed: 0 })
    expect(anchors).toEqual([])
  })

  it('discards its unlinked copy when the delivery cannot be recorded, so no orphan is left', async () => {
    mockRecordImportedDelivery.mockRejectedValue(new Error('Failed to persist imported invoice delivery'))
    const { supabase, anchors } = withCustomerInvoices(wireCustomerInvoices(), [PAID])

    const result = await run(supabase)

    expect(mockDeleteDocument).toHaveBeenCalledWith(supabase, COMPANY, 'doc-1')
    expect(result.customerInvoicePdfs).toMatchObject({ failed: 1, linked: 0 })
    expect(anchors).toEqual([])
    // Named by its invoice number, with the verifikat that booked it.
    expect(result.failedSamples).toEqual([
      { uploadId: expect.any(String), kind: 'customer_invoice', label: '1001', date: '2021-03-05', journalEntryId: 'je-b7' },
    ])
  })

  it('keeps a held copy on the invoice when the verifikat link is refused', async () => {
    const { supabase } = withCustomerInvoices(wireCustomerInvoices(), [PAID], { anchorRefused: true })

    const result = await run(supabase)

    expect(result.customerInvoicePdfs).toMatchObject({ linked: 0, invoiceOnly: 1, failed: 0 })
    expect(mockDeleteDocument).not.toHaveBeenCalled()
  })

  it('anchors the copy on its verifikat once a held fiscal year row frees, instead of leaving it on the invoice for good', async () => {
    vi.useFakeTimers()
    try {
      const { supabase, anchors } = withCustomerInvoices(wireCustomerInvoices(), [PAID], { anchorLockedTries: 2 })

      const running = run(supabase)
      await vi.runAllTimersAsync()
      const result = await running

      expect(result.customerInvoicePdfs).toMatchObject({ linked: 1, invoiceOnly: 0, failed: 0 })
      expect(anchors).toEqual([expect.objectContaining({ id: 'doc-1', values: expect.objectContaining({ journal_entry_id: 'je-b7' }) })])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['the update', 0],
    ['the update and the read of the verifikat before each new try', 2],
  ])('anchors the copy on its verifikat once the database answers again: %s got no answer', async (_what, readsWithoutAnswer) => {
    vi.useFakeTimers()
    try {
      const base = wireCustomerInvoices()
      let readsLeft = readsWithoutAnswer
      const books = {
        ...base,
        from: (table: string) => {
          const node = base.from(table) as unknown as { maybeSingle: () => Promise<unknown> }
          if (table !== 'journal_entries') return node
          const answer = node.maybeSingle
          node.maybeSingle = () => readsLeft-- > 0
            ? Promise.resolve({ data: null, error: { message: 'TypeError: fetch failed', code: '' } })
            : answer()
          return node
        },
      } as unknown as SupabaseClient
      const { supabase, anchors } = withCustomerInvoices(books, [PAID], {
        anchorLockedTries: 2,
        anchorAwayWith: { message: 'TypeError: fetch failed' },
      })

      const running = run(supabase)
      await vi.runAllTimersAsync()
      const result = await running

      expect(result.customerInvoicePdfs).toMatchObject({ linked: 1, invoiceOnly: 0, failed: 0 })
      expect(anchors).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['stored', () => mockUpload.mockResolvedValueOnce({ id: 'doc-1' } as never).mockRejectedValueOnce(storageWithoutConnections())],
    ['recorded on its invoice', () => mockRecordImportedDelivery
      .mockResolvedValueOnce('delivery-1')
      .mockRejectedValueOnce(new Error('Failed to persist imported invoice delivery', { cause: dbError({ message: 'TypeError: fetch failed' }, null) }))],
  ])('leaves a copy that could not be %s for lack of an answer next in line, and keeps none unheld', async (_step, away) => {
    mockInvoicePreview
      .mockResolvedValueOnce({ bytes: bytesOf('FORTNOX-PREVIEW-1'), contentType: 'application/pdf' })
      .mockResolvedValueOnce({ bytes: bytesOf('FORTNOX-PREVIEW-2'), contentType: 'application/pdf' })
    away()
    const { supabase } = withCustomerInvoices(
      wireCustomerInvoices(),
      [PAID, { id: 'inv-2', status: 'paid', journal_entry_id: 'je-b7' }],
      { documentNumbers: { 'inv-1': '1001', 'inv-2': '1002' } },
    )

    const result = await run(supabase)

    expect(result).toMatchObject({ scanned: 1, linked: 1, failed: 0, failedSamples: [], partial: true })
    expect(result.nextCursor).toMatch(/1001$/)
    expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, linked: 1, failed: 0, refused: 0 })
    // Stored without a delivery to hold it: taken off again, as before.
    expect(mockDeleteDocument).toHaveBeenCalledTimes(mockRecordImportedDelivery.mock.calls.length - 1)
  })

  it('stores nothing when Fortnox answers with something other than a PDF', async () => {
    mockDetectMagic.mockReturnValue(null)
    const { supabase } = withCustomerInvoices(wireCustomerInvoices(), [PAID])

    const result = await run(supabase)

    expect(result.customerInvoicePdfs).toMatchObject({ failed: 1 })
    expect(mockUpload).not.toHaveBeenCalled()
    expect(mockRecordImportedDelivery).not.toHaveBeenCalled()
  })

  describe('a copy Fortnox will not hand out', () => {
    const ACCOUNT = '5560000001'
    const badRequest = () =>
      new FortnoxApiError(
        'Fortnox API error: 400 Bad Request',
        400,
        JSON.stringify({ ErrorInformation: { error: 1, message: 'Kan inte skapa utskrift.', code: 2000999 } }),
      )
    const TWO = [PAID, { id: 'inv-2', status: 'paid', journal_entry_id: 'je-b7' }]
    const NUMBERS = { documentNumbers: { 'inv-1': '1001', 'inv-2': '1002' } }
    let errorSpy: ReturnType<typeof vi.spyOn>
    let warnSpy: ReturnType<typeof vi.spyOn>

    /** The customer invoice wiring, on a connection whose account key is ACCOUNT. */
    const wire = () => {
      const base = wireCustomerInvoices()
      mockResolveConsent.mockResolvedValue({
        consent: { provider: 'fortnox', org_number: '556000-0001' },
        accessToken: 'fortnox-token',
      } as never)
      return base
    }

    beforeEach(() => {
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    })

    afterEach(() => {
      vi.unstubAllEnvs()
      errorSpy.mockRestore()
      warnSpy.mockRestore()
    })

    it('counts a 400 on one invoice as refused, keeps it with Fortnox\'s code, and goes on to the next invoice', async () => {
      mockInvoicePreview
        .mockRejectedValueOnce(badRequest())
        .mockResolvedValueOnce({ bytes: bytesOf('FORTNOX-PREVIEW-2'), contentType: 'application/pdf' })
      const { supabase, kept } = withCustomerInvoices(wire(), TWO, NUMBERS)

      const result = await run(supabase)

      expect(result).toMatchObject({ failed: 1, linked: 1 })
      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 2, linked: 1, failed: 1, refused: 1 })
      expect(kept.value).toEqual({
        [ACCOUNT]: { '1001': { status: 400, code: '2000999', message: 'Kan inte skapa utskrift.', at: expect.any(String) } },
      })
    })

    it('logs no error per invoice: one warning for the call, naming the answer and how many got it', async () => {
      mockInvoicePreview.mockRejectedValue(badRequest())
      const { supabase } = withCustomerInvoices(wire(), TWO, NUMBERS)
      // The logger keeps warnings off the console under test; this test reads them.
      vi.stubEnv('NODE_ENV', 'development')

      await run(supabase)

      expect(errorSpy).not.toHaveBeenCalled()
      const lines = warnSpy.mock.calls.map((call: unknown[]) => call.map(String).join(" ")).filter((line: string) => line.includes('would not hand out'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('2000999')
      expect(lines[0]).toContain('Kan inte skapa utskrift.')
      // The answer, never the invoice it was about.
      expect(lines[0]).not.toContain('1001')
    })

    it('does not ask Fortnox again for an invoice an earlier run was refused, and still counts it', async () => {
      const at = new Date(Date.now() - 24 * 60 * 60_000).toISOString()
      const { supabase, kept } = withCustomerInvoices(wire(), [PAID], {
        copyRefusals: { [ACCOUNT]: { '1001': { status: 400, code: '2000999', message: null, at } } },
      })

      const result = await run(supabase)

      expect(mockInvoicePreview).not.toHaveBeenCalled()
      expect(mockInvoiceBookingVoucher).not.toHaveBeenCalled()
      expect(result).toMatchObject({ failed: 1, linked: 0 })
      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, failed: 1, refused: 1 })
      // Named as one Fortnox will not hand out: asking again does not bring it.
      expect(result.failedSamples).toEqual([
        { uploadId: expect.any(String), kind: 'customer_invoice', label: '1001', date: '2021-03-05', journalEntryId: 'je-b7', refused: true },
      ])
      expect(kept.writes).toBe(0)
      expect(errorSpy).not.toHaveBeenCalled()
    })

    it('says what Fortnox answered about every refused invoice, also one an earlier run was refused', async () => {
      const at = new Date(Date.now() - 24 * 60 * 60_000).toISOString()
      mockInvoicePreview.mockRejectedValue(badRequest())
      const { supabase } = withCustomerInvoices(wire(), TWO, {
        ...NUMBERS,
        copyRefusals: { [ACCOUNT]: { '1001': { status: 400, code: '2000999', message: 'Kan inte skapa utskrift.', at } } },
      })

      const result = await run(supabase)

      expect(mockInvoicePreview).toHaveBeenCalledTimes(1)
      expect(result.customerInvoicePdfs).toMatchObject({
        refused: 2,
        refusedAnswers: [{ status: 400, code: '2000999', message: 'Kan inte skapa utskrift.', count: 2 }],
      })
    })

    it('names a file a new run can bring also after more refusals than the list holds', async () => {
      const at = new Date(Date.now() - 24 * 60 * 60_000).toISOString()
      const refusedNumbers = Array.from({ length: MAX_FAILED_SAMPLES + 1 }, (_, i) => String(1001 + i))
      const documentNumbers = Object.fromEntries([...refusedNumbers, '9999'].map((number) => [`inv-${number}`, number]))
      mockDetectMagic.mockReturnValue(null) // handed out, but no PDF
      const { supabase } = withCustomerInvoices(wire(), Object.keys(documentNumbers).map((id) => ({ ...PAID, id })), {
        documentNumbers,
        copyRefusals: { [ACCOUNT]: Object.fromEntries(refusedNumbers.map((number) => [number, { status: 400, code: '2005057', message: null, at }])) },
      })

      const result = await run(supabase)

      expect(result.failed).toBe(MAX_FAILED_SAMPLES + 2)
      expect(result.failedSamples.filter((sample) => !sample.refused).map((sample) => sample.label)).toEqual(['9999'])
      expect(result.failedSamples.filter((sample) => sample.refused)).toHaveLength(MAX_FAILED_SAMPLES)
    })

    it('asks once more when the kept refusal is older than a week', async () => {
      const at = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString()
      const { supabase } = withCustomerInvoices(wire(), [PAID], {
        copyRefusals: { [ACCOUNT]: { '1001': { status: 400, code: '2000999', message: null, at } } },
      })

      const result = await run(supabase)

      expect(mockInvoicePreview).toHaveBeenCalledTimes(1)
      expect(result.customerInvoicePdfs).toMatchObject({ linked: 1, failed: 0, refused: 0 })
    })

    it.each([429, 500])('keeps nothing for an answer a retry may cure, and leaves the copy next in line: %i', async (status) => {
      mockInvoicePreview
        .mockResolvedValueOnce({ bytes: bytesOf('FORTNOX-PREVIEW-1'), contentType: 'application/pdf' })
        .mockRejectedValueOnce(new FortnoxApiError(`Fortnox API error: ${status}`, status))
      const { supabase, kept } = withCustomerInvoices(wire(), TWO, NUMBERS)

      const result = await run(supabase)

      expect(result).toMatchObject({ scanned: 1, linked: 1, failed: 0, failedSamples: [], partial: true })
      expect(result.nextCursor).toMatch(/1001$/)
      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, linked: 1, failed: 0, refused: 0 })
      expect(kept.writes).toBe(0)
      expect(errorSpy).not.toHaveBeenCalled()
    })

    it('keeps nothing in a dry run', async () => {
      mockInvoiceBookingVoucher.mockRejectedValue(badRequest())
      const { supabase, kept } = withCustomerInvoices(wire(), [{ ...PAID, journal_entry_id: null }])

      await run(supabase, true)

      expect(kept.writes).toBe(0)
    })

    it('still imports when the kept refusals cannot be read', async () => {
      const { supabase } = withCustomerInvoices(wire(), [PAID])
      const from = supabase.from.bind(supabase)
      vi.spyOn(supabase, 'from').mockImplementation(((table: string) => {
        if (table !== 'extension_data') return from(table)
        const node = { select: () => node, eq: () => node, maybeSingle: () => Promise.resolve({ data: null, error: { message: 'timeout' } }) }
        return node
      }) as never)

      const result = await run(supabase)

      expect(result.customerInvoicePdfs).toMatchObject({ linked: 1, failed: 0 })
    })
  })

  it('retries a copy the execution budget cut in flight, without counting it as failed (crm#1581)', async () => {
    mockInvoicePreview
      .mockResolvedValueOnce({ bytes: bytesOf('FORTNOX-PREVIEW-1'), contentType: 'application/pdf' })
      .mockRejectedValueOnce(new ExecutionBudgetExceeded('underlag-test'))
    const { supabase } = withCustomerInvoices(
      wireCustomerInvoices(),
      [PAID, { id: 'inv-2', status: 'paid', journal_entry_id: 'je-b7' }],
      { documentNumbers: { 'inv-1': '1001', 'inv-2': '1002' } },
    )

    const result = await run(supabase)

    expect(result).toMatchObject({ partial: true, failed: 0, scanned: 1 })
    expect(result.nextCursor).toMatch(/1001$/)
    expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, failed: 0 })
    expect(mockRecordImportedDelivery).toHaveBeenCalledTimes(1)
  })

  it('stops before a copy the database refuses once the active company was switched, without counting it failed', async () => {
    mockInvoicePreview
      .mockResolvedValueOnce({ bytes: bytesOf('FORTNOX-PREVIEW-1'), contentType: 'application/pdf' })
      .mockResolvedValueOnce({ bytes: bytesOf('FORTNOX-PREVIEW-2'), contentType: 'application/pdf' })
    mockUpload.mockResolvedValueOnce({ id: 'doc-1' } as never).mockRejectedValueOnce(refusedByInsertPolicy())
    const { supabase } = withCustomerInvoices(
      wireCustomerInvoices(),
      [PAID, { id: 'inv-2', status: 'paid', journal_entry_id: 'je-b7' }],
      { documentNumbers: { 'inv-1': '1001', 'inv-2': '1002' } },
    )

    const result = await run(supabase)

    expect(result).toMatchObject({ partial: true, failed: 0, scanned: 1, linked: 1, companyContextRefused: true })
    expect(result.nextCursor).toMatch(/1001$/)
    expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, linked: 1, failed: 0, refused: 0 })
    expect(mockRecordImportedDelivery).toHaveBeenCalledTimes(1)
  })

  it('counts a copy the hard stop cut as the first of its slice as failed', async () => {
    mockInvoicePreview.mockRejectedValueOnce(new ExecutionBudgetExceeded('underlag-test'))
    const { supabase } = withCustomerInvoices(wireCustomerInvoices(), [PAID])

    const result = await run(supabase)

    // A fresh slice could not finish it: retrying it again would never advance.
    expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, failed: 1 })
    expect(result.partial).toBe(false)
  })

  it('counts a linked invoice in the dry run without a download, and leaves an unlinked one for the real run', async () => {
    const { supabase } = withCustomerInvoices(
      wireCustomerInvoices(),
      [PAID, { id: 'inv-2', status: 'sent', journal_entry_id: null }],
      { documentNumbers: { 'inv-1': '1001', 'inv-2': '1002' } },
    )

    const result = await run(supabase, true)

    expect(result.customerInvoicePdfs).toMatchObject({ scanned: 2, linked: 1, invoiceOnly: 0 })
    expect(mockInvoiceBookingVoucher).not.toHaveBeenCalled()
    expect(mockInvoicePreview).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
  })

  describe('from a Visma connection', () => {
    // Visma keys an invoice by its Id: the source record holds it, the
    // printed number is the invoice's own.
    const VISMA_PAID: ImportedInvoiceRow = { id: 'inv-1', status: 'paid', journal_entry_id: 'je-b7', invoice_number: '15240' }
    const VISMA_UNLINKED: ImportedInvoiceRow = { id: 'inv-2', status: 'sent', journal_entry_id: null, invoice_number: '15241' }
    const VISMA_IDS = { 'inv-1': 'visma-guid-1', 'inv-2': 'visma-guid-2' }

    function wireVisma(...accessTokens: string[]) {
      for (const accessToken of accessTokens.length ? accessTokens : ['visma-token']) {
        mockResolveConsent.mockResolvedValueOnce({
          consent: { provider: 'visma', org_number: '559123-4567' },
          accessToken,
        } as never)
      }
      return rangeMockSupabase({ fiscal_periods: PERIODS, journal_entries: [ENTRY_B7], document_attachments: [] })
    }

    beforeEach(() => {
      mockVismaInvoicePdf.mockResolvedValue({ bytes: bytesOf('VISMA-PDF'), contentType: 'application/pdf' })
    })

    it('archives Visma\'s PDF on the invoice and on the verifikat the migration linked it to', async () => {
      const { supabase, anchors } = withCustomerInvoices(wireVisma(), [VISMA_PAID], { documentNumbers: VISMA_IDS })

      const result = await run(supabase)

      expect(result.customerInvoicePdfs).toEqual({ scanned: 1, linked: 1, invoiceOnly: 0, skipped: 0, locked: 0, failed: 0, refused: 0 })
      expect(mockVismaInvoicePdf).toHaveBeenCalledWith(expect.anything(), 'visma-token', 'visma-guid-1')
      const [, , , file] = mockUpload.mock.calls[0]
      expect(file).toMatchObject({ name: 'Faktura 15240.pdf', type: 'application/pdf' })
      expect(mockRecordImportedDelivery).toHaveBeenCalledWith({
        companyId: COMPANY,
        userId: USER,
        invoiceId: 'inv-1',
        provider: 'visma',
        providerMessageId: 'invoice:15240:inv-1',
        documentId: 'doc-1',
      })
      expect(anchors).toEqual([expect.objectContaining({ id: 'doc-1', values: expect.objectContaining({ journal_entry_id: 'je-b7' }) })])
      // Nothing of Fortnox's is asked.
      expect(mockInvoicePreview).not.toHaveBeenCalled()
      expect(mockInvoiceBookingVoucher).not.toHaveBeenCalled()
    })

    it('keeps the copy on the invoice only when the migration linked no verifikat: no guess from Visma\'s voucher number', async () => {
      const { supabase, anchors } = withCustomerInvoices(wireVisma(), [VISMA_UNLINKED], { documentNumbers: VISMA_IDS })

      const result = await run(supabase)

      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, linked: 0, invoiceOnly: 1, failed: 0 })
      expect(mockVismaInvoicePdf).toHaveBeenCalledWith(expect.anything(), 'visma-token', 'visma-guid-2')
      expect(mockRecordImportedDelivery).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: 'inv-2', provider: 'visma' }))
      expect(anchors).toEqual([])
      expect(mockUpload.mock.calls[0][4]).toEqual({ upload_source: 'api', extractionOwner: 'none' })
    })

    describe('whose payment verifikat the import tied to the invoice', () => {
      const tied = (tables: Record<string, unknown[]> = {}) => {
        wireVisma()
        return rangeMockSupabase({
          fiscal_periods: PERIODS,
          journal_entries: [ENTRY_B7],
          document_attachments: [],
          invoice_payments: [{ id: 'pay-1', invoice_id: 'inv-2', journal_entry_id: 'je-b7' }],
          ...tables,
        } as never)
      }

      it('puts the copy on that verifikat', async () => {
        const { supabase, anchors } = withCustomerInvoices(tied(), [VISMA_UNLINKED], { documentNumbers: VISMA_IDS })

        const result = await run(supabase)

        expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, linked: 1, invoiceOnly: 0, failed: 0 })
        expect(anchors).toEqual([expect.objectContaining({ id: 'doc-1', values: expect.objectContaining({ journal_entry_id: 'je-b7' }) })])
      })

      it('keeps the copy on the invoice, and does not wait, when that year is locked', async () => {
        const locked = PERIODS.map((period) => ({ ...period, is_closed: true }))
        const { supabase, anchors } = withCustomerInvoices(tied({ fiscal_periods: locked }), [VISMA_UNLINKED], { documentNumbers: VISMA_IDS })

        const result = await run(supabase)

        expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, linked: 0, invoiceOnly: 1, locked: 0, failed: 0 })
        expect(anchors).toEqual([])
      })
    })

    it('counts both kinds in the dry run without a download', async () => {
      const { supabase } = withCustomerInvoices(wireVisma(), [VISMA_PAID, VISMA_UNLINKED], { documentNumbers: VISMA_IDS })

      const result = await run(supabase, true)

      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 2, linked: 1, invoiceOnly: 1 })
      expect(mockVismaInvoicePdf).not.toHaveBeenCalled()
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('skips an invoice that already holds its imported copy, without asking Visma', async () => {
      mockInvoicesWithImportedCopy.mockResolvedValue(new Set(['inv-1']))
      const { supabase } = withCustomerInvoices(wireVisma(), [VISMA_PAID], { documentNumbers: VISMA_IDS })

      const result = await run(supabase)

      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, skipped: 1 })
      expect(mockVismaInvoicePdf).not.toHaveBeenCalled()
    })

    it('reports a refused register once and asks for no more copies', async () => {
      mockVismaInvoicePdf.mockRejectedValue(new VismaApiError('forbidden', 403))
      const { supabase } = withCustomerInvoices(wireVisma(), [VISMA_PAID, VISMA_UNLINKED], { documentNumbers: VISMA_IDS })

      const result = await run(supabase)

      expect(mockVismaInvoicePdf).toHaveBeenCalledTimes(1)
      expect(result.unreachableSources).toEqual([
        { source: 'customer_invoice_files', scope: 'invoice', reason: 'permission', providerMessage: null },
      ])
      expect(mockRecordImportedDelivery).not.toHaveBeenCalled()
    })

    it('counts a link Visma\'s storage would not serve as one failed copy, not a refusal', async () => {
      mockVismaInvoicePdf.mockRejectedValueOnce(new VismaFileDownloadError('VISMA_INVOICE_PDF_DOWNLOAD_FAILED: 404', 404))
      const { supabase } = withCustomerInvoices(wireVisma(), [VISMA_PAID, VISMA_UNLINKED], { documentNumbers: VISMA_IDS })

      const result = await run(supabase)

      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 2, failed: 1, invoiceOnly: 1 })
      expect(result.unreachableSources).toEqual([])
    })

    it('refreshes a token Visma refuses and carries on with the new one', async () => {
      mockVismaInvoicePdf
        .mockRejectedValueOnce(new VismaApiError('unauthorized', 401))
        .mockResolvedValue({ bytes: bytesOf('VISMA-PDF'), contentType: 'application/pdf' })
      const { supabase } = withCustomerInvoices(wireVisma('old-token', 'new-token'), [VISMA_PAID], { documentNumbers: VISMA_IDS })

      const result = await run(supabase)

      expect(mockResolveConsent).toHaveBeenLastCalledWith(COMPANY, 'c1', { rejectedAccessToken: 'old-token' })
      expect(mockVismaInvoicePdf).toHaveBeenLastCalledWith(expect.anything(), 'new-token', 'visma-guid-1')
      expect(result.customerInvoicePdfs).toMatchObject({ linked: 1, failed: 0 })
    })

    it('stops the sweep when the refreshed token is refused too', async () => {
      mockVismaInvoicePdf.mockRejectedValue(new VismaApiError('unauthorized', 401))
      const { supabase } = withCustomerInvoices(wireVisma('old-token', 'refused-token'), [VISMA_PAID], { documentNumbers: VISMA_IDS })

      const error = await run(supabase).catch((e) => e)

      expect(error).toBeInstanceOf(ProviderConnectionRefusedError)
      expect(error).toMatchObject({ provider: 'visma', code: 'PROVIDER_AUTH_EXPIRED' })
    })
  })

  describe('from a Bokio connection', () => {
    // Bokio keys an invoice and a credit note by its own id: the source
    // record holds it, the printed number is the invoice's own.
    const BOKIO_PAID: ImportedInvoiceRow = { id: 'inv-1', status: 'paid', journal_entry_id: 'je-b7', invoice_number: '1042', total: 12500 }
    const BOKIO_CREDIT: ImportedInvoiceRow = {
      id: 'inv-2', status: 'credited', journal_entry_id: null, invoice_number: '1043', total: -2500, credited_invoice_id: 'inv-1',
    }
    // An imported credit note the pairing pass could not link: its total says what it is.
    const BOKIO_UNPAIRED_CREDIT: ImportedInvoiceRow = { id: 'inv-3', status: 'credited', journal_entry_id: null, invoice_number: '1044', total: -900 }
    const BOKIO_IDS = { 'inv-1': 'bokio-inv-guid', 'inv-2': 'bokio-cn-guid', 'inv-3': 'bokio-cn-guid-2' }
    /** The connection's account key: its organisation number, as the migration keys it. */
    const BOKIO_ACCOUNT = '5591234567'

    /**
     * The Bokio wiring (one upload on V33) plus the migration's records, and
     * the kept refusals (customer_invoice_copy_refusals) an earlier run left.
     */
    function wireBokioCopyStore(invoices: ImportedInvoiceRow[], copyRefusals?: unknown) {
      wireBokio()
      mockResolveConsent.mockResolvedValue({
        consent: { provider: 'bokio', org_number: '559123-4567' },
        accessToken: 'bokio-token',
        providerCompanyId: 'bokio-co',
      } as never)
      return withCustomerInvoices(
        rangeMockSupabase({ fiscal_periods: PERIODS, journal_entries: [...GNUBOK_VOUCHERS, ENTRY_B7], document_attachments: [] }),
        invoices,
        { documentNumbers: BOKIO_IDS, copyRefusals },
      )
    }

    function wireBokioCopies(invoices: ImportedInvoiceRow[]): SupabaseClient {
      return wireBokioCopyStore(invoices).supabase
    }

    beforeEach(() => {
      mockBokioSalesDocumentPdf.mockResolvedValue({ bytes: bytesOf('BOKIO-PDF'), contentType: 'application/pdf' })
    })

    it("archives Bokio's PDF on the invoice and the verifikat the migration linked, beside the uploads", async () => {
      const result = await run(wireBokioCopies([BOKIO_PAID]))

      expect(result.customerInvoicePdfs).toEqual({ scanned: 1, linked: 1, invoiceOnly: 0, skipped: 0, locked: 0, failed: 0, refused: 0 })
      expect(mockBokioSalesDocumentPdf).toHaveBeenCalledWith(expect.anything(), 'bokio-token', 'bokio-co', 'bokio-inv-guid', false)
      expect(mockRecordImportedDelivery).toHaveBeenCalledWith({
        companyId: COMPANY,
        userId: USER,
        invoiceId: 'inv-1',
        provider: 'bokio',
        providerMessageId: 'invoice:1042:inv-1',
        documentId: 'doc-1',
      })
      const names = mockUpload.mock.calls.map(([, , , file]) => (file as { name: string }).name)
      expect(names).toEqual(expect.arrayContaining(['Faktura 1042.pdf', 'Kvitto.pdf']))
      // The upload still lands on its own verifikat.
      expect(mockDownload).toHaveBeenCalledWith(expect.anything(), 'bokio-token', 'bokio-co', 'up-1')
      expect(result.linked).toBe(2)
    })

    it("asks for a credit note's PDF from Bokio's credit-note register, linked or not", async () => {
      const result = await run(wireBokioCopies([BOKIO_CREDIT, BOKIO_UNPAIRED_CREDIT]))

      expect(mockBokioSalesDocumentPdf).toHaveBeenCalledWith(expect.anything(), 'bokio-token', 'bokio-co', 'bokio-cn-guid', true)
      expect(mockBokioSalesDocumentPdf).toHaveBeenCalledWith(expect.anything(), 'bokio-token', 'bokio-co', 'bokio-cn-guid-2', true)
      // No verifikat linked by the migration: on the credit note only, no guess.
      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 2, linked: 0, invoiceOnly: 2, failed: 0 })
    })

    it('counts the copies in the dry run without a download', async () => {
      const result = await run(wireBokioCopies([BOKIO_PAID, BOKIO_CREDIT]), true)

      expect(result.customerInvoicePdfs).toMatchObject({ scanned: 2, linked: 1, invoiceOnly: 1 })
      expect(mockBokioSalesDocumentPdf).not.toHaveBeenCalled()
      expect(mockUpload).not.toHaveBeenCalled()
    })

    it('reports refused invoice registers once and still brings the uploads', async () => {
      mockBokioSalesDocumentPdf.mockRejectedValue(new BokioApiError('forbidden', 403))

      const result = await run(wireBokioCopies([BOKIO_PAID, BOKIO_CREDIT]))

      expect(mockBokioSalesDocumentPdf).toHaveBeenCalledTimes(1)
      expect(result.unreachableSources).toEqual([
        { source: 'customer_invoice_files', scope: 'invoice', reason: 'permission', providerMessage: null },
      ])
      expect(mockRecordImportedDelivery).not.toHaveBeenCalled()
      expect(mockDownload).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({ linked: 1, failed: 0 })
    })

    describe('an invoice Bokio will not hand out: a credited one is no longer in published status', () => {
      // Bokio renders an invoice's PDF only while it is in published status and
      // answers this for any other (docs.bokio.se/reference/download-invoice).
      const notPublished = () =>
        new BokioApiError(
          'Bokio API error: 400 Bad Request',
          400,
          JSON.stringify({
            code: 'operation-not-allowed',
            message: 'The invoice must be in a published status to download',
            bokioErrorId: '9b408943-7a1e-47ac-85a7-ac52b2c210d3',
          }),
        )
      const BOKIO_CREDITED: ImportedInvoiceRow = { ...BOKIO_PAID, status: 'credited' }
      const refusedSample = {
        uploadId: 'ci:bokio-inv-guid',
        kind: 'customer_invoice',
        label: '1042',
        date: '2021-03-05',
        journalEntryId: 'je-b7',
        refused: true,
      }
      let errorSpy: ReturnType<typeof vi.spyOn>
      let warnSpy: ReturnType<typeof vi.spyOn>

      beforeEach(() => {
        mockBokioSalesDocumentPdf.mockImplementation(async (_client, _token, _company, documentId) => {
          if (documentId === 'bokio-inv-guid') throw notPublished()
          return { bytes: bytesOf('BOKIO-PDF'), contentType: 'application/pdf' }
        })
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      })

      afterEach(() => {
        vi.unstubAllEnvs()
        errorSpy.mockRestore()
        warnSpy.mockRestore()
      })

      it("counts it as refused, keeps it under Bokio's own id with Bokio's code, names it, and carries on", async () => {
        const { supabase, kept } = wireBokioCopyStore([BOKIO_CREDITED, BOKIO_CREDIT])

        const result = await run(supabase)

        expect(result.customerInvoicePdfs).toMatchObject({ scanned: 2, failed: 1, invoiceOnly: 1, refused: 1 })
        expect(result.unreachableSources).toEqual([])
        expect(kept.value).toEqual({
          [BOKIO_ACCOUNT]: {
            'bokio-inv-guid': { status: 400, code: 'operation-not-allowed', message: null, at: expect.any(String) },
          },
        })
        expect(result.failedSamples).toEqual([refusedSample])
      })

      it('logs no error for it: one warning for the call, naming Bokio and its code, never the invoice', async () => {
        const { supabase } = wireBokioCopyStore([BOKIO_CREDITED, BOKIO_CREDIT])
        // The logger keeps warnings off the console under test; this test reads them.
        vi.stubEnv('NODE_ENV', 'development')

        await run(supabase)

        expect(errorSpy).not.toHaveBeenCalled()
        const lines = warnSpy.mock.calls
          .map((call: unknown[]) => call.map(String).join(' '))
          .filter((line: string) => line.includes('would not hand out'))
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain('bokio')
        expect(lines[0]).toContain('operation-not-allowed')
        expect(lines[0]).not.toContain('bokio-inv-guid')
        expect(lines[0]).not.toContain('1042')
      })

      it('does not ask Bokio again on the next run, and still lists it as one to keep from Bokio', async () => {
        const at = new Date(Date.now() - 24 * 60 * 60_000).toISOString()
        const { supabase, kept } = wireBokioCopyStore([BOKIO_CREDITED], {
          [BOKIO_ACCOUNT]: { 'bokio-inv-guid': { status: 400, code: 'operation-not-allowed', message: null, at } },
        })

        const result = await run(supabase)

        expect(mockBokioSalesDocumentPdf).not.toHaveBeenCalled()
        expect(result.customerInvoicePdfs).toMatchObject({ scanned: 1, failed: 1, refused: 1 })
        expect(result.failedSamples).toEqual([refusedSample])
        expect(kept.writes).toBe(0)
        expect(errorSpy).not.toHaveBeenCalled()
      })

      it('still asks for a credit note that shares the refused invoice\'s printed number: Bokio numbers them apart', async () => {
        const at = new Date(Date.now() - 24 * 60 * 60_000).toISOString()
        const { supabase } = wireBokioCopyStore([BOKIO_CREDITED, { ...BOKIO_CREDIT, invoice_number: '1042' }], {
          [BOKIO_ACCOUNT]: { 'bokio-inv-guid': { status: 400, code: 'operation-not-allowed', message: null, at } },
        })

        const result = await run(supabase)

        expect(mockBokioSalesDocumentPdf).toHaveBeenCalledTimes(1)
        expect(mockBokioSalesDocumentPdf).toHaveBeenCalledWith(expect.anything(), 'bokio-token', 'bokio-co', 'bokio-cn-guid', true)
        expect(result.customerInvoicePdfs).toMatchObject({ scanned: 2, invoiceOnly: 1, failed: 1, refused: 1 })
      })
    })

    it('stops the sweep at a token Bokio no longer accepts', async () => {
      mockBokioSalesDocumentPdf.mockRejectedValue(new BokioApiError('unauthorized', 401))

      const error = await run(wireBokioCopies([BOKIO_PAID])).catch((e) => e)

      expect(error).toBeInstanceOf(ProviderConnectionRefusedError)
      expect(error).toMatchObject({ provider: 'bokio', code: 'PROVIDER_AUTH_EXPIRED' })
    })
  })
})

describe('manually approved historical payment targets', () => {
  it.each([false, true])('resolves the single live dated target while retaining historical approvals: approved=%s', async approved => {
    wireBokio()
    const supabase = rangeMockSupabase({
      fiscal_periods: PERIODS,
      journal_entries: [{ ...GNUBOK_VOUCHERS[0], status: 'reversed', reversed_by_id: 'storno' },
        { ...GNUBOK_VOUCHERS[0], id: 'active', status: 'posted', reversed_by_id: null }],
      document_attachments: [],
      historical_receivable_references: approved ? [{ payment_journal_entry_id: 'active' }] : [],
    })
    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })
    expect(result.linked).toBe(1)
    expect(mockUpload.mock.calls[0][4]).toMatchObject({ journal_entry_id: 'active' })
  })
  it('does not bypass a locked year even after explicit historical review', async () => {
    wireBokio()
    const supabase = rangeMockSupabase({
      fiscal_periods: PERIODS.map(row => ({ ...row, is_closed: true })),
      journal_entries: [{ ...GNUBOK_VOUCHERS[0], status: 'reversed', reversed_by_id: 'storno' },
        { ...GNUBOK_VOUCHERS[0], id: 'active', status: 'posted', reversed_by_id: null }],
      document_attachments: [], historical_receivable_references: [{ payment_journal_entry_id: 'active' }],
    })
    const result = await importProviderDocuments({ supabase, companyId: COMPANY, userId: USER, consentId: 'c1' })
    expect(result).toMatchObject({ linked: 0, locked: 1 })
    expect(mockDownload).not.toHaveBeenCalled()
  })
})
