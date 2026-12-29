import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/extensions/general/whatsapp-inbox/lib/graph-api', async () => {
  const actual = await vi.importActual<
    typeof import('@/extensions/general/whatsapp-inbox/lib/graph-api')
  >('@/extensions/general/whatsapp-inbox/lib/graph-api')
  return {
    ...actual,
    sendText: vi.fn().mockResolvedValue({ ok: true, wamid: 'wamid.OUT', errorDetail: null, failure: null }),
    markReadWithTyping: vi.fn().mockResolvedValue(undefined),
    downloadMedia: vi.fn(),
    // The single-company drain probes each parked file before releasing it.
    lookupMedia: vi.fn().mockResolvedValue({
      ok: true,
      url: 'https://lookaside.example/m1',
      mimeType: 'image/jpeg',
      fileSize: 1024,
    }),
  }
})

vi.mock('@/extensions/general/whatsapp-inbox/lib/company-question', async () => {
  const actual = await vi.importActual<
    typeof import('@/extensions/general/whatsapp-inbox/lib/company-question')
  >('@/extensions/general/whatsapp-inbox/lib/company-question')
  return {
    ...actual,
    askCompanyQuestion: vi.fn().mockResolvedValue('asked'),
  }
})

vi.mock('@/extensions/general/invoice-inbox/lib/upload-and-extract', () => ({
  uploadAndExtract: vi.fn(),
}))

// Where an earlier copy is now: the reads behind every door's answer, mocked to the place under test.
vi.mock('@/lib/inkorg/underlag-place-read', () => ({
  uploadAnswerPlace: vi.fn(),
}))

vi.mock('@/lib/rate-limits/inbox', () => ({
  checkInboxUploadRateLimit: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/rate-limits/agent', () => ({
  checkAgentRateLimit: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: vi.fn().mockResolvedValue('event-1'),
}))

vi.mock('@/lib/core/documents/document-service', () => ({
  computeSHA256: vi.fn().mockResolvedValue('sha-abc'),
}))

// The drain (#1589) re-kicks re-opened rows through the cookieless service
// client; route it to a per-test queued mock so the follow-up run is
// observable instead of hitting a real Supabase URL.
const kickClient = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: vi.fn(() => kickClient.current),
}))

import {
  sendText,
  markReadWithTyping,
  downloadMedia,
  lookupMedia,
  GraphApiError,
} from '@/extensions/general/whatsapp-inbox/lib/graph-api'
import { askCompanyQuestion } from '@/extensions/general/whatsapp-inbox/lib/company-question'
import { uploadAndExtract } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { checkInboxUploadRateLimit } from '@/lib/rate-limits/inbox'
import { uploadAnswerPlace } from '@/lib/inkorg/underlag-place-read'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { processInboundMessage } from '@/extensions/general/whatsapp-inbox/lib/process-inbound'
import {
  STAGED_AWAITING_COMPANY,
} from '@/extensions/general/whatsapp-inbox/lib/conversation'
import { botCopy, TEMPLATE } from '@/extensions/general/whatsapp-inbox/lib/messages'

const sendTextMock = vi.mocked(sendText)
const downloadMediaMock = vi.mocked(downloadMedia)
const lookupMediaMock = vi.mocked(lookupMedia)
const uploadAndExtractMock = vi.mocked(uploadAndExtract)
const rateLimitMock = vi.mocked(checkInboxUploadRateLimit)
const appendHistoryMock = vi.mocked(appendProcessingHistory)
const askCompanyQuestionMock = vi.mocked(askCompanyQuestion)

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg-1',
    direction: 'inbound',
    wamid: 'wamid.IN1',
    sender_phone_hash: 'hash-1',
    phone_link_id: 'link-1',
    conversation_id: 'conv-1',
    message_type: 'image',
    body_text: 'lunch med kund',
    media_id: 'media-1',
    media_mime: 'image/jpeg',
    media_sha256: null,
    media_filename: null,
    raw_payload: { from: '46701234567' },
    processing_status: 'received',
    attempts: 0,
    error_message: null,
    inbox_item_id: null,
    delivery_status: null,
    correlation_id: 'corr-1',
    acked_at: null,
    created_at: '2026-08-01T10:00:00Z',
    updated_at: '2026-08-01T10:00:00Z',
    ...overrides,
  }
}

function makeLink(overrides: Record<string, unknown> = {}) {
  return {
    id: 'link-1',
    user_id: 'user-1',
    phone_hash: 'hash-1',
    phone_enc: 'enc',
    phone_masked: '+46 70 *** ** 67',
    wa_profile_name: null,
    default_company_id: null,
    last_company_id: null,
    verified_at: '2026-08-01T09:00:00Z',
    revoked_at: null,
    muted_at: null,
    last_message_at: null,
    created_at: '2026-08-01T09:00:00Z',
    updated_at: '2026-08-01T09:00:00Z',
    ...overrides,
  }
}

function makeConversation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conv-1',
    phone_link_id: 'link-1',
    state: 'idle',
    context: {},
    company_id: null,
    service_window_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    debounce_until: new Date().toISOString(),
    pending_ack: true,
    last_inbound_at: null,
    last_outbound_at: null,
    created_at: '2026-08-01T09:00:00Z',
    updated_at: '2026-08-01T09:00:00Z',
    ...overrides,
  }
}

function lastUpdate(findCalls: (table: string, method: string) => unknown[][]): Record<string, unknown> {
  const updates = findCalls('whatsapp_messages', 'update')
  return updates[updates.length - 1][0] as Record<string, unknown>
}

