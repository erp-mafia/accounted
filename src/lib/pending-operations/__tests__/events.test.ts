/**
 * The pending_operation.* events (../events.ts): what each one carries, which
 * one a proposal's end sends, and that a write sends one event per row it
 * really changed. Covered here through the shared writes; the daily batches,
 * kvittojakten, the collections connection, the expiry cron and MCP staging
 * have theirs in their own suites, and event-sites.test.ts finds a write that
 * sends none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn(async () => 'history-1') }))

const executor = vi.hoisted(() => ({ setTransactionIgnored: vi.fn() }))
vi.mock('@/lib/transactions/ignore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/ignore')>()),
  setTransactionIgnored: (...args: unknown[]) => executor.setTransactionIgnored(...args),
}))

import { rejectPendingForConversation } from '@/lib/agent/pending/reject-conversation-pending'
import { AccountsNotInChartError } from '@/lib/bookkeeping/errors'
import { eventBus } from '@/lib/events/bus'
import { withdrawPendingReminderBatches } from '@/lib/reminders/withdraw'
import { enablePackageProposal } from '@/lib/suggestions/package-proposals'
import { createDetectorContext } from '@/lib/suggestions/run'
import { stageSuggestion } from '@/lib/suggestions/stage'
import { commitPendingOperation } from '../commit'
import { expireStaleDailyBatches } from '../daily-batch-staging'
import { PartialCommitError } from '../errors'
import { emitProposalsCreated, emitProposalsResolved, type ProposalOutcome } from '../events'
import { recoverStuckCommittingOperations } from '../recover-stuck-committing'
import { rejectPendingOperations } from '../reject'
import { resolveHandledProposals } from '../resolve-handled'
import { insertStagedOperation } from '../stage'
import { stagedTitle } from '../staged-title'
import { rejectSupersededInboxConversions } from '../supersede'
import { withdrawPendingOperation } from '../withdraw'

const COMPANY = 'company-1'
const TX = '22222222-2222-4222-8222-222222222222'
const NOW = new Date('2026-12-11T09:00:00.000Z')
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as Logger

const TYPES = [
  'pending_operation.created',
  'pending_operation.approved',
  'pending_operation.rejected',
  'pending_operation.failed',
] as const

/** A whole row, every field a payload leaves out filled in: toEqual below shows a leak. */
function proposal(overrides: Partial<PendingOperation> = {}): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'stager',
    company_id: COMPANY,
    operation_type: 'ignore_transaction',
    status: 'pending',
    title: 'Example Person, lön 31 250 kr',
    params: { transaction_id: TX, ignored: true },
    preview_data: { name: 'Example Person' },
    result_data: null,
    actor_type: 'api_key',
    actor_id: 'key-1',
    actor_label: 'Example key',
    risk_level: 'low',
    agent_metadata: null,
    agent_reason: 'Example Person asked for it',
    rejection_category: null,
    rejection_reason: null,
    created_at: '2026-12-11T08:00:00.000Z',
    resolved_at: null,
    updated_at: '2026-12-11T08:00:00.000Z',
    ...overrides,
  } as PendingOperation
}

/** What every payload about that row carries, beside its state and whoever acted. */
const ABOUT = {
  operationId: 'op-1',
  operationType: 'ignore_transaction',
  riskLevel: 'low',
  actorType: 'api_key',
  actorId: 'key-1',
  companyId: COMPANY,
}

let emitted: Array<{ type: string; payload: unknown }>
/** Each event sent as [type, operation id], in order. */
const sent = () => emitted.map(({ type, payload }) => [type, (payload as { operationId: string }).operationId])

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  emitted = []
  for (const type of TYPES) eventBus.on(type, (payload) => void emitted.push({ type, payload }))
})

afterEach(() => {
  vi.restoreAllMocks()
  eventBus.clear()
})

