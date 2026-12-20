/**
 * gnubok_match_batch_allocate: the already-explained guard at stage time
 * (issue #2294).
 *
 * The dashboard door refuses a batch allocation with
 * BATCH_TX_POSSIBLE_DUPLICATE when posted, unlinked vouchers on the row's
 * settlement account sum exactly to the row (a Bankgirot aggregate, PR
 * #2300). The MCP door used to stage straight past that, so an agent could
 * book the aggregate a second time. The tool is now generated from the
 * operation transactions.match-batch, whose dry run is the dashboard's guard
 * (lib/transactions/match-batch.ts): the refusal names the vouchers and the
 * link call that resolves the row (the binding's refusal hook), and force is
 * bound to exactly those ids.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))

// The sale-first rule (defer_invoice_booking) has its own suites
// (lib/invoices/__tests__/sale-first.test.ts and the deferred-door tests);
// here no invoice needs its sale booked first.
// The gate has its own door test (src/lib/transactions/__tests__/match-batch-booked-row.test.ts);
// this suite queues what follows it.
vi.mock('@/lib/transactions/is-booked', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/is-booked')>()),
  decideBankRowRebookingById: vi.fn(async () => ({ outcome: 'open' })),
}))

vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  planSaleBeforeSettlementById: vi.fn(async () => ({ ok: true, required: false })),
  planSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
}))
// The filed-momsperiod note (lib/pending-operations/filed-vat-note.ts, tested
// there) reads the filing record at staging: stubbed, so the queued reads stay
// the tool's own.
vi.mock('@/lib/pending-operations/filed-vat-note', () => ({ stagedFiledVatNote: async () => null }))
import { createQueuedMockSupabase } from '@/tests/helpers'

const { mockDetectSet } = vi.hoisted(() => ({ mockDetectSet: vi.fn() }))
vi.mock('@/lib/invoices/duplicate-payment-detection', () => ({
  detectExplainingVoucherSetForTransaction: mockDetectSet,
  detectDuplicatePaymentVoucher: vi.fn(async () => null),
}))

// Kontantmetoden guard (lib/invoices/batch-cash-method-guard.ts). Mocked so
// it consumes no slot in the queued Supabase mock; defaults to "nothing
// unbooked" (accrual). Its own query shape is pinned by
// lib/invoices/__tests__/batch-cash-method-guard.test.ts.
const { mockFindCashUnbooked } = vi.hoisted(() => ({
  mockFindCashUnbooked: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, unbooked: [] })),
}))
vi.mock('@/lib/invoices/batch-cash-method-guard', () => ({
  findCashMethodUnbookedAllocations: mockFindCashUnbooked,
}))

import { tools } from '../server'
import { toToolError } from '../tool-result'

const allocate = tools.find((t) => t.name === 'gnubok_match_batch_allocate')!

const TX_ID = '11111111-1111-4111-8111-111111111111'
const INV_ID = '22222222-2222-4222-8222-222222222222'
const JE_A = '55555555-5555-4555-8555-555555555555'
const JE_B = '66666666-6666-4666-8666-666666666666'

const txRow = {
  id: TX_ID,
  description: 'BGGIRERING',
  merchant_name: null,
  amount: 88250,
  currency: 'SEK',
  cash_account_id: 'ca-1',
  date: '2026-07-31',
  journal_entry_id: null,
}

const explainingSet = {
  vouchers: [
    { journal_entry_id: JE_A, voucher_label: 'A57', entry_date: '2026-07-31', description: 'Inbetalning kundfaktura 063', source_type: 'invoice_paid', amount: 62500, bank_account_number: '1930' },
    { journal_entry_id: JE_B, voucher_label: 'A58', entry_date: '2026-07-31', description: 'Inbetalning kundfaktura 064', source_type: 'invoice_paid', amount: 25750, bank_account_number: '1930' },
  ],
  total: 88250,
  bank_account_number: '1930',
  same_date: true,
}

const args = (extra: Record<string, unknown> = {}) => ({
  transaction_id: TX_ID,
  allocations: [{ kind: 'customer_invoice', invoice_id: INV_ID, amount: 88250 }],
  ...extra,
})

function run(supabase: unknown, extra: Record<string, unknown> = {}) {
  return allocate.execute(args(extra), 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never)
}

/** The document-type check: everything the operation reads before the guard. */
function enqueuePreGuard(enqueue: (r: { data?: unknown; error?: unknown }) => void) {
  enqueue({ data: [{ id: INV_ID, document_type: 'invoice' }], error: null })
}

/** A refusal reads the row's cash account, for the account_key it names. */
function enqueueRefusal(enqueue: (r: { data?: unknown; error?: unknown }) => void) {
  enqueue({ data: { cash_account_id: 'ca-1' }, error: null })
}

