/**
 * writeSystemDeadline: an open reminder is kept in step with its draft, a
 * completed or dismissed one is never touched, and an unchanged one costs
 * no write. The daily KU31 run relies on this to move a reminder stored
 * with 31 January 2027 to Monday 1 February (raiseLedgerKu31Deadlines).
 */
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { writeSystemDeadline, type SystemDeadlineDraft, type SystemDeadlineRow } from '../system-deadlines'

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const NOW = '2026-12-10T08:00:00.000Z'

const DRAFT: SystemDeadlineDraft = {
  sourceKey: 'bolaget:ku31:2026',
  title: 'Kontrolluppgift KU31 (utdelning) för inkomstår 2026',
  dueOn: '2027-02-01',
  notes: 'Utdelning har betalats ut under 2026.',
  priority: 'important',
}

const stored = (over: Partial<SystemDeadlineRow> = {}): SystemDeadlineRow => ({
  id: '00000000-0000-4000-8000-0000000000d1',
  due_date: '2027-01-31',
  title: DRAFT.title,
  is_completed: false,
  dismissed_at: null,
  status: 'upcoming',
  ...over,
})

describe('writeSystemDeadline', () => {
  it('moves an open reminder to the draft date and recomputes its status', async () => {
    const mock = createTableMockSupabase({ deadlines: { data: null } })
    await writeSystemDeadline(mock.supabase as never, COMPANY, DRAFT, stored(), '2026-12-10', NOW)
    expect(mock.findCall('deadlines', 'update')).toEqual([
      expect.objectContaining({ due_date: '2027-02-01', status: 'upcoming', status_changed_at: NOW }),
    ])
    expect(mock.findCalls('deadlines', 'eq')).toContainEqual(['id', '00000000-0000-4000-8000-0000000000d1'])
    // Completed or dismissed after the read: the update itself leaves it.
    expect(mock.findCalls('deadlines', 'eq')).toContainEqual(['is_completed', false])
    expect(mock.findCalls('deadlines', 'is')).toContainEqual(['dismissed_at', null])
  })

  it.each([
    ['completed', stored({ is_completed: true })],
    ['dismissed', stored({ dismissed_at: '2026-11-01T10:00:00Z' })],
    ['already in step', stored({ due_date: '2027-02-01' })],
  ])('writes nothing to a reminder that is %s', async (_label, row) => {
    const mock = createTableMockSupabase({ deadlines: { data: null } })
    await writeSystemDeadline(mock.supabase as never, COMPANY, DRAFT, row, '2026-12-10', NOW)
    expect(mock.tables()).not.toContain('deadlines')
  })

  it('takes a reminder somebody else raised after the read as raised, and any other refusal as a failure', async () => {
    const mock = createTableMockSupabase({ deadlines: { error: { code: '23505', message: 'duplicate key value violates unique constraint "idx_deadlines_source_key"' } } })
    await writeSystemDeadline(mock.supabase as never, COMPANY, DRAFT, null, '2026-12-10', NOW)
    expect(mock.findCall('deadlines', 'insert')).toEqual([expect.objectContaining({ company_id: COMPANY, source_key: DRAFT.sourceKey })])
    mock.setTable('deadlines', { error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    await expect(writeSystemDeadline(mock.supabase as never, COMPANY, DRAFT, null, '2026-12-10', NOW)).rejects.toThrow('deadline insert failed: canceling statement due to statement timeout')
  })

  it('keeps the status a person set while moving the date', async () => {
    const mock = createTableMockSupabase({ deadlines: { data: null } })
    await writeSystemDeadline(mock.supabase as never, COMPANY, DRAFT, stored({ status: 'in_progress' }), '2026-12-10', NOW)
    expect(mock.findCall('deadlines', 'update')).toEqual([
      expect.objectContaining({ due_date: '2027-02-01', status: 'in_progress', status_changed_at: undefined }),
    ])
  })
})
