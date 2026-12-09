/**
 * GET /api/v1/companies/:companyId/questions and
 * POST /api/v1/companies/:companyId/questions/:id/answer
 *
 * The question list over REST for the person answering it. These pin the
 * key, the scopes and the role caps (a viewer reads and never answers, the
 * invoicing role reaches neither), the paging and the shape of a question,
 * and that an answer goes through the same core as the app's own page.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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
import { decodeDefaultCursor, encodeDefaultCursor } from '@/lib/api/v1/pagination'
import { eventBus } from '@/lib/events'
import { createTableMockSupabase, type TableMockResolver, type TableMockResult } from '@/tests/helpers'
import { GET as LIST } from '../route'
import { POST as ANSWER } from '../[id]/answer/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'c0000000-0000-4000-8000-000000000001'
const USER_ID = 'a0000000-0000-4000-8000-000000000001'
const QUESTION_ID = 'e0000000-0000-4000-8000-000000000001'
const FACT_ID = '60000000-0000-4000-8000-000000000001'
const TX = '10000000-0000-4000-8000-000000000001'
const QUESTION = 'Leverantören drog 4 990 kr den 3 november. Vad har ändrats?'
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/questions`
const listParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }
const answerParams = (id: string = QUESTION_ID) => ({ params: Promise.resolve({ companyId: COMPANY_ID, id }) })

const member = (role: string): TableMockResult => ({ data: { company_id: COMPANY_ID, role }, error: null })

function key(scopes: string[], extra: Record<string, unknown> = {}) {
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'key-1',
    apiKeyName: 'Accounted',
    client: 'native_app',
    scopes,
    mode: 'live',
    allowedCompanyIds: null,
    readOnlyCompanyIds: null,
    unattendedCommitLimit: null,
    ...extra,
  })
}

function row(n: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `e000000${n}-0000-4000-8000-000000000001`,
    status: 'open',
    close_reason: null,
    close_note: null,
    close_evidence: [],
    question: `${QUESTION} (${n})`,
    why: null,
    options: [
      { id: 'more', label: 'Fler licenser' },
      { id: 'annual', label: 'Årsbetalning' },
    ],
    evidence: [{ kind: 'transaction', id: TX }],
    actor_label: 'Claude (Anthropic)',
    client: 'claude',
    answer_option: null,
    answer_text: null,
    answered_at: null,
    answered_via: null,
    fact_id: null,
    created_at: `2026-11-1${n}T08:00:00.000Z`,
    ...overrides,
  }
}

function client(tables: Record<string, TableMockResult | TableMockResult[] | TableMockResolver>, role = 'owner') {
  const mock = createTableMockSupabase({ company_members: member(role), ...tables })
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

const get = (url: string) => new Request(url, { headers: { Authorization: 'Bearer test-fixture-not-a-real-key' } })

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${BASE}/${QUESTION_ID}/answer`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'abcd1234-1111-4abc-8def-1234567890ab',
      ...headers,
    },
    body: JSON.stringify(body),
  })

/** The question read answers `current`; the answering update answers `written`. */
function questionsTable(current: unknown, written: unknown = null): TableMockResolver {
  return (calls) => (calls.some((c) => c.method === 'update') ? { data: written } : { data: current })
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', COMPANY_ID)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET .../questions', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    client({})
    expect((await LIST(get(BASE), listParams)).status).toBe(401)
  })

  it('403 INSUFFICIENT_SCOPE for a key without questions:read', async () => {
    key(['agent:read', 'reports:read'])
    const mock = client({ company_questions: { data: [] } })
    const res = await LIST(get(BASE), listParams)
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('INSUFFICIENT_SCOPE')
    expect(mock.tables()).not.toContain('company_questions')
  })

  it('400 for an unknown status', async () => {
    key(['questions:read'])
    const mock = client({ company_questions: { data: [] } })
    const res = await LIST(get(`${BASE}?status=pending`), listParams)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    expect(mock.tables()).not.toContain('company_questions')
  })

  it('404 for a company the key user is not a member of', async () => {
    key(['questions:read'])
    const mock = createTableMockSupabase({ company_members: { data: null }, company_questions: { data: [row(1)] } })
    mockServiceClient.mockReturnValue(mock.supabase)
    expect((await LIST(get(BASE), listParams)).status).toBe(404)
    expect(mock.tables()).not.toContain('company_questions')
  })

  it('403 for the invoicing role, whatever scopes the key holds', async () => {
    key(['questions:read'])
    const mock = client({ company_questions: { data: [row(1)] } }, 'invoicer')
    const res = await LIST(get(BASE), listParams)
    expect(res.status).toBe(403)
    expect((await res.json()).error.details.code).toBe('ROLE_SCOPE_LIMITED')
    expect(mock.tables()).not.toContain('company_questions')
  })

  it('409 COMPANY_QUESTIONS_OFF for a company the list is not switched on for', async () => {
    key(['questions:read'])
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    client({ company_questions: { data: [row(1)] } })
    const res = await LIST(get(BASE), listParams)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('COMPANY_QUESTIONS_OFF')
  })

  it('lists newest first with who asked, the evidence lines and how each ended, paging by cursor', async () => {
    key(['questions:read'])
    const answered = row(2, {
      status: 'answered',
      answer_option: 'annual',
      answered_at: '2026-11-13T09:00:00.000Z',
      answered_via: 'app',
      fact_id: FACT_ID,
    })
    const mock = client(
      {
        company_questions: { data: [row(3), answered, row(1)] },
        transactions: {
          data: [{ id: TX, date: '2026-11-03', description: 'KORTKÖP', merchant_name: 'Programvaran AB', amount: -4990, currency: 'SEK' }],
        },
      },
      'viewer',
    )

    const res = await LIST(get(`${BASE}?limit=2`), listParams)

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toHaveLength(2)
    expect(body.data[0]).toEqual({
      question_id: row(3).id,
      status: 'open',
      question: row(3).question,
      why: null,
      options: row(3).options,
      asked_by: 'Claude (Anthropic)',
      created_at: row(3).created_at,
      evidence: [
        { kind: 'transaction', record_id: TX, found: true, date: '2026-11-03', label: 'Programvaran AB', detail: null, amount: -4990, currency: 'SEK' },
      ],
      answer: null,
      close_reason: null,
      ended_at: null,
    })
    expect(body.data[1]).toMatchObject({
      question_id: answered.id,
      status: 'answered',
      answer: { option_id: 'annual', option_label: 'Årsbetalning', text: null },
      ended_at: '2026-11-13T09:00:00.000Z',
    })
    expect(decodeDefaultCursor(body.meta.next_cursor)).toEqual({ ts: answered.created_at, id: answered.id })

    // Newest first, one row more than the page to know whether another follows.
    const order = mock.findCalls('company_questions', 'order').map((args) => args[0])
    expect(order).toEqual(['created_at', 'id'])
    expect(mock.findCall('company_questions', 'limit')).toEqual([3])
    expect(mock.findCall('company_questions', 'eq')).toEqual(['company_id', COMPANY_ID])
    // Open, or ended in the last 90 days.
    expect(String(mock.findCall('company_questions', 'or')?.[0])).toMatch(/^and\(or\(status\.eq\.open,answered_at\.gte\./)
  })

  it('starts after the cursor and filters by status', async () => {
    key(['questions:read'])
    const mock = client({ company_questions: { data: [] }, transactions: { data: [] } })
    const cursor = encodeDefaultCursor({ created_at: '2026-11-12T08:00:00.000Z', id: QUESTION_ID })

    const res = await LIST(get(`${BASE}?status=answered&cursor=${cursor}`), listParams)

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toEqual([])
    expect(body.meta.next_cursor ?? null).toBeNull()
    const eqs = mock.findCalls('company_questions', 'eq')
    expect(eqs).toContainEqual(['status', 'answered'])
    expect(mock.findCall('company_questions', 'gte')?.[0]).toBe('answered_at')
    expect(mock.findCall('company_questions', 'or')?.[0]).toBe(
      `and(or(created_at.lt.2026-11-12T08:00:00.000Z,and(created_at.eq.2026-11-12T08:00:00.000Z,id.lt.${QUESTION_ID})))`,
    )
  })
})

