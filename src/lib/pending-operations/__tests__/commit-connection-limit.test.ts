/**
 * What the byrå lets a connection do, where a staged operation is committed
 * (lib/permissions/connection-limits.ts). Like the unattended ceiling
 * (commit-unattended-limit.test.ts), the check must run before the atomic
 * claim: nothing is enqueued, so a refusal below the claim would fail here,
 * and the operation stays pending for a person.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))

import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import type { LimitLevels } from '@/lib/permissions/connection-limits'
import { commitPendingOperation } from '../commit'

const operation = (type = 'create_voucher') =>
  ({
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: type,
    status: 'pending',
    title: 'test',
    params: {},
    preview_data: {},
    result_data: null,
    actor_type: 'api_key',
    actor_id: null,
    actor_label: null,
    risk_level: 'low',
    created_at: '2026-12-01T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-12-01T00:00:00Z',
  }) as unknown as PendingOperation

const limits = (levels: LimitLevels, companyId = 'company-1') => new Map([[companyId, levels]])
const agent = (connectionLimits: ReturnType<typeof limits>) => ({ type: 'mcp_oauth' as const, label: 'Claude (Anthropic)', connectionLimits })
const commit = (opts: Parameters<typeof commitPendingOperation>[4], op = operation()) => {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: null, error: null }) // past the limit, the claim finds no row
  return commitPendingOperation(supabase as never, 'user-1', 'company-1', op, opts)
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: what the byrå limits', () => {
  it.each([
    ['propose', 'CONNECTION_LIMIT_PROPOSE'],
    ['never', 'CONNECTION_LIMIT_NEVER'],
  ] as const)('%s: the connection does not approve, and the operation stays pending', async (level, code) => {
    const result = await commit({ commitMethod: 'api_key', actor: agent(limits({ 'bookkeeping.write': level })) })
    expect(result).toEqual(expect.objectContaining({ status: 'failed', code, http_status: 403, operation_status: 'pending' }))
    expect(result.error).toBeTruthy()
  })

  it('reads the limits off the request when the approval door did not hand them over', async () => {
    const result = await runWithActor(agent(limits({ 'bookkeeping.write': 'propose' })), () =>
      commit({ commitMethod: 'api_key', actor: { type: 'mcp_oauth', label: 'Claude (Anthropic)' } }),
    )
    expect(result.code).toBe('CONNECTION_LIMIT_PROPOSE')
  })

  it('leaves another permission, another company and a person alone', async () => {
    for (const opts of [
      { commitMethod: 'api_key' as const, actor: agent(limits({ invoicing: 'never' })) },
      { commitMethod: 'api_key' as const, actor: agent(limits({ 'bookkeeping.write': 'never' }, 'company-2')) },
      { commitMethod: 'user_accept' as const, actor: { type: 'user' as const, label: 'Anna' } },
      {},
    ]) {
      expect((await commit(opts)).code ?? '').not.toMatch(/^CONNECTION_/)
    }
  })
})
