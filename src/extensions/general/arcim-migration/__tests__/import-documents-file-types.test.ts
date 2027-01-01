/**
 * Which type and name a file from the old system is stored under, through the
 * real document archive: its content check decides, and
 * import-documents.test.ts mocks it.
 *
 * A Word or an Excel file was stored as the ZIP archive it is packed as, and an
 * old .doc or .xls was refused and counted as a file that could not be fetched.
 * So was a file whose content is not what the old system calls it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import JSZip from 'jszip'
import * as XLSX from 'xlsx'
import { createTableMockSupabase } from '@/tests/helpers'
import { receiptImage } from '@/tests/fixtures/receipt-images'
import { renderDocx } from '@/lib/formation/docx'

const { removeObject } = vi.hoisted(() => ({ removeObject: vi.fn() }))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: vi.fn(() => ({
    storage: {
      getBucket: vi.fn().mockResolvedValue({ data: { id: 'documents' }, error: null }),
      from: () => ({ remove: removeObject }),
    },
  })),
}))
vi.mock('@/lib/intake/arrivals', () => ({ recordDocumentArrival: vi.fn() }))
vi.mock('@/lib/providers/resolve-consent', () => ({ resolveConsent: vi.fn() }))
vi.mock('@/lib/providers/bokio/attachments', () => ({
  fetchBokioUploads: vi.fn(),
  fetchBokioVoucherIndex: vi.fn(),
  downloadBokioUpload: vi.fn(),
}))
vi.mock('@/lib/providers/fortnox/attachments', () => ({
  fetchFortnoxFinancialYears: vi.fn(),
  fetchFortnoxFileConnections: vi.fn(),
  fetchFortnoxSupplierInvoiceFileConnections: vi.fn(async () => []),
  fetchFortnoxSupplierInvoiceBookings: vi.fn(async () => new Map()),
  downloadFortnoxArchiveFile: vi.fn(),
}))

import { resolveConsent } from '@/lib/providers/resolve-consent'
import { downloadBokioUpload, fetchBokioUploads, fetchBokioVoucherIndex } from '@/lib/providers/bokio/attachments'
import {
  downloadFortnoxArchiveFile,
  fetchFortnoxFileConnections,
  fetchFortnoxFinancialYears,
} from '@/lib/providers/fortnox/attachments'
import { computeSHA256, deterministicDocumentId } from '@/lib/core/documents/document-service'
import { importProviderDocuments } from '../lib/import-documents'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const ODS = 'application/vnd.oasis.opendocument.spreadsheet'
const DOC = 'application/msword'
const XLS = 'application/vnd.ms-excel'
const ZIP = 'application/zip'
const OLE = 'application/x-ole-storage'
const GENERIC = 'application/octet-stream'

const text = (content: string) => new TextEncoder().encode(content).buffer as ArrayBuffer

function workbook(bookType: XLSX.BookType): ArrayBuffer {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Datum', 'Belopp'], ['2024-03-01', 100]]), 'Blad1')
  return XLSX.write(book, { type: 'array', bookType }) as ArrayBuffer
}

/** An OLE compound file with this stream: how old Office files, Outlook mails and files with a password are packed. */
function compoundFile(stream: string): ArrayBuffer {
  const file = XLSX.CFB.utils.cfb_new()
  XLSX.CFB.utils.cfb_add(file, stream, Buffer.from('Innehåll'))
  return new Uint8Array(XLSX.CFB.write(file, { type: 'array' }) as ArrayBuffer).buffer
}

const PDF = text('%PDF-1.4 faktura')
const JPEG = receiptImage('jpeg')
const WORD = (await renderDocx({ slug: 'avtal', title: 'Avtal', blocks: [] })).buffer
const EXCEL = workbook('xlsx')
const OPEN_DOCUMENT = workbook('ods')
const OLD_WORD = compoundFile('WordDocument')
const OLD_EXCEL = workbook('biff8')
const OUTLOOK_MAIL = compoundFile('__properties_version1.0')
const EXCEL_WITH_PASSWORD = compoundFile('EncryptedPackage')
const PHOTOS_IN_A_ZIP = await new JSZip().file('Kvitto.jpg', JPEG).generateAsync({ type: 'arraybuffer' })
const RTF = text('{\\rtf1\\ansi Hej}')
const CSV = text('Datum;Belopp\n2024-03-01;100\n')
const NOTE = text('Kvittot saknas\n')
const XML = text('<?xml version="1.0"?>\n<Invoice/>')
const WEB_PAGE = text('<!DOCTYPE html><html><script>alert(1, 2)</script></html>')
const HTML_TABLE = text('<table><tr><td>Datum</td><td>Belopp</td></tr></table>')
const SVG = text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
const PROGRAM = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]).buffer

