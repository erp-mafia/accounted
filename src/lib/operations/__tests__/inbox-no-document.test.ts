/**
 * A mail the connected mailbox filed that reads as no business document
 * leaves the Inkorg as it is read (lib/operations/inbox-no-document.ts): only
 * from the mailbox door, only while it waits, never a kind a person set, and
 * through the Inkorg's own removal, done as the system, saying why.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/documents/inbox-item-actions', () => ({ deleteInboxItem: vi.fn() }))
vi.mock('@/lib/documents/document-actions', () => ({ removeDocument: vi.fn() }))
vi.mock('@/lib/bookkeeping/actor-context-node', () => ({
  runWithActor: vi.fn((_actor: unknown, fn: () => Promise<unknown>) => fn()),
}))

import { deleteInboxItem } from '@/lib/documents/inbox-item-actions'
import { removeDocument } from '@/lib/documents/document-actions'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { INBOX_COPY_ACTOR_LABEL } from '../inbox-copy'
import { takeOutNoDocument } from '../inbox-no-document'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const ITEM = '10000000-0000-4000-8000-000000000001'
const USER = '60000000-0000-4000-8000-000000000001'

type Row = Record<string, unknown>

/** An invented ticket mail from a colleague, filed by the connected mailbox and read as other with no seller. */
function row(overrides: Row = {}, reading: Row = {}): Row {
  return {
    id: ITEM,
    user_id: USER,
    status: 'received',
    source: 'mail_hunt',
    channel_context: { intake_source: 'mailbox', mail_mailbox: 'anna@example.se' },
    kind_hint: null,
    extracted_data: { documentKind: 'other', supplier: { name: null }, totals: { total: 2388 }, ...reading },
    email_body_text: 'Kan du kika på kreditfakturan till kunden? /Anna',
    routed_to_arkiv_at: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    document_hold: null,
    ...overrides,
  }
}

function supabaseWith(item: Row | null, error: { message: string } | null = null, fileName = 'faktura.pdf') {
  const mock = createTableMockSupabase()
  mock.setTable('invoice_inbox_items', { data: item, error })
  mock.setTable('document_attachments', { data: { file_name: fileName }, error: null })
  mock.setTable('document_classifications', { data: [], error: null })
  return { supabase: mock.supabase as unknown as SupabaseClient, mock }
}

/** The mail's own text: its body rendering, filed with no attachment id. */
const MAIL_TEXT = { document_id: 'doc-1', resend_attachment_id: null }

const log = { warn: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(deleteInboxItem).mockResolvedValue({ ok: true, data: { id: ITEM, deleted: true } })
  vi.mocked(removeDocument).mockResolvedValue({ ok: true, data: { id: 'doc-1', file_name: 'mail-x.pdf', deleted: true } })
})