describe('processInboundMessage (media intake)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sendTextMock.mockResolvedValue({ ok: true, wamid: 'wamid.OUT', errorDetail: null, failure: null })
    askCompanyQuestionMock.mockResolvedValue('asked')
    rateLimitMock.mockResolvedValue({ ok: true })
    downloadMediaMock.mockResolvedValue({
      buffer: new Uint8Array([1, 2, 3, 4]).buffer,
      mime: 'image/jpeg',
      fileSize: 4,
    })
    uploadAndExtractMock.mockResolvedValue({
      document_id: 'doc-1',
      inbox_item_id: 'item-1',
      status: 'received',
      extracted_data: {
        supplier: { name: 'Espresso House' },
        totals: { total: 450 },
        invoice: { invoiceDate: '2026-07-30' },
      },
      matched_supplier_id: null,
      matched_transaction_id: null,
      extraction_skipped: false,
      skip_reason: null,
      page_count: null,
    } as never)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('happy path: claims, ingests, marks done, and sends NO ack (the burst winner acks)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() }) // load row
    enqueue({ data: { id: 'msg-1' } }) // claim
    enqueue({ data: makeLink() }) // load link
    enqueue({ data: makeConversation() }) // load conversation
    enqueue({ data: [{ company_id: 'company-1' }] }) // sole membership
    enqueue({ data: [] }) // drain: nothing expired
    enqueue({ data: [] }) // drain: nothing parked behind an old company question
    enqueue({ data: null }) // item channel_context load
    enqueue({ data: null }) // item channel_context update
    enqueue({ data: null }) // final markStatus done

    const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(outcome).toEqual({ kind: 'media_processed', conversationId: 'conv-1' })
    expect(markReadWithTyping).toHaveBeenCalledWith('wamid.IN1')
    expect(downloadMediaMock).toHaveBeenCalledWith('media-1')
    expect(uploadAndExtractMock).toHaveBeenCalledWith(
      supabase,
      'user-1',
      'company-1',
      expect.objectContaining({ type: 'image/jpeg' }),
      'whatsapp',
      undefined,
      undefined,
      {
        channelMeta: { whatsappMessageId: 'msg-1', caption: 'lunch med kund' },
        actorId: 'whatsapp-inbound',
      },
    )

    // company_selected_via lands on the item.
    const itemUpdates = findCalls('invoice_inbox_items', 'update')
    expect(itemUpdates).toHaveLength(1)
    const contextArg = (itemUpdates[0][0] as { channel_context: Record<string, unknown> })
      .channel_context
    expect(contextArg.company_selected_via).toBe('single')

    // "Sole membership" means sole LIVE membership (#1589): an archived
    // same-named company must not turn this sender into a multi-company one.
    expect(findCalls('company_members', 'select')[0][0]).toContain('companies!inner(archived_at)')
    expect(findCalls('company_members', 'is')).toContainEqual(['companies.archived_at', null])

    const finalUpdate = lastUpdate(findCalls)
    expect(finalUpdate.processing_status).toBe('done')
    expect(finalUpdate.inbox_item_id).toBe('item-1')

    // The per-receipt ack is debounced: this worker never sends it.
    expect(sendTextMock).not.toHaveBeenCalled()
  })

  it('names a photo sent without a file name by its Swedish arrival time and its own id, so no two share a name', async () => {
    async function ingestedName(row: Record<string, unknown>): Promise<string> {
      uploadAndExtractMock.mockClear()
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: makeRow(row) }) // load row
      enqueue({ data: { id: row.id } }) // claim
      enqueue({ data: makeLink() }) // load link
      enqueue({ data: makeConversation() }) // load conversation
      enqueue({ data: [{ company_id: 'company-1' }] }) // sole membership
      enqueue({ data: [] }) // drain: nothing expired
      enqueue({ data: [] }) // drain: nothing parked
      enqueue({ data: null }) // item channel_context load
      enqueue({ data: null }) // item channel_context update
      enqueue({ data: null }) // final markStatus done
      await processInboundMessage(supabase as unknown as SupabaseClient, row.id as string)
      return (uploadAndExtractMock.mock.calls[0][3] as { name: string }).name
    }

    // Two photos of one album, the same second (23:59:30 in Stockholm, 22:59:30 UTC in winter).
    const first = await ingestedName({ id: '3f9a0c1e-0000-4000-8000-000000000001', created_at: '2026-11-26T22:59:30.120Z' })
    const second = await ingestedName({ id: 'b7d24e90-0000-4000-8000-000000000002', created_at: '2026-11-26T22:59:30.480Z' })
    expect(first).toBe('whatsapp-2026-11-26-235930-3f9a.jpg')
    expect(second).toBe('whatsapp-2026-11-26-235930-b7d2.jpg')

    // The Swedish day, not the UTC one: 00:10 in Stockholm is still the 26th in UTC.
    expect(await ingestedName({ id: 'c0ffee00-0000-4000-8000-000000000003', created_at: '2026-11-26T23:10:00Z' }))
      .toBe('whatsapp-2026-11-27-001000-c0ff.jpg')

    // A file name the sender's WhatsApp sent (a document) is kept as it is.
    expect(await ingestedName({ id: 'msg-9', media_filename: 'faktura-123.jpg' })).toBe('faktura-123.jpg')
  })

  it('drains receipts parked behind an unaskable company question when the sender resolves as single', async () => {
    const kick = createQueuedMockSupabase()
    kickClient.current = kick.supabase
    kick.enqueue({ data: null }) // follow-up loadRow for the re-opened row (gone: keep it inert)

    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() }) // load row
    enqueue({ data: { id: 'msg-1' } }) // claim
    enqueue({ data: makeLink() }) // load link
    enqueue({ data: makeConversation() }) // load conversation
    enqueue({ data: [{ company_id: 'company-1' }] }) // sole live membership
    enqueue({ data: [] }) // drain: nothing past the outer bound
    enqueue({
      data: [
        { id: 'stg-1', media_id: 'media-1' },
        { id: 'stg-2', media_id: 'media-2' },
      ],
    }) // drain: two parked rows, both still served by Meta
    enqueue({ data: [{ id: 'stg-1' }, { id: 'stg-2' }] }) // drain: both re-opened
    enqueue({ data: null }) // item channel_context load
    enqueue({ data: null }) // item channel_context update
    enqueue({ data: null }) // final markStatus done

    const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')
    expect(outcome).toEqual({ kind: 'media_processed', conversationId: 'conv-1' })

    // The guarded re-open targets exactly the staged marker on this conversation.
    const reopen = findCalls('whatsapp_messages', 'update').find(
      (args) =>
        (args[0] as Record<string, unknown>).processing_status === 'received' &&
        (args[0] as Record<string, unknown>).error_message === null,
    )
    expect(reopen).toBeTruthy()
    const eqs = findCalls('whatsapp_messages', 'eq')
    expect(eqs).toContainEqual(['error_message', STAGED_AWAITING_COMPANY])
    expect(eqs).toContainEqual(['conversation_id', 'conv-1'])

    // The re-opened rows were kicked: the follow-up run loaded the first one.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(kick.findCalls('whatsapp_messages', 'eq')).toContainEqual(['id', 'stg-1'])
    kickClient.current = null
  })

  it('single-company drain leaves receipts Meta refuses expired and says so once', async () => {
    const kick = createQueuedMockSupabase()
    kickClient.current = kick.supabase
    kick.enqueue({ data: null })

    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() }) // load row
    enqueue({ data: { id: 'msg-1' } }) // claim
    enqueue({ data: makeLink() }) // load link
    enqueue({ data: makeConversation() }) // load conversation
    enqueue({ data: [{ company_id: 'company-1' }] }) // sole live membership
    enqueue({ data: [{ id: 'old-1' }] }) // drain: one row past the outer bound
    enqueue({
      data: [
        { id: 'stg-1', media_id: 'media-1' },
        { id: 'stg-2', media_id: 'media-2' },
      ],
    }) // drain: probe candidates
    enqueue({ data: [{ id: 'stg-2' }] }) // drain: Meta refused stg-2
    enqueue({ data: [{ id: 'stg-1' }] }) // drain: one row re-opened
    lookupMediaMock
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://lookaside.example/m1',
        mimeType: 'image/jpeg',
        fileSize: 1024,
      })
      .mockResolvedValueOnce({ ok: false, status: 400, message: 'Media lookup failed (400)' })
    enqueue({ data: null }) // item channel_context load
    enqueue({ data: null }) // item channel_context update
    enqueue({ data: null }) // final markStatus done

    const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')
    expect(outcome).toEqual({ kind: 'media_processed', conversationId: 'conv-1' })

    const patches = findCalls('whatsapp_messages', 'update').map(
      (args) => args[0] as Record<string, unknown>,
    )
    expect(patches.some((p) => p.error_message === 'company_choice_expired')).toBe(true)
    const notice = sendTextMock.mock.calls.find((c) => c[1].template === TEMPLATE.m20ReceiptsExpired)
    expect(notice).toBeTruthy()
    // One row past the outer bound plus the one Meta refused on the probe.
    expect(notice![1].body).toContain('2')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(kick.findCalls('whatsapp_messages', 'eq')).toContainEqual(['id', 'stg-1'])
    expect(kick.findCalls('whatsapp_messages', 'eq')).not.toContainEqual(['id', 'old-1'])
    expect(kick.findCalls('whatsapp_messages', 'eq')).not.toContainEqual(['id', 'stg-2'])
    kickClient.current = null
  })

  it('does not drain when the company came from a pin or a default (the question is not dead)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink({ default_company_id: 'company-7' }) })
    enqueue({ data: makeConversation() })
    enqueue({ data: { company_id: 'company-7' } }) // membership check for default
    enqueue({ data: null }) // item context load
    enqueue({ data: null }) // item context update
    enqueue({ data: null }) // markStatus done

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    // The default-membership check is also a LIVE-membership check.
    expect(findCalls('company_members', 'is')).toContainEqual(['companies.archived_at', null])
    const reopen = findCalls('whatsapp_messages', 'update').find(
      (args) => (args[0] as Record<string, unknown>).processing_status === 'received',
    )
    expect(reopen).toBeUndefined()
  })

  it('clears the dead company question when the sender resolves as single (state, options, pending)', async () => {
    const kick = createQueuedMockSupabase()
    kickClient.current = kick.supabase
    kick.enqueue({ data: null })

    const deadQuestion = {
      company_options: [
        { id: 'company-1', name: 'Alpha AB' },
        { id: 'company-2', name: 'Alpha AB' },
      ],
      pending_question: { type: 'company', inbox_item_id: null, asked_at: '2026-08-01T09:30:00Z' },
      budget: { day_key: '2026-08-01', count: 1 },
    }
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() }) // load row
    enqueue({ data: { id: 'msg-1' } }) // claim
    enqueue({ data: makeLink() }) // load link
    enqueue({ data: makeConversation({ state: 'awaiting_company', context: deadQuestion }) })
    enqueue({ data: [{ company_id: 'company-1' }] }) // sole live membership (company-2 archived)
    enqueue({ data: [] }) // drain: nothing past the media window
    enqueue({ data: [{ id: 'stg-1' }] }) // drain: one row was parked
    enqueue({ data: [makeConversation({ state: 'idle', context: { budget: deadQuestion.budget } })] }) // guarded clear won
    enqueue({ data: null }) // item channel_context load
    enqueue({ data: null }) // item channel_context update
    enqueue({ data: null }) // final markStatus done

    const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')
    expect(outcome).toEqual({ kind: 'media_processed', conversationId: 'conv-1' })

    // The conversation is released: idle, no options to re-offer (one of
    // them is the archived company), no company pending_question, and the
    // rest of the context (budget) untouched.
    const clears = findCalls('whatsapp_conversations', 'update')
    expect(clears).toHaveLength(1)
    const patch = clears[0][0] as { state: string; context: Record<string, unknown> }
    expect(patch.state).toBe('idle')
    expect(patch.context).toEqual({ budget: deadQuestion.budget })
    // Guarded on the revision it read, same idiom as every context write.
    expect(findCalls('whatsapp_conversations', 'eq')).toContainEqual([
      'updated_at',
      '2026-08-01T09:00:00Z',
    ])
    kickClient.current = null
  })

  it('clears company_options kept past the 48h TTL (idle conversation) once the sender resolves as single', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({
      data: makeConversation({
        state: 'idle',
        context: { company_options: [{ id: 'company-1', name: 'A' }, { id: 'company-2', name: 'B' }] },
      }),
    })
    enqueue({ data: [{ company_id: 'company-1' }] }) // sole live membership
    enqueue({ data: [] }) // drain: nothing past the media window
    enqueue({ data: [] }) // drain: the parked rows already expired
    enqueue({ data: [makeConversation()] }) // guarded clear won
    enqueue({ data: null }) // item context load
    enqueue({ data: null }) // item context update
    enqueue({ data: null }) // markStatus done

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    const clears = findCalls('whatsapp_conversations', 'update')
    expect(clears).toHaveLength(1)
    const patch = clears[0][0] as { state: string; context: Record<string, unknown> }
    expect(patch.state).toBe('idle')
    expect(patch.context).toEqual({})
  })

  it('leaves a representation question alone when the sender resolves as single', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({
      data: makeConversation({
        state: 'awaiting_representation',
        context: {
          pending_question: { type: 'representation', inbox_item_id: 'item-0', asked_at: '2026-08-01T09:30:00Z' },
        },
      }),
    })
    enqueue({ data: [{ company_id: 'company-1' }] }) // sole live membership
    enqueue({ data: [] }) // drain: nothing expired
    enqueue({ data: [] }) // drain: nothing parked
    enqueue({ data: null }) // item context load
    enqueue({ data: null }) // item context update
    enqueue({ data: null }) // markStatus done

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    // Not a company question: nothing to clear, no conversation write.
    expect(findCalls('whatsapp_conversations', 'update')).toHaveLength(0)
  })

  it('does nothing when the claim is lost (already processing)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: null }) // claim matched no row

    const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(outcome).toEqual({ kind: 'none' })
    expect(downloadMediaMock).not.toHaveBeenCalled()
    expect(uploadAndExtractMock).not.toHaveBeenCalled()
    expect(sendTextMock).not.toHaveBeenCalled()
  })

  it('rejects disallowed MIME types with M15, skipped, and no download', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow({ media_mime: 'video/mp4', message_type: 'document' }) })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({ data: makeConversation() })
    enqueue({ data: null }) // markStatus skipped

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(downloadMediaMock).not.toHaveBeenCalled()
    expect(uploadAndExtractMock).not.toHaveBeenCalled()
    expect(sendTextMock).toHaveBeenCalledTimes(1)
    expect(sendTextMock.mock.calls[0][1].template).toBe(TEMPLATE.m15Unsupported)
    expect(lastUpdate(findCalls).processing_status).toBe('skipped')
  })

  describe('the type is what the bytes show, not what the phone calls the file', () => {
    const PDF = new TextEncoder().encode('%PDF-1.4 kvitto').buffer as ArrayBuffer
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]).buffer

    /** A document from a sender with one company, as far as its download. */
    function sentDocument(row: Record<string, unknown>, bytes: ArrayBuffer) {
      const mock = createQueuedMockSupabase()
      mock.enqueue({ data: makeRow({ message_type: 'document', ...row }) }) // load row
      mock.enqueue({ data: { id: 'msg-1' } }) // claim
      mock.enqueue({ data: makeLink() }) // load link
      mock.enqueue({ data: makeConversation() }) // load conversation
      mock.enqueue({ data: [{ company_id: 'company-1' }] }) // sole membership
      mock.enqueue({ data: [] }) // drain: nothing expired
      mock.enqueue({ data: [] }) // drain: nothing parked
      downloadMediaMock.mockResolvedValue({ buffer: bytes, mime: 'application/octet-stream', fileSize: bytes.byteLength })
      return { ...mock, run: () => processInboundMessage(mock.supabase as unknown as SupabaseClient, 'msg-1') }
    }

    it.each([
      ['a PDF with no type and no extension', { media_mime: 'application/octet-stream', media_filename: 'Kvitto 7' }, PDF, 'application/pdf'],
      ['a PDF called image/pdf', { media_mime: 'image/pdf', media_filename: 'kvitto.pdf' }, PDF, 'application/pdf'],
      ['a picture called application/pdf', { media_mime: 'application/pdf', media_filename: 'kvitto.pdf' }, PNG, 'image/png'],
      ['a picture with no type and no name', { media_mime: null, media_filename: null }, PNG, 'image/png'],
    ])('files %s as what it is', async (_what, row, bytes, type) => {
      const { run } = sentDocument(row, bytes)

      expect(await run()).toMatchObject({ kind: 'media_processed' })
      expect(uploadAndExtractMock.mock.calls.map(([, , , file]) => file.type)).toEqual([type])
      expect(sendTextMock).not.toHaveBeenCalled()
    })

    it.each([
      ['bytes that are neither a PDF nor a picture', { media_mime: 'application/octet-stream', media_filename: 'backup' }, 1, 'Unsupported media type: application/octet-stream'],
      ['a picture type the chat cannot read, before any download,', { media_mime: 'image/svg+xml', media_filename: 'logo.svg' }, 0, 'Unsupported media type: image/svg+xml'],
    ])('answers %s with M15 and files nothing', async (_what, row, downloads, reason) => {
      const { run, findCalls } = sentDocument(row, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>').buffer as ArrayBuffer)

      await run()

      expect(downloadMediaMock).toHaveBeenCalledTimes(downloads)
      expect(uploadAndExtractMock).not.toHaveBeenCalled()
      expect(sendTextMock.mock.calls.map(([, message]) => message.template)).toEqual([TEMPLATE.m15Unsupported])
      expect(lastUpdate(findCalls)).toMatchObject({ processing_status: 'skipped', error_message: reason })
    })

    it('answers M15, not "try again", when the archive cannot read what the file holds', async () => {
      uploadAndExtractMock.mockRejectedValueOnce(Object.assign(new Error('content'), { code: 'DOC_UPLOAD_INVALID_CONTENT' }))
      const { run, findCalls } = sentDocument({ media_mime: 'application/pdf', media_filename: 'kvitto.pdf' }, new TextEncoder().encode('<html>').buffer as ArrayBuffer)

      await run()

      expect(sendTextMock.mock.calls.map(([, message]) => message.template)).toEqual([TEMPLATE.m15Unsupported])
      expect(lastUpdate(findCalls)).toMatchObject({
        processing_status: 'skipped',
        error_message: 'Unsupported media type: application/pdf, content unreadable',
      })
    })
  })

  it('multi-company sender without pin/default: parks the row and asks the company question', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({ data: makeConversation() })
    enqueue({ data: [{ company_id: 'company-1' }, { company_id: 'company-2' }] })
    enqueue({ data: null }) // markStatus skipped (staged)
    enqueue({ data: null, count: 1 }) // staged count

    const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(outcome).toEqual({ kind: 'media_staged', conversationId: 'conv-1' })
    expect(uploadAndExtractMock).not.toHaveBeenCalled()
    expect(downloadMediaMock).not.toHaveBeenCalled()
    // Parked with the staged marker, not dropped.
    const staged = lastUpdate(findCalls)
    expect(staged.processing_status).toBe('skipped')
    expect(staged.error_message).toBe(STAGED_AWAITING_COMPANY)
    expect(askCompanyQuestionMock).toHaveBeenCalledTimes(1)
    expect(askCompanyQuestionMock.mock.calls[0][1]).toMatchObject({
      to: '46701234567',
      stagedCount: 1,
    })
  })

  it('releases the row for retry when the membership query fails (transient, never parked)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() }) // load row
    enqueue({ data: { id: 'msg-1' } }) // claim
    enqueue({ data: makeLink() }) // load link
    enqueue({ data: makeConversation() }) // load conversation
    enqueue({ error: { message: 'connection reset' } }) // memberships query fails
    enqueue({ data: null }) // release back to received

    const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(outcome).toEqual({ kind: 'none' })
    expect(askCompanyQuestionMock).not.toHaveBeenCalled()
    expect(sendTextMock).not.toHaveBeenCalled()
    expect(downloadMediaMock).not.toHaveBeenCalled()
    expect(uploadAndExtractMock).not.toHaveBeenCalled()
    // The claim was released untouched: the sweep re-runs it within a minute
    // and gives up through the normal MAX_ATTEMPTS -> M18 path.
    const release = lastUpdate(findCalls)
    expect(release.processing_status).toBe('received')
  })

  it('un-parks the staged row when the company question hits a transient options failure', async () => {
    askCompanyQuestionMock.mockResolvedValue('transient_error')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({ data: makeConversation() })
    enqueue({ data: [{ company_id: 'company-1' }, { company_id: 'company-2' }] }) // ask path
    enqueue({ data: null }) // markStatus skipped (staged)
    enqueue({ data: null, count: 1 }) // staged count
    enqueue({ data: null }) // un-park release

    const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(outcome).toEqual({ kind: 'none' })
    const release = lastUpdate(findCalls)
    expect(release.processing_status).toBe('received')
    expect(release.error_message).toBeNull()
  })

  it('uses a live conversation pin over everything and stamps via=pin', async () => {
    const pinExpiry = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink({ default_company_id: 'company-7' }) })
    enqueue({
      data: makeConversation({ company_id: 'company-9', context: { pin_expires_at: pinExpiry } }),
    })
    enqueue({ data: { company_id: 'company-9' } }) // pin membership check
    enqueue({ data: null }) // sliding pin refresh (context update)
    enqueue({ data: null }) // item context load
    enqueue({ data: null }) // item context update
    enqueue({ data: null }) // markStatus done

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(uploadAndExtractMock).toHaveBeenCalledWith(
      supabase,
      'user-1',
      'company-9',
      expect.anything(),
      'whatsapp',
      undefined,
      undefined,
      expect.anything(),
    )
    // Sliding TTL: the pin refresh pushed pin_expires_at forward.
    const conversationUpdates = findCalls('whatsapp_conversations', 'update')
    const refresh = conversationUpdates.find((args) => {
      const patch = args[0] as { context?: { pin_expires_at?: string } }
      return patch.context?.pin_expires_at != null
    })
    expect(refresh).toBeTruthy()
    const refreshed = (refresh![0] as { context: { pin_expires_at: string } }).context
      .pin_expires_at
    expect(new Date(refreshed).getTime()).toBeGreaterThan(new Date(pinExpiry).getTime())
    // Item records that a pin resolved the company.
    const itemUpdate = findCalls('invoice_inbox_items', 'update')[0][0] as {
      channel_context: Record<string, unknown>
    }
    expect(itemUpdate.channel_context.company_selected_via).toBe('pin')
  })

  it('an EXPIRED pin no longer resolves: multi-company sender is asked again', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({
      data: makeConversation({
        company_id: 'company-9',
        context: { pin_expires_at: new Date(Date.now() - 1000).toISOString() },
      }),
    })
    enqueue({ data: [{ company_id: 'company-1' }, { company_id: 'company-2' }] })
    enqueue({ data: null }) // markStatus skipped
    enqueue({ data: null, count: 1 }) // staged count

    const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(outcome.kind).toBe('media_staged')
    expect(uploadAndExtractMock).not.toHaveBeenCalled()
    expect(askCompanyQuestionMock).toHaveBeenCalledTimes(1)
  })

  it('uses the default company when set and still a member', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink({ default_company_id: 'company-7' }) })
    enqueue({ data: makeConversation() })
    enqueue({ data: { company_id: 'company-7' } }) // membership check for default
    enqueue({ data: null }) // item context load
    enqueue({ data: null }) // item context update
    enqueue({ data: null }) // markStatus done

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(uploadAndExtractMock).toHaveBeenCalledWith(
      supabase,
      'user-1',
      'company-7',
      expect.anything(),
      'whatsapp',
      undefined,
      undefined,
      expect.anything(),
    )
  })

  it('rate limit: drops with M17 once, records RateLimitedDropped, never a retryable status', async () => {
    rateLimitMock.mockResolvedValue({ ok: false, scope: 'minute', retryAfterSec: 60 })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({ data: makeConversation() })
    enqueue({ data: [{ company_id: 'company-1' }] })
    enqueue({ data: [] }) // drain: nothing expired
    enqueue({ data: [] }) // drain: nothing parked behind an old company question
    enqueue({ data: null }) // M17 notice check: none sent yet
    enqueue({ data: null }) // markStatus skipped

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(appendHistoryMock).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'RateLimitedDropped', companyId: 'company-1' }),
    )
    expect(sendTextMock).toHaveBeenCalledTimes(1)
    expect(sendTextMock.mock.calls[0][1].template).toBe(TEMPLATE.m17RateLimited)
    expect(downloadMediaMock).not.toHaveBeenCalled()
    expect(uploadAndExtractMock).not.toHaveBeenCalled()
    expect(lastUpdate(findCalls).processing_status).toBe('skipped')
  })

  it('rate limit: stays silent when an M17 already went out inside the window', async () => {
    rateLimitMock.mockResolvedValue({ ok: false, scope: 'minute', retryAfterSec: 60 })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({ data: makeConversation() })
    enqueue({ data: [{ company_id: 'company-1' }] })
    enqueue({ data: [] }) // drain: nothing expired
    enqueue({ data: [] }) // drain: nothing parked behind an old company question
    enqueue({ data: { id: 'earlier-m17' } }) // notice already sent
    enqueue({ data: null }) // markStatus skipped

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(sendTextMock).not.toHaveBeenCalled()
  })

  describe('a file the company already had', () => {
    function enqueueUpToUpload(enqueue: (r: { data?: unknown }) => void) {
      enqueue({ data: makeRow() })
      enqueue({ data: { id: 'msg-1' } })
      enqueue({ data: makeLink() })
      enqueue({ data: makeConversation() })
      enqueue({ data: [{ company_id: 'company-1' }] })
      enqueue({ data: [] }) // drain: nothing expired
      enqueue({ data: [] }) // drain: nothing parked behind an old company question
      enqueue({ data: null }) // no inbox item for this message yet
    }

    it('joins the earlier copy through the funnel and answers once with when it came in and where it is', async () => {
      uploadAndExtractMock.mockResolvedValueOnce({
        document_id: 'doc-earlier',
        inbox_item_id: 'item-earlier',
        duplicate: true,
        skip_reason: 'duplicate_content',
        duplicate_of: { received_at: '2026-11-30T23:30:00Z', state: 'booked' },
      } as never)
      vi.mocked(uploadAnswerPlace).mockResolvedValueOnce({ kind: 'voucher', voucher: 'A201', href: '/bookkeeping/je-1' })
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueueUpToUpload(enqueue)

      const outcome = await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

      expect(outcome).toEqual({ kind: 'media_processed', conversationId: 'conv-1' })
      // The funnel decides, as for every door: its repeat event is the one Gjort reads.
      expect(uploadAndExtractMock).toHaveBeenCalledTimes(1)
      expect(uploadAnswerPlace).toHaveBeenCalledWith(supabase, 'company-1', expect.objectContaining({ inbox_item_id: 'item-earlier', duplicate: true }))
      expect(sendTextMock).toHaveBeenCalledTimes(1)
      const reply = sendTextMock.mock.calls[0][1]
      expect(reply.template).toBe(TEMPLATE.m4Duplicate)
      // The date is the Stockholm day it came in (23:30 UTC on the 30th is the 1st).
      expect(reply.body).toBe('Den finns redan: den kom in 1 dec. 2026 och är bokförd på A201.')
      // Nothing new waits: the earlier item is not touched and no burst ack counts it.
      expect(findCalls('invoice_inbox_items', 'update')).toEqual([])
      expect(lastUpdate(findCalls)).toMatchObject({ processing_status: 'skipped', error_message: 'Duplicate document (sha256)', inbox_item_id: null })
    })

    it('names the places the rest of the chat names (Inkorg, Arkiv), and no date when the earlier copy was a verifikat file', async () => {
      expect(botCopy('sv').m4Duplicate({ date: '3 nov. 2026', place: { kind: 'document', voucher: null, href: null } })).toBe(
        'Den finns redan: den kom in 3 nov. 2026 och ligger i Arkiv.',
      )
      expect(botCopy('en').m4Duplicate({ date: null, place: { kind: 'document', voucher: null, href: null } })).toBe('Already here, and it is in Arkiv.')
      expect(botCopy('sv').m4Duplicate({ date: null, place: { kind: 'inbox', voucher: null, href: null } })).toBe('Den finns redan och ligger i Inkorgen.')

      // Filed onto the verifikat that already holds it: booked at birth, this message's item, the same answer.
      uploadAndExtractMock.mockResolvedValueOnce({
        document_id: 'doc-on-entry',
        inbox_item_id: 'item-new',
        already_on_verifikat: true,
      } as never)
      vi.mocked(uploadAnswerPlace).mockResolvedValueOnce({ kind: 'voucher', voucher: 'A158', href: '/bookkeeping/je-158' })
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueueUpToUpload(enqueue)

      await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

      expect(sendTextMock.mock.calls[0][1].body).toBe('Den finns redan och är bokförd på A158.')
      expect(lastUpdate(findCalls).processing_status).toBe('skipped')
    })
  })

  it('a new file while awaiting_resend supersedes the old item and closes the question', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({
      data: makeConversation({
        state: 'awaiting_resend',
        context: {
          pending_question: {
            type: 'resend',
            inbox_item_id: 'item-old',
            asked_at: '2026-08-01T09:30:00Z',
          },
          recent_questions: [
            {
              type: 'resend',
              inbox_item_id: 'item-old',
              asked_at: '2026-08-01T09:30:00Z',
              status: 'open',
            },
          ],
        },
      }),
    })
    enqueue({ data: [{ company_id: 'company-1' }] })
    enqueue({ data: [] }) // drain: nothing expired
    enqueue({ data: [] }) // drain: nothing parked behind an old company question
    enqueue({ data: null }) // new item context load
    enqueue({ data: null }) // new item context update
    enqueue({
      data: {
        channel_context: {
          channel: 'whatsapp',
          quality: { resend_requested_at: '2026-08-01T09:30:00Z' },
          pending_question: { type: 'resend', asked_at: '2026-08-01T09:30:00Z', status: 'open' },
        },
      },
    }) // old item context load
    enqueue({ data: null }) // old item context update
    enqueue({ data: null }) // conversation -> idle
    enqueue({ data: { company_id: 'company-1', correlation_id: null } }) // history item lookup
    enqueue({ data: null }) // markStatus done

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    const itemUpdates = findCalls('invoice_inbox_items', 'update')
    const oldItemPatch = itemUpdates[1][0] as { channel_context: Record<string, unknown> }
    expect(oldItemPatch.channel_context.quality).toMatchObject({
      resent: true,
      superseded: true,
    })
    expect(
      (oldItemPatch.channel_context.pending_question as { status: string }).status,
    ).toBe('answered')

    const conversationUpdates = findCalls('whatsapp_conversations', 'update')
    const idleUpdate = conversationUpdates.find(
      (args) => (args[0] as { state?: string }).state === 'idle',
    )
    expect(idleUpdate).toBeTruthy()
  })

  it('wraps failures: error status + error_message + a single M18', async () => {
    downloadMediaMock.mockRejectedValue(new GraphApiError('Media download failed (500)', 500))
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({ data: makeConversation() })
    enqueue({ data: [{ company_id: 'company-1' }] })
    enqueue({ data: [] }) // drain: nothing expired
    enqueue({ data: [] }) // drain: nothing parked behind an old company question
    enqueue({ data: null }) // no inbox item yet
    enqueue({ data: null }) // markStatus error
    enqueue({ data: null }) // no M18 sent yet

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    const finalUpdate = lastUpdate(findCalls)
    expect(finalUpdate.processing_status).toBe('error')
    expect(String(finalUpdate.error_message)).toContain('download failed')
    expect(sendTextMock).toHaveBeenCalledTimes(1)
    expect(sendTextMock.mock.calls[0][1].template).toBe(TEMPLATE.m18Error)
  })

  it('still sends M18 on a re-claim when the first attempt died before the catch', async () => {
    // Gating M18 on `attempt <= 1` made it unreachable for exactly the crash
    // the sweep exists for: the dead first attempt already burned its
    // attempt, so the sender heard nothing about that receipt at all.
    downloadMediaMock.mockRejectedValue(new GraphApiError('still failing'))
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow({ attempts: 1 }) })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({ data: makeConversation() })
    enqueue({ data: [{ company_id: 'company-1' }] })
    enqueue({ data: [] }) // drain: nothing expired
    enqueue({ data: [] }) // drain: nothing parked behind an old company question
    enqueue({ data: null }) // no inbox item yet
    enqueue({ data: null }) // markStatus error
    enqueue({ data: null }) // no M18 sent for this message yet

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(lastUpdate(findCalls).processing_status).toBe('error')
    expect(sendTextMock).toHaveBeenCalledTimes(1)
    expect(sendTextMock.mock.calls[0][1].template).toBe(TEMPLATE.m18Error)
  })

  it('never repeats M18 when one already went out for the same message', async () => {
    downloadMediaMock.mockRejectedValue(new GraphApiError('still failing'))
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow({ attempts: 2 }) })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({ data: makeConversation() })
    enqueue({ data: [{ company_id: 'company-1' }] })
    enqueue({ data: [] }) // drain: nothing expired
    enqueue({ data: [] }) // drain: nothing parked behind an old company question
    enqueue({ data: null }) // no inbox item yet
    enqueue({ data: null }) // markStatus error
    enqueue({ data: { id: 'out-1' } }) // an M18 for this correlation exists

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(lastUpdate(findCalls).processing_status).toBe('error')
    expect(sendTextMock).not.toHaveBeenCalled()
  })

  it('adopts an item a concurrent worker already created instead of ingesting twice', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink() })
    enqueue({ data: makeConversation() })
    enqueue({ data: [{ company_id: 'company-1' }] })
    enqueue({ data: [] }) // drain: nothing expired
    enqueue({ data: [] }) // drain: nothing parked behind an old company question
    enqueue({ data: { id: 'item-winner' } }) // the winner's item
    enqueue({ data: null }) // markStatus done

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(downloadMediaMock).not.toHaveBeenCalled()
    expect(uploadAndExtractMock).not.toHaveBeenCalled()
    const finalUpdate = lastUpdate(findCalls)
    expect(finalUpdate.processing_status).toBe('done')
    expect(finalUpdate.inbox_item_id).toBe('item-winner')
  })
})

