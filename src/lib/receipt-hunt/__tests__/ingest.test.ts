/**
 * Filing a hunted receipt. What matters here is what must NOT happen: no
 * duplicate ingest, no oversized download, and one unreadable attachment never
 * costing the rest of the run.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { MailCandidate } from '@/lib/mail-search/service'

const mockUploadDocument = vi.fn()
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: (...args: unknown[]) => mockUploadDocument(...args),
}))

const mockAppendHistory = vi.fn()
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: (...args: unknown[]) => mockAppendHistory(...args),
}))

const mockMatchSupplierId = vi.fn()
vi.mock('@/lib/suppliers/match-supplier', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suppliers/match-supplier')>()),
  matchSupplierId: (...args: unknown[]) => mockMatchSupplierId(...args),
}))

const mockFetchAttachment = vi.fn()
vi.mock('@/lib/mail-search/service', () => ({
  getMailSearchService: () => ({
    fetchAttachment: (...args: unknown[]) => mockFetchAttachment(...args),
    search: vi.fn(),
    isConfigured: () => true,
  }),
}))

const mockRecordArrival = vi.fn()
const mockLinkArrivalOutputs = vi.fn()
vi.mock('@/lib/intake/arrivals', () => ({
  recordArrival: (...args: unknown[]) => mockRecordArrival(...args),
  linkArrivalOutputs: (...args: unknown[]) => mockLinkArrivalOutputs(...args),
}))

import { UNREADABLE_FILE_ERROR } from '@/lib/documents/inbox-error-text'
import { ingestMailCandidate } from '../ingest'

function candidate(overrides: Partial<MailCandidate> = {}): MailCandidate {
  return {
    connectionId: 'conn-1',
    mailbox: 'ekonomi@nordvik.se',
    provider: 'gmail',
    messageId: 'msg-1',
    subject: 'Ditt kvitto',
    from: 'no-reply@circlek.se',
    receivedAt: '2026-05-02T10:00:00Z',
    attachmentIds: ['att-1'],
    bodyIsReceipt: false,
    ...overrides,
  }
}

/** Table-dispatching Supabase stand-in with a settable existing-row answer. */
function mockSupabase(
  existing: { id: string } | null,
  insertResult: { data?: unknown; error?: unknown } = {},
  laterInboxAnswers: Array<{ id: string } | null> = [],
  /** What the extraction on upload left on the document row. */
  extractedData: Record<string, unknown> | null = { total_amount: 425 },
) {
  const inboxQueue: Array<{ id: string } | null> = [existing, ...laterInboxAnswers]
  const inserted: Array<Record<string, unknown>> = []
  const client = {
    from(table: string) {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'not', 'order', 'limit']) chain[m] = vi.fn(() => chain)
      chain.maybeSingle = vi.fn(() =>
        Promise.resolve(
          table === 'document_attachments'
            ? { data: { extracted_data: extractedData }, error: null }
            : { data: inboxQueue.length ? inboxQueue.shift() ?? null : null, error: null },
        ),
      )
      chain.insert = vi.fn((row: Record<string, unknown>) => {
        inserted.push(row)
        return {
          select: () => ({
            single: () =>
              Promise.resolve(
                insertResult.error
                  ? { data: null, error: insertResult.error }
                  : { data: insertResult.data ?? { id: 'item-1' }, error: null },
              ),
          }),
        }
      })
      return chain
    },
  }
  return { client: client as never, inserted }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockRecordArrival.mockResolvedValue({ arrival: { id: 'arrival-1' }, created: true })
  mockLinkArrivalOutputs.mockResolvedValue(undefined)
  mockMatchSupplierId.mockResolvedValue(null)
  mockUploadDocument.mockResolvedValue({ id: 'doc-1', mime_type: 'application/pdf' })
  mockFetchAttachment.mockResolvedValue({
    filename: 'kvitto.pdf',
    mimeType: 'application/pdf',
    bytes: Buffer.from('%PDF-1.4 fake'),
  })
})

