import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/extensions/general/whatsapp-inbox/lib/process-inbound', () => ({
  processInboundMessage: vi.fn(),
  finalizeBurst: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: vi.fn().mockResolvedValue('event-1'),
}))

vi.mock('@/extensions/general/whatsapp-inbox/lib/graph-api', async () => {
  const actual = await vi.importActual<
    typeof import('@/extensions/general/whatsapp-inbox/lib/graph-api')
  >('@/extensions/general/whatsapp-inbox/lib/graph-api')
  return {
    ...actual,
    // The orphan pass drains through the same probe as the answer path: it
    // must never issue a real Graph round trip from a test.
    lookupMedia: vi.fn().mockResolvedValue({
      ok: true,
      url: 'https://lookaside.example/m1',
      mimeType: 'image/jpeg',
      fileSize: 1024,
    }),
  }
})

import {
  processInboundMessage,
  finalizeBurst,
} from '@/extensions/general/whatsapp-inbox/lib/process-inbound'
import { lookupMedia } from '@/extensions/general/whatsapp-inbox/lib/graph-api'
import { runSweep } from '@/extensions/general/whatsapp-inbox/lib/sweep'
import {
  COMPANY_CHOICE_EXPIRED,
  STAGED_AWAITING_COMPANY,
} from '@/extensions/general/whatsapp-inbox/lib/conversation'

const processMock = vi.mocked(processInboundMessage)
const finalizeMock = vi.mocked(finalizeBurst)
const lookupMediaMock = vi.mocked(lookupMedia)

const HOURS = 60 * 60 * 1000

function expiredConversation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conv-1',
    phone_link_id: 'link-1',
    state: 'awaiting_representation',
    context: {
      pending_question: {
        type: 'representation',
        inbox_item_id: 'item-9',
        asked_at: new Date(Date.now() - 49 * HOURS).toISOString(),
      },
      recent_questions: [
        {
          type: 'representation',
          inbox_item_id: 'item-9',
          asked_at: new Date(Date.now() - 49 * HOURS).toISOString(),
          status: 'open',
        },
      ],
    },
    company_id: null,
    service_window_expires_at: new Date(Date.now() - 25 * HOURS).toISOString(),
    debounce_until: null,
    pending_ack: false,
    ...overrides,
  }
}

