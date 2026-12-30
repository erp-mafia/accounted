/**
 * commitReconciliationMatch, driven through the public commitPendingOperation
 * dispatcher. The linking lives in lib/reconciliation/actions.ts matchPairs
 * (unit tested there); these tests cover the wiring for the bank 1:N pair of
 * issue #1553: the staged pair (one row, several verifikat, allocations)
 * reaches matchPairs intact and as ONE pair, never re-split into independent
 * 1:1 links, and partial success surfaces in the committed payload.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

const matchMock = vi.fn()
vi.mock('@/lib/reconciliation/actions', async () => {
  const actual = await vi.importActual<typeof import('@/lib/reconciliation/actions')>('@/lib/reconciliation/actions')
  return { ...actual, matchPairs: (...args: unknown[]) => matchMock(...args) }
})

import { commitPendingOperation } from '../commit'
import { personRefusalText } from '../approval-refusal'

const CASH = '11111111-1111-4111-8111-111111111111'
const KEY = `bank:${CASH}`
const T1 = '22222222-2222-4222-8222-222222222222'
const E1 = '44444444-4444-4444-8444-444444444444'
const E2 = '55555555-5555-4555-8555-555555555555'

const splitPair = {
  external_ids: [T1],
  journal_entry_ids: [E1, E2],
  allocations: [
    { journal_entry_id: E1, amount: -500 },
    { journal_entry_id: E2, amount: -300 },
  ],
}

function makePendingOp(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'reconciliation_match',
    status: 'pending',
    title: 'test',
    params: { account_key: KEY, pairs: [splitPair] },
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-08-29T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-08-29T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: reconciliation_match with a bank 1:N pair (#1553)', () => {
  it('passes the staged split pair, allocations included, to matchPairs as one pair', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's committed update
    matchMock.mockResolvedValue({
      dry_run: false,
      considered: 1,
      applied: [
        { external_id: T1, journal_entry_id: E1, allocated_amount: -500 },
        { external_id: T1, journal_entry_id: E2, allocated_amount: -300 },
      ],
      skipped: [],
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({}))

    expect(matchMock).toHaveBeenCalledTimes(1)
    expect(matchMock).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', KEY, { pairs: [splitPair] }, { dryRun: false })
    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ account_key: KEY, applied_count: 2, skipped_count: 0 })
    expect((result.data as { applied: Array<{ allocated_amount: number }> }).applied.map((a) => a.allocated_amount)).toEqual([-500, -300])
  })

  it('commits a staged pair of verifikat with no outside row: nothing in applied is not a failure when something was settled (crm#1074)', async () => {
    const ledgerOnly = { external_ids: [], journal_entry_ids: [E1, E2] }
    const settlement = {
      settlement_id: '66666666-6666-4666-8666-666666666666',
      account_number: '1930',
      entries: [
        { journal_entry_id: E1, voucher_series: 'A', voucher_number: 12, entry_date: '2026-03-18', amount: -1250 },
        { journal_entry_id: E2, voucher_series: 'A', voucher_number: 31, entry_date: '2026-04-21', amount: 1250 },
      ],
    }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's committed update
    matchMock.mockResolvedValue({ dry_run: false, considered: 1, applied: [], settled: [settlement], skipped: [] })

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { account_key: KEY, pairs: [ledgerOnly] } }),
    )

    expect(matchMock).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', KEY, { pairs: [ledgerOnly] }, { dryRun: false })
    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ account_key: KEY, applied_count: 0, settled_count: 1, settled: [settlement] })
  })

  it('auto-rejects a settlement the ledger no longer allows at approval time, carrying the policy code', async () => {
    const ledgerOnly = { external_ids: [], journal_entry_ids: [E1, E2] }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's rejected update
    matchMock.mockResolvedValue({
      dry_run: false,
      considered: 1,
      applied: [],
      settled: [],
      skipped: [{ pair: ledgerOnly, code: 'ENTRY_NOT_OPEN', message: 'Verifikat A12 står inte bland verifikaten utan bankrad.' }],
    })

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { account_key: KEY, pairs: [ledgerOnly] } }),
    )

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('ENTRY_NOT_OPEN')
  })

  it('reports a refused split (sum mismatch at commit time) as a 409 auto-reject carrying the skip code', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's failed update
    matchMock.mockResolvedValue({
      dry_run: false,
      considered: 1,
      applied: [],
      skipped: [
        { pair: splitPair, code: 'PAIR_NOT_CLOSED', message: 'Fördelningen (-800) stämmer inte med transaktionens belopp (-900).' },
      ],
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({}))

    // 409 is a conflict with the ledger's current state, which the
    // dispatcher records as rejected (like a 404), not as a failed attempt.
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('PAIR_NOT_CLOSED')
    expect(result.error).toBe('Ingen koppling kunde göras. Fördelningen (-800) stämmer inte med transaktionens belopp (-900).')
  })

  // An approval of several pairs answered "ALREADY_LINKED, ALREADY_LINKED":
  // the page dropped the codes and said only that a conflict had occurred.
  it('says every reason once, in words a person can read, and keeps the ids beside the pairs', async () => {
    const T2 = '33333333-3333-4333-8333-333333333333'
    const pair = { external_ids: [T1], journal_entry_ids: [E1] }
    const skipped = [
      { pair, code: 'ALREADY_LINKED', message: `Transaktionen ${T1} är redan kopplad till en verifikation.` },
      { pair, code: 'ALREADY_LINKED', message: `Transaktionen ${T2} är redan kopplad till en verifikation.` },
      { pair, code: 'ENTRY_REVERSED', message: `Verifikat A12 (${E1}) är makulerat och kan inte kopplas.` },
      { pair, code: 'ALREADY_LINKED', message: `7 händelser är kopplade till det, sammanlagt 100,00 kr (${T1}, ${T2} och 5 till).` },
      { pair, code: 'PAIR_NOT_CLOSED', message: 'Verifikationen saknar rad på 1930' },
      { pair, code: 'LINK_RACE', message: 'Kunde inte koppla: canceling statement due to statement timeout' },
      { pair, code: 'UNKNOWN', message: 'canceling statement due to statement timeout' },
    ]
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's rejected update
    matchMock.mockResolvedValue({ dry_run: false, considered: skipped.length, applied: [], settled: [], skipped })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({}))

    expect(result.error).toBe(
      'Ingen koppling kunde göras. Transaktionen är redan kopplad till en verifikation. ' +
        'Verifikat A12 är makulerat och kan inte kopplas. 7 händelser är kopplade till det, sammanlagt 100,00 kr. ' +
        'Verifikationen saknar rad på 1930. Kopplingen stannade på ett tekniskt fel.',
    )
    // The approvals page shows it whole.
    expect(personRefusalText(result.error)).toBe(result.error)
    // An agent still has the code, and every pair with its own: its code, and
    // its message without the database's words.
    expect(result.code).toBe('ALREADY_LINKED')
    expect((result.data as { skipped: unknown[] }).skipped).toEqual([
      ...skipped.slice(0, 5),
      { pair, code: 'LINK_RACE', message: 'Kunde inte koppla.' },
      { pair, code: 'UNKNOWN', message: 'Kopplingen stannade på ett tekniskt fel.' },
    ])
  })

  it('stays open when nothing was linked only because the database did not answer', async () => {
    const pair = { external_ids: [T1], journal_entry_ids: [E1] }
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // back to pending
    matchMock.mockResolvedValue({
      dry_run: false,
      considered: 1,
      applied: [],
      settled: [],
      skipped: [{ pair, code: 'TRANSIENT_ERROR', message: 'Kunde inte koppla skattekonto-transaktionen.' }],
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({}))

    expect(result).toMatchObject({ code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    expect(findCalls('pending_operations', 'update').at(-1)).toEqual([{ status: 'pending' }])
  })

  it('an approval that linked some of its pairs says none of the database\'s words of the others', async () => {
    const pair = { external_ids: [T1], journal_entry_ids: [E1] }
    const native = 'unexpected data beyond EOF in block 4 of relation base/16384/16402'
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's committed update
    matchMock.mockResolvedValue({
      dry_run: false,
      considered: 2,
      applied: [{ external_id: T1, journal_entry_id: E2 }],
      skipped: [{ pair, code: 'UNKNOWN', message: `Kunde inte koppla verifikaten: ${native}` }],
    })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({}))

    expect(result).toMatchObject({
      status: 'committed',
      data: { applied_count: 1, skipped_count: 1, skipped: [{ pair, code: 'UNKNOWN', message: 'Kunde inte koppla verifikaten.' }] },
    })
  })

  it.each([
    [
      'a database error',
      'canceling statement due to statement timeout',
      'Kopplingen stannade på ett tekniskt fel.',
      'Kopplingen stannade på ett tekniskt fel.',
    ],
    [
      'a database error that says session',
      'could not attach to per-session DSM segment',
      'Kopplingen stannade på ett tekniskt fel.',
      'Kopplingen stannade på ett tekniskt fel.',
    ],
    [
      'the same behind a Swedish label',
      'Kunde inte koppla: could not attach to per-session DSM segment',
      'Kopplingen stannade på ett tekniskt fel.',
      'Kunde inte koppla.',
    ],
    [
      'a database error that quotes a Swedish value',
      'unexpected data for "Företaget är här"',
      'Kopplingen stannade på ett tekniskt fel.',
      'Kopplingen stannade på ett tekniskt fel.',
    ],
    [
      'a database error behind a Swedish label',
      'Kunde inte läsa skattekonto-transaktionen: canceling statement due to statement timeout',
      'Kopplingen stannade på ett tekniskt fel.',
      'Kunde inte läsa skattekonto-transaktionen.',
    ],
    [
      "a refusal of the database's own in Swedish",
      'Kunde inte koppla: Perioden är låst',
      'Kunde inte koppla: Perioden är låst.',
      'Kunde inte koppla: Perioden är låst',
    ],
    [
      'a reason with a colon in it',
      'Beloppet för verifikat A12 har fel riktning: verifikatet bokför -100 på 1930.',
      'Beloppet för verifikat A12 har fel riktning: verifikatet bokför -100 på 1930.',
      'Beloppet för verifikat A12 har fel riktning: verifikatet bokför -100 på 1930.',
    ],
  ])('gives a reason when the only skip holds %s, and the agent our words alone', async (_kind, message, reason, kept) => {
    const skipped = [{ pair: { external_ids: ['row-1'], journal_entry_ids: ['entry-1'] }, code: 'UNKNOWN', message }]
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's rejected update
    matchMock.mockResolvedValue({ dry_run: false, considered: 1, applied: [], settled: [], skipped })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({}))

    expect(result.error).toBe(`Ingen koppling kunde göras. ${reason}`)
    expect(personRefusalText(result.error)).toBe(result.error)
    expect(result.data).toMatchObject({ skipped: [{ code: 'UNKNOWN', message: kept }] })
  })
})
