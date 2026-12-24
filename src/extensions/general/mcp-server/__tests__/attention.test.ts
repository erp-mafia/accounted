import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createQueuedMockSupabase } from '@/tests/helpers'

// The unbooked count is the shared lib predicate (lib/transactions/unbooked.ts,
// tested on its own); here it is a seam so the queue below only carries the
// resource's own reads.
const { countUnbooked, logWarn } = vi.hoisted(() => ({
  countUnbooked: vi.fn(),
  logWarn: vi.fn(),
}))
vi.mock('@/lib/transactions/unbooked', () => ({
  countUnbookedBankTransactions: countUnbooked,
}))
// The overdue group's rows are lib/worklist listOverdueInvoiceRows (tested on
// its own, with its collections exclusion); here it is a seam that reads the
// queue's overdue slot, so each sequence below keeps one slot for it.
const { listOverdue } = vi.hoisted(() => ({
  listOverdue: vi.fn((supabase: { from: (table: string) => { select: (columns: string) => PromiseLike<{ data: unknown }> } }) =>
    Promise.resolve(supabase.from('invoices').select('*')).then((r) => (r.data ?? []) as unknown[]),
  ),
}))
vi.mock('@/lib/worklist/categories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/worklist/categories')>()),
  listOverdueInvoiceRows: listOverdue,
}))
vi.mock('@/lib/logger', () => {
  const logger = { info: vi.fn(), warn: logWarn, error: vi.fn(), child: (): unknown => logger }
  return { createLogger: () => logger }
})

import { attentionResource } from '../resources/attention'

function setUnbooked(total: number) {
  countUnbooked.mockResolvedValue({ total, untriaged: total, business_unbooked: 0 })
}

beforeEach(() => {
  vi.clearAllMocks()
  setUnbooked(0)
})

type AttentionResponse = {
  could_not_read?: { categories: string[]; note: string }
  generated_at: string
  summary: { total_items: number; critical: number; warning: number; info: number }
  categories: Array<{
    key: string
    severity: 'critical' | 'warning' | 'info'
    count: number
    samples: Array<Record<string, unknown>>
    next?: { description: string; tool?: string; args?: Record<string, unknown>; resource?: string }
  }>
}

const ctx = (supabase: ReturnType<typeof createQueuedMockSupabase>['supabase']) => ({
  supabase: supabase as never,
  companyId: 'company-1',
  userId: 'user-1',
  scopes: [],
})

/**
 * Enqueues 15 baseline empty results in the order the resource consumes them.
 * Tests can override individual slots before invoking by enqueueing in advance.
 */
function enqueueEmpty(enqueue: (r: { data?: unknown; error?: unknown; count?: number | null }) => void) {
  // (The unbooked count itself is the mocked shared helper, not a slot.)
  // 2. unbookedSamples
  enqueue({ data: [] })
  // 3. overdueRows
  enqueue({ data: [] })
  // 4. pendingSupplierHead
  enqueue({ count: 0 })
  // 4b. the company's accounting method, read beside that count
  enqueue({ data: null })
  // 4c. the company's attest policy, read beside it
  enqueue({ data: null })
  // 5. pendingSupplierSamples
  enqueue({ data: [] })
  // 6. pendingOpsHead
  enqueue({ count: 0 })
  // 7. pendingOpsSamples
  enqueue({ data: [] })
  // 8. unmatchedReceiptsHead
  enqueue({ count: 0 })
  // 9. unmatchedReceiptsSamples
  enqueue({ data: [] })
  // 10. voucherSeriesRows
  enqueue({ data: [] })
  // 11. deadlineRows
  enqueue({ data: [] })
  // 12. bankConnRows
  enqueue({ data: [] })
  // 13. activePeriodRow
  enqueue({ data: null })
  // 14. companySettingsRow
  enqueue({ data: null })
  // 15. unlinked-document candidates. fetchUnlinkedDocuments returns early on
  // an empty candidate set, so it consumes exactly this one slot; with
  // candidates it consumes eight more, one per referencing table.
  enqueue({ data: [] })
}

