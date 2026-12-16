import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createFakeDb } from '@/lib/spend/__tests__/fake-db'
import { getDashboardNavFlags } from '../nav-flags'

function makeSupabase(
  rpcResult: { data?: unknown; error?: { code?: string; message?: string } | null },
  probes: Record<string, unknown[]> = {},
) {
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {}
    const self: unknown = new Proxy(chain, {
      get: (_t, prop) => {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => resolve({ data: probes[table] ?? [], error: null })
        }
        return () => self
      },
    })
    return self
  })
  const rpc = vi.fn(async () => ({ data: rpcResult.data ?? null, error: rpcResult.error ?? null }))
  return { supabase: { from, rpc } as unknown as SupabaseClient, from, rpc }
}

describe('getDashboardNavFlags', () => {
  it('reads both flags from the RPC row and only probes expense_claims, employee_expense_reports, pos_connections and spend_connections beside it', async () => {
    const { supabase, from, rpc } = makeSupabase({ data: [{ has_webshop: true, has_mileage_trips: false }] })
    expect(await getDashboardNavFlags(supabase, 'c1')).toEqual({
      hasWebshop: true,
      hasMileageTrips: false,
      hasExpenseClaims: false,
      hasPosSales: false,
      hasSpend: false,
    })
    expect(rpc).toHaveBeenCalledWith('get_dashboard_nav_flags', { p_company_id: 'c1' })
    // The Utlägg, Kassarapporter and Kortköp rows are gated on existing rows (not
    // part of the RPC): limit-1 probes in the same wave, never the webshop/mileage tables.
    expect(from.mock.calls.map((c) => c[0])).toEqual(['expense_claims', 'employee_expense_reports', 'pos_connections', 'spend_connections'])
  })

  it('accepts a single-object payload and treats null flags as false', async () => {
    const { supabase } = makeSupabase({ data: { has_webshop: null, has_mileage_trips: true } })
    expect(await getDashboardNavFlags(supabase, 'c1')).toEqual({
      hasWebshop: false,
      hasMileageTrips: true,
      hasExpenseClaims: false,
      hasPosSales: false,
      hasSpend: false,
    })
  })

  it('shows the Utlägg row once a claim exists', async () => {
    const { supabase } = makeSupabase(
      { data: [{ has_webshop: false, has_mileage_trips: false }] },
      { expense_claims: [{ id: 'ec1' }] },
    )
    expect(await getDashboardNavFlags(supabase, 'c1')).toEqual({
      hasWebshop: false,
      hasMileageTrips: false,
      hasExpenseClaims: true,
      hasPosSales: false,
      hasSpend: false,
    })
  })

  it("shows the Utlägg row while an employee's expense report waits, before any claim exists", async () => {
    const { supabase } = makeSupabase(
      { data: [{ has_webshop: false, has_mileage_trips: false }] },
      { employee_expense_reports: [{ id: 'er1' }] },
    )
    expect((await getDashboardNavFlags(supabase, 'c1')).hasExpenseClaims).toBe(true)
  })

  it('asks only for reports that wait: a decided or withdrawn one is no reason for the row', async () => {
    const calls: Array<{ table: string; method: string; args: unknown[] }> = []
    const from = vi.fn((table: string) => {
      const self: unknown = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (prop === 'then') return (resolve: (v: unknown) => void) => resolve({ data: [], error: null })
            return (...args: unknown[]) => {
              calls.push({ table, method: String(prop), args })
              return self
            }
          },
        },
      )
      return self
    })
    const rpc = vi.fn(async () => ({ data: [{ has_webshop: false, has_mileage_trips: false }], error: null }))
    await getDashboardNavFlags({ from, rpc } as unknown as SupabaseClient, 'c1')
    const reportCalls = calls.filter((c) => c.table === 'employee_expense_reports')
    expect(reportCalls).toContainEqual({ table: 'employee_expense_reports', method: 'eq', args: ['company_id', 'c1'] })
    expect(reportCalls).toContainEqual({
      table: 'employee_expense_reports',
      method: 'in',
      args: ['status', ['pending', 'approving']],
    })
  })

  it.each(['PGRST202', '42883', '42501'])('falls back to the four probes when the RPC is unavailable (%s)', async (code) => {
    const { supabase, from } = makeSupabase({ error: { code } }, { webshop_orders: [{ id: 'o1' }] })
    expect(await getDashboardNavFlags(supabase, 'c1')).toEqual({
      hasWebshop: true,
      hasMileageTrips: false,
      hasExpenseClaims: false,
      hasPosSales: false,
      hasSpend: false,
    })
    expect(from.mock.calls.map((c) => c[0]).sort()).toEqual([
      'employee_expense_reports',
      'expense_claims',
      'mileage_trips',
      'nyehandel_connections',
      'pos_connections',
      'shopify_connections',
      'spend_connections',
      'webshop_orders',
      'woocommerce_connections',
      'zettle_connections',
    ])
  })

  it('degrades to hidden rows on any other error instead of probing', async () => {
    const { supabase, from } = makeSupabase({ error: { code: '57014', message: 'timeout' } })
    expect(await getDashboardNavFlags(supabase, 'c1')).toEqual({
      hasWebshop: false,
      hasMileageTrips: false,
      hasExpenseClaims: false,
      hasPosSales: false,
      hasSpend: false,
    })
    expect(from.mock.calls.map((c) => c[0])).toEqual(['expense_claims', 'employee_expense_reports', 'pos_connections', 'spend_connections'])
  })

  it('shows the Kassarapporter row once a POS connection exists', async () => {
    const { supabase } = makeSupabase(
      { data: [{ has_webshop: false, has_mileage_trips: false }] },
      { pos_connections: [{ id: 'pc1' }] },
    )
    expect(await getDashboardNavFlags(supabase, 'c1')).toEqual({
      hasWebshop: false,
      hasMileageTrips: false,
      hasExpenseClaims: false,
      hasPosSales: true,
      hasSpend: false,
    })
  })

  it('shows the Kortköp row once a spend connection exists', async () => {
    const { supabase } = makeSupabase(
      { data: [{ has_webshop: false, has_mileage_trips: false }] },
      { spend_connections: [{ id: 'sc1' }] },
    )
    expect(await getDashboardNavFlags(supabase, 'c1')).toEqual({
      hasWebshop: false,
      hasMileageTrips: false,
      hasExpenseClaims: false,
      hasPosSales: false,
      hasSpend: true,
    })
  })

  it.each([
    [['connecting'], false],
    [['active'], true],
    // Expenses received before a disconnect stay reachable.
    [['disconnected'], true],
    [['connecting', 'disconnected'], true],
  ])('counts a live or ended spend connection for the Kortköp row, never one still at the consent page (%j)', async (statuses, shown) => {
    // Real filtering on the rows: the probe's own status and company filters decide.
    const db = createFakeDb({
      spend_connections: [
        ...statuses.map((status, i) => ({ id: `sc${i}`, company_id: 'c1', status })),
        { id: 'other', company_id: 'c2', status: 'active' },
      ],
    })
    const rpc = vi.fn(async () => ({ data: [{ has_webshop: false, has_mileage_trips: false }], error: null }))
    const supabase = { from: db.client.from, rpc } as unknown as SupabaseClient
    expect((await getDashboardNavFlags(supabase, 'c1')).hasSpend).toBe(shown)
  })
})
