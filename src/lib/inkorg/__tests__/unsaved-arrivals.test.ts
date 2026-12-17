import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { receivedMailHistoryId } from '@/lib/intake/received-mail'
import { createTableMockSupabase } from '@/tests/helpers'

import { readUnsavedArrivals } from '../unsaved-arrivals'

const COMPANY = 'company-1'
const client = (supabase: unknown) => supabase as SupabaseClient

type Call = { method: string; args: unknown[] }
const eventTypeOf = (calls: Call[]) => calls.find((c) => c.method === 'eq' && c.args[0] === 'event_type')?.args[1]

/** One InboundMailReceived row as processing_history holds it. */
function mailEvent(eventId: string, emailId: string, occurredAt: string, payload: Record<string, unknown>) {
  return {
    event_id: eventId,
    correlation_id: emailId,
    occurred_at: occurredAt,
    payload: { inbox_id: 'inbox-1', tags: [], outcome: 'attachments', attachment_count: 1, inbox_item_id: null, attachments: [], ...payload },
  }
}

/** processing_history answered per event type: the mails (newest first, as the history reads them) and the cap's drops. */
function history(mails: unknown[], truncated: unknown[] = []) {
  return (calls: Call[]) => ({ data: eventTypeOf(calls) === 'AttachmentsTruncated' ? truncated : mails })
}

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-earlier',
    document_id: 'doc-earlier',
    resend_email_id: 'email-old',
    status: 'received',
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    routed_to_arkiv_at: null,
    ...overrides,
  }
}

/** The read of the mails a connected mailbox's reader gave up on: made on every read. */
const GIVEN_UP_READ = 'id, source_ref, created_at, fetched_by, source_meta'

const arrival = (emailId: string, attachments: Array<{ id: string; filename: string }>) => ({
  source_ref: emailId,
  source_meta: { message_id: '<m@x>', attachments: attachments.map((a) => ({ ...a, content_type: 'application/pdf', size: 1000 })) },
})

