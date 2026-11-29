import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({ membership: vi.fn(), names: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/attribution/person-names', () => ({ resolvePersonNames: (...a: unknown[]) => mocks.names(...a) }))

import { loadByraTasksPage, requestedWeekStart } from '../load'

const session = createTableMockSupabase()
const service = { from: vi.fn() }

const RULE = {
  id: 'r1',
  company_id: 'c-alfa',
  title: 'Leverantörsreskontra',
  note: null,
  cadence: 'weekly',
  weekday: 4,
  month_day: null,
  assignee_user_id: 'u-johan',
  starts_on: '2026-01-01',
  ended_on: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  mocks.names.mockResolvedValue(new Map([['u-sara', 'Sara Lind'], ['u-johan', 'Johan Berg']]))
  session.setTable('companies', { data: [{ id: 'c-beta', name: 'Beta' }, { id: 'c-alfa', name: 'Alfa' }] })
  session.setTable('company_settings', { data: [{ company_id: 'c-beta', company_name: 'Beta Bygg AB' }] })
  session.setTable('team_members', { data: [{ user_id: 'u-johan' }, { user_id: 'u-sara' }] })
  session.setTable('company_members', {
    data: [
      { company_id: 'c-alfa', user_id: 'u-sara', role: 'admin' },
      { company_id: 'c-alfa', user_id: 'u-johan', role: 'member' },
      { company_id: 'c-beta', user_id: 'u-sara', role: 'admin' },
      // A viewer of a client reads its tasks but owns and ticks none.
      { company_id: 'c-beta', user_id: 'u-johan', role: 'viewer' },
      // The client's own user: a company member outside the team reaches nothing here.
      { company_id: 'c-beta', user_id: 'u-client', role: 'owner' },
    ],
  })
  // The rules in force, and those that ended within the days shown.
  session.setTable('byra_task_rules', (chain) =>
    chain.some((c) => c.method === 'is' && c.args[0] === 'ended_on')
      ? { data: [RULE] }
      : { data: [{ ...RULE, id: 'r-old', ended_on: '2026-11-25' }] },
  )
  session.setTable('byra_task_completions', {
    data: [{ id: 't1', rule_id: 'r1', occurrence_date: '2026-11-19', done_by: 'u-gone', done_at: '2026-11-19T10:00:00Z' }],
  })
})

const load = (week?: string) =>
  loadByraTasksPage(session.supabase as unknown as SupabaseClient, service, 'u-sara', { week })

describe('loadByraTasksPage', () => {
  it('is null outside every byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    expect(await load()).toBeNull()
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it("reads the team's clients by display name, the members with what each reaches, and the rules in force", async () => {
    const data = (await load())!
    expect(data.clients).toEqual([
      { id: 'c-alfa', name: 'Alfa' },
      { id: 'c-beta', name: 'Beta Bygg AB' },
    ])
    // The caller first, then by name; the client's own user is no member.
    expect(data.members).toEqual([
      { userId: 'u-sara', name: 'Sara Lind', companyIds: ['c-alfa', 'c-beta'] },
      { userId: 'u-johan', name: 'Johan Berg', companyIds: ['c-alfa'] },
    ])
    // Whoever ticked a task shown is named too, also after leaving the team.
    expect(mocks.names).toHaveBeenCalledWith(service, ['u-johan', 'u-sara', 'u-gone'])
    expect(data.names).toEqual({ 'u-sara': 'Sara Lind', 'u-johan': 'Johan Berg' })
    // Only the rule in force is listed; the ended one still lays out its own days.
    expect(data.rules.map((r) => [r.id, r.companyName, r.ownerId])).toEqual([['r1', 'Alfa', 'u-johan']])
    expect(data.available).toBe(true)
    expect(session.findCalls('byra_task_rules', 'eq')).toEqual([['team_id', 'team-1'], ['team_id', 'team-1']])
    expect(session.findCall('byra_task_rules', 'is')).toEqual(['ended_on', null])
    expect(session.findCall('byra_task_rules', 'gt')?.[0]).toBe('ended_on')
    expect(session.findCalls('byra_task_completions', 'eq')).toEqual([['team_id', 'team-1']])
  })

  it('reads the ticks of the shown week only, and of the late window on the current week', async () => {
    await load('2099-03-04')
    expect(session.findCall('byra_task_completions', 'gte')).toEqual(['occurrence_date', '2099-03-02'])
    expect(session.findCall('byra_task_completions', 'lte')).toEqual(['occurrence_date', '2099-03-08'])
  })

  it('answers no tasks, not an error, while the tables are not there yet', async () => {
    session.setTable('byra_task_rules', { error: { code: 'PGRST205', message: 'Could not find the table' } })
    const data = (await load())!
    expect(data.available).toBe(false)
    expect(data.rules).toEqual([])
    expect(data.week.days.every((d) => d.tasks.length === 0)).toBe(true)
  })

  it('throws any other failed read', async () => {
    session.setTable('byra_task_rules', { error: { code: '57014', message: 'statement timeout' } })
    await expect(load()).rejects.toMatchObject({ code: '57014' })
  })
})

describe('requestedWeekStart', () => {
  it('is the Monday of the day asked for, or of today for anything else', () => {
    expect(requestedWeekStart('2026-11-26', '2026-01-07')).toBe('2026-11-23')
    expect(requestedWeekStart('2026-02-31', '2026-11-26')).toBe('2026-11-23')
    expect(requestedWeekStart('nope', '2026-11-26')).toBe('2026-11-23')
    expect(requestedWeekStart(null, '2026-11-29')).toBe('2026-11-23')
  })
})