/** The dry run past the guards, the period_status lookups + the pending_operations insert. */
function enqueueStage(enqueue: (r: { data?: unknown; error?: unknown }) => void) {
  enqueue({ data: txRow, error: null }) // transactions
  enqueue({ data: [{ id: INV_ID, currency: 'SEK', exchange_rate: null, remaining_amount: 88250, total: 88250 }], error: null }) // invoices
  enqueue({ data: { ledger_account: '1930', currency: 'SEK' }, error: null }) // cash_accounts (resolveSettlementAccount)
  enqueue({ data: { bookkeeping_locked_through: null }, error: null }) // company_settings
  enqueue({ data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null }) // fiscal_periods
  enqueue({ data: { id: 'op-batch-1' }, error: null }) // pending_operations insert
}

beforeEach(() => {
  vi.clearAllMocks()
  mockDetectSet.mockResolvedValue(null)
})

describe('gnubok_match_batch_allocate: already-explained guard at stage time', () => {
  it('refuses to stage, coded BATCH_TX_POSSIBLE_DUPLICATE, naming the vouchers, the link call and the force binding', async () => {
    mockDetectSet.mockResolvedValue(explainingSet)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueuePreGuard(enqueue)
    enqueueRefusal(enqueue)

    const err = await run(supabase).then(() => null, (e: Error & { code?: string }) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err!.code).toBe('BATCH_TX_POSSIBLE_DUPLICATE')
    expect(err!.message).toContain('A57 + A58')
    expect(err!.message).toContain('gnubok_reconcile_match')
    expect(err!.message).toContain('bank:ca-1')
    expect(err!.message).toContain(`expected_journal_entry_ids=${JSON.stringify([JE_A, JE_B])}`)
    expect(mockDetectSet).toHaveBeenCalledWith(supabase, 'company-1', TX_ID)
    // Nothing was staged.
    const tables = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(tables).not.toContain('pending_operations')
  })

  it('points a single explaining voucher at the 1:1 link tool too', async () => {
    mockDetectSet.mockResolvedValue({ ...explainingSet, vouchers: [explainingSet.vouchers[0]] })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueuePreGuard(enqueue)
    enqueueRefusal(enqueue)

    await expect(run(supabase)).rejects.toThrow(/gnubok_link_transaction_to_journal_entry/)
  })

  describe('the refusal names only link tools the calling key can use (feedback seqs 817176, 817189)', () => {
    /** The envelope the agent receives when the dispatcher injected these scopes. */
    async function refusalFor(keyScopes: string[], vouchers = explainingSet.vouchers) {
      mockDetectSet.mockResolvedValue({ ...explainingSet, vouchers })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueuePreGuard(enqueue)
      enqueueRefusal(enqueue)
      const err = await run(supabase, { __keyScopes: keyScopes }).then(() => null, (e: unknown) => e)
      expect(err).toBeInstanceOf(Error)
      return toToolError(err, { toolName: 'gnubok_match_batch_allocate' }).error
    }

    it('with reconciliation:write: the reconcile_match pair, and the registry hint', async () => {
      const error = await refusalFor(['transactions:write', 'reconciliation:write'])
      expect(error.code).toBe('BATCH_TX_POSSIBLE_DUPLICATE')
      expect(error.message_en).toContain(`gnubok_reconcile_match (account_key "bank:ca-1", pairs [{ external_ids: ["${TX_ID}"]`)
      expect(error.message_en).not.toContain('reconciliation:write')
      expect(error.remediation?.tool).toBe('gnubok_reconcile_match')
    })

    it('without reconciliation:write and several vouchers: says the key lacks the scope and sends the user to Avstämning or a reconnect', async () => {
      const error = await refusalFor(['transactions:read', 'transactions:write'])
      expect(error.code).toBe('BATCH_TX_POSSIBLE_DUPLICATE')
      expect(error.retryable).toBe(false)
      expect(error.message_en).toContain('saknar behörigheten reconciliation:write')
      expect(error.message_en).toContain('sidan Avstämning i Accounted')
      expect(error.message_en).toContain('kopplar om connectorn')
      // No call the key cannot make is offered as the way out.
      expect(error.message_en).not.toContain('pairs [{')
      expect(error.remediation?.tool).toBeUndefined()
      expect(error.remediation?.description).toMatch(/lacks the reconciliation:write scope/)
      expect(error.remediation?.description).toMatch(/Avstämning page/)
      // The force binding stays available for a genuinely separate event.
      expect(error.message_en).toContain(`expected_journal_entry_ids=${JSON.stringify([JE_A, JE_B])}`)
    })

    it('without reconciliation:write and one voucher: names gnubok_link_transaction_to_journal_entry, which the key can call', async () => {
      const error = await refusalFor(['transactions:read', 'transactions:write'], [explainingSet.vouchers[0]])
      expect(error.message_en).toContain(
        `gnubok_link_transaction_to_journal_entry (transaction_id="${TX_ID}", journal_entry_id="${JE_A}"`,
      )
      expect(error.message_en).toContain('saknar behörigheten reconciliation:write')
      expect(error.message_en).toContain('sidan Avstämning i Accounted')
      expect(error.message_en).toContain('koppla om connectorn')
      expect(error.message_en).not.toContain('pairs [{')
      expect(error.remediation).toMatchObject({
        tool: 'gnubok_link_transaction_to_journal_entry',
        args: { transaction_id: TX_ID, journal_entry_id: JE_A },
      })
    })

    it('without injected scopes (outside the dispatcher): the unchanged reconcile_match wording', async () => {
      mockDetectSet.mockResolvedValue(explainingSet)
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueuePreGuard(enqueue)
      enqueueRefusal(enqueue)
      const err = (await run(supabase).then(() => null, (e: unknown) => e)) as Error
      expect(err.message).toContain('gnubok_reconcile_match (account_key "bank:ca-1"')
      expect(err.message).not.toContain('reconciliation:write')
    })
  })

  it('stages with a compliance warning when force names exactly the detected set, and persists the binding', async () => {
    mockDetectSet.mockResolvedValue(explainingSet)
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueuePreGuard(enqueue)
    enqueueStage(enqueue)

    const result = (await run(supabase, { force: true, expected_journal_entry_ids: [JE_B, JE_A] })) as {
      staged: boolean
      operation_id?: string
      message: string
      preview: Record<string, unknown>
    }

    expect(result.staged).toBe(true)
    expect(result.operation_id).toBe('op-batch-1')
    expect(result.preview.compliance_warning).toContain('A57 + A58')
    expect(result.message).toContain('WARNING')
    // The commit executor re-validates against the set detected at commit,
    // so the binding must travel with the op.
    const inserted = findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }
    expect(inserted.params).toMatchObject({
      transaction_id: TX_ID,
      force: true,
      expected_journal_entry_ids: [JE_B, JE_A],
    })
  })

  it('refuses force whose ids are not exactly the set detected now', async () => {
    mockDetectSet.mockResolvedValue(explainingSet)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueuePreGuard(enqueue)

    enqueueRefusal(enqueue)
    const err = await run(supabase, { force: true, expected_journal_entry_ids: [JE_A] }).then(
      () => null,
      (e: Error & { code?: string }) => e,
    )
    expect(err!.code).toBe('BATCH_TX_POSSIBLE_DUPLICATE')
    expect(err!.message).toMatch(/^force=true avvisad/)
    const tables = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(tables).not.toContain('pending_operations')
  })

  it('rejects force without expected_journal_entry_ids before any query runs', async () => {
    const { supabase } = createQueuedMockSupabase()
    const err = await run(supabase, { force: true }).then(() => null, (e: Error & { code?: string }) => e)
    expect(err!.code).toBe('VALIDATION_ERROR')
    expect(err!.message).toContain('expected_journal_entry_ids')
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('rejects a malformed expected_journal_entry_ids at the boundary instead of silently filtering it', async () => {
    // No host validates inputSchema at runtime: a string, an empty array, a
    // non-uuid element and more than 10 ids are each a validation error,
    // never a filtered list that then reads as a force mismatch.
    for (const bad of [JE_A, [], [JE_A, 42], [JE_A, ''], Array.from({ length: 11 }, () => JE_A)]) {
      const { supabase } = createQueuedMockSupabase()
      const err = await run(supabase, { force: true, expected_journal_entry_ids: bad }).then(
        () => null,
        (e: Error & { code?: string }) => e,
      )
      expect(err?.code, JSON.stringify(bad)).toBe('VALIDATION_ERROR')
      expect(err!.message).toContain('expected_journal_entry_ids')
      expect(supabase.from).not.toHaveBeenCalled()
    }
  })

  it('does not persist a binding on a plain stage', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueuePreGuard(enqueue)
    enqueueStage(enqueue)

    const result = (await run(supabase)) as { staged: boolean; preview: Record<string, unknown> }
    expect(result.staged).toBe(true)
    expect(result.preview.compliance_warning).toBeUndefined()
    const inserted = findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }
    expect(inserted.params).not.toHaveProperty('force')
    expect(inserted.params).not.toHaveProperty('expected_journal_entry_ids')
  })

  it('fails open when the detector throws without force, but the approval card says the check did not run', async () => {
    mockDetectSet.mockRejectedValue(new Error('ledger scan timed out'))
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueuePreGuard(enqueue)
    enqueueStage(enqueue)

    const result = (await run(supabase)) as { staged: boolean; message: string; preview: Record<string, unknown> }
    expect(result.staged).toBe(true)
    expect(result.preview.compliance_warning).toContain('Dubblettkontrollen kunde inte köras')
    expect(result.message).toContain('WARNING')
    // Persisted with the op, so /pending (GenericPreview) renders the same warning.
    const inserted = findCall('pending_operations', 'insert')?.[0] as { preview_data: Record<string, unknown> }
    expect(inserted.preview_data.compliance_warning).toContain('Dubblettkontrollen kunde inte köras')
  })

  it('refuses force=true when the detector throws: an override that cannot be re-verified is never staged', async () => {
    mockDetectSet.mockRejectedValue(new Error('ledger scan timed out'))
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueuePreGuard(enqueue)

    const err = await run(supabase, { force: true, expected_journal_entry_ids: [JE_A, JE_B] }).then(
      () => null,
      (e: Error & { code?: string }) => e,
    )
    expect(err!.code).toBe('BATCH_TX_EXPLAINED_CHECK_FAILED')
    const tables = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(tables).not.toContain('pending_operations')
  })
})
