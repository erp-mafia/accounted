import { describe, expect, it } from 'vitest'
import { activityWho, collapseStops, entryTotal, isStoppedWrite, sortActivity, type ActivityRow, type ToolCallRow } from '../activity'

const call = (patch: Partial<ToolCallRow>): ToolCallRow => ({
  sequence: 1,
  created_at: '2026-12-18T10:00:00Z',
  company_id: 'c1',
  user_id: 'u1',
  tool: 'gnubok_create_supplier_invoice_from_inbox',
  scope: 'suppliers:write',
  error_code: 'PERIOD_LOCKED',
  error_kind: 'execution',
  message: 'Perioden är låst.',
  request_id: '7',
  actor_type: 'mcp_oauth',
  actor_id: 'key-1',
  actor_label: 'Claude (Anthropic)',
  ...patch,
})

describe('isStoppedWrite', () => {
  it('counts a refused write that would have reached the books', () => {
    expect(isStoppedWrite(call({}))).toBe(true)
    expect(isStoppedWrite(call({ error_kind: 'scope_denied' }))).toBe(true)
    expect(isStoppedWrite(call({ error_kind: 'unattended_write_blocked' }))).toBe(true)
  })

  it('leaves out a wait at the rate limit and the agent’s own slips', () => {
    expect(isStoppedWrite(call({ error_kind: 'rate_limited' }))).toBe(false)
    expect(isStoppedWrite(call({ error_kind: 'invalid_arguments' }))).toBe(false)
    expect(isStoppedWrite(call({ error_kind: 'unknown_tool' }))).toBe(false)
    expect(isStoppedWrite(call({ error_kind: null }))).toBe(false)
  })

  it('leaves out reads and writes that never reach the books', () => {
    expect(isStoppedWrite(call({ scope: 'reports:read' }))).toBe(false)
    expect(isStoppedWrite(call({ scope: 'agent:write' }))).toBe(false)
    expect(isStoppedWrite(call({ scope: 'tasks:write' }))).toBe(false)
    expect(isStoppedWrite(call({ scope: null }))).toBe(false)
    expect(isStoppedWrite(call({ scope: 'not_a_scope:write' }))).toBe(false)
  })
})

describe('collapseStops', () => {
  it('folds the same refusal by the same connection at the same client into one line at its newest moment', () => {
    const lines = collapseStops([
      call({ sequence: 3, created_at: '2026-12-18T12:00:00Z' }),
      call({ sequence: 2, created_at: '2026-12-18T11:00:00Z' }),
      call({ sequence: 1, created_at: '2026-12-18T10:00:00Z', company_id: 'c2' }),
      call({ sequence: 0, created_at: '2026-12-18T09:00:00Z', error_code: 'VALIDATION_ERROR' }),
    ])
    expect(lines.map((l) => [l.sequence, l.count])).toEqual([
      [3, 2],
      [1, 1],
      [0, 1],
    ])
  })

  it('tells connections apart by key, else by person', () => {
    const lines = collapseStops([call({ actor_id: 'key-1' }), call({ actor_id: 'key-2' }), call({ actor_id: null, user_id: 'u9' })])
    expect(lines).toHaveLength(3)
  })
})

describe('entryTotal', () => {
  it('sums the debit side to the öre', () => {
    expect(entryTotal([{ debit_amount: 2720 }, { debit_amount: '680.005' }, { debit_amount: 0 }, { debit_amount: null }])).toBe(3400.01)
  })

  it('is null when the lines were not read', () => {
    expect(entryTotal(null)).toBeNull()
  })
})

describe('activityWho', () => {
  const team = new Set(['anna'])
  it('is the byrå’s person or agent for a team member', () => {
    expect(activityWho('person', 'anna', team)).toBe('person')
    expect(activityWho('agent', 'anna', team)).toBe('agent')
  })

  it('is the client for anyone the team does not hold, and for their agents', () => {
    expect(activityWho('person', 'lina', team)).toBe('client')
    expect(activityWho('agent', 'lina', team)).toBe('client')
  })

  it('reads a rule or the system as the byrå’s machinery', () => {
    expect(activityWho('rule', 'lina', team)).toBe('agent')
    expect(activityWho('system', null, team)).toBe('agent')
  })
})

describe('sortActivity', () => {
  const row = (key: string, at: string, state: ActivityRow['state']): ActivityRow =>
    ({ key, at, state, companyId: 'c', companyName: 'C', actorType: null, actorLabel: null, personName: null, who: 'person' }) as ActivityRow

  it('puts the newest first and keeps a fixed order on a tie', () => {
    const sorted = sortActivity([
      row('booked:a', '2026-12-18T10:00:00Z', 'booked'),
      row('stopped:1', '2026-12-18T10:00:00Z', 'stopped'),
      row('waiting:b', '2026-12-18T11:00:00Z', 'waiting'),
    ])
    expect(sorted.map((r) => r.key)).toEqual(['waiting:b', 'stopped:1', 'booked:a'])
  })
})
