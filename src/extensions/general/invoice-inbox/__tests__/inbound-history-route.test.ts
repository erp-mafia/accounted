import { describe, it, expect, vi, beforeEach } from 'vitest'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse, testRoutes } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

vi.mock('@/lib/rate-limits/inbox', () => ({
  checkInboxUploadRateLimit: vi.fn().mockResolvedValue({ ok: true }),
}))

const route = testRoutes(invoiceInboxExtension).find(
  (r) => r.method === 'GET' && r.path === '/inbound-history'
)!

function buildCtx(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'invoice-inbox',
    supabase: supabase as ExtensionContext['supabase'],
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as ExtensionContext['log'],
    services: {},
  } as unknown as ExtensionContext
}

const EVENT_ROW = {
  event_id: 'evt-1',
  correlation_id: '6ec3164f-1f59-40e7-acd2-ebedf9c4d56e',
  occurred_at: '2026-09-02T14:21:56Z',
  payload: {
    inbox_id: 'inbox-1',
    custom_domain: false,
    tags: ['ver'],
    unknown_tag_count: 0,
    kind_hint: 'receipt',
    tag_conflict: false,
    outcome: 'attachments',
    attachment_count: 2,
    inbox_item_id: null,
    attachments: [
      { id: 'att-1', outcome: 'filed', inbox_item_id: 'item-1' },
      { id: 'att-2', outcome: 'failed', inbox_item_id: 'item-2' },
    ],
  },
}

describe('GET /inbound-history (#2181)', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each(['0', '-1', '366', 'abc', '1.5'])('returns 400 for days=%s', async (days) => {
    const { supabase } = createQueuedMockSupabase()
    const res = await route.handler(
      createMockRequest(`/inbound-history?days=${days}`),
      buildCtx(supabase)
    )
    expect(res.status).toBe(400)
  })

  it('returns the company-scoped InboundMailReceived events, newest first, 30 days by default', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: [EVENT_ROW] })
    enqueue({ data: [{ id: 'inbox-1', local_part: 'acme-ab-x7f2', status: 'active' }] }) // company's inboxes
    const res = await route.handler(createMockRequest('/inbound-history'), buildCtx(supabase))
    const { status, body } = await parseJsonResponse<{
      data: { days: number; has_more: boolean; mails: Array<Record<string, unknown>> }
    }>(res)
    expect(status).toBe(200)
    expect(body.data.days).toBe(30)
    expect(body.data.has_more).toBe(false)
    expect(body.data.mails).toEqual([
      {
        event_id: 'evt-1',
        email_id: '6ec3164f-1f59-40e7-acd2-ebedf9c4d56e',
        occurred_at: '2026-09-02T14:21:56Z',
        ...EVENT_ROW.payload,
        // Resolved at read time for the company's own members; the event
        // itself carries no address.
        inbox_local_part: 'acme-ab-x7f2',
        inbox_status: 'active',
      },
    ])
    const inboxLookup = calls.find((c) => c.table === 'company_inboxes' && c.method === 'eq')
    expect(inboxLookup?.args).toEqual(['company_id', 'company-1'])

    const eqs = calls.filter((c) => c.table === 'processing_history' && c.method === 'eq').map((c) => c.args)
    expect(eqs).toEqual([
      ['company_id', 'company-1'],
      ['event_type', 'InboundMailReceived'],
    ])
    const gte = calls.find((c) => c.table === 'processing_history' && c.method === 'gte')
    expect(gte?.args[0]).toBe('occurred_at')
    const order = calls.find((c) => c.table === 'processing_history' && c.method === 'order')
    expect(order?.args).toEqual(['occurred_at', { ascending: false }])
  })

  it('marks a mail whose inbox row is gone with no address', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [EVENT_ROW] })
    enqueue({ data: [] }) // inbox rotated away and removed
    const res = await route.handler(createMockRequest('/inbound-history'), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ data: { mails: Array<{ inbox_local_part: string | null }> } }>(res)
    expect(body.data.mails[0].inbox_local_part).toBeNull()
  })

  it('honours an explicit window', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    const res = await route.handler(createMockRequest('/inbound-history?days=7'), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ data: { days: number; mails: unknown[] } }>(res)
    expect(body.data).toEqual({ days: 7, has_more: false, mails: [] })
  })

  it('caps the list at 200 and says when older mail in the window was cut off', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: Array.from({ length: 201 }, (_, i) => ({ ...EVENT_ROW, event_id: `evt-${i}` })) })
    enqueue({ data: [{ id: 'inbox-1', local_part: 'acme-ab-x7f2', status: 'active' }] })
    const res = await route.handler(createMockRequest('/inbound-history'), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ data: { has_more: boolean; mails: unknown[] } }>(res)
    expect(body.data.has_more).toBe(true)
    expect(body.data.mails).toHaveLength(200)
    const limit = calls.find((c) => c.table === 'processing_history' && c.method === 'limit')
    expect(limit?.args).toEqual([201])
  })

  it('says who uploaded a saved mail, and whether it was the reader, from the event actor', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    const uploaded = (event_id: string, userId: string) => ({
      ...EVENT_ROW,
      event_id,
      payload: { ...EVENT_ROW.payload, inbox_id: null, tags: [], door: 'upload' },
      actor: { type: 'user', id: userId },
    })
    enqueue({ data: [uploaded('evt-mine', 'user-1'), uploaded('evt-theirs', 'user-2'), { ...EVENT_ROW, actor: { type: 'system', id: 'resend-inbound' } }] })
    enqueue({ data: [{ id: 'inbox-1', local_part: 'acme-ab-x7f2', status: 'active' }] })
    const res = await route.handler(createMockRequest('/inbound-history'), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ data: { mails: Array<Record<string, unknown>> } }>(res)

    expect(body.data.mails[0]).toMatchObject({ door: 'upload', uploaded_by: 'user-1', uploaded_by_you: true, inbox_local_part: null })
    expect(body.data.mails[1]).toMatchObject({ door: 'upload', uploaded_by: 'user-2', uploaded_by_you: false })
    // A mail to the inbox address reads as it always did.
    expect(body.data.mails[2]).not.toHaveProperty('uploaded_by')
    expect(body.data.mails[2]).not.toHaveProperty('uploaded_by_you')
    const select = calls.find((c) => c.table === 'processing_history' && c.method === 'select')
    expect(select?.args[0]).toBe('event_id, correlation_id, occurred_at, payload, actor')
  })

  it("names another door's mail by its own key, not by the uuid its event carries", async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ ...EVENT_ROW, payload: { ...EVENT_ROW.payload, inbox_id: null, door: 'mailbox', mail_key: 'mailbox:18c2f4e5a9b0d7e1' } }] })
    enqueue({ data: [] })
    const res = await route.handler(createMockRequest('/inbound-history'), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ data: { mails: Array<Record<string, unknown>> } }>(res)
    expect(body.data.mails[0]).toMatchObject({ email_id: 'mailbox:18c2f4e5a9b0d7e1', door: 'mailbox' })
    expect(body.data.mails[0]).not.toHaveProperty('mail_key')
  })

  it('returns 500 when the read fails', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    const res = await route.handler(createMockRequest('/inbound-history'), buildCtx(supabase))
    expect(res.status).toBe(500)
  })
})
