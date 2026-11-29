/**
 * The one-off repair's two cron doors: the cron secret, the run's one
 * correlation id, and the undo that takes back only the runs it names.
 * What the repair links is tested in lib/reconciliation/__tests__ and on
 * real Postgres (tests/pg/typed-voucher-link-repair.pg.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCronRequest } from '@/tests/helpers'

const { mockRepair, mockUndo, serviceClient } = vi.hoisted(() => ({
  mockRepair: vi.fn(),
  mockUndo: vi.fn(),
  serviceClient: { from: () => ({}) },
}))
vi.mock('@/lib/supabase/service-client', () => ({ createServiceRoleClient: () => serviceClient }))
vi.mock('@/lib/reconciliation/typed-voucher-link-repair', () => ({
  repairTypedVoucherBankLinks: mockRepair,
  undoTypedVoucherBankLinkRepair: mockUndo,
}))

import { GET as repair } from '../route'
import { GET as undo } from '../../undo/cron/route'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('CRON_SECRET', 'cron-secret')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role')
  mockRepair.mockImplementation(async (_db: unknown, options: { correlationId: string }) => ({
    correlation_id: options.correlationId,
    complete: true,
    companies_with_open_rows: 1,
    candidates: 1,
    linked: 1,
    suggested: 0,
    unrecorded: 0,
    failed_companies: 0,
  }))
  mockUndo.mockResolvedValue({ correlation_ids: [], recorded: 0, unlinked: 0, changed_since: 0, failed: 0, complete: true })
})

describe('GET /api/reconciliation/typed-voucher-repair/cron', () => {
  it('returns 401 without the cron secret, and repairs nothing', async () => {
    const response = await repair(createCronRequest('/api/reconciliation/typed-voucher-repair/cron', 'Bearer wrong'))

    expect(response.status).toBe(401)
    expect(mockRepair).not.toHaveBeenCalled()
  })

  it('runs the repair on the service client under one correlation id, the uuid of the run\'s request id', async () => {
    const response = await repair(createCronRequest('/api/reconciliation/typed-voucher-repair/cron', 'Bearer cron-secret'))
    const body = (await response.json()) as { data: { correlation_id: string; linked: number } }

    expect(response.status).toBe(200)
    expect(mockRepair).toHaveBeenCalledTimes(1)
    const [client, options] = mockRepair.mock.calls[0] as [unknown, { correlationId: string; budget: { allows: () => boolean } }]
    expect(client).toBe(serviceClient)
    expect(options.correlationId).toMatch(UUID)
    expect(options.budget.allows()).toBe(true)
    expect(body.data).toMatchObject({ correlation_id: options.correlationId, linked: 1 })
  })
})

describe('GET /api/reconciliation/typed-voucher-repair/undo/cron', () => {
  it('returns 401 without the cron secret, and takes nothing back', async () => {
    const response = await undo(createCronRequest('/api/reconciliation/typed-voucher-repair/undo/cron', 'Bearer wrong'))

    expect(response.status).toBe(401)
    expect(mockUndo).not.toHaveBeenCalled()
  })

  it('names no run until one is written into the route, so a run takes nothing back', async () => {
    const response = await undo(createCronRequest('/api/reconciliation/typed-voucher-repair/undo/cron', 'Bearer cron-secret'))

    expect(response.status).toBe(200)
    expect(mockUndo).toHaveBeenCalledWith(serviceClient, expect.objectContaining({ correlationIds: [] }))
  })
})