describe('Accounted://attention', () => {
  it('returns empty summary for a brand-new company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueEmpty(enqueue)

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    expect(result.generated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(result.summary).toEqual({ total_items: 0, critical: 0, warning: 0, info: 0 })
    expect(result.categories).toEqual([])
    // Every read answered: nothing is named as unread.
    expect(result.could_not_read).toBeUndefined()
  })

  it('counts supplier approvals with the Att göra definition: a credit note is never one', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueEmpty(enqueue)

    await attentionResource.read(ctx(supabase))

    // Both the count (countSupplierInvoicesAwaitingApproval) and the samples.
    expect(findCalls('supplier_invoices', 'eq').filter(([column]) => column === 'is_credit_note')).toEqual([
      ['is_credit_note', false],
      ['is_credit_note', false],
    ])
  })

  it('sends no agent to attest under kontantmetoden: the company has no attest step (crm#1156)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const today = new Date().toISOString().slice(0, 10)
    enqueue({ data: [] })                                                  // unbookedSamples
    enqueue({ data: [] })                                                  // overdueRows
    enqueue({ count: 2 })                                                  // pendingSupplierHead
    enqueue({ data: { accounting_method: 'cash' } })                       // accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    enqueue({ data: [{ id: 'si-1', supplier_invoice_number: 'L-1', supplier_id: 's-1', total: 1000, currency: 'SEK', due_date: today }] })
    for (let i = 6; i <= 14; i += 1) enqueue({ data: i === 13 || i === 14 ? null : [], count: 0 })
    enqueue({ data: [] })                                                  // unlinked-document candidates

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    expect(result.categories.find((c) => c.key === 'pending_supplier_invoices')).toBeUndefined()
    expect(result.summary.total_items).toBe(0)
  })

  it('sends no agent to attest under faktureringsmetoden without an attest policy on: no attest step there either', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const today = new Date().toISOString().slice(0, 10)
    enqueue({ data: [] })                                                  // unbookedSamples
    enqueue({ data: [] })                                                  // overdueRows
    enqueue({ count: 2 })                                                  // pendingSupplierHead
    enqueue({ data: { accounting_method: 'accrual' } })                    // accounting method
    enqueue({ data: { enabled: false } })                                  // attest policy, off
    enqueue({ data: [{ id: 'si-1', supplier_invoice_number: 'L-1', supplier_id: 's-1', total: 1000, currency: 'SEK', due_date: today }] })
    for (let i = 6; i <= 14; i += 1) enqueue({ data: i === 13 || i === 14 ? null : [], count: 0 })
    enqueue({ data: [] })                                                  // unlinked-document candidates

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    expect(result.categories.find((c) => c.key === 'pending_supplier_invoices')).toBeUndefined()
    expect(result.summary.total_items).toBe(0)
  })

  it('reads the overdue rows from the Att göra group, on the Swedish calendar day (crm#1084)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueEmpty(enqueue)

    await attentionResource.read(ctx(supabase))

    expect(listOverdue).toHaveBeenCalledWith(supabase, 'company-1', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/))
  })

  it('classifies recently-unbooked transactions as warning', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const today = new Date().toISOString().slice(0, 10)
    const txns = [
      { id: 't-1', date: today, amount: -100, currency: 'SEK', description: 'Lunch', merchant_name: 'Café' },
      { id: 't-2', date: today, amount: -200, currency: 'SEK', description: 'Office', merchant_name: 'Clas Ohlson' },
    ]

    setUnbooked(2)
    enqueue({ data: txns })          // unbookedSamples
    enqueue({ data: [] })            // overdueRows
    enqueue({ count: 0 })            // pendingSupplierHead
    enqueue({ data: null })          // accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    enqueue({ data: [] })            // pendingSupplierSamples
    enqueue({ count: 0 })            // pendingOpsHead
    enqueue({ data: [] })            // pendingOpsSamples
    enqueue({ count: 0 })            // unmatchedReceiptsHead
    enqueue({ data: [] })            // unmatchedReceiptsSamples
    enqueue({ data: [] })            // voucherSeriesRows
    enqueue({ data: [] })            // deadlineRows
    enqueue({ data: [] })            // bankConnRows
    enqueue({ data: null })          // activePeriodRow
    enqueue({ data: null })          // companySettingsRow

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    // The count is the shared predicate, company-wide (no date range).
    expect(countUnbooked).toHaveBeenCalledWith(supabase, 'company-1')
    expect(result.categories).toHaveLength(1)
    const cat = result.categories[0]
    expect(cat.key).toBe('unbooked_transactions')
    expect(cat.severity).toBe('warning')
    expect(cat.count).toBe(2)
    expect(cat.samples).toEqual(txns)
    expect(cat.next?.tool).toBe('gnubok_categorize_transaction')
    expect(cat.next?.args).toEqual({ transaction_id: 't-1' })
    expect(result.summary).toEqual({ total_items: 2, critical: 0, warning: 1, info: 0 })
  })

  it('samples what open_bank_rows answers, oldest first', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    const today = new Date().toISOString().slice(0, 10)
    const txns = [
      { id: 't-open', date: today, amount: -200, currency: 'SEK', description: 'Office', merchant_name: 'Clas Ohlson' },
    ]
    setUnbooked(1)
    enqueue({ data: txns })                            // 2. unbookedSamples
    enqueue({ data: [] })                              // 3. overdueRows
    enqueue({ count: 0 })                              // 4. pendingSupplierHead
    enqueue({ data: null })                            // 4b. accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    for (let i = 5; i <= 14; i += 1) enqueue({ data: i === 13 || i === 14 ? null : [], count: 0 })
    enqueue({ data: [] })                              // 15. unlinked-document candidates

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    const cat = result.categories.find((c) => c.key === 'unbooked_transactions')
    expect(findCalls('open_bank_rows', 'eq')).toEqual([['company_id', 'company-1']])
    expect(findCall('open_bank_rows', 'order')).toEqual(['date', { ascending: true }])
    expect(findCall('open_bank_rows', 'limit')).toEqual([5])
    expect(cat?.count).toBe(1)
    expect(cat?.samples.map((s) => s.id)).toEqual(['t-open'])
    expect(cat?.next?.args).toEqual({ transaction_id: 't-open' })
  })

  it('skips the unbooked category and logs why when the shared count fails', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const today = new Date().toISOString().slice(0, 10)
    countUnbooked.mockRejectedValue(new Error('untriaged transaction count failed: timeout'))
    enqueue({ data: [{ id: 't-1', date: today, amount: -100, currency: 'SEK', description: 'X', merchant_name: null }] })
    enqueue({ data: [] })                              // 3. overdueRows
    enqueue({ count: 0 })                              // 4. pendingSupplierHead
    enqueue({ data: null })                            // 4b. accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    for (let i = 5; i <= 14; i += 1) enqueue({ data: i === 13 || i === 14 ? null : [], count: 0 })
    enqueue({ data: [] })                              // 15. unlinked-document candidates

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    expect(result.categories.find((c) => c.key === 'unbooked_transactions')).toBeUndefined()
    expect(logWarn).toHaveBeenCalledWith('attention unbooked count unavailable', {
      companyId: 'company-1',
      reason: 'untriaged transaction count failed: timeout',
    })
  })

  it('keeps the count when the sample read fails', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    setUnbooked(1)
    enqueue({ error: { message: 'statement timeout' } }) // 2. unbookedSamples
    enqueue({ data: [] })                              // 3. overdueRows
    enqueue({ count: 0 })                              // 4. pendingSupplierHead
    enqueue({ data: null })                            // 4b. accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    for (let i = 5; i <= 14; i += 1) enqueue({ data: i === 13 || i === 14 ? null : [], count: 0 })
    enqueue({ data: [] })                              // 15. unlinked-document candidates

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    const cat = result.categories.find((c) => c.key === 'unbooked_transactions')
    expect(cat?.count).toBe(1)
    expect(cat?.samples).toEqual([])
    expect(cat?.next?.args).toBeUndefined()
  })

  it('escalates unbooked transactions to critical when oldest is > 30 days old', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const fortyDaysAgo = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10)
    const txns = [{ id: 't-old', date: fortyDaysAgo, amount: -100, currency: 'SEK', description: 'X', merchant_name: null }]

    setUnbooked(1)
    enqueue({ data: txns })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: null })                   // accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: null })
    enqueue({ data: null })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    expect(result.categories[0]?.severity).toBe('critical')
    expect(result.summary.critical).toBe(1)
  })

  it('reports the overdue customer invoices as one calm group: true count, amount owed, oldest (crm#1084)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const fortyDaysAgo = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10)
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10)
    // Oldest first, as listOverdueInvoiceRows orders them; more than the old
    // 100-row read held, so the count is the group's, not a page's.
    const overdue = [
      { id: 'i-1', invoice_number: 'F-2024001', customer_id: 'c-1', due_date: fortyDaysAgo, total: 1000, total_sek: 1000, remaining_amount: 1000, currency: 'SEK', status: 'overdue' },
      ...Array.from({ length: 119 }, (_, i) => ({
        id: `i-${i + 2}`, invoice_number: `F-${i + 2}`, customer_id: 'c-1', due_date: tenDaysAgo, total: 500, total_sek: 500, remaining_amount: 250, currency: 'SEK', status: 'partially_paid',
      })),
    ]

    enqueue({ data: [] })
    enqueue({ data: overdue })
    enqueue({ count: 0 })
    enqueue({ data: null })                   // accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: null })
    enqueue({ data: null })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    const cats = result.categories.filter((c) => c.key === 'overdue_invoices')
    expect(cats).toHaveLength(1)
    const cat = cats[0] as AttentionResponse['categories'][number] & { summary?: Record<string, unknown> }
    // A fact to follow up, not an alarm, however old the oldest is.
    expect(cat.severity).toBe('warning')
    expect(cat.count).toBe(120)
    expect(cat.summary).toMatchObject({ remaining_sek: 30750, unconverted_count: 0, oldest_due_date: fortyDaysAgo })
    expect(cat.samples).toHaveLength(5)
    expect(cat.samples[0]).toMatchObject({ id: 'i-1', status: 'overdue' })
    expect(cat.samples[1]).toMatchObject({ status: 'partially_paid' })
    expect(cat.next).toMatchObject({ tool: 'gnubok_list_invoices', args: { status: 'overdue' } })
  })

  it('skips the overdue category and logs why when the group read fails', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    listOverdue.mockImplementationOnce(() => Promise.reject(new Error('boom')))
    // No overdue slot: the failing seam reads nothing.
    enqueue({ data: [] })
    for (let i = 0; i < 13; i += 1) enqueue({ data: i === 11 || i === 12 ? null : [], count: 0 })
    enqueue({ data: [] })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    expect(result.categories.find((c) => c.key === 'overdue_invoices')).toBeUndefined()
    expect(logWarn).toHaveBeenCalledWith('attention overdue invoices unavailable', expect.objectContaining({ reason: 'boom' }))
  })

  // Critical only for a proposal that cannot be taken back once approved; a
  // verifikat waiting for its approval is ordinary work.
  it.each([
    ['close_period', 'critical', 1],
    ['create_voucher', 'warning', 0],
  ] as const)('marks a queued high-risk %s as %s', async (operationType, severity, critical) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const ops = [
      { id: 'op-1', operation_type: operationType, title: 'Stäng FY2025', risk_level: 'high', actor_type: 'api_key', actor_label: 'Claude (Anthropic)', user_id: 'user-1', created_at: new Date().toISOString() },
      { id: 'op-2', operation_type: 'create_customer', title: 'Ny kund', risk_level: 'low', actor_type: 'agent_chat', actor_label: null, user_id: null, created_at: new Date().toISOString() },
    ]

    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: null })                   // accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    enqueue({ data: [] })
    enqueue({ count: 2 })
    enqueue({ data: ops })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: null })
    enqueue({ data: null })
    enqueue({ data: [] }) // the unlinked documents
    enqueue({ data: [{ id: 'user-1', email: 'jonas@example.com', full_name: 'Jonas Ek' }] }) // who the agents acted for

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    const cat = result.categories.find((c) => c.key === 'pending_operations')
    expect(cat?.severity).toBe(severity)
    expect(cat?.count).toBe(2)
    expect(result.summary.critical).toBe(critical)
    // Who staged each one, with the person it acted for; the raw user id stays out.
    expect(cat?.samples.map((op) => op.proposed_by)).toEqual(['Claude åt Jonas Ek', 'Assistenten'])
    expect(cat?.samples.every((op) => !('user_id' in op) && !('actor_label' in op))).toBe(true)
  })

  it('surfaces documents that nothing references, pointing at the link tool', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    // Slots 1-14 empty, then this test's own candidate set in slot 15 and the
    // eight reference lookups behind it.
    // (15 slots: the supplier count reads the accounting method and the attest policy beside it.)
    for (let i = 0; i < 15; i += 1) enqueue({ data: i === 13 || i === 14 ? null : [], count: 0 })
    enqueue({
      data: [
        { id: 'doc-new', file_name: 'kvitto.pdf', mime_type: 'application/pdf', file_size_bytes: 900, upload_source: 'api', created_at: '2026-08-20T00:00:00.000Z' },
        { id: 'doc-old', file_name: 'faktura.pdf', mime_type: 'application/pdf', file_size_bytes: 900, upload_source: 'file_upload', created_at: '2026-08-01T00:00:00.000Z' },
      ],
    })
    for (let i = 0; i < 8; i += 1) enqueue({ data: [] })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    const cat = result.categories.find((c) => c.key === 'unlinked_documents')

    expect(cat).toBeDefined()
    expect(cat?.count).toBe(2)
    expect(cat?.severity).toBe('warning')
    expect(cat?.next?.tool).toBe('gnubok_link_document_to_voucher')
    // Oldest first, matching every other category's "start with the stalest" hint.
    expect(cat?.next?.args).toEqual({ document_id: 'doc-old' })
  })

  it('omits the unlinked-documents category when every candidate is claimed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    // (15 slots: the supplier count reads the accounting method and the attest policy beside it.)
    for (let i = 0; i < 15; i += 1) enqueue({ data: i === 13 || i === 14 ? null : [], count: 0 })
    enqueue({
      data: [
        { id: 'doc-1', file_name: 'kvitto.pdf', mime_type: 'application/pdf', file_size_bytes: 900, upload_source: 'api', created_at: '2026-08-20T00:00:00.000Z' },
      ],
    })
    // The first referencing table claims it; the remaining seven return empty.
    enqueue({ data: [{ document_id: 'doc-1' }] })
    for (let i = 0; i < 7; i += 1) enqueue({ data: [] })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    expect(result.categories.find((c) => c.key === 'unlinked_documents')).toBeUndefined()
  })

  it('flags voucher gaps as critical and includes next tool args', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const seriesRows = [{ voucher_series: 'A', fiscal_period_id: 'fp-1' }]

    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: null })                   // accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ data: seriesRows })             // voucherSeriesRows
    enqueue({ data: [] })                     // deadlineRows
    enqueue({ data: [] })                     // bankConnRows
    enqueue({ data: null })                   // activePeriodRow
    enqueue({ data: null })                   // companySettingsRow
    enqueue({ data: [] })                     // unlinked-document candidates
    // Loop body for series 'A':
    enqueue({ data: [{ gap_start: 5, gap_end: 7 }] })  // detect_voucher_gaps RPC
    enqueue({ data: [] })                     // voucher_gap_explanations follow-up

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    const cat = result.categories.find((c) => c.key === 'voucher_gaps_unexplained')
    expect(cat?.severity).toBe('critical')
    expect(cat?.count).toBe(1)
    expect(cat?.next?.tool).toBe('gnubok_explain_voucher_gap')
    expect(cat?.next?.args).toEqual({
      fiscal_period_id: 'fp-1',
      voucher_series: 'A',
      gap_start: 5,
      gap_end: 7,
    })
  })

  it('omits voucher_gaps category when all gaps are explained', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const seriesRows = [{ voucher_series: 'A', fiscal_period_id: 'fp-1' }]

    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: null })                   // accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ data: seriesRows })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: null })
    enqueue({ data: null })
    enqueue({ data: [{ gap_start: 5, gap_end: 7 }] })
    enqueue({
      data: [{ voucher_series: 'A', gap_start: 5, gap_end: 7, fiscal_period_id: 'fp-1' }],
    })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    expect(result.categories.find((c) => c.key === 'voucher_gaps_unexplained')).toBeUndefined()
  })

  it('flags expired bank consent as critical', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    const banks = [
      { id: 'bc-1', bank_name: 'SEB', status: 'active', consent_expires: yesterday },
    ]

    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: null })                   // accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: banks })
    enqueue({ data: null })
    enqueue({ data: null })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    const cat = result.categories.find((c) => c.key === 'bank_consent_expiring')
    expect(cat?.severity).toBe('critical')
    expect(cat?.count).toBe(1)
  })

  it('classifies upcoming lock as info severity', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const inSevenDays = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10)

    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: null })                   // accounting method
    enqueue({ data: null })   // attest policy, read beside the method
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: { id: 'fp-1', name: 'FY2026', period_start: '2026-01-01', period_end: '2026-12-31', locked_at: null, is_closed: false } })
    enqueue({ data: { bookkeeping_locked_through: inSevenDays, auto_lock_period_days: null } })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    const cat = result.categories.find((c) => c.key === 'period_lock_approaching')
    expect(cat?.severity).toBe('info')
    expect(result.summary.info).toBe(1)
  })

  it('combines multiple categories into a coherent summary', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const today = todayIsoStockholm()

    setUnbooked(1)
    enqueue({ data: [{ id: 't-1', date: today, amount: -50, currency: 'SEK', description: 'X', merchant_name: null }] })
    enqueue({ data: [] })                                                  // overdueRows
    enqueue({ count: 1 })                                                  // pendingSupplierHead
    enqueue({ data: { accounting_method: 'accrual' } })                    // accounting method
    enqueue({ data: { enabled: true } })   // attest policy, read beside the method
    enqueue({ data: [{ id: 'si-1', supplier_invoice_number: 'L-1', supplier_id: 's-1', total: 1000, currency: 'SEK', due_date: today }] })
    enqueue({ count: 0 })                                                  // pendingOpsHead
    enqueue({ data: [] })
    enqueue({ count: 0 })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [{ id: 'd-1', title: 'Moms Q1', due_date: today, deadline_type: 'tax', tax_deadline_type: 'vat', status: 'upcoming' }] })
    enqueue({ data: [] })
    enqueue({ data: null })
    enqueue({ data: null })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    expect(result.categories).toHaveLength(3)
    expect(new Set(result.categories.map((c) => c.key))).toEqual(
      new Set(['unbooked_transactions', 'pending_supplier_invoices', 'deadlines_upcoming'])
    )
    expect(result.summary.total_items).toBe(3)
    // Due today is on time: a warning, not overdue.
    expect(result.categories.find((c) => c.key === 'deadlines_upcoming')?.severity).toBe('warning')
  })
})

