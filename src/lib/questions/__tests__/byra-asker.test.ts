/**
 * Who may ask a company a question on its page (byraAskerOf), the door that
 * files it for them (askAsByra), and how the page then shows who asked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events'
import { createTableMockSupabase, type TableMockResolver, type TableMockResult } from '@/tests/helpers'
import { askAsByra, listAppQuestions } from '../app-answer'
import { byraAskerOf } from '../byra-asker'
import { BYRA_ASKER_TYPE } from '../types'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const USER = 'a0000000-0000-4000-8000-000000000001'
const TEAM = 'b0000000-0000-4000-8000-000000000001'
const TX = '10000000-0000-4000-8000-000000000001'
const QUESTION_ID = 'e0000000-0000-4000-8000-000000000001'

function membership(
  member: Record<string, unknown> | null,
  team: Record<string, unknown> | null,
  inTeam = true,
): Record<string, TableMockResult> {
  return {
    company_members: { data: member },
    companies: { data: team ? { team_id: TEAM, teams: team } : { team_id: null, teams: null } },
    teams: { data: team ? { kind: team.kind } : null },
    team_members: { data: inTeam ? { role: 'member' } : null },
  }
}

const BYRA_MEMBER = membership({ source: 'team', role: 'admin' }, { name: 'Siffror & Co', kind: 'byra' })

const row = (overrides: Record<string, unknown> = {}) => ({
  id: QUESTION_ID,
  status: 'open',
  close_reason: null,
  question: 'Har du kvittot till inköpet?',
  why: null,
  options: [],
  evidence: [{ kind: 'transaction', id: TX }],
  actor_type: BYRA_ASKER_TYPE,
  actor_label: 'Siffror & Co',
  client: null,
  answer_option: null,
  answer_text: null,
  answered_at: null,
  answered_via: null,
  fact_id: null,
  created_at: '2026-12-09T08:00:00.000Z',
  ...overrides,
})

/** The duplicate read finds nothing, both counts are zero, the insert answers the row. */
const filingTable: TableMockResolver = (calls) => {
  const methods = calls.map((c) => c.method)
  if (methods.includes('insert')) return { data: row() }
  if (methods.includes('maybeSingle')) return { data: null }
  return { count: 0 }
}

const transactions = {
  data: [{ id: TX, date: '2026-12-01', description: 'KORTKÖP', merchant_name: 'Kontorsvaror AB', amount: -499, amount_sek: -499, instructed_amount: null, currency: 'SEK' }],
}

beforeEach(() => {
  vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', COMPANY)
  eventBus.clear()
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('byraAskerOf', () => {
  it('is the firm for a member through an accounting firm\'s team, in a role that keeps the books', async () => {
    for (const role of ['owner', 'admin', 'member']) {
      const mock = createTableMockSupabase(membership({ source: 'team', role }, { name: ' Siffror & Co ', kind: 'byra' }))
      expect(await byraAskerOf(mock.supabase as never, COMPANY, USER)).toEqual({ teamId: TEAM, byraName: 'Siffror & Co' })
      expect(mock.findCalls('company_members', 'eq')).toEqual([
        ['company_id', COMPANY],
        ['user_id', USER],
      ])
      expect(mock.findCalls('team_members', 'eq')).toEqual([
        ['team_id', TEAM],
        ['user_id', USER],
      ])
    }
  })

  it('reads the firm from team_members, never from the source flag a company admin can write', async () => {
    const forged = createTableMockSupabase(membership({ source: 'team', role: 'owner' }, { name: 'Siffror & Co', kind: 'byra' }, false))
    expect(await byraAskerOf(forged.supabase as never, COMPANY, USER)).toBeNull()
  })

  it('is nobody for the company\'s own people, a personal team, a viewer, the invoicing role, no team or a non-member', async () => {
    const cases = [
      membership({ source: 'direct', role: 'owner' }, { name: 'Siffror & Co', kind: 'byra' }, false),
      membership({ source: 'team', role: 'owner' }, { name: 'Personal', kind: 'personal' }),
      membership({ source: 'team', role: 'viewer' }, { name: 'Siffror & Co', kind: 'byra' }),
      membership({ source: 'team', role: 'invoicer' }, { name: 'Siffror & Co', kind: 'byra' }),
      membership({ source: 'team', role: 'admin' }, null),
      membership(null, { name: 'Siffror & Co', kind: 'byra' }),
    ]
    for (const tables of cases) {
      const mock = createTableMockSupabase(tables)
      expect(await byraAskerOf(mock.supabase as never, COMPANY, USER)).toBeNull()
    }
  })
})

describe('askAsByra', () => {
  it('files the question as asked by the firm and answers it as the page lists it', async () => {
    const mock = createTableMockSupabase({ ...BYRA_MEMBER, company_questions: filingTable, transactions })

    const asked = await askAsByra(mock.supabase as never, {
      companyId: COMPANY,
      userId: USER,
      question: 'Har du kvittot till inköpet?',
      about: { kind: 'transaction', id: TX },
    })

    expect(asked).toMatchObject({
      question_id: QUESTION_ID,
      question: 'Har du kvittot till inköpet?',
      options: [],
      asked_by: 'Siffror & Co',
      evidence: [{ kind: 'transaction', id: TX, found: true, label: 'Kontorsvaror AB', amount: -499 }],
    })
    expect(mock.payloads('company_questions', 'insert')[0]).toMatchObject({ actor_type: BYRA_ASKER_TYPE, actor_label: 'Siffror & Co' })
  })

  it('refuses anyone who does not ask for the company\'s accounting firm, writing nothing', async () => {
    const mock = createTableMockSupabase({
      ...membership({ source: 'direct', role: 'owner' }, { name: 'Siffror & Co', kind: 'byra' }, false),
      company_questions: filingTable,
      transactions,
    })
    await expect(
      askAsByra(mock.supabase as never, { companyId: COMPANY, userId: USER, question: 'Har du kvittot?' }),
    ).rejects.toMatchObject({ code: 'COMPANY_QUESTION_ASKER_NOT_BYRA' })
    expect(mock.tables()).not.toContain('company_questions')
  })

  it('refuses with COMPANY_QUESTIONS_OFF where the list is not switched on, reading nothing', async () => {
    vi.stubEnv('COMPANY_QUESTIONS_COMPANY_IDS', '')
    const mock = createTableMockSupabase({ ...BYRA_MEMBER, company_questions: filingTable })
    await expect(askAsByra(mock.supabase as never, { companyId: COMPANY, userId: USER, question: 'Har du kvittot?' })).rejects.toMatchObject({
      code: 'COMPANY_QUESTIONS_OFF',
    })
    expect(mock.tables()).toEqual([])
  })
})

describe('who asked, on the page', () => {
  it('names the firm on a question a person at the firm asked, and nobody on an agent\'s', async () => {
    const mock = createTableMockSupabase({
      company_questions: {
        data: [row(), row({ id: 'e0000000-0000-4000-8000-000000000002', actor_type: 'mcp_oauth', actor_label: 'Claude (Anthropic)', client: 'claude' })],
      },
      transactions,
    })
    const listed = await listAppQuestions(mock.supabase as never, COMPANY)
    expect(listed[0].asked_by).toBe('Siffror & Co')
    expect(listed[1]).not.toHaveProperty('asked_by')
    expect(String(mock.findCall('company_questions', 'select')?.[0])).toContain('actor_type')
  })
})
