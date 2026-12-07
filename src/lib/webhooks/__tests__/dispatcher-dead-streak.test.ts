/**
 * A webhook whose deliveries have all died for DEAD_DELIVERY_DISABLE_AFTER_DAYS
 * days is switched off by the dispatcher, with reason deliveries_dead_7_days
 * and the same audit row as the HTTP 410 disable. One delivered row ends the
 * streak, and a webhook without that much history (new, changed or switched
 * back on within the window, or quiet before it) stays on.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { PinnedFetchResult } from '../pinned-fetch'

const { logWarn, logError } = vi.hoisted(() => ({ logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: logWarn, error: logError, child: vi.fn() }),
}))

import { dispatchDueDeliveries, __TESTING__ } from '../dispatcher'
import { DEAD_DELIVERIES_DISABLED_REASON, DEAD_DELIVERY_DISABLE_AFTER_DAYS } from '../dead-streak'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const WEBHOOK_ID = '22222222-2222-4222-8222-222222222222'
const NOW = new Date('2026-11-12T12:00:00Z')
const CUTOFF = '2026-11-05T12:00:00.000Z'
const LAST_ATTEMPT = __TESTING__.MAX_ATTEMPTS - 1

const day = (date: string) => new Date(`${date}T09:00:00Z`).toISOString()

const respond = (status: number) => async (): Promise<PinnedFetchResult> => ({
  kind: 'ok',
  status,
  headers: { 'content-type': 'application/json' },
  body: '{}',
  bodyTruncated: false,
  pinnedAddress: '93.184.216.34',
})

type DeliveryRow = {
  id: string
  webhook_id: string
  company_id: string
  status: string
  error: string | null
  created_at: string
  delivered_at: string | null
  updated_at: string
}

/** The retry schedule's span: a delivery dies this long after it was created. */
const RETRY_SPAN_MS = __TESTING__.RETRY_BACKOFF_SECONDS.reduce((sum, s) => sum + s, 0) * 1000

/** A delivery created on `date` that died after its whole retry schedule. */
const dead = (date: string, error = 'attempts_exhausted'): DeliveryRow => ({
  id: `dead-${date}`,
  webhook_id: WEBHOOK_ID,
  company_id: COMPANY_ID,
  status: 'dead',
  error,
  created_at: day(date),
  delivered_at: null,
  updated_at: new Date(Date.parse(day(date)) + RETRY_SPAN_MS).toISOString(),
})

const delivered = (date: string): DeliveryRow => ({
  id: `delivered-${date}`,
  webhook_id: WEBHOOK_ID,
  company_id: COMPANY_ID,
  status: 'delivered',
  error: null,
  created_at: day(date),
  delivered_at: day(date),
  updated_at: day(date),
})

/** Everything since the last success on 10-20 died, a delivery a day or two. */
const DEAD_SINCE_OCTOBER = [
  delivered('2026-10-20'),
  ...['2026-10-29', '2026-11-01', '2026-11-03', '2026-11-04', '2026-11-06', '2026-11-08'].map((date) => dead(date)),
]

function setup(opts: {
  deliveries: DeliveryRow[]
  webhook?: Partial<{ active: boolean; disabled_at: string | null; disabled_reason: string | null; updated_at: string; verified_at: string | null }>
  /** The switch-off matched no row: someone switched the webhook off first. */
  switchOffMatchesNothing?: boolean
}) {
  const webhook = {
    id: WEBHOOK_ID,
    company_id: COMPANY_ID,
    name: 'Receiver',
    webhook_url: 'https://receiver.example.com/hook',
    secret: 'whsec_test',
    verified_at: '2026-09-01T12:00:00Z',
    verification_grace_ends_at: null,
    active: true,
    disabled_at: null,
    disabled_reason: null,
    created_at: '2026-09-01T12:00:00.000Z',
    updated_at: '2026-09-01T12:00:00.000Z',
    ...opts.webhook,
  }
  const writes: { table: string; method: string; row: unknown }[] = []
  const mock = createRowsMockSupabase(
    { webhooks: [webhook], webhook_deliveries: opts.deliveries, audit_log: [] },
    writes,
    {
      answerWrite: ({ table, row }) => {
        // touchInFlight: the claimed row is still ours.
        if (table === 'webhook_deliveries' && (row as { status?: string }).status === 'in_flight') return { data: [{ id: 'd-now' }] }
        if (table === 'webhooks') return { data: opts.switchOffMatchesNothing ? [] : [{ id: WEBHOOK_ID }] }
        return undefined
      },
    },
  )
  mock.setTable('rpc:recover_stuck_webhook_deliveries', { data: [] })
  mock.setTable('rpc:claim_due_webhook_deliveries', {
    data: [
      {
        id: 'd-now',
        webhook_id: WEBHOOK_ID,
        company_id: COMPANY_ID,
        event_type: 'invoice.paid',
        payload: { id: 'inv-1' },
        previous_attributes: null,
        api_version: '2026-05-12',
        attempts: LAST_ATTEMPT,
      },
    ],
  })
  return { mock, writes }
}

