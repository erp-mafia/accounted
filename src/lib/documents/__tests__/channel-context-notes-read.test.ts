import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { readEditableChannelNotes } from '../channel-context-notes-read'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const client = supabase as unknown as SupabaseClient

beforeEach(() => reset())

describe('readEditableChannelNotes', () => {
  it('gives who took part and why, as answered in the chat', async () => {
    enqueue({
      data: {
        document_id: 'doc-1',
        channel_context: {
          channel: 'whatsapp',
          caption: 'Erik Exempel, Exempel Media',
          representation: {
            participants: [{ name: 'Erik Exempel', company: 'Exempel Media' }],
            purpose: 'uppföljning av avtal',
            event_date: null,
            raw_answer: 'uppföljning av avtal',
            answered_at: '2026-08-01T12:00:00Z',
          },
        },
      },
    })
    expect(await readEditableChannelNotes(client, 'company-1', { documentId: 'doc-1' })).toEqual({
      documentId: 'doc-1',
      text: 'Representation: Erik Exempel (Exempel Media) · Syfte: uppföljning av avtal',
    })
    const filters = findCalls('invoice_inbox_items', 'eq')
    expect(filters).toContainEqual(['company_id', 'company-1'])
    expect(filters).toContainEqual(['document_id', 'doc-1'])
  })

  it('gives the caption when that is all there is: the person reads it before booking', async () => {
    enqueue({ data: { document_id: 'doc-1', channel_context: { channel: 'whatsapp', caption: 'Lunch med Erik Exempel' } } })
    expect(await readEditableChannelNotes(client, 'company-1', { documentId: 'doc-1' })).toEqual({
      documentId: 'doc-1',
      text: 'Lunch med Erik Exempel',
    })
  })

  it('finds the receipt matched to a bank row that has no document pinned', async () => {
    enqueue({ data: { document_id: 'doc-2', channel_context: { channel: 'whatsapp', caption: 'Lunch med Erik Exempel' } } })
    expect(await readEditableChannelNotes(client, 'company-1', { matchedTransactionId: 'tx-1' })).toEqual({
      documentId: 'doc-2',
      text: 'Lunch med Erik Exempel',
    })
    const filters = findCalls('invoice_inbox_items', 'eq')
    expect(filters).toContainEqual(['company_id', 'company-1'])
    expect(filters).toContainEqual(['matched_transaction_id', 'tx-1'])
    // The newest match decides, as on the screen: one that is not from the
    // chat is not passed over for an older one that is.
    expect(findCalls('invoice_inbox_items', 'not')).toEqual([])
  })

  it('gives nothing for a document no one said anything about, and when the read fails', async () => {
    enqueue({ data: null })
    expect(await readEditableChannelNotes(client, 'company-1', { documentId: 'doc-1' })).toBeNull()
    enqueue({ error: { message: 'canceling statement due to statement timeout' } })
    expect(await readEditableChannelNotes(client, 'company-1', { documentId: 'doc-1' })).toBeNull()
  })
})
