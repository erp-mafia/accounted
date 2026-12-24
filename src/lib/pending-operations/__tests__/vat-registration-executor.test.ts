/**
 * Approving a staged VAT registration runs the same operation the v1 door runs
 * (src/lib/operations/vat-registrations.ts through commitRegisteredOperation),
 * against the books as they are then.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

import { commitPendingOperation } from '../commit'

const ID = '6f1d0000-0000-4000-8000-000000000001'
const ROW = {
  id: ID,
  country: 'NL',
  vat_number: 'NL123456789B01',
  currency: 'EUR',
  rates: ['21.00'],
  valid_from: null,
  valid_to: null,
  archived_at: null,
  accounts: [],
}

const staged = (operation_type: string, params: Record<string, unknown>) =>
  ({
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type,
    status: 'pending',
    title: 'Momsregistrering i NL',
    params,
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'low',
    created_at: '2026-12-23T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-12-23T00:00:00Z',
  }) as unknown as PendingOperation

const commit = (supabase: unknown, op: PendingOperation) =>
  commitPendingOperation(supabase as never, 'user-1', 'company-1', op)
const saves = (supabase: { rpc: unknown }) =>
  (supabase.rpc as ReturnType<typeof vi.fn>).mock.calls.filter(([name]) => name === 'save_vat_registration').map(([, params]) => params)

const NEW = { country: 'NL', vat_number: 'NL123456789B01', rates: [21] }

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: VAT registrations', () => {
  it('saves the approved registration on the numbers free at approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' } }) // CAS claim
    enqueue({
      data: [{ account_number: '3110', account_name: 'Taget sedan dess', account_class: 3, is_active: true, default_vat_rate: null, default_vat_treatment: null, vat_box: null, oss_country: null }],
    }) // kontoplan
    enqueue({ data: [] }) // registrations
    enqueue({ data: ID }) // save
    enqueue({ data: null }) // finalize

    const result = await commit(supabase, staged('create_vat_registration', NEW))

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ registration: { vat_registration_id: ID } })
    const [params] = saves(supabase)
    expect(params).toMatchObject({ p_company_id: 'company-1', p_registration_id: null })
    expect(params.p_new_accounts[0].account_number).toBe('3120')
  })

  it('refuses one the country got since it was staged', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' } })
    enqueue({ data: [] })
    enqueue({ data: [ROW] })
    enqueue({ data: null })
    const result = await commit(supabase, staged('create_vat_registration', NEW))
    expect(result).toMatchObject({ code: 'VAT_REGISTRATION_EXISTS', http_status: 409 })
    expect(saves(supabase)).toEqual([])
  })

  it('re-validates the staged params: a rate that is no percentage never reaches the save', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' } })
    enqueue({ data: null })
    const result = await commit(supabase, staged('create_vat_registration', { ...NEW, rates: ['21 %'] }))
    expect(result).toMatchObject({ status: 'failed', code: 'VALIDATION_ERROR' })
    expect(saves(supabase)).toEqual([])
  })

  it('saves an approved change, and answers VAT_REGISTRATION_NOT_FOUND for one of another company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' } })
    enqueue({ data: [] })
    enqueue({ data: [ROW] })
    enqueue({ data: ID })
    enqueue({ data: null })
    const result = await commit(supabase, staged('update_vat_registration', { vat_registration_id: ID, archived: true }))
    expect(result).toMatchObject({ status: 'committed', data: { registration: { archived: true } } })
    expect(saves(supabase)[0]).toMatchObject({ p_registration_id: ID, p_registration: { archived: true } })

    const other = createQueuedMockSupabase()
    other.enqueue({ data: { id: 'op-1' } })
    other.enqueue({ data: [] })
    other.enqueue({ data: [] })
    other.enqueue({ data: null })
    expect(
      await commit(other.supabase, staged('update_vat_registration', { vat_registration_id: ID, archived: true })),
    ).toMatchObject({ code: 'VAT_REGISTRATION_NOT_FOUND', http_status: 404 })
  })
})
