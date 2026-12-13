import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

// Members and names are read as the service role (profiles are private under RLS).
const service = createTableMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: () => service.supabase,
}))

import { loadListAttest } from '../list-attest-read'
import type { ListAttestRow } from '../list-attest'

const user = createTableMockSupabase()
const supabase = user.supabase as unknown as SupabaseClient

const POLICY_ROW = {
  company_id: 'c1',
  enabled: true,
  threshold_amount: 1000,
  mode: 'any',
  attesters: ['kim', 'robin'],
  preparer_may_attest: false,
  two_step_from_sek: null,
  updated_by: null,
  updated_at: null,
}

const row = (id: string, over: Partial<ListAttestRow> = {}): ListAttestRow => ({
  id,
  user_id: 'alex',
  status: 'registered',
  approved_at: null,
  approved_by: null,
  is_credit_note: false,
  currency: 'SEK',
  total: 12000,
  total_sek: null,
  exchange_rate: null,
  due_date: '2026-12-15',
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  user.reset()
  service.reset()
  user.setTable('company_attest_policies', { data: POLICY_ROW })
  user.setTable('company_settings', { data: { accounting_method: 'accrual' } })
  user.setTable('company_attest_limits', { data: [] })
  user.setTable('supplier_invoice_attestations', { data: [] })
  service.setTable('company_members', {
    data: [
      { user_id: 'alex', role: 'member' },
      { user_id: 'kim', role: 'owner' },
      { user_id: 'robin', role: 'viewer' },
    ],
  })
  service.setTable('profiles', {
    data: [
      { id: 'kim', email: 'kim@example.com', full_name: 'Kim Lindqvist' },
      { id: 'robin', email: 'robin@example.com', full_name: 'Robin Ek' },
    ],
  })
})

describe('loadListAttest', () => {
  it('names who attested, whom an invoice waits for, and what is below the threshold', async () => {
    const result = await loadListAttest(supabase, 'c1', [
      row('si-attested', { status: 'approved', approved_at: '2026-11-03T09:00:00Z', approved_by: 'kim' }),
      row('si-waiting'),
      row('si-small', { total: 500 }),
      row('si-paid', { status: 'paid', approved_at: '2026-10-01T09:00:00Z', approved_by: 'kim' }),
    ])

    expect(result).toEqual(
      new Map([
        ['si-attested', { kind: 'attested', by: 'Kim', at: '2026-11-03T09:00:00Z' }],
        ['si-waiting', { kind: 'waiting', on: ['Kim', 'Robin'] }],
        ['si-small', { kind: 'below_threshold' }],
      ]),
    )
    // The decisions are read for the invoice that waits, inside the company: one grouped read.
    expect(user.findCall('supplier_invoice_attestations', 'in')).toEqual(['supplier_invoice_id', ['si-waiting']])
    expect(user.findCalls('supplier_invoice_attestations', 'eq')).toContainEqual(['company_id', 'c1'])
    expect(service.findCall('profiles', 'in')).toEqual(['id', ['kim', 'robin']])
  })

  it('reads no decisions, members or limits when nothing waits for attest', async () => {
    const result = await loadListAttest(supabase, 'c1', [
      row('si-attested', { status: 'approved', approved_at: '2026-11-03T09:00:00Z', approved_by: 'kim' }),
    ])

    expect(result?.get('si-attested')).toEqual({ kind: 'attested', by: 'Kim', at: '2026-11-03T09:00:00Z' })
    expect(user.tables()).not.toContain('supplier_invoice_attestations')
    expect(user.tables()).not.toContain('company_attest_limits')
    // The one read of the members is for the name of whoever attested.
    expect(service.findCalls('company_members', 'in')).toEqual([['user_id', ['kim']]])
    expect(service.findCalls('company_members', 'select')).toHaveLength(1)
  })

  it('answers null for a company without an attest step, and reads nothing more', async () => {
    user.setTable('company_settings', { data: { accounting_method: 'cash' } })

    expect(await loadListAttest(supabase, 'c1', [row('si-waiting')])).toBeNull()
    expect(user.tables()).not.toContain('supplier_invoice_attestations')
    expect(service.tables()).toEqual([])
  })

  it('throws when the policy cannot be read: the list route decides how to degrade', async () => {
    user.setTable('company_attest_policies', { data: null, error: { message: 'statement timeout' } })

    await expect(loadListAttest(supabase, 'c1', [row('si-waiting')])).rejects.toBeTruthy()
  })
})