describe('Accounted://attention: a read that fails is named, never shown as nothing to do', () => {
  const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }

  it('names the deadline, bank consent, voucher gap and lock categories whose reads failed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })               // unbookedSamples
    enqueue({ data: [] })               // overdueRows
    enqueue({ count: 0 })               // pendingSupplierHead
    enqueue({ data: null })             // accounting method
    enqueue({ data: null })             // attest policy
    enqueue({ data: [] })               // pendingSupplierSamples
    enqueue({ count: 0 })               // pendingOpsHead
    enqueue({ data: [] })               // pendingOpsSamples
    enqueue({ count: 0 })               // unmatchedReceiptsHead
    enqueue({ data: [] })               // unmatchedReceiptsSamples
    enqueue({ error: TIMEOUT })         // voucherSeriesRows
    enqueue({ error: TIMEOUT })         // deadlineRows
    enqueue({ error: TIMEOUT })         // bankConnRows
    enqueue({ data: null })             // activePeriodRow
    enqueue({ error: TIMEOUT })         // companySettingsRow
    enqueue({ data: [] })               // unlinked-document candidates

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    expect(result.categories).toEqual([])
    expect(result.could_not_read?.categories).toEqual(
      expect.arrayContaining(['voucher_gaps_unexplained', 'deadlines_upcoming', 'bank_consent_expiring', 'period_lock_approaching']),
    )
    expect(result.could_not_read?.categories).toHaveLength(4)
    expect(result.could_not_read?.note).toMatch(/does not mean nothing is outstanding/)
  })

  it('names the unbooked and overdue categories when their counts fail', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    countUnbooked.mockRejectedValue(new Error('untriaged transaction count failed: timeout'))
    listOverdue.mockImplementationOnce(() => Promise.reject(new Error('boom')))
    // No overdue slot: the failing seam reads nothing.
    enqueue({ data: [] })
    for (let i = 0; i < 13; i += 1) enqueue({ data: i === 11 || i === 12 ? null : [], count: 0 })
    enqueue({ data: [] })

    const result = (await attentionResource.read(ctx(supabase))) as AttentionResponse

    expect(result.could_not_read?.categories).toEqual(['unbooked_transactions', 'overdue_invoices'])
  })
})