describe('processInboundMessage: linked-sender silences become replies (#1552)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sendTextMock.mockResolvedValue({ ok: true, wamid: 'wamid.OUT', errorDetail: null, failure: null })
  })

  it('missing media reference: marks error AND owns the failure with M18 via the link', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow({ media_id: null }) }) // load row
    enqueue({ data: { id: 'msg-1' } }) // claim
    enqueue({ data: makeLink() }) // load link for the reply address
    enqueue({ data: null }) // markStatus error
    enqueue({ data: null }) // errorNoticeAlreadySent: none

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(lastUpdate(findCalls).processing_status).toBe('error')
    expect(sendTextMock).toHaveBeenCalledTimes(1)
    const args = sendTextMock.mock.calls[0][1]
    expect(args.template).toBe(TEMPLATE.m18Error)
    expect(args.to).toBe('46701234567')
  })

  it('link revoked before processing: marks skipped AND replies with the M1 unlinked copy', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() }) // load row
    enqueue({ data: { id: 'msg-1' } }) // claim
    enqueue({ data: makeLink({ revoked_at: '2026-08-01T09:30:00Z' }) }) // revoked link
    enqueue({ data: null }) // markStatus skipped
    enqueue({ data: [] }) // greeting throttle window: clear

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(lastUpdate(findCalls).processing_status).toBe('skipped')
    expect(sendTextMock).toHaveBeenCalledTimes(1)
    const args = sendTextMock.mock.calls[0][1]
    expect(args.template).toBe(TEMPLATE.m1Unlinked)
    expect(args.to).toBe('46701234567')
  })

  it('link revoked before processing: stays quiet when the M1 throttle is exhausted', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: makeLink({ revoked_at: '2026-08-01T09:30:00Z' }) })
    enqueue({ data: null }) // markStatus skipped
    enqueue({ data: [{ created_at: new Date().toISOString() }] }) // greeted within the hour

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(lastUpdate(findCalls).processing_status).toBe('skipped')
    expect(sendTextMock).not.toHaveBeenCalled()
  })
})