describe('ingestMailCandidate', () => {
  it('files an attachment and returns the pairing material', async () => {
    const { client, inserted } = mockSupabase(null)
    const result = await ingestMailCandidate(client, 'co-1', 'user-1', candidate())

    expect(result).toMatchObject({ documentId: 'doc-1', inboxItemId: 'item-1', fileName: 'kvitto.pdf' })
    // The download is scoped to the company that is hunting.
    expect(mockFetchAttachment).toHaveBeenCalledWith('co-1', 'conn-1', 'msg-1', 'att-1')
    expect(inserted).toHaveLength(1)
    expect(inserted[0].source).toBe('mail_hunt')
    // Provenance goes in channel_context, never extracted_data: retrying
    // extraction overwrites extracted_data wholesale, and the record of which
    // mailbox a receipt came from has to survive that.
    const ctx = inserted[0].channel_context as Record<string, unknown>
    expect(ctx.mail_message_id).toBe('msg-1')
    expect(ctx.mail_mailbox).toBe('ekonomi@nordvik.se')
    // Keyed per attachment: a batch forward carries receipts for several
    // purchases, and filing the first must not block the rest.
    expect(ctx.mail_file_key).toBe('msg-1::att-1')
    const extracted = inserted[0].extracted_data as Record<string, unknown> | null
    expect(extracted).not.toHaveProperty('mail_message_id')
    // The extraction that ran on upload is copied onto the inbox item: the
    // pool is read from here, and a row with no amount can never be paired.
    expect(extracted).toMatchObject({ total_amount: 425 })
  })

  it('files a file fetched under a name that holds a character the database refuses', async () => {
    mockFetchAttachment.mockResolvedValue({ filename: 'kvitto\u0000.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.4 fake') })
    const { client } = mockSupabase(null)

    expect(await ingestMailCandidate(client, 'co-1', 'user-1', candidate())).toMatchObject({ documentId: 'doc-1', fileName: 'kvitto.pdf' })
  })

  it('does not fetch anything for a message already ingested', async () => {
    const { client } = mockSupabase({ id: 'existing' })
    const result = await ingestMailCandidate(client, 'co-1', 'user-1', candidate())

    expect(result).toBeNull()
    // The point of the pre-check is that a known message costs no provider call.
    expect(mockFetchAttachment).not.toHaveBeenCalled()
  })

  it('treats a unique-violation as success, not an error', async () => {
    // Another run won the race; the receipt is filed either way.
    const { client } = mockSupabase(null, { error: { code: '23505', message: 'duplicate key' } })
    await expect(ingestMailCandidate(client, 'co-1', 'user-1', candidate())).resolves.toBeNull()
  })

  it('skips filing when the archived duplicate already has an inbox item', async () => {
    // The provenance key catches a re-hunted message; this catches the same
    // receipt arriving through ANOTHER inbox: the receipt is already in the
    // Underlag flow, so no second item is filed.
    mockUploadDocument.mockResolvedValue({ id: 'doc-orig', deduplicated: true })
    const { client, inserted } = mockSupabase(null, {}, [{ id: 'item-existing' }])
    const result = await ingestMailCandidate(client, 'co-1', 'user-1', candidate())
    expect(result).toBeNull()
    expect(inserted).toHaveLength(0)
    // Locks the flag itself: without dedupeByContent the mock still answers
    // deduplicated, but production would silently archive copies again.
    expect(mockUploadDocument).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      'co-1',
      expect.anything(),
      { upload_source: 'mail_hunt', dedupeByContent: true },
    )
    // The skip is behandlingshistorik, not just an app log; and the payload
    // stays pseudonymous (never a mailbox address).
    expect(mockAppendHistory).toHaveBeenCalledTimes(1)
    const event = mockAppendHistory.mock.calls[0]![0] as {
      eventType: string
      aggregateId: string
      payload: Record<string, unknown>
    }
    expect(event.eventType).toBe('DocumentDuplicateSkipped')
    expect(event.aggregateId).toBe('doc-orig')
    expect(event.payload).toMatchObject({
      channel: 'mail_hunt',
      document_id: 'doc-orig',
      inbox_item_id: 'item-existing',
      reason: 'duplicate_content',
    })
    expect(JSON.stringify(event.payload)).not.toContain('@')
  })

  it('still skips the duplicate when the history append fails', async () => {
    // The audit write is best-effort by design: a history outage must not
    // turn a correct skip into a duplicate filing.
    mockUploadDocument.mockResolvedValue({ id: 'doc-orig', deduplicated: true })
    mockAppendHistory.mockRejectedValueOnce(new Error('history down'))
    const { client, inserted } = mockSupabase(null, {}, [{ id: 'item-existing' }])
    const result = await ingestMailCandidate(client, 'co-1', 'user-1', candidate())
    expect(result).toBeNull()
    expect(inserted).toHaveLength(0)
  })

  it('files an item against the existing document when the duplicate never passed the inbox', async () => {
    // A content match against a document with no inbox item (a manually
    // attached copy) must not swallow the receipt: the affärshändelse still
    // needs routing to matching (BFL 5 kap), just without a second archive copy.
    mockUploadDocument.mockResolvedValue({ id: 'doc-orig', deduplicated: true })
    const { client, inserted } = mockSupabase(null, {}, [null])
    const result = await ingestMailCandidate(client, 'co-1', 'user-1', candidate())
    expect(result).toMatchObject({ documentId: 'doc-orig', inboxItemId: 'item-1' })
    expect(inserted).toHaveLength(1)
    expect(inserted[0].document_id).toBe('doc-orig')
  })

  it('ignores a body-only receipt, which has nothing to download', async () => {
    const { client } = mockSupabase(null)
    const result = await ingestMailCandidate(
      client,
      'co-1',
      'user-1',
      candidate({ attachmentIds: [], bodyIsReceipt: true }),
    )
    expect(result).toBeNull()
    expect(mockFetchAttachment).not.toHaveBeenCalled()
  })

  it('stores no oversized attachment, and leaves the row the mail doors leave for one, under its key', async () => {
    mockFetchAttachment.mockResolvedValue({
      filename: 'arsredovisning.pdf',
      mimeType: 'application/pdf',
      bytes: Buffer.alloc(11 * 1024 * 1024),
    })
    const { client, inserted } = mockSupabase(null, { data: { id: 'row-1' } })
    const result = await ingestMailCandidate(client, 'co-1', 'user-1', candidate())
    expect(result).toBeNull()
    expect(mockUploadDocument).not.toHaveBeenCalled()
    expect(inserted).toEqual([
      expect.objectContaining({
        source: 'mail_hunt',
        status: 'error',
        error_message: 'Bilagan är för stor',
        raw_email_payload: { attachment_name: 'arsredovisning.pdf', mime: 'application/pdf' },
      }),
    ])
    expect(inserted[0]).not.toHaveProperty('document_id')
    // The file's key keeps the next run from fetching it again; no receipt identity, so the purchase is not held.
    const ctx = inserted[0].channel_context as Record<string, unknown>
    expect(ctx.mail_file_key).toBe('msg-1::att-1')
    expect(ctx).not.toHaveProperty('receipt_identity')
    // The mail's arrival says which file it did not keep, and names the row.
    expect(mockRecordArrival.mock.calls[0][1].sourceMeta.not_saved).toEqual([
      { attachment_id: 'att-1', reason: 'too_large', size_bytes: 11 * 1024 * 1024 },
    ])
    expect(mockLinkArrivalOutputs.mock.calls[0][2]).toEqual([{ kind: 'inbox_item', id: 'row-1', role: 'attachment', position: 0 }])
  })

  it('leaves the same row for bytes no underlag can be, and nothing for a failure on our side', async () => {
    mockUploadDocument.mockRejectedValueOnce(Object.assign(new Error('File content does not match'), { code: 'DOC_UPLOAD_INVALID_CONTENT' }))
    const unreadable = mockSupabase(null, { data: { id: 'row-1' } })
    await expect(ingestMailCandidate(unreadable.client, 'co-1', 'user-1', candidate())).resolves.toBeNull()
    expect(unreadable.inserted).toEqual([expect.objectContaining({ status: 'error', error_message: UNREADABLE_FILE_ERROR })])

    mockUploadDocument.mockRejectedValueOnce(new Error('storage unavailable'))
    const transient = mockSupabase(null)
    await expect(ingestMailCandidate(transient.client, 'co-1', 'user-1', candidate())).resolves.toBeNull()
    expect(transient.inserted).toEqual([])
  })

  it('leaves no row for a file it could not keep when another file of the mail landed', async () => {
    mockFetchAttachment
      .mockResolvedValueOnce({ filename: 'villkor.pdf', mimeType: 'application/pdf', bytes: Buffer.alloc(11 * 1024 * 1024) })
      .mockResolvedValueOnce({ filename: 'kvitto.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.4 fake') })
    const { client, inserted } = mockSupabase(null)
    const result = await ingestMailCandidate(client, 'co-1', 'user-1', candidate({ attachmentIds: ['big', 'good'] }))
    expect(result).toMatchObject({ documentId: 'doc-1' })
    expect(inserted.map((row) => row.status)).toEqual(['received'])
    // The arrival of the receipt that landed notes the one that did not.
    expect(mockRecordArrival.mock.calls[0][1].sourceMeta.not_saved).toEqual([
      { attachment_id: 'big', reason: 'too_large', size_bytes: 11 * 1024 * 1024 },
    ])
  })

  it('tries the next attachment when one cannot be fetched', async () => {
    mockFetchAttachment
      .mockRejectedValueOnce(new Error('gmail 404'))
      .mockResolvedValueOnce({
        filename: 'kvitto.pdf',
        mimeType: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4 fake'),
      })
    const { client } = mockSupabase(null)
    const result = await ingestMailCandidate(
      client,
      'co-1',
      'user-1',
      candidate({ attachmentIds: ['bad', 'good'] }),
    )
    expect(result).toMatchObject({ documentId: 'doc-1' })
  })

  it('never throws when the upload itself is rejected', async () => {
    // Magic-byte validation rejects a mislabelled file; one bad message must
    // not abort a night's hunt.
    mockUploadDocument.mockRejectedValue(new Error('File content does not match'))
    const { client } = mockSupabase(null)
    await expect(ingestMailCandidate(client, 'co-1', 'user-1', candidate())).resolves.toBeNull()
  })
})

