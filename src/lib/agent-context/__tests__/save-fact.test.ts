import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const answerQuestion = vi.fn()
vi.mock('@/lib/questions/answer', () => ({ answerQuestion: (...a: unknown[]) => answerQuestion(...a) }))

import { agentMemoryRequiresApproval, commitRememberFact, insertAgentFact, readReplacedFact } from '../save-fact'

const COMPANY = 'company-a'
const FACT = '11111111-1111-4111-8111-111111111111'
const OLD = '22222222-2222-4222-8222-222222222222'
const row = { id: FACT, kind: 'fact', content: 'Bolaget hyr lager av AB Foo.', created_at: '2026-12-02T08:00:00Z' }
const fact = { content: row.content, kind: 'fact' as const, relevance_score: 0.8, origin: 'conversation' as const, replaces: OLD, source_ref: null, client: 'claude' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('agentMemoryRequiresApproval', () => {
  it("reads the company's choice", async () => {
    const db = createTableMockSupabase({ company_settings: { data: { agent_memory_requires_approval: true } } })
    await expect(agentMemoryRequiresApproval(db.supabase as never, COMPANY)).resolves.toBe(true)
    expect(db.findCalls('company_settings', 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('is false for a company that never chose, and before the column exists', async () => {
    const none = createTableMockSupabase({ company_settings: { data: null } })
    await expect(agentMemoryRequiresApproval(none.supabase as never, COMPANY)).resolves.toBe(false)
    const early = createTableMockSupabase({ company_settings: { data: null, error: { code: '42703', message: 'column does not exist' } as never } })
    await expect(agentMemoryRequiresApproval(early.supabase as never, COMPANY)).resolves.toBe(false)
  })

  it('throws on any other read failure', async () => {
    const db = createTableMockSupabase({ company_settings: { data: null, error: { code: '08006', message: 'connection lost' } as never } })
    await expect(agentMemoryRequiresApproval(db.supabase as never, COMPANY)).rejects.toThrow('connection lost')
  })
})

describe('readReplacedFact', () => {
  it('reads the active fact, and answers null only for a real miss', async () => {
    const found = createTableMockSupabase({ agent_memory: { data: { id: OLD, content: 'old' } } })
    await expect(readReplacedFact(found.supabase as never, COMPANY, OLD)).resolves.toEqual({ id: OLD, content: 'old' })
    const none = createTableMockSupabase({ agent_memory: { data: null } })
    await expect(readReplacedFact(none.supabase as never, COMPANY, OLD)).resolves.toBeNull()
  })

  it('answers a replaces that is no uuid as no such fact, without asking the database', async () => {
    // The database would refuse it as 22P02, which now throws: the caller's
    // answer is the guidance to read the fact_ids from the briefing instead.
    const db = createTableMockSupabase({ agent_memory: { data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } as never } })
    await expect(readReplacedFact(db.supabase as never, COMPANY, 'fact-1')).resolves.toBeNull()
    expect(db.findCalls('agent_memory', 'select')).toEqual([])
  })

  it('throws a failed read instead of answering "no such fact", which sends the agent to save it as new', async () => {
    const db = createTableMockSupabase({ agent_memory: { data: null, error: { code: '57014', message: 'statement timeout' } as never } })
    await expect(readReplacedFact(db.supabase as never, COMPANY, OLD)).rejects.toMatchObject({ code: '57014' })
    expect(db.findCalls('agent_memory', 'insert')).toEqual([])
  })
})

describe('insertAgentFact', () => {
  it('writes a fact awaiting approval inactive and retires nothing yet', async () => {
    const db = createTableMockSupabase({ agent_memory: { data: row } })
    await insertAgentFact(db.supabase as never, { companyId: COMPANY, userId: 'user-1', fact, awaitingApproval: true })
    expect(db.findCalls('agent_memory', 'insert')[0]![0]).toMatchObject({ is_active: false, source: 'agent_learned', client: 'claude' })
    expect(db.findCalls('agent_memory', 'update')).toEqual([])
  })

  it('writes a fact active and retires the one it updates', async () => {
    const db = createTableMockSupabase({ agent_memory: [{ data: row }, { data: null }] as never })
    const saved = await insertAgentFact(db.supabase as never, { companyId: COMPANY, userId: 'user-1', fact })
    expect(saved).toMatchObject({ id: FACT, replaced_fact_id: OLD })
    expect(db.findCalls('agent_memory', 'insert')[0]![0]).toMatchObject({ is_active: true })
    expect(db.findCalls('agent_memory', 'update')[0]![0]).toMatchObject({ is_active: false, superseded_by: FACT })
  })
})

describe('commitRememberFact', () => {
  const params = { fact_id: FACT, replaces: null, answers_question_id: null, client: 'claude' }

  it('makes the waiting fact active, only while it waits', async () => {
    const db = createTableMockSupabase({ agent_memory: { data: row } })
    const result = await commitRememberFact(db.supabase as never, 'approver-1', COMPANY, params)
    expect(result).toEqual({ data: { ...row, fact_id: FACT } })
    expect(db.findCalls('agent_memory', 'update')[0]![0]).toMatchObject({ is_active: true })
    const filters = db.findCalls('agent_memory', 'eq').map((a) => a.join('='))
    expect(filters).toEqual(expect.arrayContaining([`id=${FACT}`, `company_id=${COMPANY}`, 'is_active=false']))
    expect(db.findCalls('agent_memory', 'is')).toContainEqual(['superseded_by', null])
  })

  it('retires the fact it updates when that one is still active', async () => {
    const db = createTableMockSupabase({ agent_memory: [{ data: row }, { data: [{ id: OLD }] }] as never })
    const result = await commitRememberFact(db.supabase as never, 'approver-1', COMPANY, { ...params, replaces: OLD })
    expect(result).toEqual({ data: { ...row, fact_id: FACT, replaced_fact_id: OLD } })
    expect(db.findCalls('agent_memory', 'update')[1]![0]).toMatchObject({ is_active: false, superseded_by: FACT })
  })

  it('marks the question the fact answers, and keeps the fact when that fails', async () => {
    answerQuestion.mockResolvedValueOnce({ question_id: 'q-1' })
    const ok = createTableMockSupabase({ agent_memory: { data: row } })
    await expect(commitRememberFact(ok.supabase as never, 'approver-1', COMPANY, { ...params, answers_question_id: 'q-1' })).resolves.toEqual({
      data: { ...row, fact_id: FACT, answered_question_id: 'q-1' },
    })
    expect(answerQuestion).toHaveBeenCalledWith(ok.supabase, expect.objectContaining({ companyId: COMPANY, questionId: 'q-1', factId: FACT, userId: 'approver-1', via: 'claude' }))

    answerQuestion.mockRejectedValueOnce(new Error('The question is already answered.'))
    const late = createTableMockSupabase({ agent_memory: { data: row } })
    await expect(commitRememberFact(late.supabase as never, 'approver-1', COMPANY, { ...params, answers_question_id: 'q-1' })).resolves.toMatchObject({
      data: { fact_id: FACT, question_not_answered: 'The question is already answered.' },
    })
  })

  it('refuses a fact that no longer waits, and changes nothing else', async () => {
    const db = createTableMockSupabase({ agent_memory: { data: null } })
    await expect(commitRememberFact(db.supabase as never, 'approver-1', COMPANY, { ...params, replaces: OLD })).resolves.toMatchObject({ status: 409 })
    expect(db.findCalls('agent_memory', 'update')).toHaveLength(1)
  })

  it('refuses params that are not a waiting fact', async () => {
    const db = createTableMockSupabase({})
    await expect(commitRememberFact(db.supabase as never, 'approver-1', COMPANY, { fact_id: 'nope' })).resolves.toMatchObject({ status: 400 })
  })
})
