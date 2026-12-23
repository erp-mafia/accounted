import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { readRunAgiPeriodMark } from '../period-mark'

const run = {
  status: 'booked',
  agi_generated_at: '2026-12-26T08:00:00Z',
  agi_submitted_at: null,
  is_correction: false,
  paid_at: '2026-12-25T08:00:00Z',
  payment_date: '2026-12-25',
  period_year: 2026,
  period_month: 12,
}

const read = async (over: Partial<typeof run> | Record<string, unknown>, results: { data?: unknown; error?: unknown }[]) => {
  const { supabase, enqueueMany } = createQueuedMockSupabase()
  enqueueMany(results)
  return readRunAgiPeriodMark(supabase as never, 'company-1', { ...run, ...over } as never)
}

describe('readRunAgiPeriodMark', () => {
  it.each([
    ['not booked', { status: 'paid' }],
    ['no declaration', { agi_generated_at: null }],
    ['filed with a kvittens', { agi_submitted_at: '2026-12-27T08:00:00Z' }],
    ['a correction', { is_correction: true }],
    ['not paid out', { paid_at: null }],
  ])('offers nothing for a run that is %s', async (_name, over) => {
    await expect(read(over, [])).resolves.toEqual({ ok: true, mark: null })
  })

  it('offers nothing when the company has no AGI deadline for the period', async () => {
    await expect(read({}, [{ data: null }])).resolves.toEqual({ ok: true, mark: null })
  })

  it('says a mark made after the pay covers it', async () => {
    const result = await read({}, [
      { data: { id: 'd-1', is_completed: true } },
      { data: [{ completed_at: '2026-12-27T12:00:00Z', status_changed_at: '2026-12-27T09:00:00Z' }] },
    ])
    expect(result).toEqual({ ok: true, mark: { deadline_id: 'd-1', is_completed: true, marked: true } })
  })

  it('does not count a mark made before the pay went out', async () => {
    const result = await read({}, [
      { data: { id: 'd-1', is_completed: true } },
      { data: [{ completed_at: '2026-12-20T12:00:00Z', status_changed_at: '2026-12-20T09:00:00Z' }] },
    ])
    expect(result).toEqual({ ok: true, mark: { deadline_id: 'd-1', is_completed: true, marked: false } })
  })

  it('reports an unread deadline as an error', async () => {
    const result = await read({}, [{ error: { message: 'db down' } }])
    expect(result.ok).toBe(false)
  })
})
