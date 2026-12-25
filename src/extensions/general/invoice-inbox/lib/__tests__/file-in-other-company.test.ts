/**
 * A mailbox document that belongs to another of the owner's companies is
 * filed in that company's Inkorg, through the same door, and taken out of
 * this one, restorably (file-in-other-company.ts). Nothing moves when the
 * decision says it stays, when the sorter is off, or when filing fails.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/operations/inbox-whose', () => ({ whoseMailboxDocument: vi.fn() }))
vi.mock('@/lib/env/inflow-sorter-switch', () => ({ isInflowSorterEnabled: vi.fn(() => true) }))
vi.mock('@/lib/core/documents/storage-key', () => ({ downloadDocumentObject: vi.fn() }))
vi.mock('@/lib/documents/inbox-item-actions', () => ({ deleteInboxItem: vi.fn() }))
vi.mock('@/lib/bookkeeping/actor-context-node', () => ({
  runWithActor: vi.fn((_actor: unknown, fn: () => Promise<unknown>) => fn()),
}))

import { whoseMailboxDocument } from '@/lib/operations/inbox-whose'
import { isInflowSorterEnabled } from '@/lib/env/inflow-sorter-switch'
import { downloadDocumentObject } from '@/lib/core/documents/storage-key'
import { deleteInboxItem } from '@/lib/documents/inbox-item-actions'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { fileInOtherCompany, INBOX_OTHER_COMPANY_ACTOR_LABEL } from '../file-in-other-company'

const RECEIVING = 'c0000000-0000-4000-8000-000000000001'
const OTHER = 'c0000000-0000-4000-8000-000000000002'
const ITEM = '10000000-0000-4000-8000-000000000001'
const OWNER = '60000000-0000-4000-8000-000000000001'

const ROW = {
  id: ITEM,
  user_id: OWNER,
  document_id: 'doc-1',
  channel_context: { intake_source: 'mailbox', mail_mailbox: 'agaren@gmail.com' },
  kind_hint: null,
  email_from: 'faktura@leverantor.example',
  email_subject: 'Faktura 1001',
  email_received_at: '2026-12-20T09:00:00Z',
  email_body_text: 'Se bifogad faktura.',
  resend_email_id: 'mailbox:abc123',
  resend_attachment_id: 'part-1',
  raw_email_payload: { filename: 'faktura-1001.pdf', messageId: '<m1@leverantor.example>' },
}

function setup() {
  const mock = createTableMockSupabase()
  mock.setTable('invoice_inbox_items', { data: ROW })
  mock.setTable('document_attachments', { data: { storage_path: `${RECEIVING}/doc-1.pdf`, file_name: 'faktura-1001.pdf', mime_type: 'application/pdf' } })
  return mock.supabase as unknown as SupabaseClient
}

const log = { warn: vi.fn(), info: vi.fn() }
const fileInto = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(isInflowSorterEnabled).mockReturnValue(true)
  vi.mocked(whoseMailboxDocument).mockResolvedValue({ companyId: OTHER, ownerUserId: OWNER, basis: 'number', reason: null })
  vi.mocked(downloadDocumentObject).mockResolvedValue({ blob: new Blob(['%PDF-1.7']), error: null } as never)
  vi.mocked(deleteInboxItem).mockResolvedValue({ ok: true, data: { id: ITEM, deleted: true } })
  fileInto.mockResolvedValue({ inbox_item_id: 'new-item' })
})

describe('fileInOtherCompany', () => {
  it('files the document in the other company as the mailbox door, then takes it out here, restorably', async () => {
    expect(await fileInOtherCompany(setup(), RECEIVING, ITEM, fileInto, log)).toBe(OTHER)

    expect(fileInto).toHaveBeenCalledWith({
      companyId: OTHER,
      userId: OWNER,
      file: { name: 'faktura-1001.pdf', buffer: expect.any(ArrayBuffer), type: 'application/pdf' },
      emailMeta: {
        from: 'faktura@leverantor.example',
        subject: 'Faktura 1001',
        receivedAt: '2026-12-20T09:00:00Z',
        messageId: '<m1@leverantor.example>',
        bodyText: 'Se bifogad faktura.',
        resendEmailId: 'mailbox:abc123',
        resendAttachmentId: 'part-1',
        kindHint: null,
      },
      // The new item names where it came from, so it is never moved on again.
      channelContext: { intake_source: 'mailbox', mail_mailbox: 'agaren@gmail.com', filed_from_company_id: RECEIVING },
    })
    expect(runWithActor).toHaveBeenCalledWith({ type: 'system', label: INBOX_OTHER_COMPANY_ACTOR_LABEL }, expect.any(Function))
    expect(deleteInboxItem).toHaveBeenCalledWith(expect.objectContaining({ companyId: RECEIVING, userId: OWNER }), ITEM, {
      because: { id: 'filed_in_other_company', result: 'pass', detail: OTHER },
    })
    // Filed there before it leaves here: a failed filing never loses it.
    expect(fileInto.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deleteInboxItem).mock.invocationCallOrder[0])
  })

  it('leaves it here when the decision says it stays', async () => {
    vi.mocked(whoseMailboxDocument).mockResolvedValueOnce(null)
    expect(await fileInOtherCompany(setup(), RECEIVING, ITEM, fileInto, log)).toBeNull()
    expect(fileInto).not.toHaveBeenCalled()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('does nothing for a company the sorter is off for', async () => {
    vi.mocked(isInflowSorterEnabled).mockReturnValueOnce(false)
    expect(await fileInOtherCompany(setup(), RECEIVING, ITEM, fileInto, log)).toBeNull()
    expect(whoseMailboxDocument).not.toHaveBeenCalled()
  })

  it('keeps it here when the file cannot be read or filing there fails', async () => {
    vi.mocked(downloadDocumentObject).mockResolvedValueOnce({ blob: null, error: { message: 'gone' } } as never)
    expect(await fileInOtherCompany(setup(), RECEIVING, ITEM, fileInto, log)).toBeNull()
    fileInto.mockRejectedValueOnce(new Error('storage away'))
    expect(await fileInOtherCompany(setup(), RECEIVING, ITEM, fileInto, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('answers that it stays here when a person placed it meanwhile and the take-out is refused', async () => {
    vi.mocked(deleteInboxItem).mockResolvedValueOnce({ ok: false, code: 'INBOX_ITEM_NOT_FOUND' })
    expect(await fileInOtherCompany(setup(), RECEIVING, ITEM, fileInto, log)).toBeNull()
    expect(log.warn).toHaveBeenCalledWith('other company: filed there, left here', expect.objectContaining({ code: 'INBOX_ITEM_NOT_FOUND' }))
  })
})