describe('what an event carries: ids and state, never text', () => {
  it('created', async () => {
    await emitProposalsCreated([proposal()])
    expect(emitted).toEqual([
      {
        type: 'pending_operation.created',
        payload: { ...ABOUT, status: 'pending', taskState: 'working', createdAt: '2026-12-11T08:00:00.000Z', userId: 'stager' },
      },
    ])
  })

  it.each<[(typeof TYPES)[number], string, Omit<ProposalOutcome, 'resolved_at'>]>([
    ['pending_operation.approved', 'completed', { status: 'committed' }],
    ['pending_operation.rejected', 'cancelled', { status: 'rejected', rejection_category: 'wrong_amount' }],
    ['pending_operation.rejected', 'cancelled', { status: 'rejected', rejection_category: 'expired' }],
    ['pending_operation.rejected', 'cancelled', { status: 'rejected', rejection_category: 'superseded' }],
    ['pending_operation.rejected', 'cancelled', { status: 'rejected' }],
    ['pending_operation.failed', 'failed', { status: 'rejected', rejection_category: 'failed' }],
    ['pending_operation.failed', 'failed', { status: 'rejected', result_data: { threw: true } }],
    ['pending_operation.failed', 'failed', { status: 'failed_partial' }],
    ['pending_operation.failed', 'failed', { status: 'unknown' }],
  ])('%s: the task state is %s after %j', async (type, taskState, outcome) => {
    await emitProposalsResolved([proposal()], { ...outcome, resolved_at: NOW.toISOString() }, 'decider')
    expect(emitted).toEqual([
      {
        type,
        payload: {
          ...ABOUT,
          status: outcome.status,
          taskState,
          resolvedAt: NOW.toISOString(),
          rejectionCategory: outcome.rejection_category ?? null,
          userId: 'decider',
        },
      },
    ])
  })
})

describe('sending the events of a write', () => {
  const expired: ProposalOutcome = { status: 'rejected', resolved_at: NOW.toISOString(), rejection_category: 'expired' }

  it('sends the many of a sweep a few at a time', async () => {
    let running = 0
    let most = 0
    eventBus.on('pending_operation.rejected', async () => {
      most = Math.max(most, ++running)
      await new Promise((resolve) => setTimeout(resolve, 1))
      running -= 1
    })
    await emitProposalsResolved(Array.from({ length: 30 }, (_, i) => proposal({ id: `op-${i}` })), expired)
    expect(emitted).toHaveLength(30)
    expect(most).toBeLessThanOrEqual(5)
  })

  it('never throws: the write has happened, and the other rows still get their event', async () => {
    const emit = vi.spyOn(eventBus, 'emit').mockRejectedValueOnce(new Error('down'))
    await emitProposalsResolved([proposal(), proposal({ id: 'op-2' })], expired)
    expect(emit).toHaveBeenCalledTimes(2)
    await emitProposalsResolved(null, expired)
    await emitProposalsCreated([undefined as never])
    expect(sent()).toEqual([['pending_operation.rejected', 'op-2']])
  })
})

/** pending_operations: an UPDATE or INSERT answers `written`, a read of one row `row`, a list of them `rows`. */
function queue(written: TableMockResolver, rows: unknown[] = [], tables: Parameters<typeof createTableMockSupabase>[0] = {}) {
  const mock = createTableMockSupabase({
    pending_operations: (calls) => {
      const methods = calls.map((call) => call.method)
      if (methods.includes('update') || methods.includes('insert')) return written(calls)
      return { data: methods.includes('maybeSingle') ? (rows[0] ?? null) : rows }
    },
    ...tables,
  })
  return mock.supabase as unknown as SupabaseClient
}

describe('staging a proposal', () => {
  const input = {
    companyId: COMPANY,
    userId: 'stager',
    operationType: 'create_supplier',
    title: stagedTitle('create_supplier')`Skapa leverantör`,
    params: {},
    previewData: {},
    actor: { type: 'api_key' as const, id: 'key-1' },
  }

  it('sends created once the row is there', async () => {
    await insertStagedOperation(queue(() => ({ data: proposal() })), input, log)
    expect(sent()).toEqual([['pending_operation.created', 'op-1']])
  })

  it('sends nothing for a row that could not be inserted', async () => {
    await expect(insertStagedOperation(queue(() => ({ error: { message: 'no' } })), input, log)).rejects.toThrow()
    expect(emitted).toEqual([])
  })

  it.each([
    [true, 1],
    [false, 0],
  ])('a suggestion sends created only when the database staged it (%s)', async (staged, events) => {
    const rpc = { data: { staged, reason: 'open', suggestion_id: 's-1', pending_operation_id: 'op-1' } }
    const supabase = queue(() => ({}), [], { 'rpc:stage_company_suggestion': rpc })
    const ctx = createDetectorContext({ supabase, companyId: COMPANY, userId: 'owner', log })
    await stageSuggestion(ctx, 'first-employee', enablePackageProposal('payroll', { reason: 'test', rank: 1 }))
    expect(emitted).toHaveLength(events)
    if (staged) {
      expect(emitted[0]).toEqual({
        type: 'pending_operation.created',
        payload: {
          operationId: 'op-1',
          operationType: 'enable_package',
          status: 'pending',
          taskState: 'working',
          riskLevel: 'low',
          actorType: 'system',
          actorId: null,
          createdAt: expect.any(String),
          userId: 'owner',
          companyId: COMPANY,
        },
      })
    }
  })
})

