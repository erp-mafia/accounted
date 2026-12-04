import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import {
  answerColumns,
  awaitsAgentQuestionsAnswer,
  briefAgentQuestions,
  companiesAllowingAgentQuestions,
  consentOf,
  putOffAgentQuestions,
  readAgentQuestionsConsent,
} from '../consent'

const PILOT = 'c0000000-0000-4000-8000-000000000001'
const OTHER_PILOT = 'c0000000-0000-4000-8000-000000000002'
const OUTSIDE = 'c0000000-0000-4000-8000-000000000009'
const DECIDED_AT = '2026-12-04T09:00:00.000Z'

const client = (mock: { supabase: unknown }) => mock.supabase as unknown as SupabaseClient

beforeEach(() => {
  vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', `${PILOT},${OTHER_PILOT}`)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('consentOf', () => {
  it('reads the answer off a settings row', () => {
    expect(
      consentOf({ agent_questions_allowed: true, agent_questions_decided_at: DECIDED_AT, agent_questions_decided_by: 'user-1' }),
    ).toEqual({ allowed: true, decidedAt: DECIDED_AT, decidedBy: 'user-1' })
  })

  it('is no, with nobody having answered, for no row or a row without the columns', () => {
    const none = { allowed: false, decidedAt: null, decidedBy: null }
    expect(consentOf(null)).toEqual(none)
    expect(consentOf(undefined)).toEqual(none)
    expect(consentOf({ company_id: PILOT, accounting_method: 'accrual' })).toEqual(none)
  })
})

describe('answerColumns', () => {
  it('writes yes or no with who answered and when', () => {
    const now = new Date(DECIDED_AT)
    expect(answerColumns(true, 'user-1', now)).toEqual({
      agent_questions_allowed: true,
      agent_questions_decided_at: DECIDED_AT,
      agent_questions_decided_by: 'user-1',
    })
    expect(answerColumns(false, 'user-2', now)).toMatchObject({ agent_questions_allowed: false, agent_questions_decided_by: 'user-2' })
  })
})

describe('readAgentQuestionsConsent', () => {
  it("reads the company's answer", async () => {
    const mock = createRowsMockSupabase({
      company_settings: [
        { company_id: PILOT, agent_questions_allowed: true, agent_questions_decided_at: DECIDED_AT, agent_questions_decided_by: 'user-1' },
      ],
    })
    await expect(readAgentQuestionsConsent(client(mock), PILOT)).resolves.toEqual({ allowed: true, decidedAt: DECIDED_AT, decidedBy: 'user-1' })
  })

  it('throws when the read fails', async () => {
    const mock = createTableMockSupabase({ company_settings: { error: { message: 'statement timeout' } } })
    await expect(readAgentQuestionsConsent(client(mock), PILOT)).rejects.toThrow()
  })
})

