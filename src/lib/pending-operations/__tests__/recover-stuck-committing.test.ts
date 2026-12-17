/**
 * Unit tests for the stuck-'committing' recovery sweep (issue #843).
 *
 * The transition legality against real triggers is covered by
 * tests/pg/pending-operations-committing-recovery.pg.test.ts; these tests pin
 * the decision logic: row selection filters, per-type evidence probes, the
 * unknown-by-default outcome, CAS guards, and the metric-style
 * pending_op_recovery log line.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  STUCK_COMMITTING_THRESHOLD_MINUTES,
  buildRecoveryUpdate,
  findPostedEvidence,
  recoverStuckCommittingOperations,
  type StuckCommittingRow,
} from '../recover-stuck-committing'
import type { Logger } from '@/lib/logger'

interface FilterCall {
  method: string
  args: unknown[]
}

interface QueryCapture {
  kind: 'from' | 'rpc'
  target: string
  rpcArgs?: unknown
  payload?: Record<string, unknown>
  filters: FilterCall[]
}

function createCapturingSupabase() {
  const captures: QueryCapture[] = []
  const results: Array<{ data: unknown; error: unknown }> = []

  const buildChain = (capture: QueryCapture) => {
    const result = results.shift() ?? { data: null, error: null }
    const chain: Record<string, unknown> = {}
    const record =
      (method: string) =>
      (...args: unknown[]) => {
        if (method === 'update') {
          capture.payload = args[0] as Record<string, unknown>
        } else {
          capture.filters.push({ method, args })
        }
        return chain
      }
    for (const method of ['select', 'update', 'eq', 'neq', 'gte', 'lt', 'in', 'is', 'order', 'range', 'maybeSingle']) {
      chain[method] = vi.fn(record(method))
    }
    chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve)
    return chain
  }

  const supabase = {
    from: vi.fn((table: string) => {
      const capture: QueryCapture = { kind: 'from', target: table, filters: [] }
      captures.push(capture)
      return buildChain(capture)
    }),
    rpc: vi.fn((name: string, args: unknown) => {
      const capture: QueryCapture = { kind: 'rpc', target: name, rpcArgs: args, filters: [] }
      captures.push(capture)
      return buildChain(capture)
    }),
  } as unknown as SupabaseClient

  return {
    supabase,
    captures,
    enqueue(result: { data?: unknown; error?: unknown }) {
      results.push({ data: result.data ?? null, error: result.error ?? null })
    },
  }
}

function createLogSpy(): { log: Logger; calls: Array<{ level: string; args: unknown[] }> } {
  const calls: Array<{ level: string; args: unknown[] }> = []
  const log = {
    info: vi.fn((...args: unknown[]) => calls.push({ level: 'info', args })),
    warn: vi.fn((...args: unknown[]) => calls.push({ level: 'warn', args })),
    error: vi.fn((...args: unknown[]) => calls.push({ level: 'error', args })),
    child: vi.fn(),
  } as unknown as Logger
  return { log, calls }
}

function makeRow(overrides: Partial<StuckCommittingRow> = {}): StuckCommittingRow {
  return {
    id: 'op-1',
    company_id: 'company-1',
    operation_type: 'create_customer',
    params: {},
    updated_at: '2026-07-22T00:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('buildRecoveryUpdate', () => {
  it('finalizes to committed with the recovered marker when evidence exists', () => {
    const row = makeRow({ operation_type: 'categorize_transaction' })
    const update = buildRecoveryUpdate(row, 'transaction_booked', '2026-07-22T02:30:00.000Z')

    expect(update.status).toBe('committed')
    expect(update.resolved_at).toBe('2026-07-22T02:30:00.000Z')
    expect(update.result_data.recovered).toBe(true)
    expect(update.result_data.recovery).toMatchObject({
      reason: 'stuck_committing',
      evidence: 'transaction_booked',
      stuck_since: row.updated_at,
      swept_at: '2026-07-22T02:30:00.000Z',
    })
  })

  it('finalizes a batch cut off part way to failed_partial, saying what stands and what is left', () => {
    const row = makeRow({ operation_type: 'reconciliation_match' })
    const update = buildRecoveryUpdate(
      row,
      {
        evidence: 'reconciliation_pairs_partly_linked',
        message: 'The approval was cut off part way: 2 of the 3 pairs stand linked.',
        detail: { pair_count: 3, linked_pair_count: 2, open_pairs: [{ external_ids: ['tx-3'], journal_entry_ids: ['je-3'] }] },
      },
      '2026-07-22T02:30:00.000Z',
    )

    expect(update.status).toBe('failed_partial')
    expect(update.resolved_at).toBe('2026-07-22T02:30:00.000Z')
    expect(update.result_data).toEqual({
      error: 'The approval was cut off part way: 2 of the 3 pairs stand linked.',
      reason: 'stuck_committing',
      recovery: {
        reason: 'stuck_committing',
        evidence: 'reconciliation_pairs_partly_linked',
        stuck_since: row.updated_at,
        swept_at: '2026-07-22T02:30:00.000Z',
        pair_count: 3,
        linked_pair_count: 2,
        open_pairs: [{ external_ids: ['tx-3'], journal_entry_ids: ['je-3'] }],
      },
    })
    // Never the no-trace outcome.
    expect(update.result_data.outcome_unknown).toBeUndefined()
  })

  it('marks the outcome unknown when no evidence exists, never rejected or pending', () => {
    const row = makeRow()
    const update = buildRecoveryUpdate(row, null, '2026-07-22T02:30:00.000Z')

    expect(update.status).toBe('unknown')
    expect(update.result_data.outcome_unknown).toBe(true)
    expect(update.result_data.auto_rejected).toBeUndefined()
    expect(update.result_data.reason).toBe('stuck_committing')
    expect(update.result_data.recovery).toMatchObject({
      evidence: null,
      stuck_since: row.updated_at,
    })
    expect((update.result_data.recovery as { note: string }).note).toMatch(/re-staging/)
  })
})

describe('findPostedEvidence', () => {
  it('categorize_transaction: booked target transaction is positive evidence', async () => {
    const { supabase, captures, enqueue } = createCapturingSupabase()
    enqueue({ data: true })

    const evidence = await findPostedEvidence(
      supabase,
      makeRow({
        operation_type: 'categorize_transaction',
        params: { transaction_id: 'tx-1' },
      }),
    )

    expect(evidence).toBe('transaction_booked')
    expect(captures).toHaveLength(1)
    expect(captures[0]).toMatchObject({
      kind: 'rpc',
      target: 'is_transaction_booked',
      rpcArgs: { p_transaction_id: 'tx-1' },
    })
  })

  it('categorize_transaction: unbooked target means no evidence', async () => {
    const { supabase, enqueue } = createCapturingSupabase()
    enqueue({ data: false })

    const evidence = await findPostedEvidence(
      supabase,
      makeRow({
        operation_type: 'categorize_transaction',
        params: { transaction_id: 'tx-1' },
      }),
    )

    expect(evidence).toBeNull()
  })

  it('categorize_transaction with allow_duplicate skips the probe: booked proves nothing', async () => {
    const { supabase, captures } = createCapturingSupabase()

    const evidence = await findPostedEvidence(
      supabase,
      makeRow({
        operation_type: 'categorize_transaction',
        params: { transaction_id: 'tx-1', allow_duplicate: true },
      }),
    )

    expect(evidence).toBeNull()
    expect(captures).toHaveLength(0)
  })

  it('link_transaction_journal_entry: the exact tx+entry pair must be linked', async () => {
    const { supabase, captures, enqueue } = createCapturingSupabase()
    enqueue({ data: null }) // transactions.journal_entry_id miss
    enqueue({ data: { id: 'link-1' } }) // transaction_voucher_links hit

    const evidence = await findPostedEvidence(
      supabase,
      makeRow({
        operation_type: 'link_transaction_journal_entry',
        params: { transaction_id: 'tx-1', journal_entry_id: 'je-1' },
      }),
    )

    expect(evidence).toBe('transaction_linked_to_target_entry')
    expect(captures[0].target).toBe('transactions')
    expect(captures[1].target).toBe('transaction_voucher_links')
    expect(captures[1].filters).toEqual(
      expect.arrayContaining([
        { method: 'eq', args: ['company_id', 'company-1'] },
        { method: 'eq', args: ['transaction_id', 'tx-1'] },
        { method: 'eq', args: ['journal_entry_id', 'je-1'] },
      ]),
    )
  })

  it('match_transaction_invoice: an invoice_payments row for the exact pair is evidence', async () => {
    const { supabase, captures, enqueue } = createCapturingSupabase()
    enqueue({ data: { id: 'payment-1' } })

    const evidence = await findPostedEvidence(
      supabase,
      makeRow({
        operation_type: 'match_transaction_invoice',
        params: { transaction_id: 'tx-1', invoice_id: 'inv-1' },
      }),
    )

    expect(evidence).toBe('invoice_payment_recorded')
    expect(captures[0].target).toBe('invoice_payments')
  })

  it('types without a reliable probe return null without touching the database', async () => {
    const { supabase, captures } = createCapturingSupabase()

    for (const operationType of ['create_customer', 'send_invoice', 'lock_period', 'create_voucher']) {
      const evidence = await findPostedEvidence(
        supabase,
        makeRow({ operation_type: operationType, params: { transaction_id: 'tx-1' } }),
      )
      expect(evidence).toBeNull()
    }
    expect(captures).toHaveLength(0)
  })

  describe('reconciliation_match: the staged pairs, linked one after another in one request', () => {
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const CASH = uuid(999)
    // Two rows one verifikat each, then one row split over two verifikat: the
    // shapes the use_proposals path stages.
    const PAIRS = [
      { external_ids: [uuid(1)], journal_entry_ids: [uuid(101)] },
      { external_ids: [uuid(2)], journal_entry_ids: [uuid(102)] },
      {
        external_ids: [uuid(3)],
        journal_entry_ids: [uuid(103), uuid(104)],
        allocations: [{ journal_entry_id: uuid(103), amount: 100 }, { journal_entry_id: uuid(104), amount: 50 }],
      },
    ]
    const batchRow = () =>
      makeRow({ operation_type: 'reconciliation_match', params: { account_key: `bank:${CASH}`, pairs: PAIRS } })

    it('every pair linked as staged is positive evidence', async () => {
      const { supabase, captures, enqueue } = createCapturingSupabase()
      enqueue({
        data: [
          { id: uuid(1), journal_entry_id: uuid(101) },
          { id: uuid(2), journal_entry_id: uuid(102) },
          { id: uuid(3), journal_entry_id: null },
        ],
      })
      enqueue({
        data: [
          { id: uuid(501), transaction_id: uuid(3), journal_entry_id: uuid(103) },
          { id: uuid(502), transaction_id: uuid(3), journal_entry_id: uuid(104) },
        ],
      })

      expect(await findPostedEvidence(supabase, batchRow())).toBe('reconciliation_pairs_linked')
      expect(captures.map((c) => c.target)).toEqual(['transactions', 'transaction_voucher_links'])
      expect(captures[0].filters).toEqual(
        expect.arrayContaining([
          { method: 'eq', args: ['company_id', 'company-1'] },
          { method: 'in', args: ['id', [uuid(1), uuid(2), uuid(3)]] },
        ]),
      )
    })

    it('a batch cut off part way is partial: the linked count and the pairs that are not, never "no trace"', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      // The first two pairs linked, the request stopped before the split.
      enqueue({
        data: [
          { id: uuid(1), journal_entry_id: uuid(101) },
          { id: uuid(2), journal_entry_id: uuid(102) },
          { id: uuid(3), journal_entry_id: null },
        ],
      })
      enqueue({ data: [] })

      const evidence = await findPostedEvidence(supabase, batchRow())

      expect(evidence).toMatchObject({
        evidence: 'reconciliation_pairs_partly_linked',
        detail: {
          account_key: `bank:${CASH}`,
          pair_count: 3,
          linked_pair_count: 2,
          open_pairs: [{ external_ids: [uuid(3)], journal_entry_ids: [uuid(103), uuid(104)] }],
        },
      })
      expect((evidence as { message: string }).message).toMatch(/2 of the 3 pairs stand linked/)
    })

    it('nothing linked is no evidence: the outcome stays unknown', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: PAIRS.map((p) => ({ id: p.external_ids[0], journal_entry_id: null })) })
      enqueue({ data: [] })

      expect(await findPostedEvidence(supabase, batchRow())).toBeNull()
    })

    it('params that are not staged pairs say nothing, without a read', async () => {
      const { supabase, captures } = createCapturingSupabase()

      for (const params of [{ account_key: `bank:${CASH}` }, { pairs: PAIRS }, { account_key: `bank:${CASH}`, pairs: [{ external_ids: ['x'] }] }]) {
        expect(await findPostedEvidence(supabase, makeRow({ operation_type: 'reconciliation_match', params }))).toBeNull()
      }
      expect(captures).toHaveLength(0)
    })

    it('a failed read throws, so the sweep leaves the row for its next run', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ error: { message: 'connection reset' } })

      await expect(findPostedEvidence(supabase, batchRow())).rejects.toThrow(/connection reset/)
    })
  })

  describe('create_voucher', () => {
    const lines = [
      { account_number: '5410', debit_amount: 250, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 250 },
    ]
    const voucherRow = (params: Record<string, unknown> = {}) =>
      makeRow({
        operation_type: 'create_voucher',
        params: { entry_date: '2026-07-21', description: 'Kvitto', lines, inbox_item_id: 'item-1', ...params },
      })
    const posted = (over: Record<string, unknown> = {}) => ({
      id: 'je-1',
      voucher_series: 'A',
      voucher_number: 19,
      entry_date: '2026-07-21',
      description: 'Kvitto',
      source_type: 'manual',
      status: 'posted',
      // As stored: another order, the amounts as the database writes them.
      journal_entry_lines: [
        { account_number: '1930', debit_amount: '0.00', credit_amount: '250.00' },
        { account_number: '5410', debit_amount: '250.00', credit_amount: '0.00' },
      ],
      ...over,
    })

    it('is committed, naming the verifikat, when the item points at it', async () => {
      const { supabase, captures, enqueue } = createCapturingSupabase()
      enqueue({ data: [posted()] })
      enqueue({ data: [] }) // no other operation names it
      enqueue({ data: { created_journal_entry_id: 'je-1' } })
      const row = voucherRow()
      const evidence = await findPostedEvidence(supabase, row)
      expect(evidence).toEqual({ evidence: 'voucher_posted', journalEntryId: 'je-1' })
      expect(buildRecoveryUpdate(row, evidence, '2026-07-22T02:30:00.000Z')).toMatchObject({
        status: 'committed',
        result_data: { recovered: true, journal_entry_id: 'je-1', recovery: { evidence: 'voucher_posted' } },
      })

      // Service role: every read is the operation's own company, and only the
      // minutes the approval could run.
      expect(captures.map((c) => c.target)).toEqual(['journal_entries', 'pending_operations', 'invoice_inbox_items'])
      for (const capture of captures) {
        expect(capture.filters).toContainEqual({ method: 'eq', args: ['company_id', 'company-1'] })
      }
      expect(captures[0]!.filters).toEqual(
        expect.arrayContaining([
          { method: 'gte', args: ['committed_at', '2026-07-22T00:00:00.000Z'] },
          { method: 'lt', args: ['committed_at', '2026-07-22T00:14:00.000Z'] },
        ]),
      )
    })

    it('is partial, naming the verifikat, when the item does not point at it', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: [posted(), posted({ id: 'je-2', description: 'Annat' })] })
      enqueue({ data: [] })
      enqueue({ data: { created_journal_entry_id: null } })
      const row = voucherRow()
      const update = buildRecoveryUpdate(row, await findPostedEvidence(supabase, row), '2026-07-22T02:30:00.000Z')
      expect(update.status).toBe('failed_partial')
      expect(update.result_data).toMatchObject({
        posted_ids: { journal_entry_id: 'je-1' },
        recovery: { evidence: 'voucher_posted_underlag_not_linked', voucher: 'A19', inbox_item_id: 'item-1' },
      })
      expect(update.result_data.error).toContain('A19 is posted and stands')
    })

    it('is partial when the item points at it but its document was never linked', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: [posted()] })
      enqueue({ data: [] })
      enqueue({ data: { created_journal_entry_id: 'je-1' } })
      enqueue({ data: { journal_entry_id: null } }) // the staged document
      expect(await findPostedEvidence(supabase, voucherRow({ document_id: 'doc-1' }))).toMatchObject({
        evidence: 'voucher_posted_underlag_not_linked',
      })
    })

    it('is committed when the item points at it and its document sits on it', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: [posted()] })
      enqueue({ data: [] })
      enqueue({ data: { created_journal_entry_id: 'je-1' } })
      enqueue({ data: { journal_entry_id: 'je-1' } })
      expect(await findPostedEvidence(supabase, voucherRow({ document_id: 'doc-1' }))).toMatchObject({ evidence: 'voucher_posted' })
    })

    it.each([
      ['another verifikat that stands', { created_journal_entry_id: 'je-winner' }, { status: 'posted' }],
      ['a supplier invoice', { created_journal_entry_id: null, created_supplier_invoice_id: 'si-1' }, null],
    ])('never says "link it" when %s holds the underlag: the event may be booked twice', async (_holder, item, holder) => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: [posted()] })
      enqueue({ data: [] })
      enqueue({ data: item })
      enqueue({ data: holder })
      const evidence = await findPostedEvidence(supabase, voucherRow())
      expect(evidence).toMatchObject({ evidence: 'voucher_posted_underlag_booked_elsewhere', postedIds: { journal_entry_id: 'je-1' } })
      expect((evidence as { message: string }).message).toContain('twice')
    })

    it('is committed when the item points at it, whatever else the item carries', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: [posted()] })
      enqueue({ data: [] })
      enqueue({ data: { created_journal_entry_id: 'je-1', created_supplier_invoice_id: 'si-1' } })
      expect(await findPostedEvidence(supabase, voucherRow())).toMatchObject({ evidence: 'voucher_posted' })
    })

    it('a pointer at a reversed verifikat holds nothing', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: [posted()] })
      enqueue({ data: [] })
      enqueue({ data: { created_journal_entry_id: 'je-stornoed' } })
      enqueue({ data: { status: 'reversed' } })
      expect(await findPostedEvidence(supabase, voucherRow())).toMatchObject({ evidence: 'voucher_posted_underlag_not_linked' })
    })

    it('leaves an opening balance to the note: its year may not point at it', async () => {
      const { supabase, captures } = createCapturingSupabase()
      expect(await findPostedEvidence(supabase, voucherRow({ is_opening_balance: true, inbox_item_id: undefined }))).toBeNull()
      expect(captures).toHaveLength(0)
    })

    it('is partial when the verifikat was reversed', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: [posted({ status: 'reversed' })] })
      enqueue({ data: [] })
      enqueue({ data: { created_journal_entry_id: 'je-winner' } })
      expect(await findPostedEvidence(supabase, voucherRow())).toMatchObject({
        evidence: 'voucher_posted_then_reversed',
        postedIds: { journal_entry_id: 'je-1' },
      })
    })

    it('needs no item when the voucher was staged without one', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: [posted()] })
      enqueue({ data: [] })
      expect(await findPostedEvidence(supabase, voucherRow({ inbox_item_id: undefined }))).toEqual({
        evidence: 'voucher_posted',
        journalEntryId: 'je-1',
      })
    })

    it.each([
      ['another operation names it', [posted()], [{ id: 'op-2', booked: 'je-1', posted: null }]],
      ['another partial operation names it', [posted()], [{ id: 'op-2', booked: null, posted: 'je-1' }]],
      ['its lines differ', [posted({ journal_entry_lines: [{ account_number: '5410', debit_amount: 250, credit_amount: 0 }] })], []],
      ['its date differs', [posted({ entry_date: '2026-07-20' })], []],
      ['two fit and nothing tells them apart', [posted(), posted({ id: 'je-2' })], []],
    ])('is no evidence when %s', async (_case, entries, operations) => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ data: entries })
      enqueue({ data: operations })
      enqueue({ data: { created_journal_entry_id: null } })
      expect(await findPostedEvidence(supabase, voucherRow())).toBeNull()
    })

    it('a failed read throws, so the sweep leaves the row for its next run', async () => {
      const { supabase, enqueue } = createCapturingSupabase()
      enqueue({ error: { message: 'connection reset' } })
      await expect(findPostedEvidence(supabase, voucherRow())).rejects.toThrow(/connection reset/)
    })
  })

  it('throws on probe errors so the caller skips instead of rejecting', async () => {
    const { supabase, enqueue } = createCapturingSupabase()
    enqueue({ error: { message: 'connection reset' } })

    await expect(
      findPostedEvidence(
        supabase,
        makeRow({
          operation_type: 'categorize_transaction',
          params: { transaction_id: 'tx-1' },
        }),
      ),
    ).rejects.toThrow(/connection reset/)
  })
})

describe('recoverStuckCommittingOperations', () => {
  it('lists committing rows older than the threshold and drives them terminal with a CAS', async () => {
    const { supabase, captures, enqueue } = createCapturingSupabase()
    const { log, calls } = createLogSpy()
    const now = new Date('2026-07-22T02:30:00.000Z')

    const bookedOp = makeRow({
      id: 'op-booked',
      operation_type: 'categorize_transaction',
      params: { transaction_id: 'tx-1' },
    })
    const unknownOp = makeRow({ id: 'op-unknown', operation_type: 'create_customer' })

    enqueue({ data: [bookedOp, unknownOp] }) // listing page
    enqueue({ data: true }) // is_transaction_booked probe
    enqueue({ data: { id: 'op-booked' } }) // CAS finalize committed
    enqueue({ data: [] }) // no verifikat posted while op-unknown ran
    enqueue({ data: { id: 'op-unknown' } }) // CAS finalize unknown

    const summary = await recoverStuckCommittingOperations(supabase, { log, now })

    expect(summary).toEqual({ scanned: 2, committed: 1, partial: 0, unknown: 1, skipped: 0 })

    // Listing: status CAS filter + threshold on updated_at (the claim
    // timestamp, bumped by the updated_at trigger on the pending->committing
    // CAS) + stable order for fetchAllRows pagination.
    const listing = captures[0]
    expect(listing.target).toBe('pending_operations')
    expect(listing.filters).toEqual(
      expect.arrayContaining([
        { method: 'eq', args: ['status', 'committing'] },
        {
          method: 'lt',
          args: [
            'updated_at',
            new Date(
              now.getTime() - STUCK_COMMITTING_THRESHOLD_MINUTES * 60_000,
            ).toISOString(),
          ],
        },
      ]),
    )
    expect(listing.filters.some((f) => f.method === 'order')).toBe(true)

    // Committed finalize: CAS-guarded on status='committing'.
    const committedWrite = captures[2]
    expect(committedWrite.payload).toMatchObject({ status: 'committed' })
    expect((committedWrite.payload!.result_data as Record<string, unknown>).recovered).toBe(true)
    expect(committedWrite.filters).toEqual(
      expect.arrayContaining([
        { method: 'eq', args: ['id', 'op-booked'] },
        { method: 'eq', args: ['status', 'committing'] },
      ]),
    )

    // No-evidence finalize: terminal unknown, never back to pending.
    const unknownWrite = captures[4]
    expect(unknownWrite.payload).toMatchObject({ status: 'unknown' })
    expect((unknownWrite.payload!.result_data as Record<string, unknown>).outcome_unknown).toBe(true)
    expect(unknownWrite.filters).toEqual(
      expect.arrayContaining([
        { method: 'eq', args: ['id', 'op-unknown'] },
        { method: 'eq', args: ['status', 'committing'] },
      ]),
    )

    // Metric-style log line per recovered row.
    const recoveryLines = calls.filter((c) => c.args[0] === 'pending_op_recovery')
    expect(recoveryLines).toHaveLength(2)
    const outcomes = recoveryLines.map(
      (c) => (c.args[1] as Record<string, unknown>).outcome,
    )
    expect(outcomes).toEqual(['committed', 'unknown'])
    // Verified present needs nobody; an unknown outcome needs a person.
    expect(recoveryLines.map((c) => c.level)).toEqual(['warn', 'error'])
    expect(recoveryLines[0].args[1]).toMatchObject({
      pendingOperationId: 'op-booked',
      companyId: 'company-1',
      operationType: 'categorize_transaction',
      evidence: 'transaction_booked',
    })
  })

  it('closes a match batch cut off part way as failed_partial with a CAS, logged as an error', async () => {
    const { supabase, captures, enqueue } = createCapturingSupabase()
    const { log, calls } = createLogSpy()
    const tx = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const je = (n: number) => `00000000-0000-4000-8000-${String(1000 + n).padStart(12, '0')}`
    const pairs = [1, 2, 3, 4].map((n) => ({ external_ids: [tx(n)], journal_entry_ids: [je(n)] }))

    enqueue({
      data: [
        makeRow({
          id: 'op-batch',
          operation_type: 'reconciliation_match',
          params: { account_key: `bank:${tx(999)}`, pairs },
        }),
      ],
    })
    // Three of four rows linked when the request was stopped.
    enqueue({
      data: [
        { id: tx(1), journal_entry_id: je(1) },
        { id: tx(2), journal_entry_id: je(2) },
        { id: tx(3), journal_entry_id: je(3) },
        { id: tx(4), journal_entry_id: null },
      ],
    })
    enqueue({ data: [] }) // transaction_voucher_links
    enqueue({ data: { id: 'op-batch' } }) // CAS finalize

    const summary = await recoverStuckCommittingOperations(supabase, { log })

    expect(summary).toEqual({ scanned: 1, committed: 0, partial: 1, unknown: 0, skipped: 0 })
    const write = captures.at(-1)!
    expect(write.target).toBe('pending_operations')
    expect(write.payload).toMatchObject({
      status: 'failed_partial',
      result_data: {
        reason: 'stuck_committing',
        recovery: { evidence: 'reconciliation_pairs_partly_linked', pair_count: 4, linked_pair_count: 3, open_pairs: [pairs[3]] },
      },
    })
    expect(write.filters).toEqual(
      expect.arrayContaining([
        { method: 'eq', args: ['id', 'op-batch'] },
        { method: 'eq', args: ['status', 'committing'] },
      ]),
    )
    const line = calls.find((c) => c.args[0] === 'pending_op_recovery')!
    expect(line.level).toBe('error')
    expect(line.args[1]).toMatchObject({ outcome: 'failed_partial', evidence: 'reconciliation_pairs_partly_linked' })
  })

  it('never says "no trace" when verifikat were posted while the operation ran', async () => {
    const { supabase, captures, enqueue } = createCapturingSupabase()
    const { log } = createLogSpy()
    enqueue({ data: [makeRow({ id: 'op-other', operation_type: 'post_draft_entry' })] })
    enqueue({
      data: [
        { id: 'je-1', voucher_series: 'A', voucher_number: 19, status: 'posted' },
        { id: 'je-2', voucher_series: 'A', voucher_number: 20, status: 'posted' },
      ],
    })
    enqueue({ data: [{ id: 'op-2', booked: 'je-2', posted: null }] })
    enqueue({ data: { id: 'op-other' } }) // CAS finalize

    await recoverStuckCommittingOperations(supabase, { log })

    const write = captures.at(-1)!.payload as { status: string; result_data: { recovery: Record<string, unknown> } }
    expect(write.status).toBe('unknown')
    expect(write.result_data.recovery.note).not.toContain('no trace')
    expect(write.result_data.recovery.note).toContain('not known to belong to another operation: A19.')
    expect(write.result_data.recovery.verifikat_posted_meanwhile).toEqual([{ id: 'je-1', voucher: 'A19' }])
  })

  it('skips a row when the evidence probe fails, leaving it for the next run', async () => {
    const { supabase, captures, enqueue } = createCapturingSupabase()
    const { log, calls } = createLogSpy()

    enqueue({
      data: [
        makeRow({
          id: 'op-probe-fail',
          operation_type: 'categorize_transaction',
          params: { transaction_id: 'tx-1' },
        }),
      ],
    })
    enqueue({ error: { message: 'probe down' } })

    const summary = await recoverStuckCommittingOperations(supabase, { log })

    expect(summary).toEqual({ scanned: 1, committed: 0, partial: 0, unknown: 0, skipped: 1 })
    // No terminal write was attempted: only the listing + the failed probe.
    expect(captures.filter((c) => c.payload !== undefined)).toHaveLength(0)
    const line = calls.find((c) => c.args[0] === 'pending_op_recovery')
    expect(line?.level).toBe('error')
  })

  it('logs a row that keeps failing at warn for the caller that runs every few minutes, and at error by default (nightly)', async () => {
    const run = async (failureLevel?: 'warn' | 'error') => {
      const { supabase, enqueue } = createCapturingSupabase()
      const { log, calls } = createLogSpy()
      enqueue({ data: [makeRow({ id: 'op-probe-fail', operation_type: 'categorize_transaction', params: { transaction_id: 'tx-1' } })] })
      enqueue({ error: { message: 'probe down' } })
      await recoverStuckCommittingOperations(supabase, { log, ...(failureLevel ? { failureLevel } : {}) })
      return calls.filter((c) => c.args[0] === 'pending_op_recovery')
    }

    const every5Minutes = await run('warn')
    expect(every5Minutes.map((c) => c.level)).toEqual(['warn'])
    expect(every5Minutes[0]!.args[1]).toMatchObject({ outcome: 'skipped_probe_error', error: 'is_transaction_booked probe failed: probe down' })
    expect((await run()).map((c) => c.level)).toEqual(['error'])
  })

  it('logs a failed terminal write at the caller\'s failure level too', async () => {
    const { supabase, enqueue } = createCapturingSupabase()
    const { log, calls } = createLogSpy()
    enqueue({ data: [makeRow({ id: 'op-write-fail' })] })
    enqueue({ data: [] }) // no verifikat posted meanwhile
    enqueue({ error: { message: 'write down' } })

    await recoverStuckCommittingOperations(supabase, { log, failureLevel: 'warn' })

    const lines = calls.filter((c) => c.args[0] === 'pending_op_recovery')
    expect(lines.map((c) => [c.level, (c.args[1] as Record<string, unknown>).outcome])).toEqual([['warn', 'skipped_write_error']])
  })

  it('counts a lost CAS as skipped when a concurrent finalize resolved the row first', async () => {
    const { supabase, enqueue } = createCapturingSupabase()
    const { log, calls } = createLogSpy()

    enqueue({ data: [makeRow({ id: 'op-raced' })] })
    enqueue({ data: [] }) // no verifikat posted meanwhile
    enqueue({ data: null }) // CAS matched zero rows

    const summary = await recoverStuckCommittingOperations(supabase, { log })

    expect(summary).toEqual({ scanned: 1, committed: 0, partial: 0, unknown: 0, skipped: 1 })
    const line = calls.find((c) => c.args[0] === 'pending_op_recovery')
    expect((line?.args[1] as Record<string, unknown>).outcome).toBe('lost_cas')
  })

  it('returns an empty summary when nothing is stuck', async () => {
    const { supabase, enqueue } = createCapturingSupabase()
    const { log } = createLogSpy()

    enqueue({ data: [] })

    const summary = await recoverStuckCommittingOperations(supabase, { log })

    expect(summary).toEqual({ scanned: 0, committed: 0, partial: 0, unknown: 0, skipped: 0 })
  })
})
