/**
 * GET /api/bookkeeping/accounts/export: the kontoplan as CSV. The rows and
 * the ruta resolution are covered in lib/reports/__tests__/kontoplan-export.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '../export/route'

type Result = { data?: unknown; error?: unknown }

/** A client answering each table with its result, recording every builder call. */
function tableSupabase(results: Record<string, Result>) {
  const calls: { table: string; method: string; args: unknown[] }[] = []
  const from = (table: string) => {
    const result = results[table] ?? {}
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const builder: any = {}
    for (const method of ['select', 'eq', 'order', 'range', 'maybeSingle']) {
      builder[method] = (...args: unknown[]) => {
        calls.push({ table, method, args })
        return builder
      }
    }
    builder.then = (resolve: (value: unknown) => void) =>
      resolve({ data: result.data ?? null, error: result.error ?? null })
    return builder
  }
  return { supabase: { from: vi.fn(from) }, calls }
}

const CHART = [
  { account_number: '1930', account_name: 'Företagskonto', account_class: 1, is_active: true, sru_code: '7281', default_vat_rate: null, default_vat_treatment: null, vat_box: null },
  { account_number: '2617', account_name: 'Utgående moms import', account_class: 2, is_active: true, sru_code: null, default_vat_rate: null, default_vat_treatment: null, vat_box: '60' },
  { account_number: '4519', account_name: 'Inköp varor EU', account_class: 4, is_active: false, sru_code: null, default_vat_rate: 0.25, default_vat_treatment: 'reverse_charge_eu_goods', vat_box: null },
]

const get = () => GET(createMockRequest('/api/bookkeeping/accounts/export'), createMockRouteParams({}))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/bookkeeping/accounts/export', () => {
  it('returns 401 when not authenticated, reading nothing', async () => {
    const { supabase } = tableSupabase({})
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await get()
    expect(response.status).toBe(401)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('answers the whole chart as a CSV download with each account’s moms setting and ruta', async () => {
    const { supabase, calls } = tableSupabase({
      chart_of_accounts: { data: CHART },
      company_settings: { data: { company_name: 'Exempel AB' } },
    })
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    const response = await get()
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/csv; charset=utf-8')
    expect(response.headers.get('Content-Disposition')).toMatch(/attachment; filename="kontoplan-exempel-ab-\d{8}\.csv"/)

    const body = await response.text()
    expect(body.split('\r\n')).toEqual([
      'Konto;Benämning;Status;Momskod;Standard moms;Momsruta;SRU-kod',
      '1930;Företagskonto;Aktiv;;;;7281',
      '2617;Utgående moms import;Aktiv;;;60;',
      '4519;Inköp varor EU;Inaktiv;EU-varor (ruta 35/20);25 %;20;',
      '',
    ])

    // The company's own chart, inactive accounts included, in account order.
    const chartCalls = calls.filter((call) => call.table === 'chart_of_accounts')
    expect(chartCalls).toContainEqual({ table: 'chart_of_accounts', method: 'eq', args: ['company_id', 'company-1'] })
    expect(chartCalls.some((call) => call.method === 'eq' && call.args[0] === 'is_active')).toBe(false)
    expect(chartCalls).toContainEqual({ table: 'chart_of_accounts', method: 'order', args: ['account_number'] })
  })

  it('answers a 500 envelope, not a file, when the chart cannot be read', async () => {
    const { supabase } = tableSupabase({
      chart_of_accounts: { error: { message: 'statement timeout' } },
      company_settings: { data: { company_name: 'Exempel AB' } },
    })
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    const response = await get()
    expect(response.status).toBe(500)
    expect(response.headers.get('Content-Disposition')).toBeNull()
  })
})