/**
 * The mail door files an underlag the way the other doors do: the same
 * supplier match, the same "no reading" flag, the same behandlingshistorik
 * entry, and the same upload options (the ones above).
 */
describe('ingestMailCandidate, like every other door', () => {
  it('records the arrival in behandlingshistorik, pseudonymously', async () => {
    const { client } = mockSupabase(null)
    await ingestMailCandidate(client, 'co-1', 'user-1', candidate())

    expect(mockAppendHistory).toHaveBeenCalledTimes(1)
    const event = mockAppendHistory.mock.calls[0]![0] as {
      eventType: string
      aggregateId: string
      actor: Record<string, unknown>
      payload: Record<string, unknown>
    }
    expect(event.eventType).toBe('DocumentIngested')
    expect(event.aggregateId).toBe('doc-1')
    expect(event.actor).toEqual({ type: 'system', id: 'receipt-hunt' })
    expect(event.payload).toMatchObject({
      channel: 'mail_hunt',
      document_id: 'doc-1',
      inbox_item_id: 'item-1',
      mime_type: 'application/pdf',
    })
    // Never the mailbox address: the payload contract is ids only.
    expect(JSON.stringify(event.payload)).not.toContain('@')
  })

  it('keeps the receipt filed when the history append fails', async () => {
    mockAppendHistory.mockRejectedValueOnce(new Error('history down'))
    const { client, inserted } = mockSupabase(null)
    const result = await ingestMailCandidate(client, 'co-1', 'user-1', candidate())
    expect(result).toMatchObject({ inboxItemId: 'item-1' })
    expect(inserted).toHaveLength(1)
  })

  it('links the supplier the reading names, as an upload would be', async () => {
    mockMatchSupplierId.mockResolvedValue('supplier-7')
    const { client, inserted } = mockSupabase(null, {}, [], {
      supplier: { name: 'Circle K Sverige AB', orgNumber: '5560000000' },
      totals: { total: 425 },
    })

    await ingestMailCandidate(client, 'co-1', 'user-1', candidate())

    expect(mockMatchSupplierId).toHaveBeenCalledWith(
      client,
      'co-1',
      expect.objectContaining({ name: 'Circle K Sverige AB', orgNumber: '5560000000' }),
    )
    expect(inserted[0].matched_supplier_id).toBe('supplier-7')
    expect(inserted[0].extraction_skipped).toBe(false)
  })

  it('flags an item whose document was never read, instead of filing it as read', async () => {
    const { client, inserted } = mockSupabase(null, {}, [], null)

    await ingestMailCandidate(client, 'co-1', 'user-1', candidate())

    expect(inserted[0].extracted_data).toBeNull()
    expect(inserted[0].extraction_skipped).toBe(true)
    expect(inserted[0].matched_supplier_id).toBeNull()
    expect(mockMatchSupplierId).not.toHaveBeenCalled()
  })
})

