import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { resolveSupportConversation, SUPPORT_INTENT_ID } from '../conversation'
import { checkSupportRateLimit } from '../rate-limit'

const serviceRpc = vi.fn()
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({ rpc: serviceRpc }) }))

const mock = createQueuedMockSupabase()
const supabase = mock.supabase as unknown as SupabaseClient

const USER = 'user-1'
const COMPANY = 'company-1'
const CONVERSATION = '11111111-2222-4333-8444-555555555555'

beforeEach(() => mock.reset())

describe('resolveSupportConversation', () => {
  it('creates a support conversation, archived, titled by the question and bound to the page', async () => {
    mock.enqueue({ data: { id: CONVERSATION } })
    const result = await resolveSupportConversation(supabase, USER, COMPANY, null, '  Var  skapar jag\nen faktura? ', '/invoices')
    expect(result).toEqual({ ok: true, conversationId: CONVERSATION, created: true })
    expect(mock.findCall('agent_conversations', 'insert')).toEqual([
      {
        company_id: COMPANY,
        user_id: USER,
        intent_id: SUPPORT_INTENT_ID,
        context_ref: 'page:/invoices',
        title: 'Var skapar jag en faktura?',
        // Kept out of the chat's own list, which shows every unarchived conversation.
        archived: true,
      },
    ])
  })

  it('cuts a long first question to a title', async () => {
    mock.enqueue({ data: { id: CONVERSATION } })
    await resolveSupportConversation(supabase, USER, COMPANY, undefined, 'a'.repeat(300))
    const [row] = mock.findCall('agent_conversations', 'insert') as [{ title: string; context_ref: string | null }]
    expect(row.title).toHaveLength(80)
    expect(row.context_ref).toBeNull()
  })

  it('resumes the user\'s own support conversation in this company', async () => {
    mock.enqueue({ data: { id: CONVERSATION, user_id: USER, company_id: COMPANY, intent_id: SUPPORT_INTENT_ID } })
    expect(await resolveSupportConversation(supabase, USER, COMPANY, CONVERSATION, 'Och sen?')).toEqual({
      ok: true,
      conversationId: CONVERSATION,
      created: false,
    })
    expect(mock.findCall('agent_conversations', 'insert')).toBeUndefined()
  })

  it.each([
    ['a missing conversation', null],
    ['a colleague\'s conversation', { id: CONVERSATION, user_id: 'user-2', company_id: COMPANY, intent_id: SUPPORT_INTENT_ID }],
    ['another company\'s conversation', { id: CONVERSATION, user_id: USER, company_id: 'company-2', intent_id: SUPPORT_INTENT_ID }],
    ['a chat conversation', { id: CONVERSATION, user_id: USER, company_id: COMPANY, intent_id: 'general.help' }],
  ])('answers not found for %s', async (_name, row) => {
    mock.enqueue({ data: row })
    expect(await resolveSupportConversation(supabase, USER, COMPANY, CONVERSATION, 'Hej')).toEqual({
      ok: false,
      reason: 'not_found',
    })
  })

  it('throws when the conversation cannot be created', async () => {
    mock.enqueue({ data: null, error: { message: 'insert refused' } })
    await expect(resolveSupportConversation(supabase, USER, COMPANY, null, 'Hej')).rejects.toBeTruthy()
  })
})

describe('checkSupportRateLimit', () => {
  /**
   * `sharedToday`: the AI calls the user's shared day counter already holds.
   * `questions`: the support questions the user has asked today. Each is
   * refused past the cap the call names, as the database does it.
   */
  const day = ({ sharedToday = 0, questions = 0 }: { sharedToday?: number; questions?: number } = {}) => {
    const rpc = vi.fn(async (_name: string, args: { p_day_max: number }) => ({
      data: sharedToday + 1 > args.p_day_max ? { ok: false, scope: 'day' } : { ok: true },
      error: null,
    }))
    serviceRpc.mockImplementation(async (_name: string, args: { p_subject_day_cap: number }) => ({
      data: questions + 1 > args.p_subject_day_cap ? { ok: false, scope: 'subject' } : { ok: true },
      error: null,
    }))
    return { rpc, client: { rpc } as unknown as SupabaseClient }
  }

  beforeEach(() => {
    serviceRpc.mockReset()
  })
  afterEach(() => vi.useRealTimers())

  it('answers the first question on a day booking proposals took the shared counter past sixty', async () => {
    const { client } = day({ sharedToday: 61, questions: 0 })
    expect(await checkSupportRateLimit(client, USER)).toEqual({ ok: true })
  })

  it('counts the question on the user\'s own support count, by the day in Sweden', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-22T23:30:00Z') })
    const { client, rpc } = day({ questions: 59 })
    expect(await checkSupportRateLimit(client, USER)).toEqual({ ok: true })
    expect(serviceRpc.mock.calls).toEqual([
      [
        'reserve_external_call',
        {
          p_provider: 'support_assistant',
          p_cycle_start: '2026-12-23',
          p_purpose: 'questions',
          p_purpose_cap: null,
          p_total_cap: 2_147_483_647,
          p_subject: USER,
          p_subject_day_cap: 60,
        },
      ],
    ])
    // The user's own client only asks the shared counter: it cannot reach this one.
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['check_and_increment_agent_quota'])
  })

  it('refuses the question after the sixtieth', async () => {
    const { client } = day({ questions: 60 })
    expect(await checkSupportRateLimit(client, USER)).toEqual({ ok: false, scope: 'day' })
  })

  it.each(['minute', 'day'] as const)('stops at the %s limit every AI call shares, and counts no question', async (scope) => {
    const { client, rpc } = day()
    rpc.mockResolvedValue({ data: { ok: false, scope }, error: null })
    expect(await checkSupportRateLimit(client, USER)).toEqual({ ok: false, scope })
    expect(serviceRpc).not.toHaveBeenCalled()
  })

  it('stays open when the question cannot be counted', async () => {
    const { client } = day()
    serviceRpc.mockResolvedValue({ data: null, error: { message: 'count failed' } })
    expect(await checkSupportRateLimit(client, USER)).toEqual({ ok: true })
  })
})
