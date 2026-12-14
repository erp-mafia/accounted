import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchVatByraanstand, readVatByraanstand } from '../vat-byraanstand'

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

describe('fetchVatByraanstand', () => {
  it('maps each company to what it stated, reading only the rows that state it', async () => {
    const { supabase, chains } = settingsRead([
      { company_id: 'company-1', vat_byraanstand: true },
      { company_id: 'company-2', vat_byraanstand: false },
    ])
    expect([...(await fetchVatByraanstand(supabase))]).toEqual([
      ['company-1', true],
      ['company-2', false],
    ])
    expect(chains[0].select).toHaveBeenCalledWith('company_id, vat_byraanstand')
    expect(chains[0].not).toHaveBeenCalledWith('vat_byraanstand', 'is', null)
  })

  it('reads a database without the column yet (42703) as none, and throws any other failure', async () => {
    const before = settingsRead([], { code: '42703', message: 'column company_settings.vat_byraanstand does not exist' })
    expect((await fetchVatByraanstand(before.supabase)).size).toBe(0)
    const timeout = settingsRead([], { code: '57014', message: 'canceling statement due to statement timeout' })
    await expect(fetchVatByraanstand(timeout.supabase)).rejects.toMatchObject({ code: '57014' })
  })
})

describe('readVatByraanstand', () => {
  it("reads an enskild firma's byråanstånd: true only when it is stated so", async () => {
    expect(await readVatByraanstand(settingsRead([{ company_id: 'company-1', vat_byraanstand: true }]).supabase, 'company-1', 'enskild_firma')).toBe(true)
    expect(await readVatByraanstand(settingsRead([{ company_id: 'company-1', vat_byraanstand: false }]).supabase, 'company-1', 'enskild_firma')).toBe(false)
    expect(await readVatByraanstand(settingsRead([]).supabase, 'company-1', 'enskild_firma')).toBe(false)
  })

  it('reads nothing for a juridisk person, whose helårsmoms 36 kap. 6 § does not move', async () => {
    for (const form of ['aktiebolag', 'ideell_forening', 'ekonomisk_forening', null]) {
      const { supabase, from } = settingsRead([{ company_id: 'company-1', vat_byraanstand: true }])
      expect(await readVatByraanstand(supabase, 'company-1', form), String(form)).toBe(false)
      expect(from).not.toHaveBeenCalled()
    }
  })
})