describe('closing proposals without carrying them out', () => {
  const closing: Array<{ name: string; category: string | null; run: (db: SupabaseClient) => Promise<unknown> }> = [
    { name: 'an inbox item registered another way', category: 'superseded', run: (db) => rejectSupersededInboxConversions(db, COMPANY, 'item-1', 'invoice-1') },
    { name: 'a bank row booked meanwhile', category: 'superseded', run: (db) => resolveHandledProposals(db, COMPANY, [proposal()]) },
    { name: 'daily batches nobody decided on', category: 'expired', run: (db) => expireStaleDailyBatches(db, 'reminder_daily_batch', null, NOW) },
    { name: 'reminders turned off', category: 'superseded', run: (db) => withdrawPendingReminderBatches(db, COMPANY, NOW) },
    { name: 'the rest of a conversation', category: null, run: (db) => rejectPendingForConversation(db, COMPANY, 'conversation-1') },
  ]
  const booked = { transactions: { data: [{ id: TX, is_booked: true }] } }

  it.each(closing)('$name: one rejected event per row the write changed, under whoever staged it', async ({ run, category }) => {
    await run(queue(() => ({ data: [proposal(), proposal({ id: 'op-2', user_id: 'stager-2' })] }), [], booked))
    expect(emitted).toEqual(
      [
        ['op-1', 'stager'],
        ['op-2', 'stager-2'],
      ].map(([operationId, userId]) => ({
        type: 'pending_operation.rejected',
        payload: {
          ...ABOUT,
          operationId,
          status: 'rejected',
          taskState: 'cancelled',
          resolvedAt: expect.any(String),
          rejectionCategory: category,
          userId,
        },
      })),
    )
  })

  it.each(closing)('$name: nothing when the write changed no row', async ({ run }) => {
    await run(queue(() => ({ data: [] }), [], booked))
    expect(emitted).toEqual([])
  })

  it('a rejection: the rows still pending when it was written, under the person who rejected', async () => {
    const rows = [proposal(), proposal({ id: 'op-2' }), proposal({ id: 'op-3', status: 'committed' })]
    // op-2 is claimed by an approval between the read and the write.
    const result = await rejectPendingOperations(queue(() => ({ data: [proposal()] }), rows), {
      companyId: COMPANY,
      ids: ['op-1', 'op-2', 'op-3'],
      category: 'wrong_amount',
      reason: 'fel person',
      actor: { userId: 'decider', type: 'user' },
      channel: 'app',
    })
    expect(result).toMatchObject({ ok: true, outcomes: [{ outcome: 'rejected' }, { outcome: 'lost_race' }, { outcome: 'not_pending' }] })
    expect(emitted).toEqual([
      {
        type: 'pending_operation.rejected',
        payload: {
          ...ABOUT,
          status: 'rejected',
          taskState: 'cancelled',
          resolvedAt: expect.any(String),
          rejectionCategory: 'wrong_amount',
          userId: 'decider',
        },
      },
    ])
  })

  it('a rejection that could not be written sends nothing', async () => {
    const failing = queue(() => ({ error: { message: 'no' } }), [proposal()])
    await rejectPendingOperations(failing, { companyId: COMPANY, ids: ['op-1'], actor: { userId: 'decider', type: 'user' }, channel: 'app' })
    expect(emitted).toEqual([])
  })

  it('a withdrawal by the stager', async () => {
    const supabase = queue(() => ({ data: [proposal()] }), [proposal()])
    await withdrawPendingOperation(supabase, { companyId: COMPANY, id: 'op-1', actor: { userId: 'stager', type: 'api_key', id: 'key-1' }, channel: 'api' })
    expect(emitted).toEqual([
      { type: 'pending_operation.rejected', payload: expect.objectContaining({ operationId: 'op-1', taskState: 'cancelled', rejectionCategory: 'superseded' }) },
    ])
  })
})

