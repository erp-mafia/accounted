import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchIncomeReturnAnswers, readIncomeReturnAnswer } from '../income-return-answer'

/** A company_settings read that answers one page: these rows, or this error. */
function settingsRead(rows: Array<Record<string, unknown>>, error: { code: string; message: string } | null = null) {
  const chains: Array<Record<string, ReturnType<typeof vi.fn>>> = []
  const from = vi.fn(() => {
    const chain: Record<string, ReturnType<typeof vi.fn>> = {}
    for (const method of ['select', 'not', 'eq', 'order']) chain[method] = vi.fn(() => chain)
    chain.range = vi.fn(async () => (error ? { data: null, error } : { data: rows, error: null }))
    chains.push(chain)
    return chain
  })
  return { supabase: { from } as unknown as SupabaseClient, from, chains }
}

describe('fetchIncomeReturnAnswers', () => {
  it('maps each company to its answer, reading only the rows that hold one', async () => {
    const { supabase, chains } = settingsRead([
      { company_id: 'company-1', income_return_required: false },
      { company_id: 'company-2', income_return_required: true },
      { company_id: 'company-3', income_return_required: null },
    ])
    const answers = await fetchIncomeReturnAnswers(supabase)
    expect([...answers]).toEqual([
      ['company-1', false],
      ['company-2', true],
    ])
    expect(chains[0].select).toHaveBeenCalledWith('company_id, income_return_required')
    expect(chains[0].not).toHaveBeenCalledWith('income_return_required', 'is', null)
    expect(chains[0].eq).not.toHaveBeenCalled()
  })

  it('reads one company when asked for one', async () => {
    const { supabase, chains } = settingsRead([{ company_id: 'company-1', income_return_required: false }])
    await fetchIncomeReturnAnswers(supabase, 'company-1')
    expect(chains[0].eq).toHaveBeenCalledWith('company_id', 'company-1')
  })

  it('reads a database without the column yet (42703) as no answers', async () => {
    const { supabase } = settingsRead([], { code: '42703', message: 'column company_settings.income_return_required does not exist' })
    expect((await fetchIncomeReturnAnswers(supabase)).size).toBe(0)
  })

  it('throws any other failure', async () => {
    const { supabase } = settingsRead([], { code: '57014', message: 'canceling statement due to statement timeout' })
    await expect(fetchIncomeReturnAnswers(supabase)).rejects.toMatchObject({ code: '57014' })
  })
})

describe('readIncomeReturnAnswer', () => {
  it("reads an ideell förening's answer, and null while it has not answered", async () => {
    const answered = settingsRead([{ company_id: 'company-1', income_return_required: false }])
    expect(await readIncomeReturnAnswer(answered.supabase, 'company-1', 'ideell_forening')).toBe(false)
    const unanswered = settingsRead([])
    expect(await readIncomeReturnAnswer(unanswered.supabase, 'company-1', 'ideell_forening')).toBeNull()
  })

  it('reads nothing for a form that files whatever its income, or an unknown form', async () => {
    for (const form of ['aktiebolag', 'ekonomisk_forening', 'enskild_firma', 'bostadsrattsforening', null, 'handelsbolag']) {
      const { supabase, from } = settingsRead([{ company_id: 'company-1', income_return_required: false }])
      expect(await readIncomeReturnAnswer(supabase, 'company-1', form), String(form)).toBeNull()
      expect(from).not.toHaveBeenCalled()
    }
  })
})