interface OldFile {
  name: string
  /** What the old system calls it. */
  type: string
  bytes: ArrayBuffer
}

type DocumentsAnswer = (calls: { method: string; args: unknown[] }[]) => { data?: unknown; error?: unknown }

/** One run over a verifikat with this file on it. */
async function importOne(
  provider: 'fortnox' | 'bokio',
  file: OldFile,
  documents: DocumentsAnswer = (calls) => ({ data: calls.find((c) => c.method === 'insert')?.args[0] ?? [] }),
  /** What an earlier run recorded of the Bokio uploads. */
  records: { id: string; source_id: string; target_id: string }[] = [],
) {
  const mock = createTableMockSupabase({
    fiscal_periods: {
      data: [{ id: 'fp-2024', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false, locked_at: null }],
    },
    journal_entries: {
      data: [{ id: 'je-1', fiscal_period_id: 'fp-2024', entry_date: '2024-03-01', source_voucher_series: 'A', source_voucher_number: 12, status: 'posted' }],
    },
    document_attachments: documents,
    migration_source_records: (calls) => ({
      data: calls.some((c) => c.method === 'eq' && c.args[1] === 'uploads') ? records : [],
    }),
    // The database keeps the first document an upload was recorded as, and refuses another.
    'rpc:record_bokio_upload': (calls) => {
      const { p_document_id: documentId } = calls[0].args[0] as { p_document_id: string }
      return records.some((record) => record.target_id !== documentId)
        ? { error: { code: 'P0001', message: 'BOKIO_UPLOAD_IDENTITY_CONFLICT' } }
        : { data: null }
    },
    invoices: { data: [] },
  })
  const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
  Object.assign(mock.supabase, { storage: { from: vi.fn(() => ({ upload })) } })

  vi.mocked(resolveConsent).mockResolvedValue({ consent: { provider }, accessToken: 'token', providerCompanyId: 'bokio-co' } as never)
  vi.mocked(fetchFortnoxFinancialYears).mockResolvedValue([{ id: 3, fromDate: '2024-01-01', toDate: '2024-12-31' }])
  vi.mocked(fetchFortnoxFileConnections).mockResolvedValue([{ fileId: 'file-1', name: file.name, series: 'A', number: 12, financialYearId: 3 }])
  vi.mocked(downloadFortnoxArchiveFile).mockResolvedValue({ bytes: file.bytes, contentType: file.type })
  vi.mocked(fetchBokioUploads).mockResolvedValue([{ id: 'file-1', description: file.name, contentType: file.type, journalEntryId: 'b-1' }])
  vi.mocked(fetchBokioVoucherIndex).mockResolvedValue(new Map([['b-1', { series: 'A', number: 12, date: '2024-03-01' }]]))
  vi.mocked(downloadBokioUpload).mockResolvedValue({ bytes: file.bytes, contentType: null })

  const result = await importProviderDocuments({
    supabase: mock.supabase as unknown as SupabaseClient,
    companyId: 'company-1',
    userId: 'user-1',
    consentId: 'consent-1',
  })
  return { mock, upload, result }
}