describe('runSweep', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    processMock.mockResolvedValue({ kind: 'media_processed', conversationId: 'conv-1' })
    finalizeMock.mockResolvedValue(undefined)
  })

  it('re-claims stuck received rows, errors out max-attempts rows, finalizes touched bursts', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'm-fresh', attempts: 1, conversation_id: 'conv-1' },
        { id: 'm-dead', attempts: 3, conversation_id: 'conv-1' },
      ],
    }) // stuck received
    enqueue({ data: null }) // m-dead -> error update
    enqueue({ data: [] }) // stuck processing
    enqueue({ data: [] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({ data: [] }) // TTL scan
    enqueue({ data: [] }) // pin scan
    enqueue({ count: 2 }) // outbound failures, last 24h

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(processMock).toHaveBeenCalledTimes(1)
    expect(processMock).toHaveBeenCalledWith(supabase, 'm-fresh')
    expect(finalizeMock).toHaveBeenCalledWith(supabase, 'conv-1')
    expect(summary.reclaimedReceived).toBe(1)
    expect(summary.erroredMaxAttempts).toBe(1)
    expect(summary.finalizedAcks).toBe(1)
    expect(summary.outboundFailed24h).toBe(2)

    const errorPatch = findCalls('whatsapp_messages', 'update')[0][0] as Record<string, unknown>
    expect(errorPatch.processing_status).toBe('error')
    expect(errorPatch.error_message).toBe('Max attempts exceeded')
  })

  it('says so when Meta refuses the replies because of our own account', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] }) // stuck received
    enqueue({ data: [] }) // stuck processing
    enqueue({ data: [] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({ data: [] }) // TTL scan
    enqueue({ data: [] }) // pin scan
    enqueue({ count: 6 }) // outbound failures, last 24h
    enqueue({ data: [{ delivery_status: 'failed', error_message: '131042: Business eligibility payment issue' }] }) // settled replies

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.accountRefusal).toBe(131042)
    expect(summary.failedPasses).toEqual([])
  })

  it('leaves a receipt out of attempts for the next run when its phone link cannot be read, so the sender is told', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'm-dead', attempts: 3, conversation_id: 'conv-1', phone_link_id: 'link-1', message_type: 'image' }] })
    enqueue({ error: { message: 'statement timeout' } }) // phone link
    enqueue({ data: [] }) // stuck processing
    enqueue({ data: [] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({ data: [] }) // TTL scan
    enqueue({ data: [] }) // pin scan

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    // A parked row is never read again: this one is not parked.
    expect(findCalls('whatsapp_messages', 'update')).toEqual([])
    expect(summary.failedPasses).toEqual(['received'])
  })

  it('resets stuck processing rows back to received before re-running them', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [] }) // stuck received
    enqueue({ data: [{ id: 'm-stuck', attempts: 1, conversation_id: 'conv-2' }] })
    enqueue({ data: { id: 'm-stuck' } }) // guarded reset won
    enqueue({ data: [] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({ data: [] }) // TTL scan
    enqueue({ data: [] }) // pin scan

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    const resetPatch = findCalls('whatsapp_messages', 'update')[0][0] as Record<string, unknown>
    expect(resetPatch.processing_status).toBe('received')
    expect(processMock).toHaveBeenCalledWith(supabase, 'm-stuck')
    expect(summary.reclaimedProcessing).toBe(1)
  })

  it('claims stale pending_ack conversations through finalizeBurst', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] }) // stuck received
    enqueue({ data: [] }) // stuck processing
    enqueue({ data: [{ id: 'conv-7' }] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({ data: [] }) // TTL scan
    enqueue({ data: [] }) // pin scan

    await runSweep(supabase as unknown as SupabaseClient)

    expect(finalizeMock).toHaveBeenCalledWith(supabase, 'conv-7')
  })

  it('expires a 48h-old question: item moved_to_app, conversation back to idle, NOTHING sent', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [] }) // stuck received
    enqueue({ data: [] }) // stuck processing
    enqueue({ data: [] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({ data: [expiredConversation()] }) // TTL scan
    enqueue({
      data: {
        channel_context: {
          channel: 'whatsapp',
          pending_question: {
            type: 'representation',
            asked_at: new Date(Date.now() - 49 * HOURS).toISOString(),
            status: 'open',
          },
        },
      },
    }) // item context load
    enqueue({ data: null }) // item context update
    enqueue({ data: { company_id: 'company-1', correlation_id: null } }) // history lookup
    enqueue({ data: null }) // conversation -> idle
    enqueue({ data: [] }) // pin scan

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.expiredQuestions).toBe(1)
    const itemPatch = findCalls('invoice_inbox_items', 'update')[0][0] as {
      channel_context: { pending_question: { status: string } }
    }
    expect(itemPatch.channel_context.pending_question.status).toBe('moved_to_app')

    const conversationPatch = findCalls('whatsapp_conversations', 'update')[0][0] as {
      state: string
      context: { pending_question?: unknown; recent_questions: { status: string }[] }
    }
    expect(conversationPatch.state).toBe('idle')
    expect(conversationPatch.context.pending_question).toBeUndefined()
    expect(conversationPatch.context.recent_questions[0].status).toBe('moved_to_app')
    // Expiry is a silent hand-off: the service window is long gone.
    expect(finalizeMock).not.toHaveBeenCalled()
  })

  it('expires an abandoned company question: parked rows get the expired marker', async () => {
    const { supabase, enqueue, findCalls, calls } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({
      data: [
        expiredConversation({
          state: 'awaiting_company',
          context: {
            company_options: [{ id: 'company-1', name: 'A AB' }],
            pending_question: {
              type: 'company',
              inbox_item_id: null,
              asked_at: new Date(Date.now() - 49 * HOURS).toISOString(),
            },
          },
        }),
      ],
    })
    enqueue({ data: null }) // staged rows marker update
    enqueue({ data: null }) // conversation -> idle
    enqueue({ data: [] }) // pin scan

    await runSweep(supabase as unknown as SupabaseClient)

    const markerPatch = findCalls('whatsapp_messages', 'update')[0][0] as Record<string, unknown>
    expect(markerPatch.error_message).toBe(COMPANY_CHOICE_EXPIRED)
    expect(
      calls.some(
        (c) =>
          c.table === 'whatsapp_messages' &&
          c.method === 'eq' &&
          c.args[0] === 'error_message' &&
          c.args[1] === STAGED_AWAITING_COMPANY,
      ),
    ).toBe(true)

    const conversationPatch = findCalls('whatsapp_conversations', 'update')[0][0] as {
      state: string
      context: { company_options?: unknown }
    }
    expect(conversationPatch.state).toBe('idle')
    expect(conversationPatch.context.company_options).toBeUndefined()
  })

  it('clears expired 8h company pins', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] }) // TTL scan
    enqueue({
      data: [
        expiredConversation({
          state: 'idle',
          company_id: 'company-1',
          context: { pin_expires_at: new Date(Date.now() - 1000).toISOString(), pin_source: 'button' },
        }),
      ],
    }) // pin scan

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.clearedPins).toBe(1)
    const patch = findCalls('whatsapp_conversations', 'update')[0][0] as {
      company_id: string | null
      context: { pin_expires_at?: string; pin_source?: string }
    }
    expect(patch.company_id).toBeNull()
    expect(patch.context.pin_expires_at).toBeUndefined()
    expect(patch.context.pin_source).toBeUndefined()
  })
})

