/**
 * inbox-items.list-inbound-mail: the Inkorg's Inkomna mejl rows for agents
 * and API clients. An agent saw inbox items only, so a mail whose every
 * attachment was already in the inbox (no new item) read as a mail that never
 * arrived. The read is the panel's (lib/inkorg/inbound-mail-history.ts);
 * here the contract of the door and what it hands an agent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { TOOL_SCOPE_MAP } from '@/lib/auth/scope-catalog'
import { inboxItemsListInboundMail as op } from '../inbox-inbound-mail'
import type { OperationContext } from '../types'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INBOX_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function setup() {
  const mock = createQueuedMockSupabase()
  const ctx: OperationContext = {
    supabase: mock.supabase as never,
    companyId: COMPANY_ID,
    userId: 'user-1',
    log: createLogger('test'),
  }
  return { ...mock, ctx }
}

function event(id: string, payload: Record<string, unknown>) {
  return { event_id: id, correlation_id: `mail-${id}`, occurred_at: '2026-11-28T09:14:03Z', payload }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-30T10:00:00Z'))
})

describe('inbox-items.list-inbound-mail: contract', () => {
  it('is a documents:read tool behind search that reads 30 days by default', () => {
    expect(op.kind).toBe('read')
    expect(op.scope).toBe('documents:read')
    expect(op.mcp?.name).toBe('gnubok_list_inbound_mail')
    expect(TOOL_SCOPE_MAP.gnubok_list_inbound_mail).toBe('documents:read')
    expect(op.mcp?.visibility ?? 'search').toBe('search')
    expect(op.mcp?.stage).toBeUndefined()
    expect(op.http).toEqual({ method: 'GET', path: '/api/v1/companies/:companyId/inbox-items/inbound-mail' })
    expect((op.mcp?.description ?? '').length).toBeLessThanOrEqual(280)
    expect(op.input.parse({})).toEqual({ days: 30 })
  })

  it('refuses a window out of range, a fraction and unknown fields', () => {
    const parse = (value: unknown) => op.input.safeParse(value).success
    expect(parse({ days: 0 })).toBe(false)
    expect(parse({ days: 366 })).toBe(false)
    expect(parse({ days: 1.5 })).toBe(false)
    expect(parse({ days: '7' })).toBe(true)
    expect(parse({ sender: 'x' })).toBe(false)
  })
})

describe('inbox-items.list-inbound-mail: run', () => {
  it('answers the panel rows of the window, ids qualified, nothing beyond what the history holds', async () => {
    const { ctx, enqueue, findCalls } = setup()
    enqueue({
      data: [
        event('evt-2', {
          inbox_id: INBOX_ID,
          tags: ['ver'],
          unknown_tag_count: 0,
          kind_hint: 'receipt',
          tag_conflict: false,
          outcome: 'attachments',
          attachment_count: 3,
          inbox_item_id: null,
          attachments: [
            { id: 'att-1', outcome: 'duplicate', inbox_item_id: 'item-1', reason: 'duplicate_content' },
            { id: 'att-2', outcome: 'rejected', inbox_item_id: 'item-2', reason: 'unsupported_type', mime: 'application/zip' },
            // An SIE file: no inbox item, a proposal.
            { id: 'att-3', outcome: 'proposed', reason: 'sie_file', pending_operation_id: 'op-1' },
          ],
          // An older event's extra key: not part of the answer.
          custom_domain: false,
        }),
        // An early event, before tags and kinds were recorded.
        event('evt-1', { inbox_id: 'gone-inbox', outcome: 'no_attachments', attachment_count: 0, attachments: [] }),
      ],
    })
    enqueue({ data: [{ id: INBOX_ID, local_part: 'exempel-ab-x7f2', status: 'active' }] }) // company_inboxes

    const outcome = await op.run(ctx, op.input.parse({ days: 7 }), { dryRun: false })

    expect(outcome.ok && !outcome.dryRun).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(op.output.safeParse(outcome.data).success).toBe(true)
    expect(outcome.data.days).toBe(7)
    expect(outcome.data.has_more).toBe(false)
    expect(outcome.data.mails).toEqual([
      {
        event_id: 'evt-2',
        email_id: 'mail-evt-2',
        occurred_at: '2026-11-28T09:14:03Z',
        inbox_id: INBOX_ID,
        inbox_local_part: 'exempel-ab-x7f2',
        inbox_status: 'active',
        tags: ['ver'],
        unknown_tag_count: 0,
        kind_hint: 'receipt',
        tag_conflict: false,
        outcome: 'attachments',
        attachment_count: 3,
        inbox_item_id: null,
        attachments: [
          { attachment_id: 'att-1', outcome: 'duplicate', inbox_item_id: 'item-1', pending_operation_id: null, reason: 'duplicate_content', mime: null },
          { attachment_id: 'att-2', outcome: 'rejected', inbox_item_id: 'item-2', pending_operation_id: null, reason: 'unsupported_type', mime: 'application/zip' },
          { attachment_id: 'att-3', outcome: 'proposed', inbox_item_id: null, pending_operation_id: 'op-1', reason: 'sie_file', mime: null },
        ],
      },
      {
        event_id: 'evt-1',
        email_id: 'mail-evt-1',
        occurred_at: '2026-11-28T09:14:03Z',
        inbox_id: 'gone-inbox',
        inbox_local_part: null,
        inbox_status: null,
        tags: [],
        unknown_tag_count: 0,
        kind_hint: null,
        tag_conflict: false,
        outcome: 'no_attachments',
        attachment_count: 0,
        inbox_item_id: null,
        attachments: [],
      },
    ])

    // The company's own history of the window, newest first.
    expect(findCalls('processing_history', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['event_type', 'InboundMailReceived'],
    ])
    expect(findCalls('processing_history', 'gte')).toEqual([['occurred_at', '2026-11-23T10:00:00.000Z']])
    expect(findCalls('processing_history', 'order')).toEqual([['occurred_at', { ascending: false }]])
    expect(findCalls('company_inboxes', 'eq')).toEqual([['company_id', COMPANY_ID]])
  })

  it('says when the window held more mails than one answer carries', async () => {
    const { ctx, enqueue, findCalls } = setup()
    enqueue({ data: Array.from({ length: 201 }, (_, i) => event(`evt-${i}`, { inbox_id: INBOX_ID, outcome: 'attachments', attachments: [] })) })
    enqueue({ data: [] })
    const outcome = await op.run(ctx, op.input.parse({}), { dryRun: false })
    if (!outcome.ok || outcome.dryRun) throw new Error('expected data')
    expect(outcome.data.has_more).toBe(true)
    expect(outcome.data.mails).toHaveLength(200)
    expect(findCalls('processing_history', 'limit')).toEqual([[201]])
  })

  it('answers a failed read as a failure, never as an empty history', async () => {
    const { ctx, enqueue } = setup()
    enqueue({ data: null, error: { message: 'boom', code: '57014' } })
    const outcome = await op.run(ctx, op.input.parse({}), { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
  })
})