describe('processInboundMessage: an album WhatsApp delivered without its photos', () => {
  function albumRow(overrides: Record<string, unknown> = {}) {
    return makeRow({
      message_type: 'album',
      body_text: null,
      media_id: null,
      media_mime: null,
      raw_payload: { from: '46701234567', type: 'unsupported', unsupported: { type: 'album' } },
      ...overrides,
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    sendTextMock.mockResolvedValue({ ok: true, wamid: 'wamid.OUT', errorDetail: null, failure: null })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('tells the sender once when no photo followed the album, and finishes the row', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: albumRow() }) // load row
    enqueue({ data: { id: 'msg-1' } }) // claim
    enqueue({ data: null }) // no photo or file from this sender around the album
    enqueue({ data: makeLink() }) // load link
    enqueue({ data: null }) // no album notice sent for this message yet
    enqueue({ data: null }) // terminal status

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(sendTextMock).toHaveBeenCalledTimes(1)
    const args = sendTextMock.mock.calls[0][1]
    expect(args.template).toBe(TEMPLATE.m34AlbumMissing)
    expect(args.to).toBe('46701234567')
    expect(args.correlationId).toBe('corr-1')
    expect(lastUpdate(findCalls).processing_status).toBe('done')
    // Never a download or an Underlag item: there is no file to fetch.
    expect(downloadMediaMock).not.toHaveBeenCalled()
    expect(uploadAndExtractMock).not.toHaveBeenCalled()
    // The photos it looks for are this sender's own files.
    const typeFilter = findCalls('whatsapp_messages', 'in').find((a) => a[0] === 'message_type')
    expect(typeFilter?.[1]).toEqual(['image', 'document'])
  })

  it('stays silent when the album\'s photos arrived as messages of their own', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: albumRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: { id: 'msg-2' } }) // a photo from the same sender

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(sendTextMock).not.toHaveBeenCalled()
    const terminal = lastUpdate(findCalls)
    expect(terminal.processing_status).toBe('skipped')
    expect(String(terminal.error_message)).toMatch(/^Album/)
  })

  it('waits for photos still on their way before it says anything', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    vi.setSystemTime(new Date('2026-08-01T10:00:02Z'))
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: albumRow({ created_at: '2026-08-01T10:00:00Z' }) })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: null }) // nothing yet, two seconds after the album
    enqueue({ data: { id: 'msg-2' } }) // the photos came during the wait

    const run = processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')
    await vi.advanceTimersByTimeAsync(60_000)
    await run

    expect(sendTextMock).not.toHaveBeenCalled()
    expect(lastUpdate(findCalls).processing_status).toBe('skipped')
  })

  it('says nothing to a number that was unlinked before the check', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: albumRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: null })
    enqueue({ data: makeLink({ revoked_at: '2026-08-01T10:00:01Z' }) })

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(sendTextMock).not.toHaveBeenCalled()
    expect(lastUpdate(findCalls).processing_status).toBe('skipped')
  })

  it('leaves the row for the sweep when the phone link cannot be read', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: albumRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: null })
    enqueue({ error: { message: 'connection reset' } }) // link read fails

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(sendTextMock).not.toHaveBeenCalled()
    // Only the claim wrote: the row stays 'processing' and the sweep retries it.
    expect(lastUpdate(findCalls).processing_status).toBe('processing')
  })

  it('finishes a re-claimed row without a second notice when the first one went out', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: albumRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: null })
    enqueue({ data: makeLink() })
    enqueue({ data: { id: 'out-1' } }) // M34 already accepted for this message

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(sendTextMock).not.toHaveBeenCalled()
    expect(lastUpdate(findCalls).processing_status).toBe('done')
    const templateFilter = findCalls('whatsapp_messages', 'eq').find((a) => a[0] === 'raw_payload->>template')
    expect(templateFilter?.[1]).toBe(TEMPLATE.m34AlbumMissing)
  })

  it('leaves the row for the sweep when Meta refuses the notice', async () => {
    sendTextMock.mockResolvedValue({
      ok: false,
      wamid: null,
      errorDetail: 'Send failed (HTTP 503): ',
      failure: 'http_rejected',
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: albumRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: null })
    enqueue({ data: makeLink() })
    enqueue({ data: null })

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(sendTextMock).toHaveBeenCalledTimes(1)
    expect(lastUpdate(findCalls).processing_status).toBe('processing')
  })

  it('finishes the row after a transport error, since Meta may have delivered it', async () => {
    sendTextMock.mockResolvedValue({
      ok: false,
      wamid: null,
      errorDetail: 'Send errored: timeout',
      failure: 'transport_error',
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: albumRow() })
    enqueue({ data: { id: 'msg-1' } })
    enqueue({ data: null })
    enqueue({ data: makeLink() })
    enqueue({ data: null })

    await processInboundMessage(supabase as unknown as SupabaseClient, 'msg-1')

    expect(sendTextMock).toHaveBeenCalledTimes(1)
    expect(lastUpdate(findCalls).processing_status).toBe('done')
  })
})

