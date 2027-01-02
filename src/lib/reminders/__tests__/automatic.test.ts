import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  automaticReminderOffer,
  automaticReminderScope,
  cleanBatchStreak,
  levelSendsAutomatically,
  loadAutomaticReminderState,
  setAutomaticReminders,
  type AutomaticReminderScope,
} from '../automatic'

const NOW = new Date('2026-12-20T09:00:00Z')
const ENABLED_AT = '2026-12-01T08:00:00Z'
/** A committed batch as the commit leaves it: reminders staged, sent, nothing skipped. */
const committed = (id: string, result: { sent_count?: number; skipped?: unknown[]; item_count?: number } = {}) => ({
  id,
  status: 'committed',
  item_count: result.item_count ?? 2,
  sent_count: result.sent_count ?? 2,
  skipped: result.skipped ?? [],
})

function db(
  batches: unknown[],
  removals: unknown[] = [],
  settings: Record<string, unknown> = { send_invoice_reminders: true, reminders_enabled_at: ENABLED_AT, reminders_automatic_at: null },
) {
  return createTableMockSupabase({
    pending_operations: { data: batches },
    collection_batch_removals: { data: removals },
    company_settings: { data: settings },
  })
}

const streak = (mock: ReturnType<typeof db>) => cleanBatchStreak(mock.supabase as unknown as SupabaseClient, 'company-1')

describe('cleanBatchStreak', () => {
  it('counts the newest batches in a row approved without anything taken out', async () => {
    expect(await streak(db([committed('c'), committed('b'), committed('a')]))).toBe(3)
    expect(await streak(db([committed('c'), committed('b'), committed('a')], [{ pending_operation_id: 'b' }]))).toBe(1)
  })

  it('breaks at a rejected batch, and is nothing without batches', async () => {
    expect(await streak(db([committed('c'), { id: 'b', status: 'rejected', item_count: 1 }, committed('a')]))).toBe(1)
    expect(await streak(db([{ id: 'c', status: 'rejected', item_count: 1 }]))).toBe(0)
    expect(await streak(db([]))).toBe(0)
  })

  it('counts only batches staged since reminders were last turned on', async () => {
    const mock = db([committed('c'), committed('b'), committed('a')])
    await streak(mock)
    expect(mock.findCalls('pending_operations', 'gt')).toEqual([['created_at', ENABLED_AT]])
    // Reminders off: no streak at all.
    expect(await streak(db([committed('c'), committed('b'), committed('a')], [], { send_invoice_reminders: false, reminders_enabled_at: null }))).toBe(0)
  })

  it('breaks at a batch that sent nothing, or found an approved reminder changed at the send', async () => {
    expect(await streak(db([committed('c'), committed('b', { sent_count: 0, skipped: [{ reason: 'paid' }] }), committed('a')]))).toBe(1)
    expect(await streak(db([committed('c', { sent_count: 1, skipped: [{ reason: 'changed' }] }), committed('b'), committed('a')]))).toBe(0)
    // A payment that arrived before the send is not a change to the batch.
    expect(await streak(db([committed('c', { sent_count: 1, skipped: [{ reason: 'paid' }] }), committed('b'), committed('a')]))).toBe(3)
  })

  it('passes over a batch that only listed invoices, whatever became of it', async () => {
    const listOnly = (id: string, status: string) => ({ id, status, item_count: 0, sent_count: 0, skipped: [] })
    expect(await streak(db([committed('c'), listOnly('l1', 'rejected'), committed('b'), listOnly('l2', 'committed'), committed('a')]))).toBe(3)
  })
})