/**
 * The first live fetch died here: Gmail declared a PDF as
 * application/octet-stream, and uploadDocument validates content against the
 * declared type, so the receipt was rejected at the door.
 */
describe('ingestMailCandidate, the type a file is stored as', () => {
  const storedAs = async (fetched: { mimeType: string; bytes: Buffer }, name: string) => {
    mockFetchAttachment.mockResolvedValue({ filename: name, ...fetched })
    await ingestMailCandidate(mockSupabase(null).client, 'co-1', 'user-1', candidate({ attachmentNames: [name] }))
    return (mockUploadDocument.mock.calls.at(-1)![3] as { type: string }).type
  }
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])

  it('believes the bytes over a mail that says octet-stream, or names the wrong type', async () => {
    expect(await storedAs({ mimeType: 'application/octet-stream', bytes: Buffer.from('%PDF-1.4 ...') }, 'kvitto')).toBe('application/pdf')
    expect(await storedAs({ mimeType: 'application/octet-stream', bytes: jpeg }, 'IMG_5626')).toBe('image/jpeg')
    expect(await storedAs({ mimeType: 'application/pdf', bytes: jpeg }, 'kvitto.pdf')).toBe('image/jpeg')
  })

  it('falls back to the file name, then to what the mail said, when the bytes say nothing', async () => {
    const unknown = Buffer.from('<!doctype html><html>Logga in</html>')
    expect(await storedAs({ mimeType: 'application/octet-stream', bytes: unknown }, 'faktura.pdf')).toBe('application/pdf')
    // The archive then refuses the page: filed as text/html it would stand in for the receipt it is not.
    expect(await storedAs({ mimeType: 'text/html', bytes: unknown }, 'faktura.pdf')).toBe('application/pdf')
    expect(await storedAs({ mimeType: 'text/plain', bytes: unknown }, 'anteckning')).toBe('text/plain')
  })

  it('leaves an office file what the mail said, whatever its name ends in', async () => {
    const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    expect(await storedAs({ mimeType: xlsx, bytes: Buffer.from('PK\x03\x04 xl/') }, 'rapport.xls')).toBe(xlsx)
    expect(await storedAs({ mimeType: 'text/html', bytes: Buffer.from('<html>a, b</html>') }, 'rapport.csv')).toBe('text/html')
  })
})

/**
 * A message can carry several receipts. Whichever one is stored has to be
 * filed under its own identity: recording index 0 while the loop is on a later
 * attachment would both mislabel the row and permanently block the sibling,
 * since the file key is unique.
 */
describe('ingestMailCandidate, over several attachments', () => {
  it('files the attachment it actually stored, not the first one', async () => {
    // The first attachment cannot be fetched, so the second is stored.
    mockFetchAttachment
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        filename: 'ignored-by-caller.pdf',
        mimeType: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4 fake'),
      })
    const { client, inserted } = mockSupabase(null)
    const result = await ingestMailCandidate(
      client,
      'co-1',
      'user-1',
      candidate({ attachmentIds: ['att-1', 'att-2'], attachmentNames: ['first.pdf', 'second.pdf'] }),
    )

    const ctx = inserted[0].channel_context as Record<string, unknown>
    expect(ctx.mail_attachment_id).toBe('att-2')
    expect(ctx.mail_file_key).toBe('msg-1::att-2')
    expect(result?.fileName).toBe('second.pdf')
  })
})