describe('runSweep: orphaned parked rows (#2062)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    processMock.mockResolvedValue({ kind: 'media_processed', conversationId: 'conv-1' })
    finalizeMock.mockResolvedValue(undefined)
  })

  function enqueuePassesOneToFive(enqueue: (r: { data?: unknown; count?: number | null }) => void) {
    enqueue({ data: [] }) // stuck received
    enqueue({ data: [] }) // stuck processing
    enqueue({ data: [] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({ data: [] }) // TTL scan
    enqueue({ data: [] }) // pin scan
    enqueue({ count: 0 }) // outbound failures
  }

  it('re-opens parked rows whose conversation has no open company question and processes them', async () => {
    const { supabase, enqueue, findCalls, calls } = createQueuedMockSupabase()
    enqueuePassesOneToFive(enqueue)
    enqueue({
      data: [
        { conversation_id: 'conv-orphan', conversation: { context: {} } }, // options gone: orphan
        { conversation_id: 'conv-orphan', conversation: { context: {} } },
        {
          conversation_id: 'conv-open',
          conversation: { context: { company_options: [{ id: 'company-1', name: 'A AB' }] } },
        }, // question still open: leave it
      ],
    }) // orphan scan
    enqueue({ data: [] }) // drain conv-orphan: outer-bound stamp
    enqueue({
      data: [
        { id: 'stg-1', media_id: 'media-1' },
        { id: 'stg-2', media_id: 'media-2' },
      ],
    }) // drain conv-orphan: probe candidates
    enqueue({ data: [{ id: 'stg-1' }, { id: 'stg-2' }] }) // drain conv-orphan: reopen

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.reopenedOrphans).toBe(2)
    expect(processMock).toHaveBeenCalledWith(supabase, 'stg-1')
    expect(processMock).toHaveBeenCalledWith(supabase, 'stg-2')
    // Only the orphaned conversation was drained.
    const drainedConversations = findCalls('whatsapp_messages', 'eq')
      .filter((args) => args[0] === 'conversation_id')
      .map((args) => args[1])
    expect(drainedConversations).toEqual(['conv-orphan', 'conv-orphan'])
    // The scan keys on the staged marker and an age guard.
    expect(
      calls.some(
        (c) =>
          c.table === 'whatsapp_messages' &&
          c.method === 'eq' &&
          c.args[0] === 'error_message' &&
          c.args[1] === STAGED_AWAITING_COMPANY,
      ),
    ).toBe(true)
    expect(calls.some((c) => c.method === 'lt' && c.args[0] === 'created_at')).toBe(true)
  })

  it('stamps a refused file expired instead of re-opening it, and stays silent (#2363)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueuePassesOneToFive(enqueue)
    enqueue({
      data: [{ conversation_id: 'conv-orphan', conversation: { context: {} } }],
    }) // orphan scan
    enqueue({ data: [] }) // drain: outer-bound stamp
    enqueue({
      data: [
        { id: 'stg-1', media_id: 'media-1' },
        { id: 'stg-2', media_id: 'media-2' },
      ],
    }) // drain: probe candidates
    enqueue({ data: [{ id: 'stg-1' }] }) // drain: the refused row is stamped

    lookupMediaMock
      .mockResolvedValueOnce({ ok: false, status: 400, message: 'Media lookup failed (400)' })
      .mockResolvedValueOnce({ ok: false, status: 500, message: 'Media lookup failed (500)' })

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    // Nothing was released: the 400 row is terminal, the 500 row waits.
    expect(summary.reopenedOrphans).toBe(0)
    expect(processMock).not.toHaveBeenCalled()
    const patches = findCalls('whatsapp_messages', 'update').map(
      (args) => args[0] as Record<string, unknown>,
    )
    expect(patches).toContainEqual({ error_message: COMPANY_CHOICE_EXPIRED })
    expect(patches.some((p) => p.processing_status === 'received')).toBe(false)
    // Only the 400 row is named in the id-targeted stamp.
    const ins = findCalls('whatsapp_messages', 'in').filter((args) => args[0] === 'id')
    expect(ins).toEqual([['id', ['stg-1']]])
  })

  it('is a no-op when every parked row still has its question open', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueuePassesOneToFive(enqueue)
    enqueue({
      data: [
        {
          conversation_id: 'conv-open',
          conversation: { context: { company_options: [{ id: 'company-1', name: 'A AB' }] } },
        },
      ],
    })

    const summary = await runSweep(supabase as unknown as SupabaseClient)
    expect(summary.reopenedOrphans).toBe(0)
    expect(processMock).not.toHaveBeenCalled()
    expect(findCalls('whatsapp_messages', 'update')).toHaveLength(0)
  })
})

