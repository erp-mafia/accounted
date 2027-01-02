import { describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { priorYearDeficit, priorYearDeficitWarning } from '../prior-year-deficit'

const CURRENT = { period_start: '2025-01-01', previous_period_id: null }

describe('priorYearDeficit (INK2S 4.14 a reminder)', () => {
  it("gives last year's 4.16 underskott, whole kronor, with the year's name", async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'period-0', name: 'Räkenskapsår 2024', period_end: '2024-12-31' } })
    const declarationOf = vi.fn(async () => ({ ink2s: { '7770': 84_210.9 } }))

    const hint = await priorYearDeficit(supabase as never, 'company-1', CURRENT, declarationOf)

    expect(hint).toEqual({ fiscalPeriodName: 'Räkenskapsår 2024', deficit: 84_210 })
    expect(declarationOf).toHaveBeenCalledWith('period-0')
    expect(priorYearDeficitWarning(hint!)).toContain('underskott på 84210 kr')
    expect(priorYearDeficitWarning(hint!)).toContain('punkt 4.14a')
  })

  it("counts last year's koncernbidragsspärrat 4.14 c with its 4.16, as point 1.2 does", async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'period-0', name: 'Räkenskapsår 2024', period_end: '2024-12-31' } })
    const hint = await priorYearDeficit(supabase as never, 'company-1', CURRENT, async () => ({ ink2s: { '7770': 50_000, '7672': 300_000 } }))
    expect(hint).toEqual({ fiscalPeriodName: 'Räkenskapsår 2024', deficit: 350_000 })
  })

  it('is quiet when last year ended in an överskott', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'period-0', name: '2024', period_end: '2024-12-31' } })

    expect(await priorYearDeficit(supabase as never, 'company-1', CURRENT, async () => ({ ink2s: { '7770': 0 } }))).toBeNull()
  })

  it('is quiet without a previous year next to this one', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    const declarationOf = vi.fn()

    expect(await priorYearDeficit(supabase as never, 'company-1', CURRENT, declarationOf)).toBeNull()
    expect(declarationOf).not.toHaveBeenCalled()
  })

  it.each([
    ['the year before', { data: null, error: { message: 'canceling statement due to statement timeout' } }],
    ["last year's declaration", { data: { id: 'period-0', name: '2024', period_end: '2024-12-31' } }],
  ])('says that it was not checked when %s cannot be read, and never fails the declaration', async (_what, yearBefore) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue(yearBefore)

    const hint = await priorYearDeficit(supabase as never, 'company-1', CURRENT, async () => {
      throw new Error('canceling statement due to statement timeout')
    })

    expect(hint).not.toBeNull()
    // 4.14 a can only be entered while the year is open, before its tax is booked.
    expect(priorYearDeficitWarning(hint!)).toMatch(/^Kunde inte kontrolleras: .*underskott.*punkt 4\.14a.*innan skatten bokförs.*ange det .* Dispositioner/)
  })
})
