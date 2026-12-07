import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { countCompanyUsage, countUsageByCompany } from '../counters'
import { countPeppolAddon, countPeppolAddonsByCompany } from '../peppol-addon'
import { USAGE_GAUGE_KINDS, USAGE_GATED_KINDS, USAGE_PRICES, usageLine } from '../kinds'

type ChainCall = { method: string; args: unknown[] }

const filters = (calls: ChainCall[]) => calls.filter((c) => c.method === 'eq').map((c) => c.args)

describe('the Peppol add-on as a usage kind', () => {
  it('is a monthly fee with nothing included, counted as a state and gated on an open charge', () => {
    expect(USAGE_PRICES.peppol_addon).toEqual({ includedPerMonth: 0, unitPriceOre: 4900 })
    expect(USAGE_GAUGE_KINDS.has('peppol_addon')).toBe(true)
    expect(USAGE_GATED_KINDS.has('peppol_addon')).toBe(true)
    expect(usageLine('peppol_addon', 1)).toMatchObject({ billable: 1, amount_ore: 4900 })
    expect(usageLine('peppol_addon', 0)).toMatchObject({ billable: 0, amount_ore: 0 })
  })

  it('counts one for a company whose Peppol is on as the add-on, none otherwise', async () => {
    const on = createTableMockSupabase({ peppol_access: { data: { company_id: 'c1' } } })
    expect(await countPeppolAddon(on.supabase as unknown as SupabaseClient, 'c1')).toBe(1)
    expect(filters(on.calls)).toEqual([['company_id', 'c1'], ['status', 'enabled'], ['included_in_plan', false]])

    const off = createTableMockSupabase({ peppol_access: { data: null } })
    expect(await countPeppolAddon(off.supabase as unknown as SupabaseClient, 'c1')).toBe(0)
  })

  it('counts every company on as the add-on for the monthly statements', async () => {
    const db = createTableMockSupabase({ peppol_access: { data: [{ company_id: 'c1' }, { company_id: 'c2' }] } })
    expect(await countPeppolAddonsByCompany(db.supabase as unknown as SupabaseClient)).toEqual(new Map([['c1', 1], ['c2', 1]]))
  })

  it('counts none before the column exists: every company\'s Peppol is part of its plan then', async () => {
    const missing = { data: null, error: { code: '42703', message: 'column peppol_access.included_in_plan does not exist' } }
    const one = createTableMockSupabase({ peppol_access: missing })
    expect(await countPeppolAddon(one.supabase as unknown as SupabaseClient, 'c1')).toBe(0)
    const all = createTableMockSupabase({ peppol_access: missing })
    expect(await countPeppolAddonsByCompany(all.supabase as unknown as SupabaseClient)).toEqual(new Map())
  })

  it('throws on any other failed read', async () => {
    const db = createTableMockSupabase({ peppol_access: { data: null, error: { code: '57014', message: 'timeout' } } })
    await expect(countPeppolAddon(db.supabase as unknown as SupabaseClient, 'c1')).rejects.toThrow(/peppol_addon.*timeout/)
  })

  it('reaches the counters as a state: nothing before the month, the add-on now', async () => {
    const db = createTableMockSupabase({ peppol_access: { data: { company_id: 'c1' } } })
    const service = db.supabase as unknown as SupabaseClient
    expect(await countCompanyUsage(service, 'c1', 'peppol_addon', '2026-12')).toBe(1)
    expect(await countCompanyUsage(service, 'c1', 'peppol_addon', '2026-12', { before: true })).toBe(0)
    expect(await countUsageByCompany(service, 'peppol_addon', '2026-12', { before: true })).toEqual(new Map())
  })
})
