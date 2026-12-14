/**
 * Route tests for the company-link endpoints: a number linked to the active
 * company for someone with no login (a byrå's customer). Authentication and
 * the bookkeeper gate are the dispatcher's (requireWrite); the handlers scope
 * every read and write to ctx.companyId.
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
import { MAX_COMPANY_CODES_PER_HOUR } from '@/extensions/general/whatsapp-inbox/lib/linking'

const LINK_ID = 'b0000000-0000-4000-8000-000000000001'

function findRoute(method: string, path: string) {
  return testRoutes(whatsappInboxExtension).find((r) => r.method === method && r.path === path)!
}

function makeCtx(): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'whatsapp-inbox',
    supabase: {},
  } as unknown as ExtensionContext
}

function request(path: string, method = 'POST', body?: unknown): Request {
  return new Request(`http://localhost:3000/api/extensions/ext/whatsapp-inbox${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  })
}

const originalEnv = { ...process.env }

beforeEach(() => {
  vi.clearAllMocks()
  process.env.WHATSAPP_ACCESS_TOKEN = 'token'
  process.env.WHATSAPP_PHONE_NUMBER_ID = 'pnid'
  process.env.WHATSAPP_PUBLIC_NUMBER = '+46 70 000 00 00'
  process.env.WHATSAPP_PHONE_HASH_KEY = 'test-pepper'
})

afterEach(() => {
  process.env = { ...originalEnv }
})

describe('company-link routes', () => {
  it('are refused to anyone but a bookkeeper of the company', () => {
    for (const [method, path] of [
      ['POST', '/company-link/start'],
      ['GET', '/company-link'],
      ['POST', '/company-link/revoke'],
    ] as const) {
      expect(findRoute(method, path)).toMatchObject({ requireWrite: true })
    }
  })
})

describe('POST /company-link/start', () => {
  const route = findRoute('POST', '/company-link/start')

  it('mints a code for the active company and returns the wa.me link', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ count: 0 })
    enqueue({ data: null, error: null })
    vi.mocked(createServiceClient).mockReturnValue(supabase as never)

    const response = await route.handler(request('/company-link/start'), makeCtx())
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as { data: { code: string; waLink: string | null } }
    expect(data.code).toMatch(/^AC-[A-Z2-9]{10}$/)
    expect(data.waLink).toBe(`https://wa.me/46700000000?text=${encodeURIComponent(data.code)}`)

    const [row] = findCall('whatsapp_link_codes', 'insert') as [Record<string, unknown>]
    expect(row).toMatchObject({ user_id: 'user-1', company_id: 'company-1' })
  })

  it('answers 429 past the hourly cap', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ count: MAX_COMPANY_CODES_PER_HOUR })
    vi.mocked(createServiceClient).mockReturnValue(supabase as never)

    const response = await route.handler(request('/company-link/start'), makeCtx())
    expect(response.status).toBe(429)
  })

  it('answers 503 when the channel is not configured', async () => {
    delete process.env.WHATSAPP_ACCESS_TOKEN
    const response = await route.handler(request('/company-link/start'), makeCtx())
    expect(response.status).toBe(503)
    expect(createServiceClient).not.toHaveBeenCalled()
  })
})

describe('GET /company-link', () => {
  const route = findRoute('GET', '/company-link')

  it('lists the active numbers of the active company only', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({
      data: [
        {
          id: LINK_ID,
          phone_masked: '+46 70 *** ** 67',
          wa_profile_name: 'Kund',
          verified_at: '2026-12-14T10:00:00.000Z',
          last_message_at: null,
          muted_at: null,
          created_by: 'user-1',
        },
      ],
      error: null,
    })
    enqueue({ data: { role: 'owner' } }) // the maker still keeps the books here
    vi.mocked(createServiceClient).mockReturnValue(supabase as never)

    const response = await route.handler(request('/company-link', 'GET'), makeCtx())
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as { data: { links: unknown[] } }
    expect(data.links).toEqual([
      {
        id: LINK_ID,
        phoneMasked: '+46 70 *** ** 67',
        profileName: 'Kund',
        verifiedAt: '2026-12-14T10:00:00.000Z',
        lastMessageAt: null,
        muted: false,
        stopped: false,
      },
    ])
    expect(
      calls.some((c) => c.table === 'whatsapp_phone_links' && c.method === 'eq' && c.args[0] === 'company_id' && c.args[1] === 'company-1'),
    ).toBe(true)
  })

  it('shows a link as stopped once the member who made it no longer keeps the books here', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        {
          id: LINK_ID,
          phone_masked: '+46 70 *** ** 67',
          wa_profile_name: null,
          verified_at: '2026-12-14T10:00:00.000Z',
          last_message_at: null,
          muted_at: null,
          created_by: 'user-2',
        },
      ],
      error: null,
    })
    enqueue({ data: null }) // user-2 is no longer a member
    vi.mocked(createServiceClient).mockReturnValue(supabase as never)

    const response = await route.handler(request('/company-link', 'GET'), makeCtx())
    const { data } = (await response.json()) as { data: { links: Array<{ stopped: boolean }> } }
    expect(data.links[0].stopped).toBe(true)
  })

  it('answers 500 when the numbers cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    vi.mocked(createServiceClient).mockReturnValue(supabase as never)

    const response = await route.handler(request('/company-link', 'GET'), makeCtx())
    expect(response.status).toBe(500)
  })
})

describe('POST /company-link/revoke', () => {
  const route = findRoute('POST', '/company-link/revoke')

  it('answers 400 without a link id', async () => {
    const response = await route.handler(request('/company-link/revoke', 'POST', { linkId: 'nope' }), makeCtx())
    expect(response.status).toBe(400)
  })

  it('revokes the number, scoped to the active company', async () => {
    const { supabase, enqueue, findCall, calls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: LINK_ID }], error: null })
    vi.mocked(createServiceClient).mockReturnValue(supabase as never)

    const response = await route.handler(request('/company-link/revoke', 'POST', { linkId: LINK_ID }), makeCtx())
    expect(response.status).toBe(200)
    const [patch] = findCall('whatsapp_phone_links', 'update') as [Record<string, unknown>]
    expect(patch.revoked_at).toBeTruthy()
    expect(
      calls.some((c) => c.table === 'whatsapp_phone_links' && c.method === 'eq' && c.args[0] === 'company_id' && c.args[1] === 'company-1'),
    ).toBe(true)
  })

  it('answers 404 for a number not linked to the company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [], error: null })
    vi.mocked(createServiceClient).mockReturnValue(supabase as never)

    const response = await route.handler(request('/company-link/revoke', 'POST', { linkId: LINK_ID }), makeCtx())
    expect(response.status).toBe(404)
  })
})