const run = (mock: ReturnType<typeof setup>['mock'], status = 401) =>
  dispatchDueDeliveries({ supabase: mock.supabase as unknown as SupabaseClient, pinnedFetchImpl: respond(status) as never, now: NOW })

const webhookUpdates = (writes: ReturnType<typeof setup>['writes']) =>
  writes.filter((w) => w.table === 'webhooks' && w.method === 'update').map((w) => w.row)

const auditInserts = (writes: ReturnType<typeof setup>['writes']) =>
  writes.filter((w) => w.table === 'audit_log').map((w) => w.row)

describe('dispatcher: a webhook whose deliveries keep dying', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('names the reason after the streak it waits for', () => {
    expect(DEAD_DELIVERY_DISABLE_AFTER_DAYS).toBe(7)
    expect(DEAD_DELIVERIES_DISABLED_REASON).toBe('deliveries_dead_7_days')
  })

  it('switches off a webhook whose deliveries have all died for 7 days, with the reason and an audit row', async () => {
    const { mock, writes } = setup({ deliveries: DEAD_SINCE_OCTOBER })

    const summary = await run(mock)

    expect(summary.dead).toBe(1)
    expect(webhookUpdates(writes)).toEqual([
      { active: false, disabled_reason: 'deliveries_dead_7_days', disabled_at: expect.any(String) },
    ])
    // Only while the webhook is still on: an owner's own switch-off keeps its reason.
    expect(mock.findCalls('webhooks', 'eq')).toContainEqual(['active', true])
    expect(mock.findCalls('webhooks', 'is')).toContainEqual(['disabled_at', null])
    // The window is the 7 days before now.
    expect(mock.findCalls('webhook_deliveries', 'gte')).toContainEqual(['delivered_at', CUTOFF])
    expect(mock.findCalls('webhook_deliveries', 'lte')).toEqual([['created_at', CUTOFF]])
    // The dispatcher's client is service-role: every read and the write name the company.
    expect(mock.findCalls('webhooks', 'eq').filter(([column]) => column === 'company_id')).toHaveLength(2)
    expect(mock.findCalls('webhooks', 'eq')).toContainEqual(['company_id', COMPANY_ID])
    expect(mock.findCalls('webhook_deliveries', 'eq').filter(([column]) => column === 'company_id')).toEqual([
      ['company_id', COMPANY_ID],
      ['company_id', COMPANY_ID],
    ])
    expect(auditInserts(writes)).toEqual([
      expect.objectContaining({
        action: 'SECURITY_EVENT',
        company_id: COMPANY_ID,
        record_id: WEBHOOK_ID,
        actor_type: 'system',
        description: 'Webhook auto-disabled by dispatcher: deliveries_dead_7_days (was "Receiver")',
        new_state: expect.objectContaining({ active: false, disabled_reason: 'deliveries_dead_7_days' }),
      }),
    ])
    expect(logError).toHaveBeenCalledWith(
      'webhook deliveries given up on',
      expect.objectContaining({ webhooks: [expect.objectContaining({ webhookId: WEBHOOK_ID, disabled: true })] }),
    )
  })

  it('keeps a webhook on when one delivery got through in the 7 days: a delivered row resets the streak', async () => {
    const { mock, writes } = setup({ deliveries: [...DEAD_SINCE_OCTOBER, delivered('2026-11-07')] })

    await run(mock)

    expect(webhookUpdates(writes)).toEqual([])
    expect(auditInserts(writes)).toEqual([])
  })

  it('keeps a new webhook on before it has 7 days of history, however its deliveries die', async () => {
    const { mock, writes } = setup({
      deliveries: ['2026-11-07', '2026-11-08'].map((date) => dead(date)),
      webhook: { updated_at: '2026-11-08T08:00:00.000Z' },
    })

    await run(mock)

    expect(webhookUpdates(writes)).toEqual([])
    // Its age alone answers: the deliveries are not read.
    expect(mock.findCalls('webhook_deliveries', 'lte')).toEqual([])
  })

  it('keeps a webhook on when its first delivery is younger than 7 days', async () => {
    const { mock, writes } = setup({ deliveries: ['2026-11-06', '2026-11-08'].map((date) => dead(date)) })

    await run(mock)

    expect(webhookUpdates(writes)).toEqual([])
  })

  it('keeps a quiet webhook on when its last delivery before the 7 days arrived', async () => {
    const { mock, writes } = setup({ deliveries: [delivered('2026-10-20'), dead('2026-11-08')] })

    await run(mock)

    expect(webhookUpdates(writes)).toEqual([])
  })

  it('keeps a quiet webhook on whose last delivery before the 7 days died in an earlier outage', async () => {
    // Down in October for one schedule, healthy in between with no events, down again now.
    const { mock, writes } = setup({ deliveries: [delivered('2026-10-01'), dead('2026-10-10'), dead('2026-11-08')] })

    await run(mock)

    expect(webhookUpdates(writes)).toEqual([])
  })

  it.each([
    ['taken dead by the stuck sweep', 'attempts_exhausted:in_flight_timeout'],
    ['withheld from an unverified endpoint', 'endpoint_unverified'],
  ])('keeps a webhook on when its last delivery before the 7 days was %s: it says nothing about the receiver', async (_label, error) => {
    const { mock, writes } = setup({
      deliveries: [delivered('2026-10-20'), ...['2026-11-01', '2026-11-03'].map((date) => dead(date)), dead('2026-11-04', error), dead('2026-11-08')],
    })

    await run(mock)

    expect(webhookUpdates(writes)).toEqual([])
  })

  it('gives a webhook changed or switched back on within the 7 days a fresh streak', async () => {
    const { mock, writes } = setup({ deliveries: DEAD_SINCE_OCTOBER, webhook: { updated_at: '2026-11-10T08:00:00.000Z' } })

    await run(mock)

    expect(webhookUpdates(writes)).toEqual([])
  })

  it('leaves a webhook already switched off with its own reason', async () => {
    const { mock, writes } = setup({
      deliveries: DEAD_SINCE_OCTOBER,
      webhook: { active: false, disabled_at: '2026-11-01T08:00:00.000Z', disabled_reason: 'manually_disabled' },
    })

    await run(mock)

    expect(webhookUpdates(writes)).toEqual([])
    expect(auditInserts(writes)).toEqual([])
  })

  it('writes no audit row when someone switched the webhook off between the check and the switch-off', async () => {
    const { mock, writes } = setup({ deliveries: DEAD_SINCE_OCTOBER, switchOffMatchesNothing: true })

    await run(mock)

    expect(webhookUpdates(writes)).toHaveLength(1)
    expect(auditInserts(writes)).toEqual([])
    expect(logWarn).not.toHaveBeenCalledWith('webhook auto-disabled', expect.anything())
  })

  it('counts only deliveries that used up their retries: one withheld from an unverified endpoint starts no check', async () => {
    const { mock, writes } = setup({
      deliveries: DEAD_SINCE_OCTOBER,
      webhook: { verified_at: null },
    })

    const summary = await run(mock)

    expect(summary).toMatchObject({ withheld: 1, dead: 1 })
    expect(webhookUpdates(writes)).toEqual([])
    expect(mock.findCalls('webhook_deliveries', 'lte')).toEqual([])
  })

  it('keeps the webhook on when the check cannot read: never switched off on a guess', async () => {
    const { mock, writes } = setup({ deliveries: DEAD_SINCE_OCTOBER })
    const from = mock.supabase.from.getMockImplementation()!
    let webhookReads = 0
    mock.supabase.from.mockImplementation((table: string) => {
      // The first read of webhooks is the dispatch lookup, the second the check's.
      if (table === 'webhooks' && ++webhookReads === 2) throw new Error('connection reset')
      return from(table)
    })

    const summary = await run(mock)

    expect(summary.dead).toBe(1)
    expect(webhookUpdates(writes)).toEqual([])
  })
})
