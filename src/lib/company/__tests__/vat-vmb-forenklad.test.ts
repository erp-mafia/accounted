import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { readVmbForenklad } from '../vat-vmb-forenklad'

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
  return { supabase: { from } as unknown as SupabaseClient, chains }
}

describe('readVmbForenklad', () => {
  it("reads the company's yes and no, and null when it has not answered", async () => {
    expect(await readVmbForenklad(settingsRead([{ company_id: 'company-1', vat_vmb_forenklad: true }]).supabase, 'company-1')).toBe(true)
    expect(await readVmbForenklad(settingsRead([{ company_id: 'company-1', vat_vmb_forenklad: false }]).supabase, 'company-1')).toBe(false)
    expect(await readVmbForenklad(settingsRead([]).supabase, 'company-1')).toBeNull()
  })

  it("reads only the company's own row, and only where it answered", async () => {
    const { supabase, chains } = settingsRead([{ company_id: 'company-1', vat_vmb_forenklad: true }])
    await readVmbForenklad(supabase, 'company-1')
    expect(chains[0].select).toHaveBeenCalledWith('company_id, vat_vmb_forenklad')
    expect(chains[0].eq).toHaveBeenCalledWith('company_id', 'company-1')
    expect(chains[0].not).toHaveBeenCalledWith('vat_vmb_forenklad', 'is', null)
  })

  it('reads a database without the column yet (42703) as not answered, and throws any other failure', async () => {
    const before = settingsRead([], { code: '42703', message: 'column company_settings.vat_vmb_forenklad does not exist' })
    expect(await readVmbForenklad(before.supabase, 'company-1')).toBeNull()
    const timeout = settingsRead([], { code: '57014', message: 'canceling statement due to statement timeout' })
    await expect(readVmbForenklad(timeout.supabase, 'company-1')).rejects.toMatchObject({ code: '57014' })
  })
})