describe('Accounted://attention: reconciliation_due', () => {
  it('adds the category when signed-off accounts have fallen behind the previous month end', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueEmpty(enqueue)
    // countReconciliationDue: sign-offs (adoption + coverage), cash accounts, skattekonto rows.
    enqueue({
      data: [{ account_key: 'skattekonto', through_date: '2020-01-31', reopened_at: null }],
    })
    enqueue({ data: [{ id: '11111111-1111-4111-8111-111111111111', iban: null, currency: 'SEK', ledger_account: '1930', is_primary: true, created_at: '2026-01-01T00:00:00Z' }] })
    enqueue({ count: 3 })
    const out = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    const cat = out.categories.find((c) => c.key === 'reconciliation_due')
    expect(cat).toBeDefined()
    // The bank account and the skattekonto are both due.
    expect(cat?.count).toBe(2)
    expect(cat?.next?.resource).toBe('Accounted://reconciliation/summary')
  })

  it('stays silent for a company that never signed anything off', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueEmpty(enqueue)
    enqueue({ data: [] })
    const out = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    expect(out.categories.find((c) => c.key === 'reconciliation_due')).toBeUndefined()
    expect(out.could_not_read).toBeUndefined()
  })

  it('names the category when the sign-offs could not be read: that is not the same as none due', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueEmpty(enqueue)
    enqueue({ data: null, error: { message: 'statement timeout' } })
    const out = (await attentionResource.read(ctx(supabase))) as AttentionResponse
    expect(out.categories.find((c) => c.key === 'reconciliation_due')).toBeUndefined()
    expect(out.could_not_read?.categories).toEqual(['reconciliation_due'])
  })
})

