/**
 * The received-mail history through the v1 door of the operation registry
 * (src/lib/operations/inbox-inbound-mail.ts via lib/operations/v1.ts):
 *   GET /api/v1/companies/:companyId/inbox-items/inbound-mail
 *
 * The read itself (lib/inkorg/inbound-mail-history.ts) is the Inkorg panel's
 * and has its tests there; here the door: the key, its scope, the company,
 * the request contract and the answer's shape.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createTableMockSupabase } from '@/tests/helpers'
import { GET as listInboundMail } from '../inbound-mail/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

function makeClient(byTable: Parameters<typeof createTableMockSupabase>[0]) {
  const mock = createTableMockSupabase(byTable)
  return { ...mock.supabase, findCalls: mock.findCalls }
}

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INBOX_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ITEM_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const MEMBER = { data: { company_id: COMPANY_ID, role: 'member' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/inbox-items/inbound-mail`

/** A mail whose one attachment was already in the inbox: it arrived and filed nothing new. */
const DUPLICATE_MAIL = {
  event_id: 'evt-1',
  correlation_id: 'mail-1',
  occurred_at: '2026-11-28T09:14:03Z',
  payload: {
    inbox_id: INBOX_ID,
    tags: [],
    unknown_tag_count: 0,
    kind_hint: null,
    tag_conflict: false,
    outcome: 'attachments',
    attachment_count: 1,
    inbox_item_id: null,
    attachments: [{ id: 'att-1', outcome: 'duplicate', inbox_item_id: ITEM_ID, reason: 'duplicate_content' }],
  },
}

function request(url: string): Request {
  return new Request(url, { headers: { Authorization: 'Bearer test-fixture-not-a-real-key' } })
}

const companyParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }
const list = (query = '') => listInboundMail(request(`${BASE}${query}`), companyParams)

function useKey(scopes: string[]) {
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes,
    mode: 'live',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  useKey(['documents:read'])
})

describe('GET /api/v1/companies/:companyId/inbox-items/inbound-mail', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await list()).status).toBe(401)
  })

  it('403 without documents:read', async () => {
    useKey(['reports:read'])
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await list()).status).toBe(403)
  })

  it('404 for a company the key does not reach, without reading the history', async () => {
    const client = makeClient({ company_members: { data: null, error: null } })
    mockServiceClient.mockReturnValue(client)
    expect((await list()).status).toBe(404)
    expect(client.findCalls('processing_history', 'select')).toEqual([])
  })

  it('400 on a window out of range or an unknown parameter', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await list('?days=0')).status).toBe(400)
    expect((await list('?days=366')).status).toBe(400)
    expect((await list('?days=1.5')).status).toBe(400)
    expect((await list('?sender=x')).status).toBe(400)
  })

  it('lists the company\'s received mails, a duplicate naming the item that already holds the file', async () => {
    const client = makeClient({
      company_members: MEMBER,
      processing_history: { data: [DUPLICATE_MAIL], error: null },
      company_inboxes: { data: [{ id: INBOX_ID, local_part: 'exempel-ab-x7f2', status: 'active' }], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await list('?days=7')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.days).toBe(7)
    expect(body.data.has_more).toBe(false)
    expect(body.data.mails).toEqual([
      {
        event_id: 'evt-1',
        email_id: 'mail-1',
        occurred_at: '2026-11-28T09:14:03Z',
        inbox_id: INBOX_ID,
        inbox_local_part: 'exempel-ab-x7f2',
        inbox_status: 'active',
        tags: [],
        unknown_tag_count: 0,
        kind_hint: null,
        tag_conflict: false,
        outcome: 'attachments',
        attachment_count: 1,
        inbox_item_id: null,
        attachments: [
          { attachment_id: 'att-1', outcome: 'duplicate', inbox_item_id: ITEM_ID, pending_operation_id: null, reason: 'duplicate_content', mime: null },
        ],
      },
    ])
    expect(client.findCalls('processing_history', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', COMPANY_ID],
        ['event_type', 'InboundMailReceived'],
      ]),
    )
    expect(client.findCalls('company_inboxes', 'eq')).toEqual([['company_id', COMPANY_ID]])
  })
})