describe('processInboundMessage: the database does not answer', () => {
  const failed = { error: { message: 'canceling statement due to statement timeout' } }

  beforeEach(() => {
    vi.clearAllMocks()
    sendTextMock.mockResolvedValue({ ok: true, wamid: 'wamid.OUT', errorDetail: null, failure: null })
    rateLimitMock.mockResolvedValue({ ok: true })
    downloadMediaMock.mockResolvedValue({ buffer: new Uint8Array([1, 2, 3, 4]).buffer, mime: 'image/jpeg', fileSize: 4 })
    uploadAndExtractMock.mockResolvedValue({ document_id: 'doc-1', inbox_item_id: 'item-1', status: 'received' } as never)
  })

  /** Runs the row after the claim, with these answers to the reads that follow. */
  async function run(answers: { data?: unknown; error?: unknown }[], row: Record<string, unknown> = {}) {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: makeRow(row) })
    mock.enqueue({ data: { id: 'msg-1' } }) // claim
    mock.enqueueMany(answers)
    const outcome = await processInboundMessage(mock.supabase as unknown as SupabaseClient, 'msg-1')
    return { ...mock, outcome }
  }

  it.each([
    ['the phone link', {}, [failed]],
    ['the phone link of a row without its file', { media_id: null }, [failed]],
    ['the conversation', {}, [{ data: makeLink() }, failed]],
    ['the membership in the default company', {}, [{ data: makeLink({ default_company_id: 'company-1' }) }, { data: makeConversation() }, failed]],
    [
      'whether the receipt is already filed',
      {},
      [{ data: makeLink() }, { data: makeConversation() }, { data: [{ company_id: 'company-1' }] }, { data: [] }, { data: [] }, failed],
    ],
    ['its missing conversation', { conversation_id: null }, [{ data: makeLink() }, failed]],
    ['a conversation that could not be created', { conversation_id: null }, [{ data: makeLink() }, { data: null }, failed]],
  ])('hands the receipt back to the sweep, and says nothing, over %s', async (_what, row, answers) => {
    const { outcome, findCalls } = await run(answers, row)

    expect(outcome).toEqual({ kind: 'none' })
    expect(lastUpdate(findCalls)).toEqual({ processing_status: 'received' })
    expect(uploadAndExtractMock).not.toHaveBeenCalled()
    expect(sendTextMock).not.toHaveBeenCalled()
  })

  it('ties a receipt the webhook kept without a conversation to the sender\'s, where the ack and a company choice find it', async () => {
    const { outcome, findCalls } = await run(
      [
        { data: makeLink() },
        { data: null }, // no conversation yet
        { error: { code: '23505', message: 'duplicate key value violates unique constraint' } }, // another message created it first
        { data: makeConversation() },
        { data: null }, // the row's conversation
        { data: [{ company_id: 'company-1' }] },
      ],
      { conversation_id: null },
    )

    expect(findCalls('whatsapp_messages', 'update').map((args) => args[0])).toContainEqual({ conversation_id: 'conv-1' })
    expect(outcome).toEqual({ kind: 'media_processed', conversationId: 'conv-1' })
    expect(lastUpdate(findCalls)).toMatchObject({ processing_status: 'done', inbox_item_id: 'item-1' })
  })

  it('keeps a filed receipt filed when the note on its item cannot be saved', async () => {
    const { outcome, findCalls } = await run([
      { data: makeLink() },
      { data: makeConversation() },
      { data: [{ company_id: 'company-1' }] },
      { data: [] }, // drain: nothing expired
      { data: [] }, // drain: nothing parked
      { data: null }, // not filed before
      failed, // the item's channel_context
    ])

    expect(outcome).toEqual({ kind: 'media_processed', conversationId: 'conv-1' })
    expect(lastUpdate(findCalls)).toMatchObject({ processing_status: 'done', inbox_item_id: 'item-1' })
    // What is noted on the item was not read, so it is not replaced.
    expect(findCalls('invoice_inbox_items', 'update')).toEqual([])
  })
})
