/**
 * Tests for the commit-time capability gate in commitPendingOperation.
 *
 * This is the twin of the MCP dispatch gate and the true external-service
 * chokepoint: it runs BEFORE the atomic claim, so a blocked op stays 'pending'
 * (re-approvable once the company subscribes) and an op staged DURING the trial
 * cannot be committed once the grant expires: regardless of caller (MCP approve
 * tool or the UI approval path).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return { ...actual, hasCapability: vi.fn() }
})
// Email is on every plan: the gate asks the month's free emails instead of email_send.
const freeEmailLimitRefusal = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
vi.mock('@/lib/usage/free-email', async () => ({ ...(await import('@/tests/free-email-fake')), freeEmailLimitRefusal }))
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => ({}),
}))
const reminderBatchItemsToSend = vi.hoisted(() => vi.fn())
vi.mock('@/lib/reminders/batch-commit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reminders/batch-commit')>()),
  reminderBatchApprovalRefusal: vi.fn(async () => null),
  reminderBatchItemsToSend,
}))

import { commitPendingOperation } from '../commit'
import { hasCapability } from '@/lib/entitlements/has-capability'

const mockHasCapability = vi.mocked(hasCapability)

function makePendingOp(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'send_invoice',
    status: 'pending',
    title: 'test',
    params: {},
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'high',
    created_at: '2026-06-01T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-06-01T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  freeEmailLimitRefusal.mockReset()
  freeEmailLimitRefusal.mockResolvedValue(null)
})

describe('commitPendingOperation: capability gate', () => {
  const LIMIT = {
    ok: false,
    code: 'EMAIL_FREE_LIMIT_REACHED',
    details: { period: '2026-12', included: 25, used: 25, left: 0, requested: 1 },
    messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
  }

  it('waits with send_invoice once the month\'s free emails are sent: 409, op left pending, the grant not asked', async () => {
    freeEmailLimitRefusal.mockResolvedValueOnce(LIMIT)
    const { supabase } = createQueuedMockSupabase() // no responses enqueued: the claim must never run

    const op = makePendingOp({ operation_type: 'send_invoice', params: { invoice_id: 'inv-1' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result).toMatchObject({
      status: 'failed',
      http_status: 409,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      error: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
      operation_status: 'pending',
    })
    expect(freeEmailLimitRefusal).toHaveBeenCalledWith('company-1', { requested: 1 })
    expect(mockHasCapability).not.toHaveBeenCalledWith(supabase, 'company-1', 'email_send')
  })

  it('asks room for every reminder a batch still sends', async () => {
    reminderBatchItemsToSend.mockResolvedValueOnce([{ invoice_id: 'a' }, { invoice_id: 'b' }, { invoice_id: 'c' }])
    freeEmailLimitRefusal.mockResolvedValueOnce({ ...LIMIT, details: { ...LIMIT.details, left: 2, requested: 3 } })
    const { supabase } = createQueuedMockSupabase()

    const op = makePendingOp({ operation_type: 'reminder_daily_batch', params: { batch_date: '2026-12-09', items: [] } })
    // Approved by a person in the web UI, as the batch must be.
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op, {
      commitMethod: 'user_accept',
      actor: { type: 'user', id: 'user-1' },
    } as never)

    expect(result).toMatchObject({ status: 'failed', code: 'EMAIL_FREE_LIMIT_REACHED', operation_status: 'pending' })
    expect(reminderBatchItemsToSend).toHaveBeenCalledWith(expect.anything(), 'company-1', 'op-1', op.params)
    expect(freeEmailLimitRefusal).toHaveBeenCalledWith('company-1', { requested: 3 })
  })

  // A sandbox holds the trial like any company, so the capability says yes. The
  // session and v1 send routes run guardSandbox; an approval came through here
  // with a verifikat posted and an email to a real address.
  it.each(['send_invoice', 'send_payslips', 'submit_vat_declaration'] as const)(
    'blocks %s for a sandbox company though its trial holds the capability: 403, op left pending',
    async (operation_type) => {
      mockHasCapability.mockResolvedValue(true)
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { is_sandbox: true }, error: null }) // the only read: the claim must never run

      const op = makePendingOp({ operation_type, params: { invoice_id: 'inv-1' } })
      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

      expect(result).toMatchObject({ status: 'failed', http_status: 403, code: 'sandbox_blocked', operation_status: 'pending' })
      expect(findCalls('pending_operations', 'update')).toEqual([])
    },
  )

  it('blocks submit_vat_declaration when skatteverket is not entitled', async () => {
    mockHasCapability.mockResolvedValue(false)
    const { supabase } = createQueuedMockSupabase()

    const op = makePendingOp({ operation_type: 'submit_vat_declaration', params: { period_type: 'monthly', year: 2025, period: 3 } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(403)
    expect(result.code).toBe('capability_blocked')
    expect(mockHasCapability).toHaveBeenCalledWith(supabase, 'company-1', 'skatteverket')
  })

  it('does NOT consult the gate for a free operation type', async () => {
    mockHasCapability.mockResolvedValue(false)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: null }) // claim resolves to "already claimed" → early 409, before any executor

    const op = makePendingOp({ operation_type: 'create_customer', params: { name: 'x' } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // create_customer is not in PAID_OPERATION_CAPABILITY_MAP: the gate is skipped.
    expect(mockHasCapability).not.toHaveBeenCalled()
    expect(result.status).toBe('failed') // claim returned no row (409); proves we got past the gate
  })
})