describe('POST .../questions/:id/answer', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    client({})
    expect((await ANSWER(post({ option_id: 'more' }), answerParams())).status).toBe(401)
  })

  it('403 INSUFFICIENT_SCOPE for a key holding questions:read only', async () => {
    key(['questions:read'])
    const mock = client({ company_questions: questionsTable(row(1, { id: QUESTION_ID })) })
    const res = await ANSWER(post({ option_id: 'more' }), answerParams())
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('INSUFFICIENT_SCOPE')
    expect(mock.tables()).not.toContain('agent_memory')
  })

  it('403 for a viewer, who reads the questions and never answers them', async () => {
    key(['questions:read', 'questions:write'])
    const mock = client({ company_questions: questionsTable(row(1, { id: QUESTION_ID })) }, 'viewer')
    const res = await ANSWER(post({ option_id: 'more' }), answerParams())
    expect(res.status).toBe(403)
    expect((await res.json()).error.details.code).toBe('ROLE_READ_ONLY')
    expect(mock.tables()).not.toContain('agent_memory')
  })

  it('403 for the invoicing role', async () => {
    key(['questions:write'])
    const mock = client({ company_questions: questionsTable(row(1, { id: QUESTION_ID })) }, 'invoicer')
    const res = await ANSWER(post({ option_id: 'more' }), answerParams())
    expect(res.status).toBe(403)
    expect((await res.json()).error.details.code).toBe('ROLE_SCOPE_LIMITED')
    expect(mock.tables()).not.toContain('agent_memory')
  })

  it('403 for a service account key: an answer is a person\'s own', async () => {
    key(['questions:write'], { serviceAccount: { id: 'sa-1', name: 'Integration', companyId: COMPANY_ID } })
    const mock = client({ company_questions: questionsTable(row(1, { id: QUESTION_ID })) })
    const res = await ANSWER(post({ option_id: 'more' }), answerParams())
    expect(res.status).toBe(403)
    expect((await res.json()).error.details.code).toBe('PERSON_KEY_REQUIRED')
    expect(mock.tables()).not.toContain('agent_memory')
  })

  it('400 for both an option and a text, for neither, and for an unknown field', async () => {
    key(['questions:write'])
    for (const body of [{ option_id: 'more', text: 'Fler licenser' }, {}, { option_id: 'more', document_id: TX }]) {
      const mock = client({ company_questions: questionsTable(row(1, { id: QUESTION_ID })) })
      const res = await ANSWER(post(body), answerParams())
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
      expect(mock.tables()).not.toContain('agent_memory')
    }
  })

  it('400 without an Idempotency-Key', async () => {
    key(['questions:write'])
    const mock = client({ company_questions: questionsTable(row(1, { id: QUESTION_ID })) })
    const request = new Request(`${BASE}/${QUESTION_ID}/answer`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ option_id: 'more' }),
    })
    expect((await ANSWER(request, answerParams())).status).toBe(400)
    expect(mock.tables()).not.toContain('agent_memory')
  })

  it('404 for a question that is not the company\'s', async () => {
    key(['questions:write'])
    const mock = client({ company_questions: questionsTable(null) })
    const res = await ANSWER(post({ option_id: 'more' }), answerParams())
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('COMPANY_QUESTION_NOT_FOUND')
    expect(mock.tables()).not.toContain('agent_memory')
  })

  it('409 for a question that already ended', async () => {
    key(['questions:write'])
    const mock = client({
      company_questions: questionsTable(row(1, { id: QUESTION_ID, status: 'closed', close_reason: 'dont_know', answered_at: '2026-11-12T09:00:00.000Z' })),
    })
    const res = await ANSWER(post({ option_id: 'more' }), answerParams())
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('COMPANY_QUESTION_ALREADY_ENDED')
    expect(mock.tables()).not.toContain('agent_memory')
  })

  it('answers with an option: saves the fact as the person\'s own and marks the question answered through the api door', async () => {
    key(['questions:read', 'questions:write'])
    const open = row(1, { id: QUESTION_ID, question: QUESTION })
    const answeredRow = { ...open, status: 'answered', answer_option: 'more', answered_at: '2026-11-19T09:12:00.000Z', answered_via: 'api', fact_id: FACT_ID }
    const mock = client({
      company_questions: questionsTable(open, answeredRow),
      agent_memory: { data: { id: FACT_ID } },
    })

    const res = await ANSWER(post({ option_id: 'more' }), answerParams())

    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      question_id: QUESTION_ID,
      status: 'answered',
      answered_at: '2026-11-19T09:12:00.000Z',
      fact_id: FACT_ID,
      fact: `${QUESTION} Svar: Fler licenser`,
    })
    expect(mock.payloads('agent_memory', 'insert')[0]).toMatchObject({
      company_id: COMPANY_ID,
      content: `${QUESTION} Svar: Fler licenser`,
      source: 'user_taught',
      source_ref: `question:${QUESTION_ID}`,
      created_by_user_id: USER_ID,
    })
    expect(mock.payloads('company_questions', 'update')[0]).toMatchObject({
      status: 'answered',
      answer_option: 'more',
      fact_id: FACT_ID,
      answered_by: USER_ID,
      answered_via: 'api',
    })
  })

  it('answers in the person\'s own words, in English when asked', async () => {
    key(['questions:write'])
    const open = row(1, { id: QUESTION_ID, question: QUESTION })
    const answeredRow = { ...open, status: 'answered', answer_text: 'Two new seats', answered_at: '2026-11-19T09:12:00.000Z', answered_via: 'api', fact_id: FACT_ID }
    const mock = client({
      company_questions: questionsTable(open, answeredRow),
      agent_memory: { data: { id: FACT_ID } },
    })

    const res = await ANSWER(post({ text: 'Two new seats', locale: 'en' }), answerParams())

    expect(res.status).toBe(200)
    expect((await res.json()).data.fact).toBe(`${QUESTION} Answer: Two new seats`)
    expect(mock.payloads('company_questions', 'update')[0]).toMatchObject({ answer_option: null, answer_text: 'Two new seats' })
  })
})
