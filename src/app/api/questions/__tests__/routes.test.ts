/**
 * The question list's dashboard doors: GET /api/questions and the answer,
 * close and reopen routes of one question. The rules are the core's
 * (lib/questions/app-answer.ts); these pin sign-in, the body, the role, the
 * switch and how a refusal reaches the page.
 */
import { NextResponse } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createTableMockSupabase, parseJsonResponse, type TableMockResolver } from '@/tests/helpers'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const USER = 'a0000000-0000-4000-8000-000000000001'
const QUESTION_ID = 'e0000000-0000-4000-8000-000000000001'
const FACT_ID = '60000000-0000-4000-8000-000000000001'
const TX = '10000000-0000-4000-8000-000000000001'
const QUESTION = 'Leverantören drog 4 990 kr den 3 november. Vad har ändrats?'

const user = createTableMockSupabase()
const admin = createTableMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('c0000000-0000-4000-8000-000000000001'),
  requireCompanyId: vi.fn().mockResolvedValue('c0000000-0000-4000-8000-000000000001'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: () => admin.supabase,
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { GET, POST as ASK } from '../route'
import { POST as ANSWER } from '../[id]/answer/route'
import { POST as CLOSE } from '../[id]/close/route'
import { POST as REOPEN } from '../[id]/reopen/route'

const row = (overrides: Record<string, unknown> = {}) => ({
  id: QUESTION_ID,
  status: 'open',
  close_reason: null,
  question: QUESTION,
  why: null,
  options: [
    { id: 'more', label: 'Fler licenser' },
    { id: 'annual', label: 'Årsbetalning' },
  ],
  evidence: [{ kind: 'transaction', id: TX }],
  actor_label: null,
  client: null,
  answer_option: null,
  answer_text: null,
  answered_at: null,
  answered_via: null,
  fact_id: null,
  created_at: '2026-11-19T08:00:00.000Z',
  ...overrides,
})

/** The read answers `current`; the write answers `written`. */
function questionsTable(current: unknown, written: unknown = null): TableMockResolver {
  return (calls) => (calls.some((c) => c.method === 'update') ? { data: written } : { data: current })
}

const noParams = { params: Promise.resolve({}) }
const idParams = (id: string = QUESTION_ID) => ({ params: Promise.resolve({ id }) })
const post = (path: string, body: unknown, cookie?: string) =>
  createMockRequest(`/api/questions/${QUESTION_ID}/${path}`, { method: 'POST', body, headers: cookie ? { cookie } : undefined })

interface Envelope {
  data?: unknown
  error?: { code?: string; message?: string }
}

const UNAUTHENTICATED = { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
const READ_ONLY = { ok: false, response: NextResponse.json({ error: 'Läsbehörighet' }, { status: 403 }) }

beforeEach(() => {
  vi.clearAllMocks()
  user.reset()
  admin.reset()
  vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', COMPANY)
  requireAuthMock.mockResolvedValue({ user: { id: USER }, supabase: user.supabase })
  requireWriteMock.mockResolvedValue({ ok: true })
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/questions', () => {
  it('returns 401 when unauthenticated, before reading anything', async () => {
    requireAuthMock.mockResolvedValue(UNAUTHENTICATED)
    const response = await GET(createMockRequest('/api/questions'), noParams)
    expect(response.status).toBe(401)
    expect(user.supabase.from).not.toHaveBeenCalled()
  })

  it('lists the open questions with their evidence lines, for a read-only member too', async () => {
    user.setTable('company_questions', { data: [row()] })
    user.setTable('transactions', { data: [{ id: TX, date: '2026-11-03', description: 'KORTKOP', merchant_name: 'Leverantören AB', amount: -4990, currency: 'SEK' }] })

    const { status, body } = await parseJsonResponse<Envelope>(await GET(createMockRequest('/api/questions'), noParams))

    expect(status).toBe(200)
    expect(body.data).toEqual([
      expect.objectContaining({
        question_id: QUESTION_ID,
        question: QUESTION,
        evidence: [expect.objectContaining({ kind: 'transaction', id: TX, label: 'Leverantören AB', amount: -4990, href: `/transactions?highlight=${TX}` })],
      }),
    ])
    // Reading asks for no write permission.
    expect(requireWriteMock).not.toHaveBeenCalled()
    expect(user.findCalls('company_questions', 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('answers 409 COMPANY_QUESTIONS_OFF where the list is not switched on, and reads nothing', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    const { status, body } = await parseJsonResponse<Envelope>(await GET(createMockRequest('/api/questions'), noParams))
    expect(status).toBe(409)
    expect(body.error?.code).toBe('COMPANY_QUESTIONS_OFF')
    expect(user.supabase.from).not.toHaveBeenCalled()
  })
})

describe('POST /api/questions', () => {
  const ask = (body: unknown) => createMockRequest('/api/questions', { method: 'POST', body })
  const BYRA_MEMBER = { source: 'team', role: 'member' }
  const BYRA_TEAM = { team_id: 'b0000000-0000-4000-8000-000000000001', teams: { name: 'Siffror & Co', kind: 'byra' } }
  const asked = row({ question: 'Har du kvittot till inköpet?', options: [], actor_type: 'byra_member', actor_label: 'Siffror & Co', client: null })

  /** The duplicate read finds nothing, both counts are zero, the insert answers the new row. */
  const filing: TableMockResolver = (calls) => {
    const methods = calls.map((c) => c.method)
    if (methods.includes('insert')) return { data: asked }
    if (methods.includes('maybeSingle')) return { data: null }
    return { count: 0 }
  }

  it('returns 401 when unauthenticated, before touching anything', async () => {
    requireAuthMock.mockResolvedValue(UNAUTHENTICATED)
    const response = await ASK(ask({ question: 'Har du kvittot?' }), noParams)
    expect(response.status).toBe(401)
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('returns 403 for a read-only member, before touching anything', async () => {
    requireWriteMock.mockResolvedValue(READ_ONLY)
    const response = await ASK(ask({ question: 'Har du kvittot?' }), noParams)
    expect(response.status).toBe(403)
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('returns 400 for an empty or too long question, a record of another kind and an unknown field', async () => {
    for (const body of [
      { question: '  ' },
      { question: 'x'.repeat(501) },
      { question: 'Har du kvittot?', about: { kind: 'invoice', id: TX } },
      { question: 'Har du kvittot?', about: { kind: 'transaction', id: 'nope' } },
      { question: 'Har du kvittot?', options: [] },
    ]) {
      const response = await ASK(ask(body), noParams)
      expect(response.status, JSON.stringify(body)).toBe(400)
    }
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('returns 403 COMPANY_QUESTION_ASKER_NOT_BYRA for the company\'s own people, writing nothing', async () => {
    admin.setTable('company_members', { data: { source: 'direct', role: 'owner' } })
    admin.setTable('companies', { data: BYRA_TEAM })
    admin.setTable('teams', { data: { kind: 'byra' } })
    admin.setTable('team_members', { data: null })
    admin.setTable('company_questions', filing)
    const { status, body } = await parseJsonResponse<Envelope>(await ASK(ask({ question: 'Har du kvittot?' }), noParams))
    expect(status).toBe(403)
    expect(body.error?.code).toBe('COMPANY_QUESTION_ASKER_NOT_BYRA')
    expect(admin.payloads('company_questions', 'insert')).toEqual([])
  })

  it('answers 409 where the list is not switched on', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    const { status, body } = await parseJsonResponse<Envelope>(await ASK(ask({ question: 'Har du kvittot?' }), noParams))
    expect(status).toBe(409)
    expect(body.error?.code).toBe('COMPANY_QUESTIONS_OFF')
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('files a question from a person at the accounting firm, about one bank row, and answers it as the page lists it', async () => {
    admin.setTable('company_members', { data: BYRA_MEMBER })
    admin.setTable('companies', { data: BYRA_TEAM })
    admin.setTable('teams', { data: { kind: 'byra' } })
    admin.setTable('team_members', { data: { role: 'member' } })
    admin.setTable('company_questions', filing)
    admin.setTable('transactions', {
      data: [{ id: TX, date: '2026-11-03', description: 'KORTKOP', merchant_name: 'Leverantören AB', amount: -4990, amount_sek: -4990, instructed_amount: null, currency: 'SEK' }],
    })

    const { status, body } = await parseJsonResponse<Envelope>(
      await ASK(ask({ question: 'Har du kvittot till inköpet?', about: { kind: 'transaction', id: TX } }), noParams),
    )

    expect(status).toBe(201)
    expect(body.data).toMatchObject({
      question_id: QUESTION_ID,
      question: 'Har du kvittot till inköpet?',
      asked_by: 'Siffror & Co',
      evidence: [expect.objectContaining({ kind: 'transaction', id: TX, label: 'Leverantören AB' })],
    })
    expect(admin.payloads('company_questions', 'insert')[0]).toMatchObject({
      company_id: COMPANY,
      created_by_user_id: USER,
      actor_type: 'byra_member',
      actor_label: 'Siffror & Co',
      evidence: [{ kind: 'transaction', id: TX }],
    })
    expect(admin.findCalls('company_members', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['user_id', USER],
    ])
  })
})

describe('POST /api/questions/[id]/answer', () => {
  const answered = row({ status: 'answered', answer_option: 'annual', fact_id: FACT_ID, answered_at: '2026-11-19T09:00:00.000Z', answered_via: 'app' })

  it('returns 401 when unauthenticated, before touching anything', async () => {
    requireAuthMock.mockResolvedValue(UNAUTHENTICATED)
    const response = await ANSWER(post('answer', { option_id: 'annual' }), idParams())
    expect(response.status).toBe(401)
    expect(user.supabase.from).not.toHaveBeenCalled()
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('returns 403 for a read-only member, before touching anything', async () => {
    requireWriteMock.mockResolvedValue(READ_ONLY)
    const response = await ANSWER(post('answer', { option_id: 'annual' }), idParams())
    expect(response.status).toBe(403)
    expect(user.supabase.from).not.toHaveBeenCalled()
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('returns 400 for a body with both an option and a text, with neither, and with an unknown field', async () => {
    for (const body of [{ option_id: 'annual', text: 'x' }, {}, { option_id: 'annual', extra: true }, { text: '   ' }]) {
      const response = await ANSWER(post('answer', body), idParams())
      expect(response.status, JSON.stringify(body)).toBe(400)
    }
    expect(user.supabase.from).not.toHaveBeenCalled()
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('returns 404 for a question that is not the company\'s', async () => {
    user.setTable('company_questions', { data: null })
    const { status, body } = await parseJsonResponse<Envelope>(await ANSWER(post('answer', { option_id: 'annual' }), idParams()))
    expect(status).toBe(404)
    expect(body.error?.code).toBe('COMPANY_QUESTION_NOT_FOUND')
    expect(user.payloads('agent_memory', 'insert')).toEqual([])
  })

  it('returns 404 for an id that is not a uuid, without a read', async () => {
    const { status, body } = await parseJsonResponse<Envelope>(await ANSWER(post('answer', { option_id: 'annual' }), idParams('nope')))
    expect(status).toBe(404)
    expect(body.error?.code).toBe('COMPANY_QUESTION_NOT_FOUND')
    expect(user.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 409 where the list is not switched on', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    const { status, body } = await parseJsonResponse<Envelope>(await ANSWER(post('answer', { option_id: 'annual' }), idParams()))
    expect(status).toBe(409)
    expect(body.error?.code).toBe('COMPANY_QUESTIONS_OFF')
    expect(user.supabase.from).not.toHaveBeenCalled()
  })

  it('saves the fact in the reader\'s language and answers the sentence that was saved', async () => {
    user.setTable('company_questions', { data: row() })
    user.setTable('agent_memory', { data: { id: FACT_ID } })
    admin.setTable('company_questions', questionsTable(row(), answered))

    const { status, body } = await parseJsonResponse<Envelope>(
      await ANSWER(post('answer', { option_id: 'annual' }, 'gnubok-locale=en'), idParams()),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ question_id: QUESTION_ID, fact_id: FACT_ID, fact: `${QUESTION} Answer: Årsbetalning` })
    expect(user.payloads('agent_memory', 'insert')[0]).toMatchObject({ company_id: COMPANY, created_by_user_id: USER, source: 'user_taught' })
    expect(admin.payloads('company_questions', 'update')[0]).toMatchObject({ status: 'answered', answered_by: USER, answered_via: 'app' })
  })

  it('answers 409 for a question that has already ended', async () => {
    user.setTable('company_questions', { data: row({ status: 'answered', answered_at: '2026-11-19T09:00:00.000Z' }) })
    const { status, body } = await parseJsonResponse<Envelope>(await ANSWER(post('answer', { text: 'Årsbetalning.' }), idParams()))
    expect(status).toBe(409)
    expect(body.error?.code).toBe('COMPANY_QUESTION_ALREADY_ENDED')
  })
})

describe('POST /api/questions/[id]/close', () => {
  it('returns 401 when unauthenticated and 403 for a read-only member', async () => {
    requireAuthMock.mockResolvedValue(UNAUTHENTICATED)
    expect((await CLOSE(post('close', { reason: 'dont_know' }), idParams())).status).toBe(401)
    requireAuthMock.mockResolvedValue({ user: { id: USER }, supabase: user.supabase })
    requireWriteMock.mockResolvedValue(READ_ONLY)
    expect((await CLOSE(post('close', { reason: 'dont_know' }), idParams())).status).toBe(403)
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('returns 400 for a reason the app does not close with', async () => {
    for (const body of [{}, { reason: 'settled' }, { reason: 'withdrawn' }]) {
      expect((await CLOSE(post('close', body), idParams())).status, JSON.stringify(body)).toBe(400)
    }
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('returns 404 for a question that is not the company\'s', async () => {
    admin.setTable('company_questions', { data: null })
    const { status, body } = await parseJsonResponse<Envelope>(await CLOSE(post('close', { reason: 'dont_know' }), idParams()))
    expect(status).toBe(404)
    expect(body.error?.code).toBe('COMPANY_QUESTION_NOT_FOUND')
  })

  it('answers 409 where the list is not switched on', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    const { status, body } = await parseJsonResponse<Envelope>(await CLOSE(post('close', { reason: 'dont_know' }), idParams()))
    expect(status).toBe(409)
    expect(body.error?.code).toBe('COMPANY_QUESTIONS_OFF')
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('closes the question with the reason and saves no fact', async () => {
    admin.setTable('company_questions', questionsTable(row(), row({ status: 'closed', close_reason: 'not_relevant', answered_at: '2026-11-19T09:00:00.000Z' })))
    const { status, body } = await parseJsonResponse<Envelope>(await CLOSE(post('close', { reason: 'not_relevant' }), idParams()))
    expect(status).toBe(200)
    expect(body.data).toEqual({ question_id: QUESTION_ID, close_reason: 'not_relevant' })
    expect(admin.payloads('company_questions', 'update')[0]).toMatchObject({ status: 'closed', close_reason: 'not_relevant', answered_by: USER, answered_via: 'app' })
    expect(user.findCalls('agent_memory', 'insert')).toEqual([])
  })
})

describe('POST /api/questions/[id]/reopen', () => {
  const ended = (overrides: Record<string, unknown> = {}) => ({
    id: QUESTION_ID,
    status: 'answered',
    answered_by: USER,
    answered_at: new Date(Date.now() - 60_000).toISOString(),
    answered_via: 'app',
    fact_id: FACT_ID,
    ...overrides,
  })

  it('returns 401 when unauthenticated and 403 for a read-only member', async () => {
    requireAuthMock.mockResolvedValue(UNAUTHENTICATED)
    expect((await REOPEN(post('reopen', {}), idParams())).status).toBe(401)
    requireAuthMock.mockResolvedValue({ user: { id: USER }, supabase: user.supabase })
    requireWriteMock.mockResolvedValue(READ_ONLY)
    expect((await REOPEN(post('reopen', {}), idParams())).status).toBe(403)
    expect(user.supabase.from).not.toHaveBeenCalled()
  })

  it('returns 404 for a question that is not the company\'s', async () => {
    user.setTable('company_questions', { data: null })
    const { status, body } = await parseJsonResponse<Envelope>(await REOPEN(post('reopen', {}), idParams()))
    expect(status).toBe(404)
    expect(body.error?.code).toBe('COMPANY_QUESTION_NOT_FOUND')
  })

  it('answers 409 with a Swedish sentence for an answer that can no longer be undone', async () => {
    user.setTable('company_questions', { data: ended({ answered_at: new Date(Date.now() - 11 * 60_000).toISOString() }) })
    const { status, body } = await parseJsonResponse<Envelope>(await REOPEN(post('reopen', {}), idParams()))
    expect(status).toBe(409)
    expect(body.error).toMatchObject({ code: 'COMPANY_QUESTION_UNDO_REFUSED', message: 'Svaret kan inte ångras längre.' })
    expect(admin.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 409 where the list is not switched on', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    const { status, body } = await parseJsonResponse<Envelope>(await REOPEN(post('reopen', {}), idParams()))
    expect(status).toBe(409)
    expect(body.error?.code).toBe('COMPANY_QUESTIONS_OFF')
  })

  it('opens the question again and retires the fact the answer saved', async () => {
    user.setTable('company_questions', { data: ended() })
    admin.setTable('company_questions', { data: row() })
    const { status, body } = await parseJsonResponse<Envelope>(await REOPEN(post('reopen', {}), idParams()))
    expect(status).toBe(200)
    expect(body.data).toEqual({ question_id: QUESTION_ID })
    expect(admin.payloads('company_questions', 'update')[0]).toMatchObject({ status: 'open', fact_id: null, answered_at: null })
    expect(user.payloads('agent_memory', 'update')[0]).toMatchObject({ is_active: false })
  })
})

describe('questions closed as settled at the dashboard doors', () => {
  const SETTLED_ID = 'e0000000-0000-4000-8000-000000000002'
  const NOTE = 'Betalningen på 4 990 kr är bokförd mot leverantörens faktura.'
  const settledRow = (overrides: Record<string, unknown> = {}) =>
    row({
      id: SETTLED_ID,
      status: 'closed',
      close_reason: 'settled',
      close_note: NOTE,
      close_evidence: [{ kind: 'transaction', id: TX }],
      answered_at: '2026-11-20T09:00:00.000Z',
      answered_via: 'claude',
      ...overrides,
    })
  /** Open rows for the read of open questions, settled rows for the read that filters on the close reason. */
  const questions =
    (open: unknown[], settled: unknown[]): TableMockResolver =>
    (calls) => ({ data: calls.some((c) => c.method === 'eq' && c.args[0] === 'close_reason') ? settled : open })
  const transaction = { id: TX, date: '2026-11-03', description: 'KORTKOP', merchant_name: 'Leverantören AB', amount: -4990, currency: 'SEK' }

  it('GET lists a settled question after the open ones, with its note and the records of its close as lines', async () => {
    user.setTable('company_questions', questions([row()], [settledRow()]))
    user.setTable('transactions', { data: [transaction] })

    const { status, body } = await parseJsonResponse<Envelope>(await GET(createMockRequest('/api/questions'), noParams))

    expect(status).toBe(200)
    const listed = body.data as Array<{ question_id: string; question: string; settled?: { close_note: string | null; close_evidence: unknown[]; closed_at: string | null } }>
    expect(listed.map((question) => question.question_id)).toEqual([QUESTION_ID, SETTLED_ID])
    expect(listed[0]).not.toHaveProperty('settled')
    expect(listed[1].question).toBe(QUESTION)
    expect(listed[1].settled).toEqual({
      close_note: NOTE,
      close_evidence: [expect.objectContaining({ kind: 'transaction', id: TX, found: true, label: 'Leverantören AB', amount: -4990, href: `/transactions?highlight=${TX}` })],
      closed_at: '2026-11-20T09:00:00.000Z',
    })
    // A read-only member reads them too, and every read is of this company.
    expect(requireWriteMock).not.toHaveBeenCalled()
    for (const filters of [user.findCalls('company_questions', 'eq'), user.findCalls('transactions', 'eq')]) {
      expect(filters).toContainEqual(['company_id', COMPANY])
    }
  })

  it('GET lists a question settled without a note and without records with neither', async () => {
    user.setTable('company_questions', questions([], [settledRow({ close_note: null, close_evidence: [] })]))

    const { body } = await parseJsonResponse<Envelope>(await GET(createMockRequest('/api/questions'), noParams))

    expect(body.data).toEqual([expect.objectContaining({ question_id: SETTLED_ID, settled: { close_note: null, close_evidence: [], closed_at: '2026-11-20T09:00:00.000Z' } })])
  })

  it('the close route takes neither a note nor records, and writes neither', async () => {
    for (const body of [
      { reason: 'dont_know', note: NOTE },
      { reason: 'dont_know', evidence: [`transaction:${TX}`] },
      { reason: 'not_relevant', note: NOTE, evidence: [{ kind: 'transaction', id: TX }] },
    ]) {
      expect((await CLOSE(post('close', body), idParams())).status, JSON.stringify(body)).toBe(400)
    }
    expect(admin.supabase.from).not.toHaveBeenCalled()

    admin.setTable('company_questions', questionsTable(row(), row({ status: 'closed', close_reason: 'dont_know', answered_at: '2026-11-19T09:00:00.000Z' })))
    expect((await CLOSE(post('close', { reason: 'dont_know' }), idParams())).status).toBe(200)
    const payload = admin.payloads('company_questions', 'update')[0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('close_note')
    expect(payload).not.toHaveProperty('close_evidence')
  })
})