describe('readUnsavedArrivals', () => {
  it('names a mailed file the company already had, with the verifikat that books the earlier copy', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-1', 'email-1', '2026-12-05T14:32:07.123456+00:00', {
          attachments: [{ id: 'att-1', outcome: 'duplicate', inbox_item_id: 'item-earlier', reason: 'duplicate_content' }],
        }),
      ]),
      invoice_inbox_items: { data: [item()] },
      document_attachments: { data: [{ id: 'doc-earlier', file_name: 'skannad-1.pdf', journal_entry_id: 'je-158' }] },
      journal_entries: { data: [{ id: 'je-158', voucher_series: 'A', voucher_number: 158, status: 'posted' }] },
      arrivals: { data: [arrival('email-1', [{ id: 'att-1', filename: 'Faktura 4412.pdf' }])] },
    })

    const result = await readUnsavedArrivals(client(supabase), COMPANY)

    expect(result.count).toBe(1)
    expect(result.newest_at).toBe('2026-12-05T14:32:07.123456+00:00')
    expect(result.arrivals).toEqual([
      {
        key: 'ev-1:0',
        email_id: 'email-1',
        occurred_at: '2026-12-05T14:32:07.123456+00:00',
        reason: 'already_had',
        count: 1,
        // As the mail named it, not as the earlier copy was named.
        file_names: ['Faktura 4412.pdf'],
        earlier: {
          inbox_item_id: 'item-earlier',
          state: 'booked',
          document_id: 'doc-earlier',
          journal_entry_id: 'je-158',
          voucher: 'A158',
          supplier_invoice_id: null,
        },
      },
    ])
    // Every read is the company's own.
    for (const table of ['processing_history', 'invoice_inbox_items', 'document_attachments', 'journal_entries', 'arrivals']) {
      expect(findCalls(table, 'eq')).toContainEqual(['company_id', COMPANY])
    }
    expect(findCalls('arrivals', 'eq')).toContainEqual(['source', 'intake_email'])
    expect(findCalls('arrivals', 'in')).toEqual([['source_ref', ['email-1']]])
  })

  it('says where an earlier copy that books nothing yet is: in the inbox, in Arkiv, or a supplier invoice', async () => {
    const { supabase } = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', {
          attachment_count: 3,
          attachments: [
            { id: 'att-a', outcome: 'duplicate', inbox_item_id: 'item-inbox', reason: 'duplicate_content' },
            { id: 'att-b', outcome: 'duplicate', inbox_item_id: 'item-arkiv', reason: 'duplicate_content' },
            { id: 'att-c', outcome: 'duplicate', inbox_item_id: 'item-si', reason: 'duplicate_content' },
          ],
        }),
      ]),
      invoice_inbox_items: {
        data: [
          item({ id: 'item-inbox', document_id: 'doc-a' }),
          item({ id: 'item-arkiv', document_id: 'doc-b', routed_to_arkiv_at: '2026-11-02T09:00:00Z' }),
          item({ id: 'item-si', document_id: 'doc-c', created_supplier_invoice_id: 'si-9' }),
        ],
      },
      document_attachments: {
        data: [
          { id: 'doc-a', file_name: 'a.pdf', journal_entry_id: null },
          { id: 'doc-b', file_name: 'b.pdf', journal_entry_id: null },
          { id: 'doc-c', file_name: 'c.pdf', journal_entry_id: null },
        ],
      },
      arrivals: { data: [] },
    })

    const { arrivals } = await readUnsavedArrivals(client(supabase), COMPANY)

    expect(arrivals.map((a) => [a.file_names, a.earlier?.state, a.earlier?.supplier_invoice_id, a.earlier?.voucher])).toEqual([
      // No arrival record: the earlier copy's document names the file.
      [['a.pdf'], 'inbox', null, null],
      [['b.pdf'], 'arkiv', null, null],
      // A supplier invoice booked with deferred booking has no verifikat yet.
      [['c.pdf'], 'booked', 'si-9', null],
    ])
  })

  it('reads a reversed verifikat as no longer booking the earlier copy', async () => {
    const { supabase } = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', {
          attachments: [{ id: 'att-1', outcome: 'duplicate', inbox_item_id: 'item-earlier', reason: 'duplicate_content' }],
        }),
      ]),
      invoice_inbox_items: { data: [item()] },
      document_attachments: { data: [{ id: 'doc-earlier', file_name: 'kvitto.pdf', journal_entry_id: 'je-7' }] },
      journal_entries: { data: [{ id: 'je-7', voucher_series: 'A', voucher_number: 7, status: 'reversed' }] },
      arrivals: { data: [] },
    })

    const { arrivals } = await readUnsavedArrivals(client(supabase), COMPANY)
    expect(arrivals[0].earlier).toMatchObject({ state: 'inbox', voucher: null, journal_entry_id: null })
  })

  it('names a mailed file a verifikat already held though it never came through the inbox, with that verifikat', async () => {
    // The document was on the verifikat before (an import, an upload on the
    // verifikat itself), with no inbox item: the mail filed an item of its own,
    // booked at birth, which no inbox list shows.
    const { supabase } = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', {
          attachments: [{ id: 'att-1', outcome: 'filed', inbox_item_id: 'item-own', reason: 'already_on_verifikat' }],
        }),
      ]),
      invoice_inbox_items: {
        data: [item({ id: 'item-own', document_id: 'doc-earlier', resend_email_id: 'email-1', created_journal_entry_id: 'je-12' })],
      },
      document_attachments: { data: [{ id: 'doc-earlier', file_name: 'utlagg.pdf', journal_entry_id: 'je-12' }] },
      journal_entries: { data: [{ id: 'je-12', voucher_series: 'A', voucher_number: 12, status: 'posted' }] },
      arrivals: { data: [arrival('email-1', [{ id: 'att-1', filename: 'Kvitto.pdf' }])] },
    })

    const result = await readUnsavedArrivals(client(supabase), COMPANY)

    expect(result.count).toBe(1)
    expect(result.arrivals).toEqual([
      {
        key: 'ev-1:0',
        email_id: 'email-1',
        occurred_at: '2026-12-05T10:00:00+00:00',
        reason: 'already_had',
        count: 1,
        file_names: ['Kvitto.pdf'],
        earlier: {
          inbox_item_id: 'item-own',
          state: 'booked',
          document_id: 'doc-earlier',
          journal_entry_id: 'je-12',
          voucher: 'A12',
          supplier_invoice_id: null,
        },
      },
    ])
  })

  it('leaves out what is no news: a delivery again, a copy that joined its own mail, a redelivered attachment', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      processing_history: history([
        // Newest first. Resend delivered email-1 again: its copy joined the item its first delivery filed.
        mailEvent('ev-2', 'email-1', '2026-12-05T10:05:00+00:00', {
          attachments: [{ id: 'att-1', outcome: 'duplicate', inbox_item_id: 'item-own', reason: 'duplicate_content' }],
        }),
        mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', {
          attachments: [{ id: 'att-1', outcome: 'filed', inbox_item_id: 'item-own' }],
        }),
        // One file attached twice: the second joined the first, from this same mail.
        mailEvent('ev-3', 'email-2', '2026-12-04T09:00:00+00:00', {
          attachment_count: 2,
          attachments: [
            { id: 'att-x', outcome: 'filed', inbox_item_id: 'item-twice' },
            { id: 'att-y', outcome: 'duplicate', inbox_item_id: 'item-twice', reason: 'duplicate_content' },
          ],
        }),
        // A redelivery the webhook caught by its attachment id: no reason, nothing to tell.
        mailEvent('ev-4', 'email-3', '2026-12-03T09:00:00+00:00', {
          attachments: [{ id: 'att-z', outcome: 'duplicate', inbox_item_id: 'item-z' }],
        }),
        // The mail text, rendered with the mail's own time and id: its copy is the same mail.
        mailEvent('ev-5', 'email-4', '2026-12-02T09:00:00+00:00', { outcome: 'email_body_duplicate', inbox_item_id: 'item-body', attachment_count: 0 }),
      ]),
      invoice_inbox_items: { data: [item({ id: 'item-twice', resend_email_id: 'email-2' })] },
    })

    const result = await readUnsavedArrivals(client(supabase), COMPANY)
    expect(result).toEqual({ days: 30, arrivals: [], count: 0, newest_at: null })
    // Only the copy of email-2 had an item to look at; nothing was named
    // (the one arrivals read is the connected mailboxes' given-up mails).
    expect(findCalls('invoice_inbox_items', 'in')).toEqual([['id', ['item-twice']]])
    expect(findCalls('arrivals', 'select')).toEqual([[GIVEN_UP_READ]])
  })

  it('names the files of a mail from a connected mailbox or an uploaded .eml, read under that door, not as "En fil"', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      processing_history: history(
        [
          mailEvent('ev-m', receivedMailHistoryId('mailbox:msg-1'), '2026-12-05T10:00:00+00:00', {
            door: 'mailbox',
            mail_key: 'mailbox:msg-1',
            attachment_count: 3,
            attachments: [{ id: 'att-1', outcome: 'filed', inbox_item_id: 'item-1' }],
          }),
        ],
        [{ correlation_id: receivedMailHistoryId('mailbox:msg-1'), payload: { total: 3, processed: 1, dropped: 2 } }],
      ),
      arrivals: (calls: Call[]) => ({
        // Each door's arrivals keep the bare id under their own source.
        data: calls.some((c) => c.method === 'eq' && c.args[0] === 'source' && c.args[1] === 'mailbox')
          ? [arrival('msg-1', [{ id: 'att-1', filename: 'faktura.pdf' }, { id: 'att-2', filename: 'kvitto-2.pdf' }, { id: 'att-3', filename: 'kvitto-3.pdf' }])]
          : [],
      }),
    })

    const { arrivals } = await readUnsavedArrivals(client(supabase), COMPANY)
    expect(findCalls('arrivals', 'eq')).toContainEqual(['source', 'mailbox'])
    expect(findCalls('arrivals', 'in')).toEqual([['source_ref', ['msg-1']]])
    expect(arrivals.map((a) => [a.email_id, a.file_names])).toEqual([['mailbox:msg-1', ['kvitto-2.pdf', 'kvitto-3.pdf']]])
  })

  it('counts the attachments past the cap and names them from the mail, once however often it was delivered', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      processing_history: history(
        [
          mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', {
            attachment_count: 4,
            attachments: [
              { id: 'att-1', outcome: 'filed', inbox_item_id: 'item-1' },
              { id: 'att-logo', outcome: 'ignored', reason: 'signature_image' },
            ],
          }),
        ],
        [
          { correlation_id: 'email-1', payload: { total: 4, processed: 2, dropped: 2 } },
          { correlation_id: 'email-1', payload: { total: 4, processed: 2, dropped: 2 } },
          // Another mail outside the list.
          { correlation_id: 'email-other', payload: { total: 30, processed: 20, dropped: 10 } },
        ],
      ),
      arrivals: {
        data: [
          arrival('email-1', [
            { id: 'att-1', filename: 'faktura.pdf' },
            { id: 'att-logo', filename: 'logo.png' },
            { id: 'att-3', filename: 'kvitto-3.pdf' },
            { id: 'att-4', filename: 'kvitto-4.pdf' },
          ]),
        ],
      },
    })

    const { arrivals, count } = await readUnsavedArrivals(client(supabase), COMPANY)
    // The cap's events are read by the listed mails' ids, not the whole window (PostgREST stops at 1000 rows).
    expect(findCalls('processing_history', 'in')).toContainEqual(['correlation_id', ['email-1']])
    expect(count).toBe(2)
    expect(arrivals).toEqual([
      {
        key: 'ev-1:over_cap',
        email_id: 'email-1',
        occurred_at: '2026-12-05T10:00:00+00:00',
        reason: 'over_cap',
        count: 2,
        file_names: ['kvitto-3.pdf', 'kvitto-4.pdf'],
        earlier: null,
      },
    ])
  })

  it("adds a forwarded mail's parts past the cap to the mail's own, each counted once over redeliveries", async () => {
    const { supabase } = createTableMockSupabase({
      processing_history: history(
        [
          mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', {
            attachment_count: 2,
            attachments: [{ id: 'fwd-1#0', outcome: 'filed', inbox_item_id: 'item-1' }],
          }),
        ],
        [
          { correlation_id: 'email-1', payload: { total: 102, processed: 100, dropped: 2 } },
          { correlation_id: 'email-1', payload: { total: 30, processed: 20, dropped: 10, forwarded: true } },
          // The same mail delivered again records both drops again.
          { correlation_id: 'email-1', payload: { total: 30, processed: 20, dropped: 10, forwarded: true } },
          { correlation_id: 'email-1', payload: { total: 102, processed: 100, dropped: 2 } },
        ],
      ),
      arrivals: { data: [arrival('email-1', [{ id: 'fwd-1', filename: 'fakturor.eml' }])] },
    })

    const { arrivals, count } = await readUnsavedArrivals(client(supabase), COMPANY)
    expect(count).toBe(12)
    expect(arrivals.map((a) => [a.reason, a.count])).toEqual([['over_cap', 12]])
  })

  it('counts a mail refused whole by the upload limit, or sent to too many inboxes, by its attachments', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-2', 'email-2', '2026-12-05T11:00:00+00:00', { outcome: 'fan_out_capped', attachment_count: 0 }),
        mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', { outcome: 'rate_limited', attachment_count: 3 }),
      ]),
    })

    const { arrivals, count } = await readUnsavedArrivals(client(supabase), COMPANY)
    expect(arrivals.map((a) => [a.key, a.reason, a.count, a.file_names])).toEqual([
      // A mail without attachments was refused all the same: its text counts as one.
      ['ev-2:mail', 'fan_out_capped', 1, []],
      ['ev-1:mail', 'rate_limited', 3, []],
    ])
    expect(count).toBe(4)
    // Refused mails have no arrival record to name anything from.
    expect(findCalls('arrivals', 'select')).toEqual([[GIVEN_UP_READ]])
  })

  it('shows only what arrived after the seen mark, read to the millisecond the mark was stored with', async () => {
    const { supabase } = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-2', 'email-2', '2026-12-06T08:00:00+00:00', { outcome: 'rate_limited', attachment_count: 1 }),
        // The mark was stored from this arrival's time, cut to milliseconds.
        mailEvent('ev-1', 'email-1', '2026-12-05T14:32:07.123456+00:00', { outcome: 'rate_limited', attachment_count: 1 }),
      ]),
    })

    const result = await readUnsavedArrivals(client(supabase), COMPANY, { seenUntil: '2026-12-05T14:32:07.123Z' })
    expect(result.arrivals.map((a) => a.key)).toEqual(['ev-2:mail'])
    expect(result.newest_at).toBe('2026-12-06T08:00:00+00:00')

    const none = await readUnsavedArrivals(client(supabase), COMPANY, { seenUntil: '2026-12-06T08:00:00.000Z' })
    expect(none.arrivals).toEqual([])

    // A mark that cannot be read hides nothing.
    const unreadable = await readUnsavedArrivals(client(supabase), COMPANY, { seenUntil: 'yesterday' })
    expect(unreadable.arrivals).toHaveLength(2)
  })

  it('names a part read out of a forwarded mail from the earlier copy, the mail itself listing only the .eml', async () => {
    const { supabase } = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', {
          attachments: [{ id: 'att-eml#0', outcome: 'duplicate', inbox_item_id: 'item-earlier', reason: 'duplicate_content' }],
        }),
      ]),
      invoice_inbox_items: { data: [item()] },
      document_attachments: { data: [{ id: 'doc-earlier', file_name: 'kvitto-mars.pdf', journal_entry_id: null }] },
      arrivals: { data: [arrival('email-1', [{ id: 'att-eml', filename: 'Vidarebefordrat.eml' }])] },
    })

    const { arrivals } = await readUnsavedArrivals(client(supabase), COMPANY)
    expect(arrivals[0].file_names).toEqual(['kvitto-mars.pdf'])
  })

  it('keeps a file whose earlier item is gone, without a place', async () => {
    const { supabase } = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', {
          attachments: [{ id: 'att-1', outcome: 'duplicate', inbox_item_id: 'item-gone', reason: 'duplicate_content' }],
        }),
      ]),
      invoice_inbox_items: { data: [] },
      arrivals: { data: [arrival('email-1', [{ id: 'att-1', filename: 'faktura.pdf' }])] },
    })

    const { arrivals } = await readUnsavedArrivals(client(supabase), COMPANY)
    expect(arrivals).toEqual([expect.objectContaining({ reason: 'already_had', file_names: ['faktura.pdf'], earlier: null })])
  })

  it('names the mails of a connected mailbox the reader gave up on, with their files, beside the mailed ones', async () => {
    const recent = new Date(Date.now() - 60_000).toISOString()
    const { supabase, findCalls } = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', { outcome: 'rate_limited', attachment_count: 1 }),
      ]),
      arrivals: {
        data: [
          {
            id: 'arr-1',
            source_ref: '18c0ffee00000001',
            created_at: recent,
            fetched_by: { type: 'cron', label: 'mailbox-reader' },
            source_meta: { not_filed: 'MAIL_READER_DOWNLOAD_FAILED', attempts: 3, attachment_names: ['Faktura 77.pdf', 'Bilaga.pdf'] },
          },
          {
            id: 'arr-2',
            source_ref: '18c0ffee00000002',
            created_at: recent,
            fetched_by: { type: 'cron', label: 'mailbox-reader' },
            source_meta: { not_filed: 'MAIL_READER_MESSAGE_UNREADABLE', attachment_names: [] },
          },
          // The receipt hunt's arrival in the same mailbox says nothing of the kind.
          { id: 'arr-3', source_ref: '18c0ffee00000003', created_at: recent, fetched_by: { type: 'system', label: 'receipt-hunt' }, source_meta: {} },
        ],
      },
    })

    const result = await readUnsavedArrivals(client(supabase), COMPANY)
    expect(result.arrivals.map((a) => [a.reason, a.count, a.file_names])).toEqual([
      ['not_filed', 2, ['Faktura 77.pdf', 'Bilaga.pdf']],
      ['not_filed', 1, []],
      ['rate_limited', 1, []],
    ])
    expect(result.count).toBe(4)
    expect(result.newest_at).toBe(recent)
    expect(findCalls('arrivals', 'eq')).toEqual(expect.arrayContaining([['company_id', COMPANY], ['source', 'mailbox'], ['fetched_by->>label', 'mailbox-reader']]))
  })

  it('shows a given-up mail only once it is newer than the seen mark', async () => {
    const { supabase } = createTableMockSupabase({
      processing_history: history([]),
      arrivals: {
        data: [
          {
            id: 'arr-1',
            source_ref: '18c0ffee00000001',
            created_at: '2026-12-05T10:00:00.000Z',
            fetched_by: { type: 'cron', label: 'mailbox-reader' },
            source_meta: { not_filed: 'MAIL_READER_DOWNLOAD_FAILED', attachment_names: ['Kvitto.pdf'] },
          },
        ],
      },
    })
    const seen = await readUnsavedArrivals(client(supabase), COMPANY, { seenUntil: '2026-12-05T10:00:00.000Z' })
    expect(seen.arrivals).toEqual([])
  })

  it('reads nothing more when no mail arrived', async () => {
    const { supabase, findCalls } = createTableMockSupabase({ processing_history: history([]) })
    expect(await readUnsavedArrivals(client(supabase), COMPANY)).toEqual({ days: 30, arrivals: [], count: 0, newest_at: null })
    expect(findCalls('processing_history', 'select')).toHaveLength(1)
  })

  it('throws when a read fails, so the line says nothing rather than something wrong', async () => {
    const failing = createTableMockSupabase({ processing_history: { error: { message: 'boom' } } })
    await expect(readUnsavedArrivals(client(failing.supabase), COMPANY)).rejects.toMatchObject({ message: 'boom' })

    const items = createTableMockSupabase({
      processing_history: history([
        mailEvent('ev-1', 'email-1', '2026-12-05T10:00:00+00:00', {
          attachments: [{ id: 'att-1', outcome: 'duplicate', inbox_item_id: 'item-earlier', reason: 'duplicate_content' }],
        }),
      ]),
      invoice_inbox_items: { error: { message: 'timeout' } },
    })
    await expect(readUnsavedArrivals(client(items.supabase), COMPANY)).rejects.toThrow('unsaved arrivals read: item read failed: timeout')
  })
})
