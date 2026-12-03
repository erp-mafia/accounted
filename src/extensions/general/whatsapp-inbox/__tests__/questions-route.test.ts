/**
 * POST /link/questions: the settings panel's switch for the questions from
 * the company's question list (the in-chat words are `inga frågor` and
 * `frågor`). It changes only the caller's own active link, and turning the
 * questions off takes a list question in flight out of the chat.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(),
}))

const mockCreateClient = vi.hoisted(() => vi.fn())
const mockCreateServiceClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createClient: (...a: unknown[]) => mockCreateClient(...a),
  createServiceClient: (...a: unknown[]) => mockCreateServiceClient(...a),
}))

vi.mock('@/extensions/general/whatsapp-inbox/lib/graph-api', async () => {
  const actual = await vi.importActual<
    typeof import('@/extensions/general/whatsapp-inbox/lib/graph-api')
  >('@/extensions/general/whatsapp-inbox/lib/graph-api')
  return {
    ...actual,
    sendText: vi.fn().mockResolvedValue({ ok: true, wamid: 'wamid.OUT', errorDetail: null, failure: null }),
    sendReplyButtons: vi.fn().mockResolvedValue({ ok: true, wamid: 'wamid.OUT', errorDetail: null, failure: null }),
  }
})

vi.mock('@/extensions/general/whatsapp-inbox/lib/process-inbound', () => ({
  kickInboundProcessing: vi.fn(),
}))

import type { ExtensionContext } from '@/lib/extensions/types'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse, testRoutes } from '@/tests/helpers'
import { extensionRegistry } from '@/lib/extensions/registry'
import { POST as dispatch } from '@/app/api/extensions/ext/[...path]/route'
import { whatsappInboxExtension } from '@/extensions/general/whatsapp-inbox'
import { sendReplyButtons, sendText } from '@/extensions/general/whatsapp-inbox/lib/graph-api'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const QUESTION_ID = 'e0000000-0000-4000-8000-000000000001'

const route = testRoutes(whatsappInboxExtension).find((r) => r.method === 'POST' && r.path === '/link/questions')!

function makeCtx(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'whatsapp-inbox',
    supabase,
  } as unknown as ExtensionContext
}

function jsonRequest(body: unknown): Request {
  return new Request('http://localhost:3000/api/extensions/ext/whatsapp-inbox/link/questions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

/** An idle conversation with a list question sent five minutes ago. */
function conversationWithListQuestion() {
  return {
    id: 'conv-1',
    phone_link_id: 'link-1',
    state: 'idle',
    context: {
      pending_question: {
        type: 'list_question',
        inbox_item_id: null,
        asked_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        question_id: QUESTION_ID,
        company_id: COMPANY,
      },
      list_question_slots: 1,
    },
    company_id: null,
    updated_at: '2026-11-20T09:00:00.000Z',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('POST /link/questions', () => {
  it.each([
    ['an empty body', {}],
    ['a value that is not true or false', { questionsOff: 'yes' }],
    ['a body that is not JSON', 'not json'],
  ])('400s on %s and writes nothing', async (_name, body) => {
    const { supabase, calls } = createQueuedMockSupabase()

    const response = await route.handler(jsonRequest(body), makeCtx(supabase))

    expect(response.status).toBe(400)
    expect(calls).toEqual([])
    expect(mockCreateServiceClient).not.toHaveBeenCalled()
  })

  it('404s when the caller has no active link', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] }) // no row matched

    const response = await route.handler(jsonRequest({ questionsOff: true }), makeCtx(supabase))

    expect(response.status).toBe(404)
    expect(mockCreateServiceClient).not.toHaveBeenCalled()
  })

  it('500s when the write fails, and says nothing was saved', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'connection reset' } })

    const response = await route.handler(jsonRequest({ questionsOff: true }), makeCtx(supabase))

    expect(response.status).toBe(500)
    expect(mockCreateServiceClient).not.toHaveBeenCalled()
  })

  it('turns the questions off on the caller own active link only, and takes the list question in flight out without a word', async () => {
    const user = createQueuedMockSupabase()
    user.enqueue({ data: [{ id: 'link-1' }] }) // the caller's own link, matched under RLS
    const service = createQueuedMockSupabase()
    service.enqueue({ data: conversationWithListQuestion() }) // the conversation of that link
    service.enqueue({ data: [{ id: 'conv-1' }] }) // the conversation write
    mockCreateServiceClient.mockReturnValue(service.supabase)

    const response = await route.handler(jsonRequest({ questionsOff: true }), makeCtx(user.supabase))

    const { status, body } = await parseJsonResponse<{ data: { questionsOff: boolean } }>(response)
    expect(status).toBe(200)
    expect(body.data).toEqual({ questionsOff: true })

    // The write: questions_off_at only, on the caller's own active link.
    const [patch] = user.findCall('whatsapp_phone_links', 'update') as [Record<string, unknown>]
    expect(Object.keys(patch)).toEqual(['questions_off_at'])
    expect(typeof patch.questions_off_at).toBe('string')
    expect(user.findCalls('whatsapp_phone_links', 'eq')).toEqual([['user_id', 'user-1']])
    expect(user.findCalls('whatsapp_phone_links', 'is')).toEqual([['revoked_at', null]])
    expect(user.calls.every((c) => c.table === 'whatsapp_phone_links')).toBe(true)

    // The conversation is read only for the link RLS just matched.
    expect(service.findCalls('whatsapp_conversations', 'eq')[0]).toEqual(['phone_link_id', 'link-1'])
    const [written] = service.findCall('whatsapp_conversations', 'update') as [{ context: Record<string, unknown> }]
    expect(written.context.pending_question).toBeUndefined()
    expect(written.context.list_question_slots).toBe(1)
    expect(service.calls.some((c) => c.table === 'company_questions')).toBe(false)
    expect(sendText).not.toHaveBeenCalled()
    expect(sendReplyButtons).not.toHaveBeenCalled()
  })

  it('turns the questions on again with nothing else: no conversation is read and nothing is sent', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'link-1' }] })

    const response = await route.handler(jsonRequest({ questionsOff: false }), makeCtx(supabase))

    const { status, body } = await parseJsonResponse<{ data: { questionsOff: boolean } }>(response)
    expect(status).toBe(200)
    expect(body.data).toEqual({ questionsOff: false })
    const [patch] = findCall('whatsapp_phone_links', 'update') as [Record<string, unknown>]
    expect(patch).toEqual({ questions_off_at: null })
    expect(findCalls('whatsapp_phone_links', 'eq')).toEqual([['user_id', 'user-1']])
    expect(mockCreateServiceClient).not.toHaveBeenCalled()
    expect(sendText).not.toHaveBeenCalled()
    expect(sendReplyButtons).not.toHaveBeenCalled()
  })

  it('answers when the link has no conversation yet', async () => {
    const user = createQueuedMockSupabase()
    user.enqueue({ data: [{ id: 'link-1' }] })
    const service = createQueuedMockSupabase()
    service.enqueue({ data: null }) // no conversation
    mockCreateServiceClient.mockReturnValue(service.supabase)

    const response = await route.handler(jsonRequest({ questionsOff: true }), makeCtx(user.supabase))

    expect(response.status).toBe(200)
    expect(service.findCalls('whatsapp_conversations', 'update')).toEqual([])
  })
})

describe('POST /link/questions through the extension dispatcher', () => {
  beforeEach(() => {
    extensionRegistry.clear()
    extensionRegistry.register(whatsappInboxExtension)
  })
  afterEach(() => extensionRegistry.clear())

  it('401 without a session: nothing is written', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: { message: 'Not authenticated' } })
    mockCreateClient.mockResolvedValue(supabase)

    const response = await dispatch(
      createMockRequest('/api/extensions/ext/whatsapp-inbox/link/questions', { method: 'POST', body: { questionsOff: true } }),
      { params: Promise.resolve({ path: ['whatsapp-inbox', 'link', 'questions'] }) },
    )
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(calls.filter((c) => c.method === 'update')).toEqual([])
    expect(mockCreateServiceClient).not.toHaveBeenCalled()
  })
})