describe('companiesAllowingAgentQuestions', () => {
  const rows = () => [
    { company_id: PILOT, agent_questions_allowed: true },
    { company_id: OTHER_PILOT, agent_questions_allowed: false },
    { company_id: OUTSIDE, agent_questions_allowed: true },
  ]

  it('holds the companies that said yes, with the question list switched on for them', async () => {
    const mock = createRowsMockSupabase({ company_settings: rows() })
    const allowed = await companiesAllowingAgentQuestions(client(mock), [PILOT, OTHER_PILOT, OUTSIDE])
    expect([...allowed]).toEqual([PILOT])
  })

  it('never holds a company outside the question list, whatever its row says', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', PILOT)
    const mock = createRowsMockSupabase({ company_settings: rows() })
    const allowed = await companiesAllowingAgentQuestions(client(mock), [OUTSIDE])
    expect(allowed.size).toBe(0)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('reads nothing while the question list is switched on for nobody', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    const mock = createRowsMockSupabase({ company_settings: rows() })
    expect((await companiesAllowingAgentQuestions(client(mock), [PILOT, null, undefined])).size).toBe(0)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('throws when the read fails', async () => {
    const mock = createTableMockSupabase({ company_settings: { error: { message: 'statement timeout' } } })
    await expect(companiesAllowingAgentQuestions(client(mock), [PILOT])).rejects.toThrow()
  })
})

describe('briefAgentQuestions', () => {
  it('reports a yes with when it was given', async () => {
    const mock = createRowsMockSupabase({
      company_settings: [
        { company_id: PILOT, agent_questions_allowed: true, agent_questions_decided_at: DECIDED_AT, agent_questions_decided_by: 'user-1' },
      ],
    })
    await expect(briefAgentQuestions(client(mock), PILOT)).resolves.toEqual({ allowed: true, decided_at: DECIDED_AT })
  })

  it('reports no, with no date, for a company that has not answered', async () => {
    const mock = createRowsMockSupabase({
      company_settings: [{ company_id: PILOT, agent_questions_allowed: false, agent_questions_decided_at: null, agent_questions_decided_by: null }],
    })
    await expect(briefAgentQuestions(client(mock), PILOT)).resolves.toEqual({ allowed: false, decided_at: null })
  })

  it('reports nothing, and reads nothing, where the question list is switched off', async () => {
    const mock = createRowsMockSupabase({ company_settings: [] })
    await expect(briefAgentQuestions(client(mock), OUTSIDE)).resolves.toBeNull()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('reports no when the answer cannot be read', async () => {
    const mock = createTableMockSupabase({ company_settings: { error: { message: 'statement timeout' } } })
    await expect(briefAgentQuestions(client(mock), PILOT)).resolves.toEqual({ allowed: false, decided_at: null })
  })
})

describe('awaitsAgentQuestionsAnswer: who Hem asks', () => {
  const undecided = { agent_questions_allowed: false, agent_questions_decided_at: null, agent_questions_decided_by: null }

  it.each(['owner', 'admin'])('asks the %s of a company in the question list that has not answered', (role) => {
    expect(awaitsAgentQuestionsAnswer({ companyId: PILOT, role, settings: undecided })).toBe(true)
  })

  it.each(['member', 'viewer', 'invoicer', null, undefined])('never asks a %s', (role) => {
    expect(awaitsAgentQuestionsAnswer({ companyId: PILOT, role, settings: undecided })).toBe(false)
  })

  it('never asks a company outside the question list', () => {
    expect(awaitsAgentQuestionsAnswer({ companyId: OUTSIDE, role: 'owner', settings: undecided })).toBe(false)
  })

  it('stops asking once someone has answered, yes or no', () => {
    for (const allowed of [true, false]) {
      const settings = { agent_questions_allowed: allowed, agent_questions_decided_at: DECIDED_AT, agent_questions_decided_by: 'user-1' }
      expect(awaitsAgentQuestionsAnswer({ companyId: PILOT, role: 'owner', settings })).toBe(false)
    }
  })

  it('asks nothing from a settings row read before the columns existed, or no row', () => {
    expect(awaitsAgentQuestionsAnswer({ companyId: PILOT, role: 'owner', settings: { company_id: PILOT } })).toBe(false)
    expect(awaitsAgentQuestionsAnswer({ companyId: PILOT, role: 'owner', settings: null })).toBe(false)
  })
})

describe('putOffAgentQuestions: "Inte nu"', () => {
  it("hides the ask only for the person who put it off, and only for that company", () => {
    const uiState = { agent_questions_not_now: { [PILOT]: DECIDED_AT } }
    expect(putOffAgentQuestions(uiState, PILOT)).toBe(true)
    expect(putOffAgentQuestions(uiState, OTHER_PILOT)).toBe(false)
    // Another person's ui_state is their own: without the key they are still asked.
    expect(putOffAgentQuestions({}, PILOT)).toBe(false)
    expect(putOffAgentQuestions(null, PILOT)).toBe(false)
  })
})