/**
 * A re-claimed message can be a file the model reads for minutes, and a pass
 * holds up to 25 of them: the run stops starting work at its deadline and
 * leaves the rest, in the same durable state, to the run a minute later.
 */
describe('runSweep: run deadline', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    finalizeMock.mockResolvedValue(undefined)
  })

  it('starts no message at or after the deadline and counts what it left', async () => {
    let now = 1_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    // Every message takes 90 s (a file the model reads).
    processMock.mockImplementation(async () => {
      now += 90_000
      return { kind: 'media_processed', conversationId: 'conv-1' }
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [1, 2, 3, 4].map((n) => ({ id: `m-${n}`, attempts: 1, conversation_id: 'conv-1' })) }) // stuck received
    enqueue({ data: [{ id: 'm-stuck', attempts: 1, conversation_id: 'conv-2' }] }) // stuck processing
    enqueue({ data: [] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({ data: [] }) // TTL scan
    enqueue({ data: [] }) // pin scan
    enqueue({ count: 0 }) // outbound failures
    enqueue({ data: [] }) // orphan scan

    try {
      // Deadline at 200 s: messages start at 0, 90 and 180 s; the fourth would start at 270 s.
      const summary = await runSweep(supabase as unknown as SupabaseClient, { deadlineAt: 1_200_000 })

      expect(processMock.mock.calls.map((c) => c[1])).toEqual(['m-1', 'm-2', 'm-3'])
      expect(summary.reclaimedReceived).toBe(3)
      // m-4, the stuck processing row (never reset: it stays as it was) and the burst ack of conv-1.
      expect(summary.deferred).toBe(3)
      expect(summary.reclaimedProcessing).toBe(0)
      expect(findCalls('whatsapp_messages', 'update')).toEqual([])
      expect(finalizeMock).not.toHaveBeenCalled()
      expect(summary.failedPasses).toEqual([])
    } finally {
      clock.mockRestore()
    }
  })

  it('runs everything when no deadline is given, as before', async () => {
    processMock.mockResolvedValue({ kind: 'media_processed', conversationId: 'conv-1' })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [1, 2, 3, 4].map((n) => ({ id: `m-${n}`, attempts: 1, conversation_id: 'conv-1' })) })
    const summary = await runSweep(supabase as unknown as SupabaseClient)
    expect(summary.reclaimedReceived).toBe(4)
    expect(summary.deferred).toBe(0)
  })
})

/**
 * supabase-js answers a failed query with `error`; it does not throw. Every
 * pass read only `data`, so a scan that failed looked like "nothing stuck".
 */