/*
 * accounted#18: 23:30 UTC is already the next day in Stockholm, in summer
 * (UTC+2) and in winter (UTC+1). Overdue, the deadline horizon and the open
 * period are read on the Swedish day.
 */
describe('Accounted://attention: today is the Swedish calendar day', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['summer', '2026-07-01T23:30:00Z', '2026-07-02', '2026-07-16'],
    ['winter', '2026-01-15T23:30:00Z', '2026-01-16', '2026-01-30'],
  ])('%s: %s reads as %s', async (_season, instant, today, horizon) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(instant))
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueueEmpty(enqueue)

    await attentionResource.read(ctx(supabase))

    expect(listOverdue).toHaveBeenCalledWith(supabase, 'company-1', today)
    expect(findCall('deadlines', 'lte')).toEqual(['due_date', horizon])
    expect(findCall('fiscal_periods', 'lte')).toEqual(['period_start', today])
    expect(findCall('fiscal_periods', 'gte')).toEqual(['period_end', today])
  })
})

/*
 * crm#1848, #207: the agent's deadline list is the open set /deadlines and
 * Att göra show. A dismissed deadline stayed in it and read as overdue.
 */
describe('Accounted://attention: deadlines are the open ones', () => {
  it('leaves out completed and dismissed deadlines', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueueEmpty(enqueue)

    await attentionResource.read(ctx(supabase))

    expect(findCalls('deadlines', 'eq')).toContainEqual(['is_completed', false])
    expect(findCalls('deadlines', 'is')).toEqual([['dismissed_at', null]])
  })
})
