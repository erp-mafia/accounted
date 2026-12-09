/**
 * The signer roster as every door reads it, and a removal from it.
 *
 * listSignatureRequests: with no unbound slot the roster is the slots of the
 * version the database copies on a lock (annual_report_signer_roster_version:
 * the highest version number among the versions that have slots), not the
 * version whose slot was written last.
 *
 * removeSignerFromRoster: code that reaches production before migration
 * 20261208205500 meets no remove_annual_report_signer (nor its preview), and
 * removes as before: an unbound pending slot only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { listSignatureRequests, removeSignerFromRoster } from '../signature-service'

const COMPANY = 'company-1'
const PERIOD = 'period-1'
const V1 = 'version-1'
const V2 = 'version-2'

function slot(id: string, versionId: string | null, createdAt: string, versionNumber?: number) {
  return {
    id,
    user_id: 'user-1',
    company_id: COMPANY,
    fiscal_period_id: PERIOD,
    role: 'Styrelseledamot',
    signer_name: `Person ${id}`,
    status: 'pending',
    signed_at: null,
    created_at: createdAt,
    updated_at: createdAt,
    annual_report_version_id: versionId,
    signing_method: null,
    evidence_reference: null,
    evidence_recorded_at: null,
    ...(versionNumber === undefined ? {} : { bound_version: versionId ? { version_number: versionNumber } : null }),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('listSignatureRequests', () => {
  it('reads the roster of the highest version number, also when another version has the newest slot', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: [
        slot('v2-a', V2, '2027-03-01T08:00:00Z', 2),
        slot('v2-b', V2, '2027-03-01T08:00:00Z', 2),
        // Written later, on the older version: not the roster a lock copies.
        slot('v1-a', V1, '2027-03-02T08:00:00Z', 1),
      ],
    })

    const roster = await listSignatureRequests(supabase as never, COMPANY, PERIOD)

    expect(roster.map((row) => row.id)).toEqual(['v2-a', 'v2-b'])
    // The version number is read through the slot's version, and goes out with no slot.
    expect(String(findCall('arsredovisning_signature_requests', 'select')?.[0])).toContain(
      'bound_version:annual_report_versions!annual_report_version_id(version_number)',
    )
    expect(roster.every((row) => !('bound_version' in row))).toBe(true)
  })

  it('reads the unbound pending slots when there are any: the roster the next lock binds', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        slot('v1-a', V1, '2027-03-01T08:00:00Z', 1),
        slot('copy-a', null, '2027-03-02T08:00:00Z', 0),
        slot('added', null, '2027-03-02T08:00:01Z', 0),
      ],
    })

    const roster = await listSignatureRequests(supabase as never, COMPANY, PERIOD)

    expect(roster.map((row) => row.id)).toEqual(['copy-a', 'added'])
    expect(roster.every((row) => !('bound_version' in row))).toBe(true)
  })

  it('falls back to the newest slot when no version number was read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [slot('v1-a', V1, '2027-03-01T08:00:00Z'), slot('v2-a', V2, '2027-03-02T08:00:00Z')],
    })

    const roster = await listSignatureRequests(supabase as never, COMPANY, PERIOD)

    expect(roster.map((row) => row.id)).toEqual(['v2-a'])
  })
})

describe('removeSignerFromRoster', () => {
  const removed = { role: 'Styrelseledamot', signer_name: 'Anna Andersson' }

  it('asks the database, and touches no row itself', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [removed] })

    await expect(
      removeSignerFromRoster(supabase as never, COMPANY, 'user-1', PERIOD, 'slot-1', { dryRun: false }),
    ).resolves.toEqual(removed)
    expect(supabase.rpc).toHaveBeenCalledWith('remove_annual_report_signer', {
      p_company_id: COMPANY,
      p_fiscal_period_id: PERIOD,
      p_signature_id: 'slot-1',
      p_user_id: 'user-1',
    })
    expect(supabase.from).not.toHaveBeenCalled()
    expect(findCall('arsredovisning_signature_requests', 'delete')).toBeUndefined()
  })

  it('deletes an unbound pending slot as before when the function is missing (deployed ahead of the migration)', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.remove_annual_report_signer' } })
    enqueue({ data: removed })

    await expect(
      removeSignerFromRoster(supabase as never, COMPANY, 'user-1', PERIOD, 'slot-1', { dryRun: false }),
    ).resolves.toEqual(removed)
    expect(findCall('arsredovisning_signature_requests', 'delete')).toBeDefined()
    expect(findCalls('arsredovisning_signature_requests', 'eq')).toEqual([
      ['id', 'slot-1'],
      ['company_id', COMPANY],
      ['fiscal_period_id', PERIOD],
      ['status', 'pending'],
    ])
    expect(findCall('arsredovisning_signature_requests', 'is')).toEqual(['annual_report_version_id', null])
  })

  it('answers that nothing was removed for a bound slot when the function is missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '42883', message: 'function public.remove_annual_report_signer does not exist' } })
    enqueue({ data: null })

    await expect(
      removeSignerFromRoster(supabase as never, COMPANY, 'user-1', PERIOD, 'slot-1', { dryRun: false }),
    ).resolves.toBeNull()
  })

  it('a dry run reads the unbound pending slot when the preview is missing, and deletes nothing', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.remove_annual_report_signer_preview' } })
    enqueue({ data: removed })

    await expect(
      removeSignerFromRoster(supabase as never, COMPANY, 'user-1', PERIOD, 'slot-1', { dryRun: true }),
    ).resolves.toEqual(removed)
    expect(supabase.rpc).toHaveBeenCalledWith('remove_annual_report_signer_preview', {
      p_company_id: COMPANY,
      p_fiscal_period_id: PERIOD,
      p_signature_id: 'slot-1',
    })
    expect(findCall('arsredovisning_signature_requests', 'select')).toEqual(['role, signer_name'])
    expect(findCall('arsredovisning_signature_requests', 'is')).toEqual(['annual_report_version_id', null])
    expect(findCall('arsredovisning_signature_requests', 'delete')).toBeUndefined()
  })

  it('throws on any other database error', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '42501', message: 'permission denied' } })

    await expect(
      removeSignerFromRoster(supabase as never, COMPANY, 'user-1', PERIOD, 'slot-1', { dryRun: false }),
    ).rejects.toThrow('Failed to remove annual report signer: permission denied')
    expect(supabase.from).not.toHaveBeenCalled()
  })
})