describe('an approval', () => {
  /** The claim answers `claimed`; every later write `later`, by default the row it ended. */
  function approval(answers: { claimed?: unknown; later?: { data?: unknown; error?: unknown } } = {}) {
    const supabase = queue((calls) => {
      const status = (calls.find((call) => call.method === 'update')?.args[0] as { status?: string }).status
      return status === 'committing' ? { data: 'claimed' in answers ? answers.claimed : { id: 'op-1' } } : (answers.later ?? { data: { id: 'op-1' } })
    })
    return commitPendingOperation(supabase, 'approver', COMPANY, proposal())
  }

  const ignored = { ok: true, transaction_id: TX, is_ignored: true, changed: true }
  const alreadyBooked = { ok: false, code: 'TX_IGNORE_ALREADY_BOOKED', status: 409 }
  const partial = new PartialCommitError('posted, then stopped', { journal_entry_id: 'entry-1' })

  it.each([
    ['carried out', () => executor.setTransactionIgnored.mockResolvedValue(ignored), 'approved', { status: 'committed', taskState: 'completed', rejectionCategory: null }],
    ['refused by the commit', () => executor.setTransactionIgnored.mockResolvedValue(alreadyBooked), 'failed', { status: 'rejected', taskState: 'failed', rejectionCategory: 'failed' }],
    ['that threw', () => executor.setTransactionIgnored.mockRejectedValue(new Error('boom')), 'failed', { status: 'rejected', taskState: 'failed', rejectionCategory: 'failed' }],
    ['that stopped part way', () => executor.setTransactionIgnored.mockRejectedValue(partial), 'failed', { status: 'failed_partial', taskState: 'failed', rejectionCategory: null }],
  ])('%s sends one event, under the person who approved', async (_name, run, type, state) => {
    run()
    await approval()
    expect(emitted).toEqual([
      { type: `pending_operation.${type}`, payload: { ...ABOUT, ...state, resolvedAt: expect.any(String), userId: 'approver' } },
    ])

    // The end could not be written: the row waits for the recovery sweep, which sends the event.
    emitted = []
    await approval({ later: { data: null, error: { message: 'connection lost' } } })
    // Nor when the write matched no row and said so with no error: an approver
    // who switched company meanwhile no longer reaches this one (RLS).
    await approval({ later: { data: null } })
    expect(emitted).toEqual([])
  })

  it('sends nothing when another caller has the proposal, or when it goes back to pending', async () => {
    executor.setTransactionIgnored.mockRejectedValue(new AccountsNotInChartError(['6540']))
    expect(await approval({ claimed: null })).toMatchObject({ http_status: 409 })
    expect(await approval()).toMatchObject({ operation_status: 'pending' })
    expect(emitted).toEqual([])
  })
})

describe('the recovery sweep of an interrupted approval', () => {
  const stuck = (overrides: Partial<PendingOperation> = {}) => proposal({ status: 'committing', ...overrides })
  const sweep = (row: PendingOperation, changed: unknown, tables = {}) =>
    recoverStuckCommittingOperations(queue(() => ({ data: changed }), [row], tables), { log, now: NOW })

  it('sends failed for one whose outcome could not be verified', async () => {
    await sweep(stuck(), stuck())
    expect(emitted).toEqual([
      {
        type: 'pending_operation.failed',
        payload: { ...ABOUT, status: 'unknown', taskState: 'failed', resolvedAt: expect.any(String), rejectionCategory: null, userId: 'stager' },
      },
    ])
  })

  it('sends approved for one that had been carried out', async () => {
    const row = stuck({ operation_type: 'categorize_transaction' })
    await sweep(row, row, { 'rpc:is_transaction_booked': { data: true } })
    expect(sent()).toEqual([['pending_operation.approved', 'op-1']])
  })

  it('sends nothing for one another caller ended first', async () => {
    await sweep(stuck(), null)
    expect(emitted).toEqual([])
  })
})