describe('takeOutNoDocument', () => {
  it("deletes the mail's own text outright when it reads as no business document, as the system", async () => {
    const { supabase } = supabaseWith(row(MAIL_TEXT), null, 'mail-IMPORTANT_TICKET.pdf')
    expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(true)
    expect(removeDocument).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY, userId: USER }), 'doc-1')
    expect(runWithActor).toHaveBeenCalledWith({ type: 'system', label: INBOX_COPY_ACTOR_LABEL }, expect.any(Function))
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it("deletes it also where Arkiv's routing has moved it to Dokument", async () => {
    const { supabase } = supabaseWith(row({ ...MAIL_TEXT, routed_to_arkiv_at: '2026-12-22T10:00:00.000Z' }), null, 'mail-Re_crm.pdf')
    expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(true)
    expect(removeDocument).toHaveBeenCalled()
  })

  it('never deletes one a person has given a type in Dokument, nor one where that could not be read', async () => {
    const filed = row({ ...MAIL_TEXT, routed_to_arkiv_at: '2026-12-22T10:00:00.000Z' })
    const typed = supabaseWith(filed, null, 'mail-Avtal.pdf')
    typed.mock.setTable('document_classifications', { data: [{ id: 'cl-1' }], error: null })
    expect(await takeOutNoDocument(typed.supabase, COMPANY, ITEM, log)).toBe(false)
    const asked = typed.mock.findCalls('document_classifications', 'eq')
    expect(asked).toEqual(expect.arrayContaining([['document_id', 'doc-1'], ['company_id', COMPANY], ['decided_by', 'human']]))

    const unread = supabaseWith(filed, null, 'mail-Avtal.pdf')
    unread.mock.setTable('document_classifications', { data: null, error: { message: 'boom' } })
    expect(await takeOutNoDocument(unread.supabase, COMPANY, ITEM, log)).toBe(false)
    expect(removeDocument).not.toHaveBeenCalled()
  })

  it('takes a file attached to the mail out the restorable way, and only while it waits', async () => {
    const attached = { document_id: 'doc-2', resend_attachment_id: 'part-1' }
    const { supabase } = supabaseWith(row(attached), null, 'avtal.pdf')
    expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(true)
    expect(deleteInboxItem).toHaveBeenCalled()
    expect(removeDocument).not.toHaveBeenCalled()
    vi.clearAllMocks()
    const routed = supabaseWith(row({ ...attached, routed_to_arkiv_at: '2026-12-22T10:00:00.000Z' }), null, 'avtal.pdf')
    expect(await takeOutNoDocument(routed.supabase, COMPANY, ITEM, log)).toBe(false)
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('keeps a fetched invoice filed with no attachment id: it is no mail text', async () => {
    const { supabase } = supabaseWith(row(MAIL_TEXT), null, 'Invoice-1234.pdf')
    await takeOutNoDocument(supabase, COMPANY, ITEM, log)
    expect(removeDocument).not.toHaveBeenCalled()
  })

  it('keeps the mail text and says why when the deletion is refused', async () => {
    vi.mocked(removeDocument).mockResolvedValue({ ok: false, code: 'DOC_DELETE_LINKED' } as never)
    const { supabase } = supabaseWith(row(MAIL_TEXT), null, 'mail-x.pdf')
    expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(false)
    expect(log.warn).toHaveBeenCalledWith('mail text with no document not deleted', { inboxItemId: ITEM, code: 'DOC_DELETE_LINKED' })
  })

  it('takes a mailbox mail that reads as no business document out, as the system, saying why', async () => {
    const { supabase, mock } = supabaseWith(row())
    expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(true)
    expect(runWithActor).toHaveBeenCalledWith({ type: 'system', label: INBOX_COPY_ACTOR_LABEL }, expect.any(Function))
    expect(deleteInboxItem).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY, userId: USER }), ITEM, {
      because: { id: 'not_a_document', result: 'pass', detail: null },
    })
    expect(mock.findCalls('invoice_inbox_items', 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('leaves what a person uploaded or forwarded to the inbox address: they meant it', async () => {
    for (const door of [
      { source: 'upload', channel_context: { intake_source: 'upload' } },
      { source: 'email', channel_context: { intake_source: 'intake_email' } },
    ]) {
      const { supabase } = supabaseWith(row(door))
      expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(false)
    }
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it("leaves a document that names its seller, a receipt, and the company's own sale", async () => {
    for (const reading of [{ supplier: { name: 'Exempel Hyr AB' } }, { documentKind: 'receipt' }, { sellerIsOwnCompany: true }]) {
      const { supabase } = supabaseWith(row({}, reading))
      expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(false)
    }
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('leaves a mail that only links to its receipt: the document is behind the link', async () => {
    const { supabase } = supabaseWith(row({ email_body_text: 'https://invoice.stripe.com/i/acct_1/live_abc?s=ap' }))
    expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(false)
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('leaves a kind a person set, and an item booked, matched, in Arkiv or not read', async () => {
    for (const taken of [
      { kind_hint: 'receipt' },
      { created_journal_entry_id: 'je-1' },
      { matched_transaction_id: 'tx-1' },
      { routed_to_arkiv_at: '2026-12-22T10:00:00.000Z' },
      { extracted_data: null },
    ]) {
      const { supabase } = supabaseWith(row(taken))
      expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(false)
    }
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('keeps the item and says why when the removal is refused or the read fails', async () => {
    vi.mocked(deleteInboxItem).mockResolvedValue({ ok: false, code: 'INBOX_ITEM_DELETE_BOOKED' } as never)
    const { supabase } = supabaseWith(row())
    expect(await takeOutNoDocument(supabase, COMPANY, ITEM, log)).toBe(false)
    expect(log.warn).toHaveBeenCalledWith('mail with no document not taken out', { inboxItemId: ITEM, code: 'INBOX_ITEM_DELETE_BOOKED' })

    const failing = supabaseWith(null, { message: 'boom' })
    expect(await takeOutNoDocument(failing.supabase, COMPANY, ITEM, log)).toBe(false)
    expect(log.warn).toHaveBeenCalledWith('no-document check failed', { inboxItemId: ITEM, reason: 'boom' })
  })
})
