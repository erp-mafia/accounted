import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  ASSISTANT_READS_KEPT_FOR_DOCUMENTS,
  ASSISTANT_READS_PER_COMPANY_PER_DAY,
  ASSISTANT_READS_PER_DAY,
  assistantReadCap,
  loadAssistantReadBudget,
  reserveAssistantRead,
} from '../read-budget'

const client = (rpc: unknown) => ({ rpc }) as unknown as SupabaseClient
/** 12:00 in Stockholm on a winter day. */
const NOON = new Date('2026-11-10T11:00:00Z')

describe('the ceiling on reads ahead of people', () => {
  it('is 400 a day, and 40 for one company', () => {
    expect(ASSISTANT_READS_PER_DAY).toBe(400)
    expect(ASSISTANT_READS_PER_COMPANY_PER_DAY).toBe(40)
  })

  it('lets receipts use the whole day, and shares the other rows out over it, short of what is kept for receipts', () => {
    const others = ASSISTANT_READS_PER_DAY - ASSISTANT_READS_KEPT_FOR_DOCUMENTS
    expect(assistantReadCap('document', NOON)).toBe(ASSISTANT_READS_PER_DAY)
    expect(assistantReadCap('bank_line', new Date('2026-11-09T23:00:00Z'))).toBe(0)
    expect(assistantReadCap('bank_line', NOON)).toBe(others / 2)
    expect(assistantReadCap('bank_line', new Date('2026-11-10T22:59:59Z'))).toBeLessThanOrEqual(others)
  })

  it('never goes past it on the 25 hour day the clocks go back', () => {
    for (let hour = 0; hour < 26; hour++) {
      const at = new Date(Date.UTC(2026, 9, 24, 22 + hour))
      expect(assistantReadCap('bank_line', at)).toBeLessThanOrEqual(ASSISTANT_READS_PER_DAY - ASSISTANT_READS_KEPT_FOR_DOCUMENTS)
      expect(assistantReadCap('bank_line', at)).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('reserveAssistantRead', () => {
  it('reserves under the day\'s ceiling and the company\'s share, on the Swedish day', async () => {
    const rpc = vi.fn(async () => ({ data: { ok: true }, error: null }))
    expect(await reserveAssistantRead(client(rpc), 'co-1', 'document', new Date('2026-11-10T23:30:00Z'))).toBe(true)
    expect(rpc).toHaveBeenCalledWith('reserve_external_call', {
      p_provider: 'assistant_reads',
      p_cycle_start: '2026-11-11',
      p_purpose: 'ahead',
      p_purpose_cap: null,
      p_total_cap: ASSISTANT_READS_PER_DAY,
      p_subject: 'co-1',
      p_subject_day_cap: ASSISTANT_READS_PER_COMPANY_PER_DAY,
    })
  })

  it('takes anything but a definite yes as a no', async () => {
    for (const data of [{ ok: false, scope: 'total' }, { ok: false, scope: 'subject' }, {}, null, { ok: 'true' }]) {
      expect(await reserveAssistantRead(client(async () => ({ data, error: null })), 'co-1', 'document', NOON)).toBe(false)
    }
  })

  it('throws when the count cannot be reached: no reservation, no read', async () => {
    const rpc = async () => ({ data: null, error: { message: 'timeout' } })
    await expect(reserveAssistantRead(client(rpc), 'co-1', 'document', NOON)).rejects.toThrow('could not be reserved')
  })
})

describe('loadAssistantReadBudget', () => {
  it('reads the day\'s total and each company\'s count from the database', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      external_call_budget: { data: { calls: 12 } },
      external_call_subject_daily: { data: [{ subject: 'co-1', calls: 7 }, { subject: 'co-2', calls: 5 }] },
    })
    const budget = await loadAssistantReadBudget(supabase as unknown as SupabaseClient, NOON)
    expect(budget).toEqual({ used: 12, usedByCompany: new Map([['co-1', 7], ['co-2', 5]]) })
    expect(findCalls('external_call_budget', 'eq')).toContainEqual(['cycle_start', '2026-11-10'])
    expect(findCalls('external_call_subject_daily', 'eq')).toContainEqual(['day', '2026-11-10'])
  })

  it('is empty on a new day, and throws when it cannot be read', async () => {
    const empty = createTableMockSupabase()
    expect(await loadAssistantReadBudget(empty.supabase as unknown as SupabaseClient, NOON)).toEqual({ used: 0, usedByCompany: new Map() })
    const failed = createTableMockSupabase({ external_call_budget: { data: null, error: { message: 'timeout' } } })
    await expect(loadAssistantReadBudget(failed.supabase as unknown as SupabaseClient, NOON)).rejects.toThrow('budget failed')
  })
})
