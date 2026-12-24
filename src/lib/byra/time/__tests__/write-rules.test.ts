/**
 * What an invoice and a locked week mean for the hours, said before the table
 * guards have to: tests/pg/byra-time-invoicing.pg.test.ts proves those.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { TimeEntryUpdateInput } from '../schemas'
import { deleteTimeEntry, updateTimeEntry, type TimeEntryRow, type TimeScope } from '../write'

const ME = '33333333-3333-4333-8333-333333333333'
const ENTRY = '55555555-5555-4555-8555-555555555555'
const db = createTableMockSupabase()
const row = (extra: Partial<TimeEntryRow> = {}) => ({
  id: ENTRY, user_id: ME, kind: 'client', company_id: '11111111-1111-4111-8111-111111111111', client_name: 'Alfa AB', activity: 'Lön',
  worked_on: '2026-12-16', hours: 2, billable_hours: 2, note: null, source: 'app', external_reference: null, invoice_id: null, created_at: '', updated_at: '',
  ...extra,
})
const scope = (over: Partial<TimeScope> = {}): TimeScope => ({ teamId: 'team-1', userId: ME, manages: false, source: 'app', ...over })
let stored = row()
let refuse: string | null = null
beforeEach(() => {
  db.reset()
  stored = row()
  refuse = null
  db.setTable('byra_time_entries', (chain) => {
    const change = chain.find((c) => c.method === 'update')?.args[0] as object | undefined
    const removes = chain.some((c) => c.method === 'delete')
    if (refuse && (change || removes)) return { error: { code: refuse, message: 'refused' } }
    return { data: removes ? [{ id: ENTRY }] : { ...stored, ...change } }
  })
  db.setTable('byra_time_weeks', { data: [{ user_id: ME, week_start: '2026-12-14' }] })
})
const NOTE = { note: 'x' } as TimeEntryUpdateInput
const wrote = () => Boolean(db.findCall('byra_time_entries', 'update') ?? db.findCall('byra_time_entries', 'delete'))

describe('hours on an invoice', () => {
  const REFUSED = { ok: false, code: 'CONFLICT', details: { reason: 'on_invoice' } }

  it('take no change and are not removed, by an owner either', async () => {
    stored = row({ invoice_id: '66666666-6666-4666-8666-666666666666' })
    for (const manages of [false, true]) {
      expect(await updateTimeEntry(db.supabase as never, scope({ manages }), ENTRY, NOTE)).toMatchObject(REFUSED)
      expect(await deleteTimeEntry(db.supabase as never, scope({ manages }), ENTRY)).toMatchObject(REFUSED)
    }
    expect(wrote()).toBe(false)
  })

  it('are refused in the same words when the invoice was made between the read and the write', async () => {
    refuse = '55006'
    expect(await updateTimeEntry(db.supabase as never, scope(), ENTRY, NOTE)).toMatchObject(REFUSED)
    expect(await deleteTimeEntry(db.supabase as never, scope(), ENTRY)).toMatchObject(REFUSED)
  })
})

describe('hours to bill in a locked week', () => {
  const change = (over: Partial<TimeScope>, input = { billable_hours: 0 } as TimeEntryUpdateInput) => updateTimeEntry(db.supabase as never, scope(over), ENTRY, input)

  it('are refused to a member through a key or an agent, where the table cannot tell who writes', async () => {
    for (const source of ['api', 'agent'] as const) {
      expect(await change({ source })).toMatchObject({ ok: false, code: 'CONFLICT', details: { reason: 'week_locked', locked_weeks: [{ user_id: ME, week_start: '2026-12-14' }] } })
    }
    expect(wrote()).toBe(false)
  })

  it('are open to who runs the team, and in a week that is not locked', async () => {
    expect(await change({ source: 'api', manages: true })).toMatchObject({ ok: true })
    db.setTable('byra_time_weeks', { data: [] })
    expect(await change({ source: 'api' })).toMatchObject({ ok: true })
  })

  it('leave a change that is not about them to the table', async () => {
    expect(await change({ source: 'api' }, NOTE)).toMatchObject({ ok: true })
    expect(db.findCall('byra_time_weeks', 'select')).toBeUndefined()
  })
})
