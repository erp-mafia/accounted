/**
 * Route tests for the authenticated /link endpoints: unmute from the app
 * (the in-chat counterpart is the literal text `start`) and the health
 * counters GET /link exposes for the settings panel.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createQueuedMockSupabase, testRoutes } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: vi.fn(),
}))

vi.mock('@/extensions/general/whatsapp-inbox/lib/graph-api', async () => {
  const actual = await vi.importActual<
    typeof import('@/extensions/general/whatsapp-inbox/lib/graph-api')
  >('@/extensions/general/whatsapp-inbox/lib/graph-api')
  return {
    ...actual,
    sendText: vi.fn().mockResolvedValue({ ok: true, wamid: 'wamid.OUT', errorDetail: null, failure: null }),
    getDisplayPhoneNumber: vi.fn().mockResolvedValue(null),
  }
})

vi.mock('@/extensions/general/whatsapp-inbox/lib/process-inbound', () => ({
  kickInboundProcessing: vi.fn(),
}))

import { createServiceClient } from '@/lib/supabase/server'
import { whatsappInboxExtension } from '@/extensions/general/whatsapp-inbox'

function findRoute(method: string, path: string) {
  return testRoutes(whatsappInboxExtension).find((r) => r.method === method && r.path === path)!
}

function makeCtx(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'whatsapp-inbox',
    supabase,
  } as unknown as ExtensionContext
}

function request(path: string, method = 'POST'): Request {
  return new Request(`http://localhost:3000/api/extensions/ext/whatsapp-inbox${path}`, { method })
}

describe('POST /link/unmute', () => {
  const route = findRoute('POST', '/link/unmute')

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('clears muted_at on the caller own active link', async () => {
    const { supabase, enqueue, findCall, calls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'link-1' }] }) // guarded update matched the row

    const response = await route.handler(request('/link/unmute'), makeCtx(supabase))
    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: { unmuted: boolean } }
    expect(body.data).toEqual({ unmuted: true })

    const [patch] = findCall('whatsapp_phone_links', 'update') as [Record<string, unknown>]
    expect(patch).toEqual({ muted_at: null })
    // Scoped to the caller's own active link.
    expect(
      calls.some(
        (c) =>
          c.table === 'whatsapp_phone_links' &&
          c.method === 'eq' &&
          c.args[0] === 'user_id' &&
          c.args[1] === 'user-1',
      ),
    ).toBe(true)
    expect(
      calls.some(
        (c) =>
          c.table === 'whatsapp_phone_links' && c.method === 'is' && c.args[0] === 'revoked_at',
      ),
    ).toBe(true)
  })

  it('404s when there is no active link', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] }) // no row matched

    const response = await route.handler(request('/link/unmute'), makeCtx(supabase))
    expect(response.status).toBe(404)
  })
})

describe('GET /link', () => {
  const route = findRoute('GET', '/link')

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('includes the 7-day health counters for the caller link only', async () => {
    const userMock = createQueuedMockSupabase()
    userMock.enqueue({
      data: {
        id: 'link-1',
        phone_masked: '+46 70 *** ** 67',
        default_company_id: null,
        muted_at: null,
        verified_at: '2026-08-01T09:00:00Z',
      },
    })
    const serviceMock = createQueuedMockSupabase()
    serviceMock.enqueue({
      data: {
        created_at: '2026-08-12T10:00:00Z',
        processing_status: 'done',
        error_message: null,
        inbox_item_id: 'item-1',
      },
    }) // last inbound
    serviceMock.enqueue({ data: { delivery_status: 'sent' } }) // last outbound
    serviceMock.enqueue({ count: 2 }) // outboundFailed7d
    serviceMock.enqueue({ count: 1 }) // parkedInbound7d
    vi.mocked(createServiceClient).mockReturnValue(serviceMock.supabase as never)

    const response = await route.handler(request('/link', 'GET'), makeCtx(userMock.supabase))
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as {
      data: { linked: boolean; health: { outboundFailed7d: number; parkedInbound7d: number } }
    }
    expect(data.linked).toBe(true)
    expect(data.health).toEqual({ outboundFailed7d: 2, parkedInbound7d: 1 })
    // Both head counts are keyed strictly by the link row RLS just proved
    // the caller owns.
    const linkScoped = serviceMock.calls.filter(
      (c) =>
        c.table === 'whatsapp_messages' &&
        c.method === 'eq' &&
        c.args[0] === 'phone_link_id' &&
        c.args[1] === 'link-1',
    )
    expect(linkScoped.length).toBeGreaterThanOrEqual(4)
  })

  describe('the questions switch', () => {
    const LIST_COMPANY = 'c0000000-0000-4000-8000-000000000001'
    const linkRow = (questionsOffAt: string | null) => ({
      id: 'link-1',
      phone_masked: '+46 70 *** ** 67',
      default_company_id: null,
      muted_at: null,
      questions_off_at: questionsOffAt,
      verified_at: '2026-08-01T09:00:00Z',
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    function serviceReads() {
      const serviceMock = createQueuedMockSupabase() // last inbound, last outbound and the two counts: empty
      vi.mocked(createServiceClient).mockReturnValue(serviceMock.supabase as never)
    }

    it('says the questions are off, and that the list reaches the person through a company they keep the books of that said yes', async () => {
      vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', LIST_COMPANY)
      const userMock = createQueuedMockSupabase()
      userMock.enqueue({ data: linkRow('2026-11-19T00:00:00Z') })
      userMock.enqueue({ data: [{ company_id: LIST_COMPANY, role: 'owner', companies: { name: 'A AB' } }] }) // memberships
      userMock.enqueue({ data: [{ company_id: LIST_COMPANY }] }) // the company said yes to the agent's questions
      serviceReads()

      const response = await route.handler(request('/link', 'GET'), makeCtx(userMock.supabase))
      const { data } = (await response.json()) as { data: { questionsOff: boolean; questionListOn: boolean } }

      expect(data.questionsOff).toBe(true)
      expect(data.questionListOn).toBe(true)
      expect(userMock.findCall('whatsapp_phone_links', 'select')?.[0]).toContain('questions_off_at')
      // The memberships read is the caller's own, through the user-scoped client.
      expect(userMock.findCalls('company_members', 'eq')).toContainEqual(['user_id', 'user-1'])
    })

    it('says the list does not reach the person through a company that has not said yes to the agent\'s questions', async () => {
      vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', LIST_COMPANY)
      const userMock = createQueuedMockSupabase()
      userMock.enqueue({ data: linkRow(null) })
      userMock.enqueue({ data: [{ company_id: LIST_COMPANY, role: 'owner', companies: { name: 'A AB' } }] }) // memberships
      userMock.enqueue({ data: [] }) // no yes
      serviceReads()

      const response = await route.handler(request('/link', 'GET'), makeCtx(userMock.supabase))
      const { data } = (await response.json()) as { data: { questionListOn: boolean } }

      expect(data.questionListOn).toBe(false)
      expect(userMock.findCalls('company_settings', 'eq')).toContainEqual(['agent_questions_allowed', true])
    })

    it('says the list does not reach the person, without reading the memberships, while it is on for nobody', async () => {
      vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
      const userMock = createQueuedMockSupabase()
      userMock.enqueue({ data: linkRow(null) })
      serviceReads()

      const response = await route.handler(request('/link', 'GET'), makeCtx(userMock.supabase))
      const { data } = (await response.json()) as { data: { questionsOff: boolean; questionListOn: boolean } }

      expect(data.questionsOff).toBe(false)
      expect(data.questionListOn).toBe(false)
      expect(userMock.calls.some((c) => c.table === 'company_members')).toBe(false)
    })

    it('says the list does not reach a person who only reads the books', async () => {
      vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', LIST_COMPANY)
      const userMock = createQueuedMockSupabase()
      userMock.enqueue({ data: linkRow(null) })
      userMock.enqueue({ data: [{ company_id: LIST_COMPANY, role: 'viewer', companies: { name: 'A AB' } }] })
      serviceReads()

      const response = await route.handler(request('/link', 'GET'), makeCtx(userMock.supabase))
      const { data } = (await response.json()) as { data: { questionListOn: boolean } }

      expect(data.questionListOn).toBe(false)
    })

    it('shows the switch when the memberships cannot be read', async () => {
      vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', LIST_COMPANY)
      const userMock = createQueuedMockSupabase()
      userMock.enqueue({ data: linkRow(null) })
      userMock.enqueue({ error: { message: 'statement timeout' } })
      serviceReads()

      const response = await route.handler(request('/link', 'GET'), makeCtx(userMock.supabase))
      const { data } = (await response.json()) as { data: { linked: boolean; questionListOn: boolean } }

      expect(response.status).toBe(200)
      expect(data.linked).toBe(true)
      expect(data.questionListOn).toBe(true)
    })
  })

  it('answers 500 when the link cannot be read, never that there is none', async () => {
    const userMock = createQueuedMockSupabase()
    userMock.enqueue({ error: { message: 'statement timeout' } })

    const response = await route.handler(request('/link', 'GET'), makeCtx(userMock.supabase))
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Kunde inte läsa WhatsApp-kopplingen.' })
  })

  it('reports linked: false without touching the service client', async () => {
    const userMock = createQueuedMockSupabase()
    userMock.enqueue({ data: null }) // no active link row

    const response = await route.handler(request('/link', 'GET'), makeCtx(userMock.supabase))
    const { data } = (await response.json()) as { data: { linked: boolean } }
    expect(data).toEqual({ linked: false })
    expect(vi.mocked(createServiceClient)).not.toHaveBeenCalled()
  })
})

describe('POST /link/default-company', () => {
  const route = findRoute('POST', '/link/default-company')

  function jsonRequest(body: unknown): Request {
    return new Request('http://localhost:3000/api/extensions/ext/whatsapp-inbox/link/default-company', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  const COMPANY = '11111111-1111-4111-8111-111111111111'

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('400s on a malformed body', async () => {
    const { supabase } = createQueuedMockSupabase()
    const response = await route.handler(jsonRequest({ companyId: 'not-a-uuid' }), makeCtx(supabase))
    expect(response.status).toBe(400)
  })

  it('checks LIVE membership: the same archived filter intake applies (#2062)', async () => {
    const { supabase, enqueue, findCalls, calls } = createQueuedMockSupabase()
    enqueue({ data: { company_id: COMPANY } }) // live membership
    enqueue({ data: null }) // link update

    const response = await route.handler(jsonRequest({ companyId: COMPANY }), makeCtx(supabase))
    expect(response.status).toBe(200)
    expect(findCalls('company_members', 'select')[0][0]).toContain('companies!inner(archived_at)')
    expect(findCalls('company_members', 'is')).toContainEqual(['companies.archived_at', null])
    expect(
      calls.some(
        (c) =>
          c.table === 'company_members' &&
          c.method === 'eq' &&
          c.args[0] === 'user_id' &&
          c.args[1] === 'user-1',
      ),
    ).toBe(true)
    const [patch] = findCalls('whatsapp_phone_links', 'update')[0] as [Record<string, unknown>]
    expect(patch).toEqual({ default_company_id: COMPANY })
  })

  it('403s when the company is archived or the caller is not a member', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null }) // filtered out by the archived join

    const response = await route.handler(jsonRequest({ companyId: COMPANY }), makeCtx(supabase))
    expect(response.status).toBe(403)
    expect(findCalls('whatsapp_phone_links', 'update')).toHaveLength(0)
  })

  it('500s on a failed membership read instead of reading it as "not a member"', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ error: { message: 'connection reset' } })

    const response = await route.handler(jsonRequest({ companyId: COMPANY }), makeCtx(supabase))
    expect(response.status).toBe(500)
    expect(findCalls('whatsapp_phone_links', 'update')).toHaveLength(0)
  })

  it('clears the default without any membership check', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null }) // link update

    const response = await route.handler(jsonRequest({ companyId: null }), makeCtx(supabase))
    expect(response.status).toBe(200)
    expect(findCalls('company_members', 'select')).toHaveLength(0)
    const [patch] = findCalls('whatsapp_phone_links', 'update')[0] as [Record<string, unknown>]
    expect(patch).toEqual({ default_company_id: null })
  })
})