describe('the steps', () => {
  const at = '2026-12-10T08:00:00Z'

  it('reads the step from the settings row; on without a level means every level, as before the column', () => {
    expect(automaticReminderScope(null)).toBe('off')
    expect(automaticReminderScope({ reminders_automatic_at: null, reminders_automatic_max_level: 1 })).toBe('off')
    expect(automaticReminderScope({ reminders_automatic_at: at, reminders_automatic_max_level: 1 })).toBe('first')
    expect(automaticReminderScope({ reminders_automatic_at: at, reminders_automatic_max_level: 3 })).toBe('all')
    expect(automaticReminderScope({ reminders_automatic_at: at, reminders_automatic_max_level: null })).toBe('all')
    expect(automaticReminderScope({ reminders_automatic_at: at })).toBe('all')
  })

  it('lets only the levels of the step go by themselves', () => {
    const goes = (scope: AutomaticReminderScope) => ([1, 2, 3] as const).filter((level) => levelSendsAutomatically(scope, level))
    expect(goes('off')).toEqual([])
    expect(goes('first')).toEqual([1])
    expect(goes('all')).toEqual([1, 2, 3])
  })

  it('offers the next step only: the first reminder at once, every level after the clean batches', () => {
    expect(automaticReminderOffer({ scope: 'off', eligible: false })).toBe('first')
    expect(automaticReminderOffer({ scope: 'off', eligible: true })).toBe('all')
    expect(automaticReminderOffer({ scope: 'first', eligible: false })).toBeNull()
    expect(automaticReminderOffer({ scope: 'first', eligible: true })).toBe('all')
    expect(automaticReminderOffer({ scope: 'all', eligible: true })).toBeNull()
  })
})

describe('loadAutomaticReminderState', () => {
  it('reads the step and whether every level may be offered', async () => {
    const batches = [committed('c'), committed('b'), committed('a')]
    const state = await loadAutomaticReminderState(db(batches).supabase as unknown as SupabaseClient, 'company-1')
    expect(state).toEqual({ scope: 'off', since: null, eligible: true, cleanStreak: 3 })

    const first = db([], [], {
      send_invoice_reminders: true,
      reminders_enabled_at: ENABLED_AT,
      reminders_automatic_at: ENABLED_AT,
      reminders_automatic_max_level: 1,
    })
    expect(await loadAutomaticReminderState(first.supabase as unknown as SupabaseClient, 'company-1')).toEqual({
      scope: 'first',
      since: ENABLED_AT,
      eligible: false,
      cleanStreak: 0,
    })
  })
})

describe('setAutomaticReminders', () => {
  const set = (mock: ReturnType<typeof db>, scope: AutomaticReminderScope) =>
    setAutomaticReminders(mock.supabase as unknown as SupabaseClient, { companyId: 'company-1', scope, userId: 'admin-1', now: NOW })

  it('lets every level go after three clean batches, as the person', async () => {
    const mock = db([committed('c'), committed('b'), committed('a')])
    expect((await set(mock, 'all')).ok).toBe(true)
    expect(mock.payloads('company_settings', 'update')).toEqual([
      { reminders_automatic_at: NOW.toISOString(), reminders_automatic_by: 'admin-1', reminders_automatic_max_level: 3 },
    ])
  })

  it('lets the first reminder go without any batch behind it', async () => {
    const mock = db([])
    expect((await set(mock, 'first')).ok).toBe(true)
    expect(mock.payloads('company_settings', 'update')).toEqual([
      { reminders_automatic_at: NOW.toISOString(), reminders_automatic_by: 'admin-1', reminders_automatic_max_level: 1 },
    ])
  })

  it('refuses every level before three clean batches, and either step while reminders are off', async () => {
    const early = db([committed('b'), committed('a')])
    expect(await set(early, 'all')).toEqual({ ok: false, code: 'REMINDERS_AUTOMATIC_NOT_YET' })
    expect(early.payloads('company_settings', 'update')).toEqual([])
    for (const scope of ['first', 'all'] as const) {
      const off = db([committed('c'), committed('b'), committed('a')], [], { send_invoice_reminders: false })
      expect(await set(off, scope)).toEqual({ ok: false, code: 'REMINDERS_OFF' })
      expect(off.payloads('company_settings', 'update')).toEqual([])
    }
  })

  it('turns it off whatever the batches say', async () => {
    const mock = db([])
    await set(mock, 'off')
    expect(mock.payloads('company_settings', 'update')).toEqual([
      { reminders_automatic_at: null, reminders_automatic_by: null, reminders_automatic_max_level: null },
    ])
  })
})
