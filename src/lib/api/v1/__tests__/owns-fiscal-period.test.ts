import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { ownsFiscalPeriod } from '../owns-fiscal-period'

describe('ownsFiscalPeriod', () => {
  it('answers whether the period is the company\'s', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'fp-1' } })
    expect(await ownsFiscalPeriod(supabase as never, 'company-1', 'fp-1')).toBe(true)
    enqueue({ data: null })
    expect(await ownsFiscalPeriod(supabase as never, 'company-1', 'fp-2')).toBe(false)
  })

  it('throws on a failed read, with its SQLSTATE, instead of answering the period as another company\'s', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
    await expect(ownsFiscalPeriod(supabase as never, 'company-1', 'fp-1')).rejects.toMatchObject({ code: '57014' })
  })
})
