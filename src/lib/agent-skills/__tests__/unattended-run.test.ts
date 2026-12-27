import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { hasRecentUnattendedRun } from '../unattended-run'

const now = new Date('2026-12-26T12:00:00Z')

describe('hasRecentUnattendedRun', () => {
  it("asks for this person's scheduled bookkeeping runs in this company, eight days back", async () => {
    const db = createTableMockSupabase({ event_log: { data: [{ sequence: 1 }] } })
    expect(await hasRecentUnattendedRun(db.supabase as never, 'company-1', 'user-1', now)).toBe(true)
    expect(db.findCalls('event_log', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['event_type', 'mcp.workflow_started'],
      ['user_id', 'user-1'],
      ['data->>slug', 'task/bookkeep'],
      ['data->>unattended', 'true'],
    ])
    expect(db.findCalls('event_log', 'gte')).toEqual([['created_at', '2026-12-18T12:00:00.000Z']])
  })

  it('answers no when none came, and throws when it cannot be read', async () => {
    expect(await hasRecentUnattendedRun(createTableMockSupabase({ event_log: { data: [] } }).supabase as never, 'company-1', 'user-1', now)).toBe(false)
    const failing = createTableMockSupabase({ event_log: { data: null, error: { message: 'down' } } })
    await expect(hasRecentUnattendedRun(failing.supabase as never, 'company-1', 'user-1', now)).rejects.toThrow('down')
  })
})