describe('runSweep: a pass that cannot read its work', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    processMock.mockResolvedValue({ kind: 'media_processed', conversationId: 'conv-1' })
    finalizeMock.mockResolvedValue(undefined)
  })

  it('names the pass as failed and still runs the passes after it', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'canceling statement due to statement timeout' } }) // stuck received
    enqueue({ data: [{ id: 'm-stuck', attempts: 1, conversation_id: 'conv-2' }] }) // stuck processing
    enqueue({ data: { id: 'm-stuck' } }) // guarded reset won
    enqueue({ data: [] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({ data: [] }) // TTL scan
    enqueue({ data: [] }) // pin scan
    enqueue({ count: 0 }) // outbound failures
    enqueue({ data: [] }) // orphan scan

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.failedPasses).toEqual(['received'])
    expect(summary.reclaimedReceived).toBe(0)
    expect(summary.reclaimedProcessing).toBe(1)
  })

  it('reports every scan that fails, each under its own name', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    for (let i = 0; i < 8; i++) enqueue({ error: { message: 'connection refused' } })

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.failedPasses).toEqual([
      'received',
      'processing',
      'pending_ack',
      'unacked',
      'question_ttl',
      'pin_expiry',
      'outbound_failures',
      'orphaned_parked',
    ])
    expect(processMock).not.toHaveBeenCalled()
  })

  it('keeps an expired company question as it is when its staged receipts cannot be counted: unknown is not zero', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [] }) // stuck received
    enqueue({ data: [] }) // stuck processing
    enqueue({ data: [] }) // stale pending_ack
    enqueue({ data: [] }) // unacked re-arm
    enqueue({
      data: [
        expiredConversation({
          state: 'awaiting_company',
          context: {
            pending_question: { type: 'company', asked_at: new Date(Date.now() - 49 * HOURS).toISOString() },
            company_options: [{ id: 'company-1', name: 'A AB' }],
          },
        }),
      ],
    }) // TTL scan
    enqueue({ data: null }) // outer-bound stamp of the parked rows
    enqueue({ error: { message: 'statement timeout' } }) // count of rows still staged

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.failedPasses).toContain('question_ttl')
    expect(summary.expiredQuestions).toBe(0)
    // The conversation was not written: its company options are still there for a late answer.
    expect(findCalls('whatsapp_conversations', 'update')).toEqual([])
  })

  it('reports a clean run with no failed pass', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    for (let i = 0; i < 6; i++) enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    const summary = await runSweep(supabase as unknown as SupabaseClient)
    expect(summary.failedPasses).toEqual([])
    expect(summary.deferred).toBe(0)
  })
})

describe('runSweep: list questions past their 48 hours', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    processMock.mockResolvedValue({ kind: 'media_processed', conversationId: 'conv-1' })
    finalizeMock.mockResolvedValue(undefined)
  })

  /** An idle conversation holding a list question sent `hoursAgo` hours ago. */
  const idleWithListQuestion = (hoursAgo: number) => ({
    id: 'conv-1',
    phone_link_id: 'link-1',
    state: 'idle',
    context: {
      pending_question: {
        type: 'list_question',
        inbox_item_id: null,
        asked_at: new Date(Date.now() - hoursAgo * HOURS).toISOString(),
        question_id: 'e0000000-0000-4000-8000-000000000001',
        company_id: 'c0000000-0000-4000-8000-000000000001',
      },
    },
    company_id: null,
    service_window_expires_at: new Date(Date.now() - 25 * HOURS).toISOString(),
    debounce_until: null,
    pending_ack: false,
    updated_at: '2026-11-18T09:00:00.000Z',
  })

  function enqueueQuietPasses(enqueue: ReturnType<typeof createQueuedMockSupabase>['enqueue']) {
    for (let i = 0; i < 6; i++) enqueue({ data: [] }) // received, processing, pending_ack, unacked, question TTL, pins
    enqueue({ count: 0 }) // outbound failures
    enqueue({ data: [] }) // orphaned parked rows
    enqueue({ data: [] }) // M18 notices Meta never accepted
  }

  it('expires one on an idle conversation, where the question TTL pass does not look, and sends nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueQuietPasses(enqueue)
    enqueue({ data: [idleWithListQuestion(49)] }) // list question scan

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.expiredQuestions).toBe(1)
    expect(summary.failedPasses).toEqual([])
    const patch = findCalls('whatsapp_conversations', 'update')[0][0] as {
      state?: string
      context: { pending_question?: unknown; list_questions_expired?: string[] }
    }
    expect(patch.context.pending_question).toBeUndefined()
    expect(patch.context.list_questions_expired).toEqual(['e0000000-0000-4000-8000-000000000001'])
    expect(patch.state).toBeUndefined()
    // No message of any kind, and the question on the list is not written.
    expect(findCalls('whatsapp_messages', 'insert')).toEqual([])
    expect(findCalls('company_questions', 'update')).toEqual([])
  })

  it('leaves one inside its 48 hours in flight', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueQuietPasses(enqueue)
    enqueue({ data: [idleWithListQuestion(47)] })

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.expiredQuestions).toBe(0)
    expect(findCalls('whatsapp_conversations', 'update')).toEqual([])
  })

  it('names the pass when its scan cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueQuietPasses(enqueue)
    enqueue({ error: { message: 'statement timeout' } })

    const summary = await runSweep(supabase as unknown as SupabaseClient)

    expect(summary.failedPasses).toEqual(['list_question_ttl'])
    expect(summary.expiredQuestions).toBe(0)
  })
})
