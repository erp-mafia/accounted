/**
 * The pending operation events as public events: each reaches the webhooks
 * subscribed to its type and the event feed with the proposal by id and its
 * state, and never its title, preview, params, result, reason, the stager's
 * label or the actor's user id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

const serviceClient = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn(() => serviceClient.current) }))
vi.mock('../dispatch-kick', () => ({ kickWebhookDispatch: vi.fn() }))

import { eventBus } from '@/lib/events/bus'
import { writeEventLog } from '@/lib/events/handlers/event-log-handler'
import { emitProposalsCreated, emitProposalsResolved, type ProposalOutcome } from '@/lib/pending-operations/events'
import { fanOutEvent } from '../handler'
import { PUBLIC_WEBHOOK_EVENTS } from '../public-events'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const USER = 'a0000000-0000-4000-8000-000000000001'
const OPERATION = 'e0000000-0000-4000-8000-000000000001'
const KEY = 'b0000000-0000-4000-8000-000000000001'
const STAGED_AT = '2026-12-11T08:00:00.000Z'
const ENDED_AT = '2026-12-11T09:00:00.000Z'

/** A whole row, every field an event leaves out filled in. */
const ROW = {
  id: OPERATION,
  company_id: COMPANY,
  user_id: USER,
  operation_type: 'create_salary_run',
  status: 'pending',
  title: 'Example title',
  params: { employee: 'Example Person' },
  preview_data: { net_pay: 31250 },
  result_data: { note: 'Example result' },
  actor_type: 'api_key',
  actor_id: KEY,
  actor_label: 'Example label',
  agent_reason: 'Example reason',
  rejection_reason: 'Example rejection',
  risk_level: 'high',
  created_at: STAGED_AT,
} as unknown as PendingOperation

const ABOUT = { operationId: OPERATION, operationType: 'create_salary_run', riskLevel: 'high', actorType: 'api_key', actorId: KEY }

const end = (outcome: Omit<ProposalOutcome, 'resolved_at'>) => () => emitProposalsResolved([ROW], { ...outcome, resolved_at: ENDED_AT })

const SCENARIOS = [
  {
    type: 'pending_operation.created' as const,
    run: () => emitProposalsCreated([ROW]),
    data: { ...ABOUT, status: 'pending', taskState: 'working', createdAt: STAGED_AT },
  },
  {
    type: 'pending_operation.approved' as const,
    run: end({ status: 'committed' }),
    data: { ...ABOUT, status: 'committed', taskState: 'completed', resolvedAt: ENDED_AT, rejectionCategory: null },
  },
  {
    type: 'pending_operation.rejected' as const,
    run: end({ status: 'rejected', rejection_category: 'wrong_amount' }),
    data: { ...ABOUT, status: 'rejected', taskState: 'cancelled', resolvedAt: ENDED_AT, rejectionCategory: 'wrong_amount' },
  },
  {
    type: 'pending_operation.failed' as const,
    run: end({ status: 'rejected', rejection_category: 'failed' }),
    data: { ...ABOUT, status: 'rejected', taskState: 'failed', resolvedAt: ENDED_AT, rejectionCategory: 'failed' },
  },
]

describe('pending operation events as public events', () => {
  beforeEach(() => eventBus.clear())
  afterEach(() => eventBus.clear())

  it.each(SCENARIOS)('$type reaches the subscribed webhook and the event feed with ids and state only', async ({ type, run, data }) => {
    const sink = createTableMockSupabase({
      webhooks: { data: [{ id: 'wh-1', api_version_pinned: null, verified_at: '2026-10-01T00:00:00Z', verification_grace_ends_at: null }] },
    })
    serviceClient.current = sink.supabase
    eventBus.on(type, (payload) => writeEventLog(type, payload))
    eventBus.on(type, (payload) => fanOutEvent(type, payload))
    expect(PUBLIC_WEBHOOK_EVENTS).toContain(type)

    await run()

    expect(sink.findCall('webhooks', 'contains')).toEqual(['event_types', [type]])
    expect(sink.payloads('webhook_deliveries', 'insert')).toEqual([
      [expect.objectContaining({ webhook_id: 'wh-1', company_id: COMPANY, event_type: type, payload: { ...data, companyId: COMPANY } })],
    ])
    expect(sink.payloads('event_log', 'insert')).toEqual([
      { user_id: USER, company_id: COMPANY, event_type: type, entity_id: OPERATION, data },
    ])
  })
})
