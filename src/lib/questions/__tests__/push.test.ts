/**
 * A filed question reaching the phones (pushFiledQuestion): who is notified,
 * what the notification carries, the switch, and the tokens Expo no longer
 * knows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import { pushFiledQuestion, questionAppLink } from '../push'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const QUESTION = 'e0000000-0000-4000-8000-000000000001'
const OWNER = 'a0000000-0000-4000-8000-000000000001'
const MEMBER = 'a0000000-0000-4000-8000-000000000002'
const VIEWER = 'a0000000-0000-4000-8000-000000000003'
const CONSULTANT = 'a0000000-0000-4000-8000-000000000004'
const ON = { PUSH_NOTIFICATIONS: 'expo' }

const payload = (userId: string | null = OWNER) => ({
  questionId: QUESTION,
  status: 'open' as const,
  createdAt: '2026-12-09T08:00:00.000Z',
  userId,
  companyId: COMPANY,
})

const members: TableMockResult = {
  data: [
    { user_id: OWNER, role: 'owner', source: 'direct' },
    { user_id: MEMBER, role: 'member', source: 'direct' },
    { user_id: VIEWER, role: 'viewer', source: 'direct' },
    { user_id: CONSULTANT, role: 'admin', source: 'team' },
  ],
}

function service(question: Record<string, unknown> | null, tokens: Array<{ user_id: string; token: string }>) {
  return createTableMockSupabase({
    company_questions: { data: question },
    company_members: members,
    device_push_tokens: (calls) => (calls.some((c) => c.method === 'delete') ? { data: null } : { data: tokens.map((t) => ({ ...t, api_key_id: null })) }),
    api_keys: { data: [] },
    user_preferences: { data: [{ user_id: MEMBER, locale: 'en' }] },
  })
}

function expoAnswering(tickets: unknown[]) {
  return vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: tickets }), { status: 200 }))
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('pushFiledQuestion', () => {
  it('sends nothing and reads nothing where no push service is configured', async () => {
    const mock = service({ id: QUESTION, actor_type: 'mcp_oauth', created_by_user_id: OWNER }, [])
    const fetchMock = vi.fn()
    expect(await pushFiledQuestion(payload(), { service: mock.supabase as never, env: {}, fetch: fetchMock })).toEqual({ sent: 0, failed: 0, dropped: 0 })
    expect(mock.tables()).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('notifies the company\'s own members who keep the books, generically, in each reader\'s language', async () => {
    const mock = service({ id: QUESTION, actor_type: 'mcp_oauth', created_by_user_id: OWNER }, [
      { user_id: OWNER, token: 'ExponentPushToken[owner]' },
      { user_id: MEMBER, token: 'ExponentPushToken[member]' },
    ])
    const fetchMock = expoAnswering([{ status: 'ok' }, { status: 'ok' }])

    const result = await pushFiledQuestion(payload(), { service: mock.supabase as never, env: ON, fetch: fetchMock })

    expect(result).toEqual({ sent: 2, failed: 0, dropped: 0 })
    // The viewer and the accounting firm's consultant are not asked; an agent's
    // question also reaches the person its key acts for.
    expect(mock.findCall('device_push_tokens', 'in')).toEqual(['user_id', [OWNER, MEMBER]])
    const sent = JSON.parse(fetchMock.mock.calls[0]![1].body)
    expect(sent).toEqual([
      {
        to: 'ExponentPushToken[owner]',
        body: 'Du har en ny fråga om bokföringen',
        sound: 'default',
        data: { url: `se.accounted.app:/questions/${QUESTION}`, company_id: COMPANY },
      },
      {
        to: 'ExponentPushToken[member]',
        body: 'You have a new question about your books',
        sound: 'default',
        data: { url: questionAppLink(QUESTION), company_id: COMPANY },
      },
    ])
    expect(mock.findCalls('company_questions', 'eq')).toEqual([
      ['id', QUESTION],
      ['company_id', COMPANY],
    ])
  })

  it('says the accounting firm asks on a question a person there filed, and never tells the asker', async () => {
    const mock = service({ id: QUESTION, actor_type: 'byra_member', created_by_user_id: OWNER }, [{ user_id: MEMBER, token: 'ExponentPushToken[member]' }])
    const fetchMock = expoAnswering([{ status: 'ok' }])

    await pushFiledQuestion(payload(OWNER), { service: mock.supabase as never, env: ON, fetch: fetchMock })

    expect(mock.findCall('device_push_tokens', 'in')).toEqual(['user_id', [MEMBER]])
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)[0].body).toBe('Your accounting firm has a question')
  })

  it('drops the tokens Expo reports as no longer registered', async () => {
    const mock = service({ id: QUESTION, actor_type: 'mcp_oauth', created_by_user_id: OWNER }, [
      { user_id: OWNER, token: 'ExponentPushToken[gone]' },
      { user_id: MEMBER, token: 'ExponentPushToken[member]' },
    ])
    const fetchMock = expoAnswering([{ status: 'error', details: { error: 'DeviceNotRegistered' } }, { status: 'ok' }])

    const result = await pushFiledQuestion(payload(), { service: mock.supabase as never, env: ON, fetch: fetchMock })

    expect(result).toEqual({ sent: 1, failed: 1, dropped: 1 })
    expect(mock.findCalls('device_push_tokens', 'in')).toContainEqual(['token', ['ExponentPushToken[gone]']])
  })

  it('sends nothing when nobody has a phone registered, or the question is not the company\'s', async () => {
    const fetchMock = vi.fn()
    const none = service({ id: QUESTION, actor_type: 'mcp_oauth', created_by_user_id: OWNER }, [])
    expect(await pushFiledQuestion(payload(), { service: none.supabase as never, env: ON, fetch: fetchMock })).toEqual({ sent: 0, failed: 0, dropped: 0 })
    const missing = service(null, [{ user_id: OWNER, token: 'ExponentPushToken[owner]' }])
    expect(await pushFiledQuestion(payload(), { service: missing.supabase as never, env: ON, fetch: fetchMock })).toEqual({ sent: 0, failed: 0, dropped: 0 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends one question to at most 100 phones, one request to Expo', async () => {
    const people = Array.from({ length: 15 }, (_, i) => `a1000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    const tokens = people.flatMap((userId, i) => Array.from({ length: 10 }, (_, j) => ({ user_id: userId, token: `ExponentPushToken[p${i}d${j}]`, api_key_id: null })))
    const mock = createTableMockSupabase({
      company_questions: { data: { id: QUESTION, actor_type: 'mcp_oauth', created_by_user_id: OWNER } },
      company_members: { data: people.map((userId) => ({ user_id: userId, role: 'member', source: 'direct' })) },
      device_push_tokens: { data: tokens },
      api_keys: { data: [] },
      user_preferences: { data: [] },
    })
    const fetchMock = expoAnswering(Array.from({ length: 100 }, () => ({ status: 'ok' })))

    const result = await pushFiledQuestion(payload(), { service: mock.supabase as never, env: ON, fetch: fetchMock })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toHaveLength(100)
    expect(result.sent).toBe(100)
  })

  it('never throws when a read fails', async () => {
    const mock = createTableMockSupabase({ company_questions: { error: { message: 'boom', code: 'XX000' } } })
    await expect(pushFiledQuestion(payload(), { service: mock.supabase as never, env: ON, fetch: vi.fn() })).resolves.toEqual({ sent: 0, failed: 0, dropped: 0 })
  })
})