/** The name and the type the file was stored under, or that it was refused. */
async function storedAs(provider: 'fortnox' | 'bokio', file: OldFile): Promise<[string, string | null] | 'refused'> {
  const { mock, upload, result } = await importOne(provider, file)
  const [row] = mock.payloads('document_attachments', 'insert') as Array<{ file_name: string; mime_type: string | null }>
  expect(result).toMatchObject(row ? { linked: 1, failed: 0 } : { linked: 0, failed: 1 })
  if (!row) return 'refused'
  // The stored object says the same, and one without a type is only ever downloaded.
  expect(upload.mock.calls.map((call) => call[2])).toMatchObject([{ contentType: row.mime_type ?? GENERIC }])
  return [row.file_name, row.mime_type]
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('an Office file is stored as the Office file it is', () => {
  it.each<[string, OldFile, [string, string]]>([
    ['a Word file', { name: 'Avtal.docx', type: DOCX, bytes: WORD }, ['Avtal.docx', DOCX]],
    ['an Excel file', { name: 'Lista.xlsx', type: XLSX_TYPE, bytes: EXCEL }, ['Lista.xlsx', XLSX_TYPE]],
    ['an OpenDocument file', { name: 'Lista.ods', type: ODS, bytes: OPEN_DOCUMENT }, ['Lista.ods', ODS]],
    ['a Word file whose name has no extension', { name: 'Avtal', type: DOCX, bytes: WORD }, ['Avtal.docx', DOCX]],
    ['a Word file with only the generic type', { name: 'Avtal.docx', type: GENERIC, bytes: WORD }, ['Avtal.docx', DOCX]],
    ['an Excel file called a ZIP archive', { name: 'Lista.xlsx', type: ZIP, bytes: EXCEL }, ['Lista.xlsx', XLSX_TYPE]],
    ['an Excel file called the old Excel type', { name: 'Lista.xlsx', type: XLS, bytes: EXCEL }, ['Lista.xlsx', XLSX_TYPE]],
    ['an old Word file', { name: 'Avtal.doc', type: DOC, bytes: OLD_WORD }, ['Avtal.doc', DOC]],
    ['an old Excel file', { name: 'Lista.xls', type: XLS, bytes: OLD_EXCEL }, ['Lista.xls', XLS]],
    ['an old Excel file with only the generic type', { name: 'Lista.xls', type: GENERIC, bytes: OLD_EXCEL }, ['Lista.xls', XLS]],
    ['a CSV file with only the generic type', { name: 'Lista.csv', type: GENERIC, bytes: CSV }, ['Lista.csv', 'text/csv']],
    ['a CSV file called an Excel file', { name: 'Lista.csv', type: XLS, bytes: CSV }, ['Lista.csv', 'text/csv']],
  ])('%s', async (_what, file, stored) => {
    expect(await storedAs('fortnox', file)).toEqual(stored)
  })
})

describe('a container that is no Office file is stored as the container it is', () => {
  it.each<[string, OldFile, string]>([
    ['a ZIP archive', { name: 'Underlag.zip', type: ZIP, bytes: PHOTOS_IN_A_ZIP }, ZIP],
    ['a ZIP archive called a Word file', { name: 'Avtal.docx', type: DOCX, bytes: PHOTOS_IN_A_ZIP }, ZIP],
    ['a ZIP archive called a PDF', { name: 'Underlag.zip', type: 'application/pdf', bytes: PHOTOS_IN_A_ZIP }, ZIP],
    ['an Outlook mail', { name: 'Mail.msg', type: 'application/vnd.ms-outlook', bytes: OUTLOOK_MAIL }, OLE],
    ['an Excel file with a password', { name: 'Lista.xlsx', type: XLSX_TYPE, bytes: EXCEL_WITH_PASSWORD }, OLE],
  ])('%s', async (_what, file, type) => {
    expect(await storedAs('fortnox', file)).toEqual([file.name, type])
  })
})

describe('any other file is stored as what its content shows, or without a type', () => {
  it.each<[string, OldFile, string | null]>([
    ['a PDF with only the generic type', { name: 'Faktura.pdf', type: GENERIC, bytes: PDF }, 'application/pdf'],
    ['a photo called a PDF', { name: 'Kvitto.pdf', type: 'application/pdf', bytes: JPEG }, 'image/jpeg'],
    ['an RTF file called a Word file', { name: 'Brev.doc', type: DOC, bytes: RTF }, 'application/rtf'],
    ['an RTF file called a PDF', { name: 'Brev.pdf', type: 'application/pdf', bytes: RTF }, 'application/rtf'],
    ['a text file', { name: 'Anteckning.txt', type: 'text/plain', bytes: NOTE }, null],
    ['an XML file', { name: 'Faktura.xml', type: 'application/xml', bytes: XML }, null],
    ['a web page', { name: 'Sida.html', type: 'text/html', bytes: WEB_PAGE }, null],
    ['a web page named as a Word file', { name: 'Avtal.docx', type: GENERIC, bytes: WEB_PAGE }, null],
    ['a web page named as a PDF', { name: 'Kvitto.pdf', type: GENERIC, bytes: WEB_PAGE }, null],
    ['a web page named as a CSV file', { name: 'Lista.csv', type: 'text/html', bytes: WEB_PAGE }, null],
    ['an SVG', { name: 'Bild.svg', type: 'image/svg+xml', bytes: SVG }, null],
    ['an SVG named as a Word file', { name: 'Avtal.docx', type: GENERIC, bytes: SVG }, null],
    ['an SVG named as a PDF', { name: 'Kvitto.pdf', type: GENERIC, bytes: SVG }, null],
    ['a program named as an old Word file', { name: 'Avtal.doc', type: GENERIC, bytes: PROGRAM }, null],
  ])('%s', async (_what, file, type) => {
    expect(await storedAs('fortnox', file)).toEqual([file.name, type])
  })
})

describe('a file that is not what the old system calls it is stored without a type', () => {
  it.each<[string, OldFile, string | null]>([
    ['an HTML table called an old Excel file', { name: 'Lista.xls', type: XLS, bytes: HTML_TABLE }, null],
    ['a web page called a Word file', { name: 'Avtal.docx', type: DOCX, bytes: WEB_PAGE }, null],
    ['a program called an old Word file', { name: 'Avtal.doc', type: DOC, bytes: PROGRAM }, null],
  ])('%s', async (_what, file, type) => {
    expect(await storedAs('fortnox', file)).toEqual([file.name, type])
  })

  it.each<[string, OldFile]>([
    ['a web page called a PDF', { name: 'Kvitto.pdf', type: 'application/pdf', bytes: WEB_PAGE }],
    ['an SVG called a photo', { name: 'Kvitto.jpg', type: 'image/jpeg', bytes: SVG }],
  ])('but one called a PDF or a picture is refused, and asked for again: %s', async (_what, file) => {
    expect(await storedAs('fortnox', file)).toBe('refused')
  })

  it.each([GENERIC, 'application/pdf'])('but an answer without content is no file: %s', async (type) => {
    expect(await storedAs('fortnox', { name: 'Kvitto.pdf', type, bytes: new ArrayBuffer(0) })).toBe('refused')
  })
})

// Bokio lists an upload on the verifikat it books itself from the skattekonto
// and answers its download without content. Counted as a failed fetch, it was
// named under "Försök igen" on every run.
describe('an upload Bokio has no content for', () => {
  const EMPTY: OldFile = { name: '', type: '', bytes: new ArrayBuffer(0) }

  it('is told apart from a fetch that failed, and nothing is stored', async () => {
    const { mock, upload, result } = await importOne('bokio', EMPTY)
    expect(result).toMatchObject({ linked: 0, skipped: 0, failed: 1, empty: 1 })
    expect(result.failedSamples).toEqual([
      { uploadId: 'file-1', kind: 'voucher', label: 'A12', date: '2024-03-01', journalEntryId: 'je-1', empty: true },
    ])
    expect(upload).not.toHaveBeenCalled()
    expect(mock.payloads('document_attachments', 'insert')).toEqual([])
  })

  it('is a failed fetch from a system where that is not known', async () => {
    const { result } = await importOne('fortnox', { ...EMPTY, name: 'Kvitto.pdf' })
    expect(result).toMatchObject({ failed: 1, empty: 0 })
    expect(result.failedSamples[0]).not.toHaveProperty('empty')
  })

  describe('that an earlier run stored as an empty file', async () => {
    const stored = {
      id: await deterministicDocumentId('company-1', 'je-1', await computeSHA256(new ArrayBuffer(0))),
      sha256_hash: await computeSHA256(new ArrayBuffer(0)),
      journal_entry_id: 'je-1',
      upload_source: 'api',
    }
    const documents: DocumentsAnswer = (calls) => ({
      data: calls.find((c) => c.method === 'insert')?.args[0] ?? [stored],
    })
    const records = [{ id: 'r-1', source_id: 'file-1', target_id: stored.id }]

    it('is not counted as in place', async () => {
      const { result } = await importOne('bokio', EMPTY, documents, records)
      expect(result).toMatchObject({ skipped: 0, linked: 0, failed: 1, empty: 1 })
    })

    it('gets the file beside it when Bokio has one now', async () => {
      const { mock, result } = await importOne('bokio', { ...EMPTY, bytes: PDF }, documents, records)
      expect(result).toMatchObject({ linked: 1, failed: 0, empty: 0 })
      expect(mock.payloads('document_attachments', 'insert')).toMatchObject([{ journal_entry_id: 'je-1' }])
      expect(mock.payloads('document_attachments', 'update')).toEqual([])
    })
  })
})

describe('a file whose name is only a description gets the extension of its type', () => {
  it.each<[string, OldFile, [string, string | null]]>([
    ['a PDF', { name: 'Faktura', type: 'application/pdf', bytes: PDF }, ['Faktura.pdf', 'application/pdf']],
    ['a photo', { name: 'Kvitto', type: 'image/jpeg', bytes: JPEG }, ['Kvitto.jpg', 'image/jpeg']],
    ['an iPhone photo', { name: 'Kvitto', type: 'image/heic', bytes: receiptImage('heic') }, ['Kvitto.heic', 'image/heic']],
    ['a Word file', { name: 'Avtal', type: DOCX, bytes: WORD }, ['Avtal.docx', DOCX]],
    ['an Excel file', { name: 'Lista', type: XLSX_TYPE, bytes: EXCEL }, ['Lista.xlsx', XLSX_TYPE]],
    ['an old Word file', { name: 'Avtal', type: DOC, bytes: OLD_WORD }, ['Avtal.doc', DOC]],
    ['an RTF file', { name: 'Brev', type: 'application/rtf', bytes: RTF }, ['Brev.rtf', 'application/rtf']],
    ['a ZIP archive called a Word file', { name: 'Avtal', type: DOCX, bytes: PHOTOS_IN_A_ZIP }, ['Avtal.bin', ZIP]],
    ['a web page', { name: 'Sida', type: 'text/html', bytes: WEB_PAGE }, ['Sida.bin', null]],
  ])('%s', async (_what, file, stored) => {
    expect(await storedAs('bokio', file)).toEqual(stored)
  })
})

describe('a file an earlier run stored as a ZIP archive is known again', () => {
  const FILE: OldFile = { name: 'Avtal.docx', type: DOCX, bytes: WORD }

  async function rowOfEarlierRun() {
    const sha256_hash = await computeSHA256(WORD)
    return {
      id: await deterministicDocumentId('company-1', 'je-1', sha256_hash),
      sha256_hash,
      journal_entry_id: 'je-1',
      upload_source: 'api',
      mime_type: ZIP,
    }
  }

  it('a new run stores no second copy', async () => {
    const row = await rowOfEarlierRun()
    const { result, upload } = await importOne('fortnox', FILE, () => ({ data: [row] }))
    expect(result).toMatchObject({ linked: 0, skipped: 1, failed: 0 })
    expect(upload).not.toHaveBeenCalled()
  })

  it('a run beside it takes the row that stands, whatever type it has', async () => {
    const row = await rowOfEarlierRun()
    // Not there when the run listed what it has, there when it stores its own.
    const { result, upload } = await importOne('fortnox', FILE, (calls) => {
      if (calls.some((c) => c.method === 'insert')) return { error: { code: '23505', message: 'duplicate key value' } }
      return { data: calls.some((c) => c.method === 'maybeSingle') ? row : [] }
    })
    expect(result).toMatchObject({ linked: 1, failed: 0 })
    // Its own object goes: the row keeps the file it names.
    expect(removeObject).toHaveBeenCalledWith([upload.mock.calls[0][0]])
  })
})
