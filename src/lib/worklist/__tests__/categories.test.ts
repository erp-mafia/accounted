import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const switchStateMock = vi.hoisted(() => vi.fn())
// The company runs its skattekonto in the books (the default): the choice is
// read through its own module, tested in lib/skatteverket/__tests__.
const inBooks = vi.hoisted(() => ({ value: true }))
vi.mock('@/lib/company/skattekonto-in-books', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/skattekonto-in-books')>()),
  readSkattekontoInBooksOrDefault: async () => inBooks.value,
}))
// Payments to Skatteverket made outside the app: none unless a test sets them
// (the read and what it covers: payments/orders/__tests__/skattekonto-underway.test.ts).
const bankRows = vi.hoisted(() => ({ read: async (): Promise<unknown[]> => [] }))
vi.mock('@/lib/payments/orders/skattekonto-underway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/skattekonto-underway')>()),
  readSkattekontoBankRows: () => bankRows.read(),
}))
// The company's own OCR, which tells such a payment (bookkeeping/__tests__/own-skattekonto-ocr.test.ts).
const ownOcr = vi.hoisted(() => ({ read: async (): Promise<string | null> => null }))
vi.mock('@/lib/bookkeeping/own-skattekonto-ocr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/own-skattekonto-ocr')>()),
  companySkattekontoOcr: () => ownOcr.read(),
}))
vi.mock('@/lib/bank-feed/switch-campaign', () => ({
  switchStateFor: (...args: unknown[]) => switchStateMock(...args),
}))

import {
  countBankSwitchDue,
  listBankSwitchDue,
  countCollectedPaymentsToBook,
  countCollectionSettlementsToBook,
  countDeadlinesNeedingAction,
  countFailedPeppolDeliveries,
  countInboxDocuments,
  getOverdueInvoicesDue,
  summarizeOverdueInvoices,
  countPendingOperations,
  countCollectionDecisionsAndBatch,
  countReminderBatchReady,
  countReconciliationDue,
  countSuggestedMatches,
  countHeldDocuments,
  countUnclassifiedDocuments,
  countSupplierInvoicesAwaitingApproval,
  countUnbookedSkattekontoRows,
  countUnbookedTransactions,
  countOpenBankRows,
  countFoundPairs,
  countFeedRowsFoldedAway,
  countVerifikatMissingDocument,
  listReconciliationDue,
  listExpensePayoutsDue,
  listExpensePayoutSuggestions,
  listSkattekontoPaymentDue,
  countSkattekontoPaymentDue,
  listRotRutPayoutSetSuggestions,
  listSuggestedMatches,
  watchCountFailures,
} from '../categories'
import { REVIEW_RECENT_DAYS } from '@/lib/documents/type-questions'
import {
  ATTESTABLE_SUPPLIER_INVOICE_STATUSES,
  canApproveSupplierInvoice,
} from '@/lib/supplier-invoices/lifecycle'
import {
  MATCHABLE_INVOICE_STATUSES,
  MATCHABLE_SUPPLIER_INVOICE_STATUSES,
} from '@/lib/bookkeeping/matchable-statuses'
import { UNANSWERED_SIGNING_MINUTES } from '@/lib/payments/orders/status'

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()
const supabase = mockSupabase as unknown as SupabaseClient
const COMPANY = 'company-1'

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('listBankSwitchDue', () => {
  const NOW = new Date('2026-10-20T08:00:00Z')

  it('is empty while the campaign is off or does not apply', async () => {
    switchStateMock.mockResolvedValue(null)
    await expect(listBankSwitchDue(supabase, COMPANY, NOW)).resolves.toEqual([])
    await expect(countBankSwitchDue(supabase, COMPANY, NOW)).resolves.toBe(0)
    expect(switchStateMock).toHaveBeenCalledWith({ supabase, companyId: COMPANY }, { now: NOW })
  })

  it('answers one row per pending connection with the deadline math from the campaign state', async () => {
    switchStateMock.mockResolvedValue({
      state: 'pending',
      pending: [{ connection_id: 'c1', bank_name: 'Swedbank' }, { connection_id: 'c2', bank_name: 'SEB' }],
      uncovered: [{ connection_id: 'c3', bank_name: 'Wise' }],
      open_payments: 0,
      deadline: '2026-11-09',
      days_left: 20,
      passed: false,
      urgent: false,
    })
    await expect(listBankSwitchDue(supabase, COMPANY, NOW)).resolves.toEqual([
      { connection_id: 'c1', bank_name: 'Swedbank', deadline: '2026-11-09', days_left: 20, passed: false, urgent: false },
      { connection_id: 'c2', bank_name: 'SEB', deadline: '2026-11-09', days_left: 20, passed: false, urgent: false },
    ])
    await expect(countBankSwitchDue(supabase, COMPANY, NOW)).resolves.toBe(2)
  })

  it('keeps the row past the deadline, marked passed and urgent, so it says the connection has ended', async () => {
    switchStateMock.mockResolvedValue({
      state: 'pending',
      pending: [{ connection_id: 'c1', bank_name: 'Swedbank' }],
      uncovered: [],
      open_payments: 0,
      deadline: '2026-11-09',
      days_left: -3,
      passed: true,
      urgent: true,
    })
    await expect(listBankSwitchDue(supabase, COMPANY, NOW)).resolves.toEqual([
      { connection_id: 'c1', bank_name: 'Swedbank', deadline: '2026-11-09', days_left: -3, passed: true, urgent: true },
    ])
  })

  it('soft-fails to empty when the state cannot be read', async () => {
    switchStateMock.mockRejectedValue(new Error('boom'))
    await expect(listBankSwitchDue(supabase, COMPANY, NOW)).resolves.toEqual([])
  })
})

describe('countUnbookedTransactions', () => {
  it('returns the head count from transactions', async () => {
    enqueue({ count: 4 })
    await expect(countUnbookedTransactions(supabase, COMPANY)).resolves.toBe(4)
    expect(mockSupabase.from).toHaveBeenCalledWith('transactions')
  })

  it('soft-fails to 0 on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(countUnbookedTransactions(supabase, COMPANY)).resolves.toBe(0)
  })
})

describe('countOpenBankRows', () => {
  it('counts every open bank row of the company, from the view Att bokföra lists', async () => {
    enqueue({ count: 510 })
    await expect(countOpenBankRows(supabase, COMPANY)).resolves.toBe(510)
    expect(mockSupabase.from).toHaveBeenCalledWith('open_bank_rows')
    expect(findCalls('open_bank_rows', 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('soft-fails to 0 on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(countOpenBankRows(supabase, COMPANY)).resolves.toBe(0)
  })
})

describe('countFeedRowsFoldedAway', () => {
  it('answers the feed rows less one per cash account holding them', async () => {
    enqueue({
      data: [
        { cash_account_id: 'stripe-acct', import_source: 'stripe' },
        { cash_account_id: 'stripe-acct', import_source: 'stripe' },
        { cash_account_id: 'feed-acct', import_source: 'payment_feed' },
        { cash_account_id: null, import_source: 'stripe' },
      ],
      count: 4,
    })
    // Three rows in the list: one per cash account, and one for the feed row on no account.
    await expect(countFeedRowsFoldedAway(supabase, COMPANY)).resolves.toBe(1)
    expect(findCalls('open_bank_rows', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(findCalls('open_bank_rows', 'in')).toContainEqual(['import_source', ['stripe', 'payment_feed']])
  })

  it('takes the total from the count past the rows it reads', async () => {
    enqueue({ data: [{ cash_account_id: 'stripe-acct', import_source: 'stripe' }], count: 1295 })
    await expect(countFeedRowsFoldedAway(supabase, COMPANY)).resolves.toBe(1294)
  })

  it('answers 0 when no open row is a feed row', async () => {
    enqueue({ data: [], count: 0 })
    await expect(countFeedRowsFoldedAway(supabase, COMPANY)).resolves.toBe(0)
  })

  it('answers 0 on a failed read without reporting a failed count: every row is then counted', async () => {
    enqueue({ error: { message: 'boom' } })
    const { result, failed } = await watchCountFailures(COMPANY, () => countFeedRowsFoldedAway(supabase, COMPANY))
    expect(result).toBe(0)
    expect(failed).toEqual([])
  })
})

describe('countFoundPairs', () => {
  it('counts the open bank rows without underlag that an open inbox item looks paid by, each once', async () => {
    enqueue({ data: [{ bank_match_transaction_id: 'tx-1' }, { bank_match_transaction_id: 'tx-1' }, { bank_match_transaction_id: 'tx-2' }] })
    enqueue({ count: 1 })
    await expect(countFoundPairs(supabase, COMPANY)).resolves.toBe(1)
    expect(findCalls('open_bank_rows', 'in')).toEqual([['id', ['tx-1', 'tx-2']]])
    expect(findCalls('open_bank_rows', 'is')).toContainEqual(['document_id', null])
    expect(findCalls('invoice_inbox_items', 'is')).toContainEqual(['matched_transaction_id', null])
    // A proposal on the amount alone (mojlig) is never shown on its bank row, so it is not counted as one.
    expect(findCalls('invoice_inbox_items', 'in')).toContainEqual(['bank_match_evidence_level', ['exakt', 'stark', 'trolig']])
  })

  it('reads no bank rows when nothing was matched', async () => {
    enqueue({ data: [] })
    await expect(countFoundPairs(supabase, COMPANY)).resolves.toBe(0)
    expect(mockSupabase.from).not.toHaveBeenCalledWith('open_bank_rows')
  })
})

describe('watchCountFailures', () => {
  it('reports the counts that answered zero because their read failed, for its company only', async () => {
    enqueue({ error: { message: 'canceling statement due to statement timeout', code: '57014' } })
    enqueue({ count: 2 })
    const { result, failed } = await watchCountFailures(COMPANY, () =>
      Promise.all([countUnbookedTransactions(supabase, COMPANY), countUnbookedTransactions(supabase, COMPANY)]),
    )
    // The zero is still the answer (no count errors the page) ...
    expect(result).toEqual([0, 2])
    // ... but the caller learns it is not a real zero.
    expect(failed).toEqual(['book_transaction'])

    // Another company's failure is not this company's, and a schema gap
    // (deploy before migrate) is a correct zero, not a failed read.
    enqueue({ error: { message: 'boom' } })
    enqueue({ error: { message: 'column does not exist', code: '42703' } })
    const other = await watchCountFailures(COMPANY, () =>
      Promise.all([countUnbookedTransactions(supabase, 'other-company'), countUnbookedTransactions(supabase, COMPANY)]),
    )
    expect(other.failed).toEqual([])
  })

  it('stops listening when its reads are done', async () => {
    const { failed } = await watchCountFailures(COMPANY, async () => 0)
    enqueue({ error: { message: 'boom' } })
    await countUnbookedTransactions(supabase, COMPANY)
    expect(failed).toEqual([])
  })
})

describe('countSupplierInvoicesAwaitingApproval', () => {
  /** The reads after the count: the settings row, then the attest policy (on unless said). */
  const attesting = (method: string | null = 'accrual', policy: Record<string, unknown> | null = { enabled: true }) => {
    enqueue({ data: method === null ? null : { accounting_method: method } })
    enqueue({ data: policy })
  }

  it('counts unattested registered invoices but never credit notes', async () => {
    // A credit note is a reversal with nothing to attest; the detail page
    // offers no attest button for it, so counting one here made an item
    // nobody could clear (support case 2026-09-04).
    enqueue({ count: 1 })
    attesting()
    await expect(countSupplierInvoicesAwaitingApproval(supabase, COMPANY)).resolves.toBe(1)
    const eqCalls = findCalls('supplier_invoices', 'eq')
    expect(eqCalls).toContainEqual(['is_credit_note', false])
    expect(findCalls('supplier_invoices', 'is')).toContainEqual(['approved_at', null])
  })

  it('keeps an unattested invoice that fell due: the statuses attest accepts, overdue included (crm#1631)', async () => {
    // The cron stores an unattested invoice past its due date as 'overdue';
    // the detail page and the Registrerade tab still offer Attestera on it,
    // so a 'registered'-only count dropped it from Att göra the day it fell
    // due. The count reads the same statuses as canApproveSupplierInvoice.
    enqueue({ count: 3 })
    attesting()
    await expect(countSupplierInvoicesAwaitingApproval(supabase, COMPANY)).resolves.toBe(3)
    expect(findCalls('supplier_invoices', 'in')).toContainEqual(['status', [...ATTESTABLE_SUPPLIER_INVOICE_STATUSES]])
    expect([...ATTESTABLE_SUPPLIER_INVOICE_STATUSES]).toEqual(['registered', 'overdue'])
    // Attested invoices age into 'overdue' too: approved_at says the attest is done.
    expect(findCalls('supplier_invoices', 'is')).toContainEqual(['approved_at', null])
    expect(findCalls('supplier_invoices', 'eq')).not.toContainEqual(['status', 'registered'])
  })

  it('counts exactly what the pages offer Attestera on', () => {
    // One rule: what the count's predicate selects is what canApproveSupplierInvoice accepts.
    for (const status of ['registered', 'overdue', 'approved', 'partially_paid', 'paid', 'credited']) {
      const selected = (ATTESTABLE_SUPPLIER_INVOICE_STATUSES as readonly string[]).includes(status)
      expect(canApproveSupplierInvoice({ status, approved_at: null })).toBe(selected)
      expect(canApproveSupplierInvoice({ status, approved_at: '2026-11-01T10:00:00Z' })).toBe(false)
    }
  })

  it('counts nothing for a company on kontantmetoden: it has no attest step (crm#1156)', async () => {
    // The detail page and the list never offer Attestera under
    // kontantmetoden, so a registered invoice counted here was an Att göra
    // item nobody could clear.
    enqueue({ count: 2 })
    attesting('cash')
    await expect(countSupplierInvoicesAwaitingApproval(supabase, COMPANY)).resolves.toBe(0)
    expect(findCall('company_settings', 'select')).toEqual(['accounting_method'])
    expect(findCalls('company_settings', 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('counts nothing under faktureringsmetoden without an attest policy on: no page asks for attest there', async () => {
    for (const policy of [null, { enabled: false }]) {
      reset()
      enqueue({ count: 2 })
      attesting('accrual', policy)
      await expect(countSupplierInvoicesAwaitingApproval(supabase, COMPANY), JSON.stringify(policy)).resolves.toBe(0)
      expect(findCall('company_attest_policies', 'select')).toEqual(['enabled'])
      expect(findCalls('company_attest_policies', 'eq')).toContainEqual(['company_id', COMPANY])
    }
  })

  it('keeps counting under faktureringsmetoden with the attest policy on, and for a company with no setting', async () => {
    enqueue({ count: 2 })
    attesting('accrual')
    await expect(countSupplierInvoicesAwaitingApproval(supabase, COMPANY)).resolves.toBe(2)
    // The credit-note exclusion is unchanged by the method gate.
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['is_credit_note', false])
    reset()
    enqueue({ count: 2 })
    attesting(null)
    await expect(countSupplierInvoicesAwaitingApproval(supabase, COMPANY)).resolves.toBe(2)
  })

  it('soft-fails to 0 when any read fails', async () => {
    enqueue({ error: { message: 'boom' } })
    attesting()
    await expect(countSupplierInvoicesAwaitingApproval(supabase, COMPANY)).resolves.toBe(0)
    reset()
    enqueue({ count: 2 })
    enqueue({ error: { message: 'settings boom' } })
    enqueue({ data: { enabled: true } })
    await expect(countSupplierInvoicesAwaitingApproval(supabase, COMPANY)).resolves.toBe(0)
    reset()
    enqueue({ count: 2 })
    enqueue({ data: { accounting_method: 'accrual' } })
    enqueue({ error: { message: 'policy boom' } })
    await expect(countSupplierInvoicesAwaitingApproval(supabase, COMPANY)).resolves.toBe(0)
  })
})

describe('countUnbookedSkattekontoRows', () => {
  it('counts only settled, unbooked, non-ignored skattekonto rows', async () => {
    enqueue({ count: 3 })
    await expect(countUnbookedSkattekontoRows(supabase, COMPANY)).resolves.toBe(3)
    expect(mockSupabase.from).toHaveBeenCalledWith('skattekonto_transactions')
    // Same predicate as the Transaktioner inbox: Skatteverket status 'booked'
    // (upcoming charges have nothing to book), no verifikat, not ignored.
    const eqCalls = findCalls('skattekonto_transactions', 'eq')
    expect(eqCalls).toContainEqual(['status', 'booked'])
    expect(eqCalls).toContainEqual(['is_ignored', false])
    expect(findCall('skattekonto_transactions', 'is')).toEqual(['journal_entry_id', null])
  })

  it('soft-fails to 0 on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(countUnbookedSkattekontoRows(supabase, COMPANY)).resolves.toBe(0)
  })

  it('counts nothing for a company that keeps its skattekonto outside the books', async () => {
    enqueue({ count: 3 })
    inBooks.value = false
    try {
      await expect(countUnbookedSkattekontoRows(supabase, COMPANY)).resolves.toBe(0)
      expect(mockSupabase.rpc).not.toHaveBeenCalled()
    } finally {
      inBooks.value = true
    }
  })

  it('reads no IB when there is no open row', async () => {
    enqueue({ count: 0 })
    await expect(countUnbookedSkattekontoRows(supabase, COMPANY)).resolves.toBe(0)
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  // crm#2010: a migrated company's skattekonto rows from before its IB on
  // 1630 are carried by that IB, so Att göra does not ask to book them.
  it('leaves out the rows dated before the ingående balans on the skattekonto account', async () => {
    enqueue({ count: 102 }) // every open row
    enqueue({ data: '1630' }) // company_skattekonto_account
    enqueue({ data: { floor_date: '2026-09-01', amount: 5000, entry_ids: ['ib-1'] } }) // account_ib_floor
    enqueue({ count: 8 }) // the open rows from the IB on
    await expect(countUnbookedSkattekontoRows(supabase, COMPANY)).resolves.toBe(8)
    expect(mockSupabase.rpc).toHaveBeenCalledWith('account_ib_floor', expect.objectContaining({ p_account_number: '1630' }))
    expect(findCalls('skattekonto_transactions', 'gte')).toEqual([['transaktionsdatum', '2026-09-01']])
  })

  it('counts every open row when the account has no IB', async () => {
    enqueue({ count: 5 })
    enqueue({ data: '1630' })
    enqueue({ data: null })
    await expect(countUnbookedSkattekontoRows(supabase, COMPANY)).resolves.toBe(5)
    expect(findCalls('skattekonto_transactions', 'gte')).toEqual([])
  })

  it('counts every open row when the IB cannot be read: work is never hidden on a failed read', async () => {
    enqueue({ count: 5 })
    enqueue({ data: '1630' })
    enqueue({ error: { message: 'boom' } })
    await expect(countUnbookedSkattekontoRows(supabase, COMPANY)).resolves.toBe(5)
  })
})

describe('countInboxDocuments', () => {
  it('counts the open items: not one a live verifikat holds the document of, but one a reversed verifikat left', async () => {
    enqueue({
      data: [
        { id: 'i1', document_id: 'd1' },
        { id: 'i2', document_id: 'd2', document_hold: { journal_entry_id: 'je-1', entry: { status: 'posted' } } },
        { id: 'i3', document_id: 'd3', document_hold: { journal_entry_id: 'je-2', entry: { status: 'reversed' } } },
      ],
    })
    await expect(countInboxDocuments(supabase, COMPANY)).resolves.toBe(2)
    expect(mockSupabase.from).toHaveBeenCalledTimes(1)
  })

  it('reads the open filter of the one reading: no link, not in Arkiv', async () => {
    enqueue({ data: [] })
    await countInboxDocuments(supabase, COMPANY)
    expect(findCalls('invoice_inbox_items', 'is').map(([column]) => column)).toEqual([
      'created_supplier_invoice_id',
      'created_journal_entry_id',
      'matched_transaction_id',
      'routed_to_arkiv_at',
    ])
  })

  it('counts a document once, however many items carry it', async () => {
    enqueue({ data: [{ id: 'i1', document_id: 'd1' }, { id: 'i2', document_id: 'd1' }] })
    await expect(countInboxDocuments(supabase, COMPANY)).resolves.toBe(1)
  })

  it('leaves out a receipt riding on its invoice and an open half whose other half is booked, as Behöver dig does', async () => {
    const companionIds = vi.fn().mockResolvedValue(new Set(['i2', 'i3']))
    enqueue({ data: [{ id: 'i1', document_id: 'd1' }, { id: 'i2', document_id: 'd2' }, { id: 'i3', document_id: 'd3' }, { id: 'i4', document_id: 'd4' }] })
    await expect(countInboxDocuments(supabase, COMPANY, { companionIds })).resolves.toBe(2)
    expect(companionIds).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id: 'i1' })]))
  })

  it('counts every item when the pairing cannot be read', async () => {
    const companionIds = vi.fn().mockRejectedValue(new Error('boom'))
    enqueue({ data: [{ id: 'i1', document_id: 'd1' }, { id: 'i2', document_id: 'd2' }] })
    await expect(countInboxDocuments(supabase, COMPANY, { companionIds })).resolves.toBe(2)
  })

  it('soft-fails to 0 on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(countInboxDocuments(supabase, COMPANY)).resolves.toBe(0)
  })

  it('leaves out what the inflow sorter took out of the Inkorg, only where the caller says it is on', async () => {
    const rows = [
      { id: 'i1', document_id: 'd1' },
      { id: 'i2', document_id: 'd2', sorted_as: 'link_invoice', sort_reason: 'reminder_invoice_number', concerns_supplier_invoice_id: 'si-1' },
      { id: 'i3', document_id: 'd3', sorted_as: 'task', sort_reason: 'authority_letter' },
      { id: 'i4', document_id: 'd4', sorted_as: 'link_invoice', sort_reason: 'credit_billing_reference', concerns_supplier_invoice_id: 'si-1' },
    ]
    enqueue({ data: rows })
    await expect(countInboxDocuments(supabase, COMPANY, { sorter: true })).resolves.toBe(2)
    expect(String(findCall('invoice_inbox_items', 'select')?.[0])).toContain('sorted_as')
    reset()
    // Off: the columns are not read, so nothing is left out.
    enqueue({ data: rows.map(({ id, document_id }) => ({ id, document_id })) })
    await expect(countInboxDocuments(supabase, COMPANY)).resolves.toBe(4)
    expect(String(findCall('invoice_inbox_items', 'select')?.[0])).not.toContain('sorted_as')
  })
})

describe('countVerifikatMissingDocument', () => {
  // Predicate semantics (needs-doc source types, current versions, waivers)
  // now live in the verifikat_without_documents RPC and are pinned by
  // tests/pg/document-surfaces-unification.pg.test.ts against real Postgres.
  // These tests cover only the delegation contract.
  it('delegates to the verifikat_without_documents RPC and returns its total', async () => {
    enqueue({ data: { ok: true, total_count: 3, verifikat: [] }, error: null })
    await expect(countVerifikatMissingDocument(supabase, COMPANY)).resolves.toBe(3)
    expect(mockSupabase.rpc).toHaveBeenCalledWith('verifikat_without_documents', {
      p_company_id: COMPANY,
      p_limit: 1,
      p_offset: 0,
    })
  })

  it('soft-fails to 0 when the RPC errors', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(countVerifikatMissingDocument(supabase, COMPANY)).resolves.toBe(0)
  })

  it('soft-fails to 0 on a not-ok envelope (tenant guard)', async () => {
    enqueue({ data: { ok: false, code: 'VERIFIKAT_WITHOUT_DOCUMENTS_FORBIDDEN' }, error: null })
    await expect(countVerifikatMissingDocument(supabase, COMPANY)).resolves.toBe(0)
  })
})

describe('Avräkningar rows', () => {
  it('counts the payouts and collected payments of the company that the page counts as waiting for a person', async () => {
    enqueue({ count: 2 })
    await expect(countCollectionSettlementsToBook(supabase, COMPANY)).resolves.toBe(2)
    expect(findCalls('collection_settlements', 'eq')).toEqual(expect.arrayContaining([['company_id', COMPANY]]))
    expect(findCalls('collection_settlements', 'in')).toEqual([['status', ['received', 'needs_mapping']]])
    enqueue({ count: 3 })
    await expect(countCollectedPaymentsToBook(supabase, COMPANY)).resolves.toBe(3)
    expect(findCalls('collection_collected_payments', 'eq')).toEqual(expect.arrayContaining([['company_id', COMPANY]]))
    expect(findCalls('collection_collected_payments', 'in')).toEqual([['status', ['pending', 'needs_review']]])
  })

  it('soft-fails to 0 on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(countCollectionSettlementsToBook(supabase, COMPANY)).resolves.toBe(0)
    enqueue({ error: { message: 'boom' } })
    await expect(countCollectedPaymentsToBook(supabase, COMPANY)).resolves.toBe(0)
  })
})

describe('simple head counts', () => {
  it.each([
    ['countSupplierInvoicesAwaitingApproval', countSupplierInvoicesAwaitingApproval, 'supplier_invoices'],
    ['countDeadlinesNeedingAction', countDeadlinesNeedingAction, 'deadlines'],
    ['countPendingOperations', countPendingOperations, 'pending_operations'],
  ] as const)('%s returns the count and targets the right table', async (_name, fn, table) => {
    enqueue({ count: 3 })
    // The attest count reads the settings row and the attest policy (on) next.
    if (fn === countSupplierInvoicesAwaitingApproval) {
      enqueue({ data: { accounting_method: 'accrual' } })
      enqueue({ data: { enabled: true } })
    }
    await expect(fn(supabase, COMPANY)).resolves.toBe(3)
    expect(mockSupabase.from).toHaveBeenCalledWith(table)
  })

  it('countDeadlinesNeedingAction leaves out the deadlines another row stands in for', async () => {
    enqueue({ count: 1 })
    await expect(countDeadlinesNeedingAction(supabase, COMPANY, ['d-1', 'd-2'])).resolves.toBe(1)
    expect(findCalls('deadlines', 'not')).toContainEqual(['id', 'in', '(d-1,d-2)'])
  })
})

function item(kind: 'open' | 'start' | 'approve_step', invoiceId: string, caseId: string | null = null) {
  return { kind, invoice_id: invoiceId, case_id: caseId }
}

describe('getOverdueInvoicesDue: one grouped row per company (crm#1084, accounted#19)', () => {
  const TODAY = '2026-10-13'
  const overdueRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'inv-1',
    invoice_number: 'F-1',
    customer_id: 'cust-1',
    status: 'sent',
    due_date: '2026-09-30',
    total: 1250,
    total_sek: 1250,
    remaining_amount: 1250,
    currency: 'SEK',
    ...overrides,
  })

  it('reads the Förfallna rows by the due date and the open remainder, never the stored status', async () => {
    enqueue({ data: [overdueRow()] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    await expect(getOverdueInvoicesDue(supabase, COMPANY, TODAY)).resolves.toMatchObject({ count: 1 })
    expect(findCalls('invoices', 'in')).toContainEqual(['status', ['sent', 'overdue', 'partially_paid']])
    expect(findCalls('invoices', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(findCalls('invoices', 'eq')).toContainEqual(['document_type', 'invoice'])
    expect(findCalls('invoices', 'eq')).not.toContainEqual(['status', 'overdue'])
    expect(findCalls('invoices', 'is')).toContainEqual(['credited_invoice_id', null])
    expect(findCalls('invoices', 'lt')).toContainEqual(['due_date', TODAY])
    expect(findCalls('invoices', 'gt')).toContainEqual(['remaining_amount', 0])
    expect(mockSupabase.rpc).toHaveBeenCalledWith('collection_open_invoice_ids', { p_company_id: COMPANY })
    expect(mockSupabase.rpc).toHaveBeenCalledWith('collection_attention_case_ids', { p_company_id: COMPANY })
  })

  it('groups every overdue invoice into one item: count, amount still owed, oldest due date', async () => {
    enqueue({
      data: [
        overdueRow({ id: 'a', due_date: '2026-08-31', remaining_amount: 1000 }),
        overdueRow({ id: 'b', status: 'partially_paid', due_date: '2026-09-15', total: 2000, total_sek: 2000, remaining_amount: 500.25 }),
        overdueRow({ id: 'c', due_date: '2026-10-12', remaining_amount: 99.5 }),
      ],
    })
    enqueue({ data: [] })
    enqueue({ data: [] })
    await expect(getOverdueInvoicesDue(supabase, COMPANY, TODAY)).resolves.toEqual({
      count: 3,
      remaining_sek: 1599.75,
      unconverted_count: 0,
      oldest_due_date: '2026-08-31',
      oldest_days_overdue: 43,
    })
  })

  it('leaves out the invoices "Hos inkasso" lists: an open case past delivery, or one a person must look at', async () => {
    enqueue({
      data: [
        overdueRow({ id: 'with-provider' }),
        overdueRow({ id: 'delivered-only' }),
        overdueRow({ id: 'refused-handover' }),
        overdueRow({ id: 'plain' }),
      ],
    })
    enqueue({
      data: [
        { invoice_id: 'with-provider', in_collection: true },
        // The provider only delivered the invoice: still the user's to follow up.
        { invoice_id: 'delivered-only', in_collection: false },
      ],
    })
    enqueue({ data: [{ invoice_id: 'refused-handover', reason: 'submission_failed' }] })
    const group = await getOverdueInvoicesDue(supabase, COMPANY, TODAY)
    expect(group).toMatchObject({ count: 2, remaining_sek: 2500 })
  })

  it('is null when nothing is overdue, or only invoices at the collections provider', async () => {
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({ data: [] })
    await expect(getOverdueInvoicesDue(supabase, COMPANY, TODAY)).resolves.toBeNull()

    enqueue({ data: [overdueRow({ id: 'x' })] })
    enqueue({ data: [{ invoice_id: 'x', in_collection: true }] })
    enqueue({ data: [] })
    await expect(getOverdueInvoicesDue(supabase, COMPANY, TODAY)).resolves.toBeNull()
  })

  it('a failed collections read leaves nothing out: shown, never hidden', async () => {
    enqueue({ data: [overdueRow()] })
    enqueue({ data: null, error: { message: 'boom' } })
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(getOverdueInvoicesDue(supabase, COMPANY, TODAY)).resolves.toMatchObject({ count: 1 })
  })

  it('soft-fails to null when the invoice read fails', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    enqueue({ data: [] })
    enqueue({ data: [] })
    await expect(getOverdueInvoicesDue(supabase, COMPANY, TODAY)).resolves.toBeNull()
  })
})

describe('summarizeOverdueInvoices', () => {
  const TODAY = '2026-10-13'
  const row = (overrides: Record<string, unknown>) =>
    ({ due_date: '2026-10-01', total: 100, total_sek: 100, remaining_amount: 100, currency: 'SEK', ...overrides }) as never

  it('sums a foreign invoice at its own SEK amount, the remainder pro rata', () => {
    expect(
      summarizeOverdueInvoices(
        [row({ currency: 'EUR', total: 200, total_sek: 2300, remaining_amount: 50 }), row({ remaining_amount: 10.1 })],
        TODAY,
      ),
    ).toMatchObject({ count: 2, remaining_sek: 585.1, unconverted_count: 0 })
  })

  it('counts a foreign invoice without a SEK amount instead of mixing currencies into the sum', () => {
    expect(
      summarizeOverdueInvoices([row({ currency: 'USD', total_sek: null, remaining_amount: 70 }), row({})], TODAY),
    ).toMatchObject({ count: 2, remaining_sek: 100, unconverted_count: 1 })
  })

  it('is null for no rows', () => {
    expect(summarizeOverdueInvoices([], TODAY)).toBeNull()
  })
})

describe('countPendingOperations and the collections batch', () => {
  it('leaves the daily batches (collections, reminders) to their own rows', async () => {
    enqueue({ count: 2 })
    await expect(countPendingOperations(supabase, COMPANY)).resolves.toBe(2)
    expect(findCall('pending_operations', 'not')).toEqual(['operation_type', 'in', '(collections_daily_batch,reminder_daily_batch)'])
    expect(findCall('pending_operations', 'neq')).toEqual(['actor_type', 'system'])
  })

  it('counts the items of the pending batch less the removed ones', async () => {
    enqueue({ data: [], error: null })
    enqueue({ data: [{ id: 'op-1', params: { items: [item('open', 'i1'), item('open', 'i2'), item('start', 'i3')] } }], error: null })
    enqueue({ data: [{ invoice_id: 'i3', kind: 'start' }], error: null })
    await expect(countCollectionDecisionsAndBatch(supabase, COMPANY)).resolves.toEqual({ decision: 0, batchReady: 2 })
    expect(findCalls('collection_batch_removals', 'eq')).toContainEqual(['pending_operation_id', 'op-1'])
    expect(findCalls('pending_operations', 'eq')).toContainEqual(['operation_type', 'collections_daily_batch'])
    expect(findCalls('collection_cases', 'eq')).toContainEqual(['stage', 'awaiting_decision'])
  })

  it('counts a decision the batch proposes once, in the batch row', async () => {
    enqueue({ data: [{ id: 'case-1' }, { id: 'case-2' }], error: null })
    enqueue({ data: [{ id: 'op-1', params: { items: [item('open', 'i1'), item('approve_step', 'i9', 'case-1')] } }], error: null })
    enqueue({ data: [], error: null })
    await expect(countCollectionDecisionsAndBatch(supabase, COMPANY)).resolves.toEqual({ decision: 1, batchReady: 2 })
  })

  it('gives a decision taken out of the batch back to the decision row', async () => {
    enqueue({ data: [{ id: 'case-1' }], error: null })
    enqueue({ data: [{ id: 'op-1', params: { items: [item('open', 'i1'), item('approve_step', 'i9', 'case-1')] } }], error: null })
    enqueue({ data: [{ invoice_id: 'i9', kind: 'approve_step' }], error: null })
    await expect(countCollectionDecisionsAndBatch(supabase, COMPANY)).resolves.toEqual({ decision: 1, batchReady: 1 })
  })

  it('counts decisions alone without a pending batch, and soft-fails each part', async () => {
    enqueue({ data: [{ id: 'case-1' }], error: null })
    enqueue({ data: [], error: null })
    await expect(countCollectionDecisionsAndBatch(supabase, COMPANY)).resolves.toEqual({ decision: 1, batchReady: 0 })
    enqueue({ data: null, error: { message: 'boom' } })
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(countCollectionDecisionsAndBatch(supabase, COMPANY)).resolves.toEqual({ decision: 0, batchReady: 0 })
  })
})

describe('countReminderBatchReady', () => {
  const reminder = (invoiceId: string) => ({ kind: 'reminder', invoice_id: invoiceId, level: 1, bank: 'fresh' })

  it('counts the reminders of the pending batch less the ones taken out', async () => {
    enqueue({ data: [{ id: 'op-1', params: { items: [reminder('i1'), reminder('i2'), reminder('i3')] } }], error: null })
    enqueue({ data: [{ invoice_id: 'i3' }], error: null })
    await expect(countReminderBatchReady(supabase, COMPANY)).resolves.toBe(2)
    expect(findCalls('pending_operations', 'eq')).toContainEqual(['operation_type', 'reminder_daily_batch'])
    expect(findCalls('collection_batch_removals', 'eq')).toContainEqual(['kind', 'reminder'])
    expect(mockSupabase.from).not.toHaveBeenCalledWith('event_log')
  })

  it('counts nothing without a pending batch, and soft-fails to 0', async () => {
    enqueue({ data: [], error: null })
    await expect(countReminderBatchReady(supabase, COMPANY)).resolves.toBe(0)
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(countReminderBatchReady(supabase, COMPANY)).resolves.toBe(0)
    enqueue({ data: [{ id: 'op-1', params: { items: [reminder('i1')] } }], error: null })
    enqueue({ data: null, error: { message: 'denied' } })
    await expect(countReminderBatchReady(supabase, COMPANY)).resolves.toBe(0)
  })
})

// Issue #1259: the badge delegates to listSuggestedMatches so it can never
// claim a number the list refuses to render. A raw head count over the hint
// columns counted pointers at invoices settled by a different transaction.
describe('countSuggestedMatches', () => {
  it('counts only hints whose candidate is still matchable', async () => {
    enqueue({
      data: [
        {
          id: 'tx-1',
          date: '2026-06-01',
          description: 'ICA',
          amount: 423,
          currency: 'SEK',
          potential_invoice_id: 'inv-1',
          potential_supplier_invoice_id: null,
        },
        {
          id: 'tx-2',
          date: '2026-05-30',
          description: 'TELIA',
          amount: -549,
          currency: 'SEK',
          potential_invoice_id: null,
          potential_supplier_invoice_id: 'sinv-paid',
        },
      ],
    })
    // inv-1 is still open; sinv-paid was settled by another transaction, so the
    // status/remaining filters exclude it server-side.
    enqueue({
      data: [
        { id: 'inv-1', invoice_number: 'F-1', total: 423, customer: { name: 'Kund AB' } },
      ],
    })
    enqueue({ data: [] })

    await expect(countSuggestedMatches(supabase, COMPANY)).resolves.toBe(1)
    expect(mockSupabase.from).toHaveBeenCalledWith('transactions')
  })

  it('returns 0 when the only hint points at an invoice settled elsewhere', async () => {
    enqueue({
      data: [
        {
          id: 'tx-1',
          date: '2026-06-01',
          description: 'MONTHLY FEE',
          amount: -549,
          currency: 'SEK',
          potential_invoice_id: null,
          potential_supplier_invoice_id: 'sinv-paid',
        },
      ],
    })
    enqueue({ data: [] })
    await expect(countSuggestedMatches(supabase, COMPANY)).resolves.toBe(0)
  })

  it('soft-fails to 0 on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(countSuggestedMatches(supabase, COMPANY)).resolves.toBe(0)
  })

  it('clamps the scan so the badge cannot walk an unbounded hint set', async () => {
    enqueue({ data: [] })
    await countSuggestedMatches(supabase, COMPANY)
    expect(findCall('transactions', 'limit')).toEqual([200])
  })
})

describe('listSuggestedMatches', () => {
  it('maps a ROT/RUT payout hint to a confirmable row pointing at the begäran', async () => {
    enqueue({
      data: [
        {
          id: 'tx-skv',
          date: '2026-07-10',
          description: 'Skatteverket',
          amount: 3000,
          currency: 'SEK',
          potential_invoice_id: null,
          potential_supplier_invoice_id: null,
          potential_rot_rut_payout_request_id: 'rr-1',
        },
      ],
    })
    // Only the payout lookup runs: the invoice / supplier id lists are empty.
    enqueue({
      data: [{ id: 'rr-1', name: 'ROT 2026-07', requested_total: '3000.00', decided_total: null }],
    })

    const matches = await listSuggestedMatches(supabase, COMPANY)
    expect(matches).toEqual([
      {
        transaction_id: 'tx-skv',
        transaction_date: '2026-07-10',
        transaction_description: 'Skatteverket',
        transaction_amount: 3000,
        transaction_currency: 'SEK',
        kind: 'rot_rut_payout',
        candidate_id: 'rr-1',
        candidate_number: 'ROT 2026-07',
        counterparty_name: 'Skatteverket',
        candidate_total: 3000,
      },
    ])
    const lookup = findCall('rot_rut_payout_requests', 'is')
    expect(lookup).toEqual(['settlement_journal_entry_id', null])
  })

  it('offers a bundled Skatteverket payout (sum of several begäran) with request_ids', async () => {
    enqueue({ data: [] }) // no hinted rows
    enqueue({ data: [] }) // expense_claims: nobody is owed
    enqueue({
      data: [
        { id: 'rr-1', name: 'ROT 2026-07', deduction_type: 'rot', status: 'submitted', requested_total: '3000.00', decided_total: null, settlement_journal_entry_id: null },
        { id: 'rr-2', name: 'RUT 2026-07', deduction_type: 'rut', status: 'submitted', requested_total: '2250.00', decided_total: null, settlement_journal_entry_id: null },
      ],
    })
    enqueue({
      data: [
        {
          id: 'tx-bundle',
          date: '2026-07-12',
          description: 'SKATTEVERKET',
          merchant_name: null,
          amount: 5250,
          currency: 'SEK',
          is_business: null,
          journal_entry_id: null,
          potential_rot_rut_payout_request_id: null,
        },
        {
          id: 'tx-other',
          date: '2026-07-11',
          description: 'Kund AB',
          merchant_name: null,
          amount: 4000,
          currency: 'SEK',
          is_business: null,
          journal_entry_id: null,
          potential_rot_rut_payout_request_id: null,
        },
      ],
    })

    const matches = await listSuggestedMatches(supabase, COMPANY)
    expect(matches).toEqual([
      {
        transaction_id: 'tx-bundle',
        transaction_date: '2026-07-12',
        transaction_description: 'SKATTEVERKET',
        transaction_amount: 5250,
        transaction_currency: 'SEK',
        kind: 'rot_rut_payout',
        candidate_id: 'rr-1',
        candidate_number: 'ROT 2026-07 + RUT 2026-07',
        counterparty_name: 'Skatteverket',
        candidate_total: 5250,
        request_ids: ['rr-1', 'rr-2'],
      },
    ])
    // The scan is bounded to the pool's amount range and to unbooked, unreviewed rows.
    const gte = findCall('transactions', 'gte')
    const lte = findCall('transactions', 'lte')
    expect(gte).toEqual(['amount', 2250])
    expect(lte).toEqual(['amount', 5250])
  })

  it('returns no bundle suggestions for a company with fewer than two open begäran', async () => {
    enqueue({
      data: [
        { id: 'rr-1', name: 'ROT 2026-07', deduction_type: 'rot', status: 'submitted', requested_total: 3000, decided_total: null, settlement_journal_entry_id: null },
      ],
    })
    await expect(listRotRutPayoutSetSuggestions(supabase, COMPANY)).resolves.toEqual([])
    expect(findCalls('transactions', 'select')).toEqual([])
  })

  it("names a self-billed invoice by the customer's number", async () => {
    enqueue({
      data: [{
        id: 'tx-1', date: '2026-06-01', description: 'KUND AB', amount: 423, currency: 'SEK',
        potential_invoice_id: 'inv-1', potential_supplier_invoice_id: null,
      }],
    })
    enqueue({ data: [{ id: 'inv-1', invoice_number: null, external_invoice_number: 'S2263', total: 423, customer: { name: 'Kund AB' } }] })

    const matches = await listSuggestedMatches(supabase, COMPANY)
    expect(matches).toMatchObject([{ kind: 'invoice', candidate_id: 'inv-1', candidate_number: 'S2263' }])
  })

  it('maps invoice and supplier-invoice hints to confirmable rows', async () => {
    enqueue({
      data: [
        {
          id: 'tx-1',
          date: '2026-06-01',
          description: 'ICA BANKEN',
          amount: 423,
          currency: 'SEK',
          potential_invoice_id: 'inv-1',
          potential_supplier_invoice_id: null,
        },
        {
          id: 'tx-2',
          date: '2026-05-30',
          description: 'TELIA',
          amount: -549,
          currency: 'SEK',
          potential_invoice_id: null,
          potential_supplier_invoice_id: 'sinv-1',
        },
      ],
    })
    enqueue({
      data: [
        { id: 'inv-1', invoice_number: 'F-2026-12', total: 423, customer: { name: 'Kund AB' } },
      ],
    })
    enqueue({
      data: [
        {
          id: 'sinv-1',
          supplier_invoice_number: 'TEL-99',
          total: 549,
          supplier: { name: 'Telia AB' },
        },
      ],
    })

    const matches = await listSuggestedMatches(supabase, COMPANY)
    expect(matches).toEqual([
      {
        transaction_id: 'tx-1',
        transaction_date: '2026-06-01',
        transaction_description: 'ICA BANKEN',
        transaction_amount: 423,
        transaction_currency: 'SEK',
        kind: 'invoice',
        candidate_id: 'inv-1',
        candidate_number: 'F-2026-12',
        counterparty_name: 'Kund AB',
        candidate_total: 423,
      },
      {
        transaction_id: 'tx-2',
        transaction_date: '2026-05-30',
        transaction_description: 'TELIA',
        transaction_amount: -549,
        transaction_currency: 'SEK',
        kind: 'supplier_invoice',
        candidate_id: 'sinv-1',
        candidate_number: 'TEL-99',
        counterparty_name: 'Telia AB',
        candidate_total: 549,
      },
    ])
  })

  it('drops rows whose hinted candidate no longer exists', async () => {
    enqueue({
      data: [
        {
          id: 'tx-1',
          date: '2026-06-01',
          description: 'X',
          amount: 100,
          currency: 'SEK',
          potential_invoice_id: 'inv-gone',
          potential_supplier_invoice_id: null,
        },
      ],
    })
    enqueue({ data: [] }) // invoice lookup finds nothing (deleted candidate)
    await expect(listSuggestedMatches(supabase, COMPANY)).resolves.toEqual([])
  })

  it('returns [] on transaction query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(listSuggestedMatches(supabase, COMPANY)).resolves.toEqual([])
  })

  // Regression: the hint columns are written once and never revisited, so an
  // invoice paid off by a DIFFERENT transaction leaves a stale pointer. The
  // candidate lookup must revalidate instead of trusting it, or the worklist
  // renders a one-click confirm row whose endpoint can only answer
  // ALREADY_PAID.
  it('revalidates hinted candidates against the matchable statuses', async () => {
    enqueue({
      data: [
        {
          id: 'tx-1',
          date: '2026-06-01',
          description: 'X',
          amount: 100,
          currency: 'SEK',
          potential_invoice_id: 'inv-1',
          potential_supplier_invoice_id: null,
        },
        {
          id: 'tx-2',
          date: '2026-06-02',
          description: 'Y',
          amount: -100,
          currency: 'SEK',
          potential_invoice_id: null,
          potential_supplier_invoice_id: 'sinv-1',
        },
      ],
    })
    enqueue({ data: [] })
    enqueue({ data: [] })

    await listSuggestedMatches(supabase, COMPANY)

    // Both revalidation conditions, not just the id filter: findCall returns
    // only the FIRST .in() per table, which is the id one, so the status
    // filter needs findCalls to be covered at all. The third call is the
    // open pool the several-invoice search reads, under the same statuses.
    expect(findCalls('invoices', 'in')).toEqual([
      ['id', ['inv-1']],
      ['status', [...MATCHABLE_INVOICE_STATUSES]],
      ['status', [...MATCHABLE_INVOICE_STATUSES]],
    ])
    expect(findCall('invoices', 'gt')).toEqual(['remaining_amount', 0])
    expect(findCalls('supplier_invoices', 'in')).toEqual([
      ['id', ['sinv-1']],
      ['status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES]],
      ['status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES]],
    ])
    expect(findCall('supplier_invoices', 'gt')).toEqual(['remaining_amount', 0])
  })

  it('drops a hint whose invoice has since been settled elsewhere', async () => {
    enqueue({
      data: [
        {
          id: 'tx-1',
          date: '2026-06-01',
          description: 'MONTHLY FEE',
          amount: -549,
          currency: 'SEK',
          potential_invoice_id: null,
          potential_supplier_invoice_id: 'sinv-paid',
        },
      ],
    })
    enqueue({ data: [] })
    // The status/remaining filters exclude the settled invoice server-side, so
    // the lookup comes back empty and the row must not be offered.
    enqueue({ data: [] })

    await expect(listSuggestedMatches(supabase, COMPANY)).resolves.toEqual([])
  })

  // The badge scans up to 200 hints (SUGGESTED_MATCH_SCAN_CAP), past the 150
  // ids per .in() that countInboxDocuments already chunks for: PostgREST puts
  // them in the GET query string, and a 414 would come back as a silent 0.
  it('chunks the candidate id list at 150 ids per lookup', async () => {
    const txRows = Array.from({ length: 151 }, (_, i) => ({
      id: `tx-${i}`,
      date: '2026-06-01',
      description: 'X',
      amount: 100,
      currency: 'SEK',
      potential_invoice_id: `inv-${i}`,
      potential_supplier_invoice_id: null,
    }))
    enqueue({ data: txRows })
    enqueue({ data: [] }) // chunk 1
    enqueue({ data: [] }) // chunk 2

    await listSuggestedMatches(supabase, COMPANY, 200)

    const idFilters = findCalls('invoices', 'in').filter(([col]) => col === 'id')
    expect(idFilters).toHaveLength(2)
    expect((idFilters[0][1] as string[]).length).toBe(150)
    expect((idFilters[1][1] as string[]).length).toBe(1)
  })

  // Previously the candidate results were consumed without checking .error, so
  // a 414 / 500 / RLS change yielded empty maps, an empty list and a zero badge
  // with nothing logged.
  it('returns [] and logs with companyId when a candidate lookup fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    enqueue({
      data: [
        {
          id: 'tx-1',
          date: '2026-06-01',
          description: 'X',
          amount: 100,
          currency: 'SEK',
          potential_invoice_id: 'inv-1',
          potential_supplier_invoice_id: null,
        },
      ],
    })
    enqueue({ error: { message: 'boom' } })

    await expect(listSuggestedMatches(supabase, COMPANY)).resolves.toEqual([])
    expect(consoleError).toHaveBeenCalled()
    const logged = consoleError.mock.calls.map((c) => String(c[0])).join('\n')
    expect(logged).toContain('candidate lookup failed')
    expect(logged).toContain(COMPANY)
    consoleError.mockRestore()
  })

  it('logs the tenant with the transaction query failure too', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    enqueue({ error: { message: 'boom' } })
    await expect(listSuggestedMatches(supabase, COMPANY)).resolves.toEqual([])
    expect(String(consoleError.mock.calls[0]?.[0])).toContain(COMPANY)
    consoleError.mockRestore()
  })
})

describe('countReconciliationDue', () => {
  const CASH_A = '11111111-1111-4111-8111-111111111111'
  const CASH_B = '22222222-2222-4222-8222-222222222222'
  const CASH_B_DUP = '33333333-3333-4333-8333-333333333333'
  // Today 2026-08-23 → previous month end 2026-07-31.
  const TODAY = new Date('2026-08-23T10:00:00Z')

  it('is zero for a company that never signed anything off (adoption gate)', async () => {
    enqueue({ data: [] })
    await expect(countReconciliationDue(supabase, COMPANY, TODAY)).resolves.toBe(0)
    expect(mockSupabase.from).toHaveBeenCalledTimes(1)
    expect(mockSupabase.from).toHaveBeenCalledWith('account_reconciliations')
  })

  it('counts reconcilable accounts without an active sign-off through the previous month end', async () => {
    enqueue({
      data: [
        // bank A signed through July: covered.
        { account_key: `bank:${CASH_A}`, through_date: '2026-07-31', reopened_at: null },
        // skattekonto signed through June only: due.
        { account_key: 'skattekonto', through_date: '2026-06-30', reopened_at: null },
        // bank B signed through July but reopened: due.
        { account_key: `bank:${CASH_B}`, through_date: '2026-07-31', reopened_at: '2026-08-02T08:00:00Z' },
      ],
    })
    enqueue({
      data: [
        { id: CASH_A, iban: 'SE1', currency: 'SEK', ledger_account: '1930', is_primary: true, created_at: '2026-01-01' },
        { id: CASH_B, iban: 'SE2', currency: 'SEK', ledger_account: '1940', is_primary: false, created_at: '2026-01-01' },
        // Reconnect duplicate of B (same IBAN + currency): counts once.
        { id: CASH_B_DUP, iban: 'SE2', currency: 'SEK', ledger_account: '1941', is_primary: false, created_at: '2026-07-01' },
      ],
    })
    enqueue({ data: [] }) // ledgersWithPostedLines: no ledger carries posted lines
    enqueue({ count: 12 })
    // Due: skattekonto + bank B (deduplicated) = 2.
    await expect(countReconciliationDue(supabase, COMPANY, TODAY)).resolves.toBe(2)
    expect(mockSupabase.from).toHaveBeenCalledWith('cash_accounts')
    expect(mockSupabase.from).toHaveBeenCalledWith('skattekonto_transactions')
  })

  it('a reconnect duplicate counts as the row the reconciliation rail keeps: the one with posted lines', async () => {
    enqueue({ data: [{ account_key: `bank:${CASH_B}`, through_date: '2026-07-31', reopened_at: null }] })
    enqueue({
      data: [
        { id: CASH_B, iban: 'SE2', currency: 'SEK', ledger_account: '1940', is_primary: false, created_at: '2026-01-01' },
        { id: CASH_B_DUP, iban: 'SE2', currency: 'SEK', ledger_account: '1941', is_primary: false, created_at: '2026-07-01' },
      ],
    })
    enqueue({ data: [{ id: 'entry-1' }] }) // ledgersWithPostedLines: the entries...
    enqueue({ data: [{ id: 'line-1', journal_entry_id: 'entry-1', account_number: '1941' }] }) // ...and their lines
    enqueue({ count: 0 })
    // The sign-off on the row the account left covers nothing.
    await expect(countReconciliationDue(supabase, COMPANY, TODAY)).resolves.toBe(1)
  })

  it('a sign-off on the row the rail keeps covers the account', async () => {
    enqueue({ data: [{ account_key: `bank:${CASH_B_DUP}`, through_date: '2026-07-31', reopened_at: null }] })
    enqueue({
      data: [
        { id: CASH_B, iban: 'SE2', currency: 'SEK', ledger_account: '1940', is_primary: false, created_at: '2026-01-01' },
        { id: CASH_B_DUP, iban: 'SE2', currency: 'SEK', ledger_account: '1941', is_primary: false, created_at: '2026-07-01' },
      ],
    })
    enqueue({ data: [{ id: 'entry-1' }] }) // ledgersWithPostedLines: the entries...
    enqueue({ data: [{ id: 'line-1', journal_entry_id: 'entry-1', account_number: '1941' }] }) // ...and their lines
    enqueue({ count: 0 })
    await expect(countReconciliationDue(supabase, COMPANY, TODAY)).resolves.toBe(0)
  })

  it('ignores the skattekonto when it has no rows', async () => {
    enqueue({ data: [{ account_key: `bank:${CASH_A}`, through_date: '2026-05-31', reopened_at: null }] })
    enqueue({ data: [{ id: CASH_A, iban: null, currency: 'SEK', ledger_account: '1930', is_primary: true, created_at: '2026-01-01' }] })
    enqueue({ count: 0 })
    await expect(countReconciliationDue(supabase, COMPANY, TODAY)).resolves.toBe(1)
  })

  it('soft-fails to 0 on a query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(countReconciliationDue(supabase, COMPANY, TODAY)).resolves.toBe(0)
  })

  it('names the accounts it counts and the date they should be signed off through', async () => {
    enqueue({
      data: [
        { account_key: `bank:${CASH_A}`, through_date: '2026-07-31', reopened_at: null },
        { account_key: 'skattekonto', through_date: '2026-06-30', reopened_at: null },
      ],
    })
    enqueue({
      data: [
        { id: CASH_A, iban: 'SE1', currency: 'SEK', ledger_account: '1930', is_primary: true, created_at: '2026-01-01' },
        { id: CASH_B, iban: 'SE2', currency: 'SEK', ledger_account: '1940', is_primary: false, created_at: '2026-01-01' },
      ],
    })
    enqueue({ count: 12 })
    await expect(listReconciliationDue(supabase, COMPANY, TODAY)).resolves.toEqual({
      through: '2026-07-31',
      account_keys: [`bank:${CASH_B}`, 'skattekonto'],
    })
  })

  it('names no account before the first sign-off', async () => {
    enqueue({ data: [] })
    await expect(listReconciliationDue(supabase, COMPANY, TODAY)).resolves.toEqual({ through: '2026-07-31', account_keys: [] })
  })

  it('throws when a read fails: an empty list would say nothing is due', async () => {
    const boom = { error: { message: 'boom' } }
    const signoffs = { data: [{ account_key: 'skattekonto', through_date: '2026-06-30', reopened_at: null }] }
    for (const reads of [[boom], [signoffs, boom], [signoffs, { data: [] }, boom]]) {
      for (const read of reads) enqueue(read)
      await expect(listReconciliationDue(supabase, COMPANY, TODAY)).rejects.toMatchObject({ message: 'Database error: boom' })
    }
  })
})

describe('listExpensePayoutsDue', () => {
  it('groups registered claims into one item per person, oldest debt first', async () => {
    enqueue({
      data: [
        { id: 'c1', employee_id: null, claimant_name: 'Jakob', liability_account: '2893', amount_sek: '1240.00', expense_date: '2026-09-03' },
        { id: 'c2', employee_id: 'emp-1', claimant_name: 'Anna Berg', liability_account: '2820', amount_sek: 1196, expense_date: '2026-09-02' },
        { id: 'c3', employee_id: 'emp-1', claimant_name: 'Anna Berg', liability_account: '2820', amount_sek: 400, expense_date: '2026-09-06' },
        // Same owner name twice: one person, one transfer.
        { id: 'c4', employee_id: null, claimant_name: 'Jakob', liability_account: '2893', amount_sek: 0.1, expense_date: '2026-09-07' },
      ],
    })
    const people = await listExpensePayoutsDue(supabase, COMPANY)
    expect(mockSupabase.from).toHaveBeenCalledWith('expense_claims')
    expect(findCalls('expense_claims', 'eq')).toContainEqual(['status', 'registered'])
    expect(people).toEqual([
      {
        key: 'emp-1',
        employee_id: 'emp-1',
        claimant_name: 'Anna Berg',
        debits: [{ account_number: '2820', amount_sek: 1596 }],
        claim_count: 2,
        claim_ids: ['c2', 'c3'],
        total_sek: 1596,
        oldest_expense_date: '2026-09-02',
      },
      {
        key: 'owner:jakob',
        employee_id: null,
        claimant_name: 'Jakob',
        debits: [{ account_number: '2893', amount_sek: 1240.1 }],
        claim_count: 2,
        claim_ids: ['c1', 'c4'],
        // 1240 + 0.1 in öre-safe arithmetic, never 1240.1000000000001.
        total_sek: 1240.1,
        oldest_expense_date: '2026-09-03',
      },
    ])
  })

  it('a claim on a salary run is no payout to make: it leaves the person\'s total, and a person with nothing else is not listed (crm#1942)', async () => {
    enqueue({
      data: [
        { id: 'c1', employee_id: 'emp-1', claimant_name: 'Anna Berg', liability_account: '2820', amount_sek: 250, expense_date: '2026-09-02' },
        { id: 'c2', employee_id: 'emp-1', claimant_name: 'Anna Berg', liability_account: '2820', amount_sek: 400, expense_date: '2026-09-06' },
        { id: 'c3', employee_id: 'emp-2', claimant_name: 'Erik Ek', liability_account: '2820', amount_sek: 150, expense_date: '2026-09-04' },
      ],
    })
    // c1 and c3 sit on a draft salary run: still 'registered', repaid with that salary.
    enqueue({
      data: ['c1', 'c3'].map((claimId) => ({
        id: `line-${claimId}`,
        source_expense_claim_id: claimId,
        salary_run_employee: { salary_run: { id: 'run-1', status: 'draft', period_year: 2026, period_month: 9, payment_date: '2026-09-25' } },
      })),
    })
    const people = await listExpensePayoutsDue(supabase, COMPANY)
    expect(findCalls('salary_line_items', 'in')).toEqual([['source_expense_claim_id', ['c1', 'c2', 'c3']]])
    expect(people).toEqual([
      {
        key: 'emp-1',
        employee_id: 'emp-1',
        claimant_name: 'Anna Berg',
        debits: [{ account_number: '2820', amount_sek: 400 }],
        claim_count: 1,
        claim_ids: ['c2'],
        total_sek: 400,
        oldest_expense_date: '2026-09-06',
      },
    ])
  })

  it('soft-fails to an empty list on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(listExpensePayoutsDue(supabase, COMPANY)).resolves.toEqual([])
  })

  it('soft-fails to an empty list when the payslip lines cannot be read: nobody is offered a payout on a guess', async () => {
    enqueue({
      data: [{ id: 'c1', employee_id: 'emp-1', claimant_name: 'Anna Berg', liability_account: '2820', amount_sek: 250, expense_date: '2026-09-02' }],
    })
    enqueue({ error: { message: 'boom' } })
    await expect(listExpensePayoutsDue(supabase, COMPANY)).resolves.toEqual([])
  })
})

describe('listExpensePayoutSuggestions', () => {
  it('pairs an unbooked SEK outflow with the person whose open total it equals', async () => {
    // Open claims: Anna 1 596 (two receipts), owner 1 240.
    enqueue({
      data: [
        { id: 'c2', employee_id: 'emp-1', claimant_name: 'Anna Berg', liability_account: '2820', amount_sek: 1196, expense_date: '2026-09-02' },
        { id: 'c3', employee_id: 'emp-1', claimant_name: 'Anna Berg', liability_account: '2820', amount_sek: 400, expense_date: '2026-09-06' },
        { id: 'c1', employee_id: null, claimant_name: 'Jakob', liability_account: '2893', amount_sek: 1240, expense_date: '2026-09-03' },
      ],
    })
    enqueue({ data: [] }) // none of them is on a payslip
    enqueue({ data: [] }) // nor in a bank payment
    // Unbooked outflows: one repays Anna exactly, one is a different amount.
    enqueue({
      data: [
        { id: 'tx-1', date: '2026-09-10', description: 'Överföring Anna Berg', amount: -1596, currency: 'SEK', is_business: null, journal_entry_id: null },
        { id: 'tx-2', date: '2026-09-10', description: 'Telia', amount: -2450, currency: 'SEK', is_business: null, journal_entry_id: null },
      ],
    })
    const out = await listExpensePayoutSuggestions(supabase, COMPANY)
    expect(findCalls('transactions', 'in')).toContainEqual(['amount', [-1596, -1240]])
    expect(out).toEqual([
      {
        transaction_id: 'tx-1',
        transaction_date: '2026-09-10',
        transaction_description: 'Överföring Anna Berg',
        transaction_amount: -1596,
        transaction_currency: 'SEK',
        kind: 'expense_payout',
        candidate_id: 'emp-1',
        candidate_number: null,
        counterparty_name: 'Anna Berg',
        candidate_total: 1596,
        claim_ids: ['c2', 'c3'],
      },
    ])
  })

  it('does nothing for a company without open claims', async () => {
    enqueue({ data: [] })
    await expect(listExpensePayoutSuggestions(supabase, COMPANY)).resolves.toEqual([])
    expect(mockSupabase.from).not.toHaveBeenCalledWith('transactions')
  })
})

describe('listSkattekontoPaymentDue', () => {
  const TODAY = '2026-09-08'
  const company = { org_number: '554466-8808', entity_type: 'aktiebolag' }
  // Queue order follows the function's `from` calls: upcoming rows and the
  // balance snapshot (one parallel wave), then the company's bank payments to
  // the skattekonto, then the company, then the OCR resolver's own snapshot
  // read.
  const snapshot = (saldoSkatteverket: number) => ({
    data: { value: { saldo: { saldoSkatteverket }, fetchedAt: 1757300000000 } },
  })
  /** The signing of a payment waiting for its BankID, started `minutes` ago (the cover reads the real clock). */
  const signingStarted = (minutes: number) => ({
    status: 'awaiting_signature',
    signing_started_at: new Date(Date.now() - minutes * 60_000).toISOString(),
  })

  it('returns null when Skatteverket has no upcoming charge', async () => {
    enqueue({ data: [] })
    enqueue({ data: null })
    await expect(listSkattekontoPaymentDue(supabase, COMPANY, TODAY)).resolves.toBeNull()
    expect(mockSupabase.from).toHaveBeenCalledWith('skattekonto_transactions')
    expect(findCalls('skattekonto_transactions', 'eq')).toContainEqual(['status', 'upcoming'])
    // Ignored rows are not filtered out: Skatteverket draws them regardless.
    expect(findCalls('skattekonto_transactions', 'eq')).not.toContainEqual(['is_ignored', false])
  })

  it('returns null when the synced saldo covers the next charge', async () => {
    enqueue({
      data: [
        { transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -12000 },
        { transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -3000 },
      ],
    })
    enqueue(snapshot(15000))
    await expect(listSkattekontoPaymentDue(supabase, COMPANY, TODAY)).resolves.toBeNull()
    // No payment, company or OCR read once nothing has to be paid in.
    expect(mockSupabase.from).not.toHaveBeenCalledWith('payment_orders')
    expect(mockSupabase.from).not.toHaveBeenCalledWith('companies')
  })

  it('reports the shortfall on the earliest due date with bankgiro and OCR', async () => {
    enqueue({
      data: [
        // A later charge: not part of the next payment.
        { transaktionsdatum: '2026-10-12', forfallodatum: '2026-10-12', belopp_skatteverket: -9000 },
        { transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: '-12000.50' },
        { transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -3000 },
        // Already drawn: a due date before today belongs to book_skattekonto.
        { transaktionsdatum: '2026-09-01', forfallodatum: '2026-09-01', belopp_skatteverket: -500 },
      ],
    })
    enqueue(snapshot(4000.25))
    enqueue({ data: [] })
    enqueue({ data: company })
    enqueue({ data: company }) // company_settings: the number's reader
    // OCR resolver: no reported OCR in the snapshot, so it is derived.
    enqueue({ data: null })
    await expect(listSkattekontoPaymentDue(supabase, COMPANY, TODAY)).resolves.toEqual({
      kind: 'charge',
      due: '2026-09-12',
      charge: 15000.5,
      balance: 4000.25,
      amount: 11000.25,
      count: 2,
      ocr: '1655446688087',
      bankgiro: '5050-1055',
    })
  })

  it('derives a sole trader\'s OCR under the legal form, not as 16 + the number', async () => {
    const soleTrader = { org_number: '800374-0118', entity_type: 'enskild_firma' }
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -2500 }],
    })
    enqueue(snapshot(0))
    enqueue({ data: [] })
    enqueue({ data: soleTrader })
    enqueue({ data: soleTrader }) // company_settings: the number's reader
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ ocr: '1980037401181' })
  })

  it('shows the full charge when no balance snapshot exists', async () => {
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: null, belopp_skatteverket: -2500 }],
    })
    enqueue({ data: null })
    enqueue({ data: [] })
    enqueue({ data: company })
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ due: '2026-09-12', charge: 2500, balance: null, amount: 2500, count: 1 })
  })

  it('adds a negative saldo (a debt) to the amount to pay in', async () => {
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -1000 }],
    })
    enqueue(snapshot(-250))
    enqueue({ data: [] })
    enqueue({ data: company })
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ charge: 1000, balance: -250, amount: 1250 })
  })

  it('keeps the row without an OCR when the company has no org number', async () => {
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -1000 }],
    })
    enqueue({ data: null })
    enqueue({ data: [] })
    enqueue({ data: { org_number: null, entity_type: 'aktiebolag' } })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ amount: 1000, ocr: null, bankgiro: '5050-1055' })
  })

  it('soft-fails to null on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    enqueue({ data: null })
    await expect(listSkattekontoPaymentDue(supabase, COMPANY, TODAY)).resolves.toBeNull()
  })

  it('counts 1 when a payment is due and 0 otherwise', async () => {
    // Pin "today" like the list tests above: the charge below fell due on
    // 2026-09-12, and reading the real clock made this test expire on 09-13.
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -1000 }],
    })
    enqueue({ data: null })
    enqueue({ data: [] })
    enqueue({ data: company })
    enqueue({ data: null })
    await expect(countSkattekontoPaymentDue(supabase, COMPANY, TODAY)).resolves.toBe(1)
    enqueue({ data: [] })
    enqueue({ data: null })
    await expect(countSkattekontoPaymentDue(supabase, COMPANY, TODAY)).resolves.toBe(0)
  })

  it('subtracts bank payments to the skattekonto on their way, and executed ones the saldo cannot show yet', async () => {
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -15000 }],
    })
    // Fetched 2025-09-08T02:53:20Z.
    enqueue(snapshot(4000))
    enqueue({
      data: [
        // Its BankID started five minutes ago: the signing can still finish.
        { amount: '3000.25', status: 'awaiting_signature', requested_execution_date: '2026-09-11', executed_at: null, signing: signingStarted(5) },
        { amount: 1000, status: 'approved', requested_execution_date: '2026-09-11', executed_at: null, signing: null },
        // Executed after the saldo was fetched: not in the saldo yet.
        { amount: 2000, status: 'executed', executed_at: '2025-09-08T09:00:00Z', signing: null },
        // Executed before it: the saldo already holds it.
        { amount: 500, status: 'executed', executed_at: '2025-09-07T09:00:00Z', signing: null },
      ],
    })
    enqueue({ data: company })
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ charge: 15000, balance: 4000, amount: 4999.75 })
    expect(findCalls('payment_orders', 'eq')).toContainEqual(['purpose', 'skattekonto'])
    expect(findCall('payment_orders', 'in')).toEqual([
      'status',
      ['approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed'],
    ])
    expect(findCall('payment_orders', 'select')).toEqual([
      'id, amount, status, requested_execution_date, executed_at, provider_payment_id, provider_status_at, provider_not_found_at, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at, created_at)',
    ])
  })

  it('asks again for a charge whose payment waits for a BankID nobody finished once the signing is past UNANSWERED_SIGNING_MINUTES (crm#1721)', async () => {
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -1000 }],
    })
    enqueue(snapshot(250))
    // The bank could not be read for days, so the sync never let the signing go.
    enqueue({ data: [{ amount: 750, status: 'awaiting_signature', requested_execution_date: '2026-09-11', executed_at: null, signing: signingStarted(UNANSWERED_SIGNING_MINUTES + 1) }] })
    enqueue({ data: company })
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ charge: 1000, balance: 250, amount: 750 })
  })

  it('asks again for the whole shortfall when its payment is one a stopped signing kept at the bank unsigned: it never pays', async () => {
    // A payment made for exactly the shortfall of the next charge. Its BankID
    // ended unsigned and the bank did not confirm the cancel the stop asked
    // for, so the order stays submitted with its payment id in a failed
    // signing (isKeptInStoppedSigning), and Skatteverket still draws on the 12th.
    enqueue({
      data: [
        { transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -18000 },
        { transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -9500 },
      ],
    })
    enqueue(snapshot(20000))
    enqueue({
      data: [
        {
          amount: '7500.00',
          status: 'submitted',
          requested_execution_date: '2026-09-11',
          executed_at: null,
          provider_payment_id: 'pay-1',
          outcome_unknown_at: null,
          batch_id: 'signing-1',
          signing: { status: 'failed', signing_started_at: '2026-08-31T08:00:00Z' },
        },
      ],
    })
    enqueue({ data: [] }) // it was in no other signing before
    enqueue({ data: [] }) // nor with any other payment in this one
    enqueue({ data: company })
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ due: '2026-09-12', charge: 27500, balance: 20000, amount: 7500 })
  })

  it('asks again for the whole shortfall when the bank never let its payment be signed and nobody has signed it since: it is not on its way', async () => {
    // Made for exactly the shortfall yesterday. The bank took the payment and
    // refused to start its BankID, so the order stays submitted with its
    // payment id in a signing nobody is in (isSignableAgain).
    const yesterday = new Date(Date.now() - 18 * 60 * 60_000).toISOString()
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -27500 }],
    })
    enqueue(snapshot(20000))
    enqueue({
      data: [
        {
          amount: '7500.00',
          status: 'submitted',
          requested_execution_date: '2026-09-11',
          executed_at: null,
          provider_payment_id: 'pay-1',
          outcome_unknown_at: null,
          batch_id: 'signing-1',
          signing: { status: 'created', signing_started_at: null, created_at: yesterday },
        },
      ],
    })
    enqueue({ data: [] }) // it was in no other signing before
    enqueue({ data: [] }) // nor with any other payment in this one
    enqueue({ data: company })
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ due: '2026-09-12', charge: 27500, balance: 20000, amount: 7500 })
  })

  describe('a payment the bank calls unsigned that may be signed all the same', () => {
    const seed = (withIt: { data?: unknown; error?: unknown }) => {
      enqueue({ data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -7500 }] })
      enqueue(snapshot(0))
      enqueue({
        data: [
          {
            id: 'order-1',
            amount: '7500.00',
            status: 'submitted',
            requested_execution_date: new Date().toISOString().slice(0, 10),
            executed_at: null,
            provider_payment_id: 'pay-1',
            outcome_unknown_at: null,
            batch_id: 'signing-1',
            signing: { status: 'failed', signing_started_at: '2026-08-31T08:00:00Z' },
          },
        ],
      })
      enqueue({ data: [] }) // it was in no other signing before
      enqueue(withIt)
      enqueue({ data: company })
      enqueue({ data: null })
    }

    it.each([
      ['one that was signed', { signed_at: '2026-09-09T08:00:00Z', provider_not_found_at: null }],
      ['one the bank does not find', { signed_at: null, provider_not_found_at: '2026-09-09T09:00:00Z' }],
    ])('covers its charge beside %s: it may be on its way too', async (_name, beside) => {
      seed({ data: [{ id: 'order-2', batch_id: 'signing-1', status: 'accepted', provider_payment_id: 'pay-2', provider_status_at: '2026-09-09T08:00:00Z', ...beside }] })
      expect(await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)).toBeNull()
    })

    it('is asked for again when that cannot be read, and a payment is never sized by such a read', async () => {
      seed({ error: { message: 'boom' } })
      expect(await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)).toMatchObject({ charge: 7500, amount: 7500 })
      seed({ error: { message: 'boom' } })
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, TODAY, { failClosed: true })).rejects.toThrow()
    })
  })

  it('never asks again for a charge an executed bank payment covers while Skatteverket has not booked its deposit', async () => {
    // Executed an hour ago, before the saldo below was fetched: Skatteverket
    // books the deposit days later, so the saldo still lacks it.
    const executedAt = new Date(Date.now() - 3600_000).toISOString()
    enqueue({
      data: [{ transaktionsdatum: '2026-09-14', forfallodatum: '2026-09-14', belopp_skatteverket: -36012 }],
    })
    enqueue({ data: { value: { saldo: { saldoSkatteverket: 64 }, fetchedAt: Date.now() - 60_000 } } })
    enqueue({ data: [{ amount: '36012.00', status: 'executed', executed_at: executedAt, signing: null }] })
    enqueue({ data: [] }) // no deposit booked yet
    await expect(listSkattekontoPaymentDue(supabase, COMPANY, TODAY)).resolves.toBeNull()
    expect(findCalls('skattekonto_transactions', 'eq')).toContainEqual(['status', 'booked'])
    expect(mockSupabase.from).not.toHaveBeenCalledWith('companies')
  })

  it('asks again once Skatteverket booked the deposit but the saldo still falls short', async () => {
    const executedAt = new Date(Date.now() - 3600_000).toISOString()
    enqueue({
      data: [{ transaktionsdatum: '2026-09-14', forfallodatum: '2026-09-14', belopp_skatteverket: -40000 }],
    })
    enqueue({ data: { value: { saldo: { saldoSkatteverket: 36076 }, fetchedAt: Date.now() - 60_000 } } })
    enqueue({ data: [{ amount: '36012.00', status: 'executed', executed_at: executedAt, signing: null }] })
    enqueue({ data: [{ transaktionsdatum: todayIsoStockholm(), belopp_skatteverket: '36012.00' }] })
    enqueue({ data: company })
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ charge: 40000, balance: 36076, amount: 3924 })
  })

  it('never asks again for a charge a bank payment on its way covers', async () => {
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -1000 }],
    })
    enqueue(snapshot(250))
    enqueue({ data: [{ amount: 750, status: 'submitted', requested_execution_date: '2026-09-11', executed_at: null }] })
    await expect(listSkattekontoPaymentDue(supabase, COMPANY, TODAY)).resolves.toBeNull()
    expect(mockSupabase.from).not.toHaveBeenCalledWith('companies')
  })

  describe('a saldo below zero: a charge already drawn and not paid in', () => {
    // Thursday. The charge was drawn on Monday the 14th, so it left the upcoming list.
    const THURSDAY = '2026-12-17'
    const drawn = (saldo: number, fetched = `${THURSDAY}T05:00:00Z`) => ({
      data: { value: { saldo: { saldoSkatteverket: saldo }, fetchedAt: Date.parse(fetched) } },
    })
    const upcoming = (day: string, amount: number) => ({ transaktionsdatum: day, forfallodatum: day, belopp_skatteverket: -amount })
    /** The reads once something has to be paid in: the company, its number's reader, the OCR resolver's snapshot. */
    const payTo = () => {
      enqueue({ data: company })
      enqueue({ data: company })
      enqueue({ data: null })
    }
    // What a payment on its way covers is read by the clock.
    beforeEach(() => {
      vi.useFakeTimers({ now: Date.parse(`${THURSDAY}T09:00:00Z`), toFake: ['Date'] })
    })
    afterEach(() => {
      bankRows.read = async () => []
      ownOcr.read = async () => null
      vi.useRealTimers()
    })

    it('is asked for today, when no charge is coming', async () => {
      enqueue({ data: [] })
      enqueue(drawn(-3943))
      enqueue({ data: [] }) // nothing booked since
      enqueue({ data: [] }) // no bank payment of the app's own
      payTo()
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toEqual({
        kind: 'negative_balance',
        due: THURSDAY,
        charge: 0,
        balance: -3943,
        amount: 3943,
        count: 0,
        ocr: '1655446688087',
        bankgiro: '5050-1055',
      })
      expect(findCalls('skattekonto_transactions', 'gt')).toContainEqual(['transaktionsdatum', '2026-12-14'])
      expect(findCalls('skattekonto_transactions', 'lte')).toContainEqual(['transaktionsdatum', THURSDAY])
    })

    it('does not wait for next month\'s charge, which is asked for on its own', async () => {
      enqueue({ data: [upcoming('2027-01-12', 1587)] })
      enqueue(drawn(-3943))
      enqueue({ data: [] })
      enqueue({ data: [] })
      payTo()
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toMatchObject({
        kind: 'negative_balance',
        due: THURSDAY,
        amount: 3943,
      })
    })

    it('goes with a charge drawn within days, in one payment', async () => {
      enqueue({ data: [upcoming('2026-12-21', 1587)] })
      enqueue(drawn(-3943))
      enqueue({ data: [] })
      payTo()
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toMatchObject({
        kind: 'charge',
        due: '2026-12-21',
        charge: 1587,
        amount: 5530,
      })
    })

    it('is not asked for the first days: a payment made in time is on its way', async () => {
      enqueue({ data: [] })
      enqueue(drawn(-3943, '2026-12-15T05:00:00Z'))
      enqueue({ data: [{ transaktionsdatum: '2026-12-14', belopp_skatteverket: -3943 }] })
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, '2026-12-15')).resolves.toBeNull()
      expect(mockSupabase.from).not.toHaveBeenCalledWith('payment_orders')
    })

    it('is not asked for by an old saldo, nor for a few kronor, and then no row is read', async () => {
      enqueue({ data: [] })
      enqueue(drawn(-3943, '2026-12-13T05:00:00Z'))
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
      enqueue({ data: [] })
      enqueue(drawn(-42))
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
      expect(findCalls('skattekonto_transactions', 'gt')).toEqual([])
    })

    /** A payment made through the app that the bank pays on `day`. */
    const onItsWay = (amount: number, day = THURSDAY) => ({
      data: [{ amount, status: 'accepted', requested_execution_date: day, executed_at: null, provider_payment_id: 'p1', signing: null }],
    })

    it('is not asked for again once a payment through the bank is on its way, whatever its day', async () => {
      enqueue({ data: [] })
      enqueue(drawn(-3943))
      enqueue({ data: [] })
      enqueue(onItsWay(3943, '2026-12-30'))
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
    })

    describe('with next month\'s charge listed', () => {
      const asked = async (payments: { data: unknown[] }) => {
        enqueue({ data: [upcoming('2027-01-12', 40000)] })
        enqueue(drawn(-3943))
        enqueue({ data: [] })
        enqueue(payments)
        payTo()
        return listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)
      }

      it('is not answered by the charge\'s own payment, signed ahead', async () => {
        expect(await asked(onItsWay(40000, '2027-01-11'))).toMatchObject({ kind: 'negative_balance', amount: 3943 })
      })

      it('is answered by a payment signed for the charge and the debt together: nothing is asked for twice', async () => {
        expect(await asked(onItsWay(43943, '2027-01-11'))).toBeNull()
      })

      it('is answered in part by a payment that leaves some of both', async () => {
        expect(await asked(onItsWay(42000, '2027-01-11'))).toMatchObject({ kind: 'negative_balance', amount: 1943 })
      })

      it('is answered by a payment on any day before the charge\'s own: the charge is asked for alone', async () => {
        expect(await asked(onItsWay(3943, '2026-12-30'))).toMatchObject({ kind: 'charge', due: '2027-01-12', amount: 40000 })
        expect(await asked(onItsWay(3943, '2027-01-08'))).toMatchObject({ kind: 'charge', amount: 40000 })
      })
    })

    it('is not asked for again once it left the bank outside the app, until Skatteverket books the deposit', async () => {
      bankRows.read = async () => [
        { date: '2026-12-16', amount: -3943, merchant_name: null, original_description: 'OCR 123', description: 'OCR 123', counterparty_account: '5050-1055' },
      ]
      enqueue({ data: [] })
      enqueue(drawn(-3943))
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: [] }) // no deposit booked yet
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
    })

    it("knows such a payment by the company's own OCR alone", async () => {
      bankRows.read = async () => [
        { date: '2026-12-16', amount: -3943, merchant_name: null, original_description: '1655446688087', description: '1655446688087', counterparty_account: null },
      ]
      ownOcr.read = async () => '1655446688087'
      enqueue({ data: [] })
      enqueue(drawn(-3943))
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: [] }) // no deposit booked yet
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
    })

    it('still knows one by its name when the OCR cannot be read, unless a payment is sized by it', async () => {
      const due = (options?: { failClosed: true }) => {
        bankRows.read = async () => [
          { date: '2026-12-16', amount: -3943, merchant_name: null, original_description: 'SKATTEVERKET', description: 'SKATTEVERKET', counterparty_account: null },
        ]
        ownOcr.read = async () => {
          throw new Error('timeout')
        }
        enqueue({ data: [] })
        enqueue(drawn(-3943))
        enqueue({ data: [] })
        enqueue({ data: [] })
        enqueue({ data: [] }) // no deposit booked yet
        return listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY, options)
      }
      await expect(due()).resolves.toBeNull()
      await expect(due({ failClosed: true })).rejects.toThrow()
    })

    it('leaves the coming charge alone to ask for once the debt left the bank outside the app', async () => {
      const left = async (amount: number) => {
        bankRows.read = async () => [
          { date: '2026-12-16', amount: -amount, merchant_name: null, original_description: 'SKATTEVERKET', description: 'SKATTEVERKET', counterparty_account: null },
        ]
        enqueue({ data: [upcoming('2027-01-12', 40000)] })
        enqueue(drawn(-3943))
        enqueue({ data: [] })
        enqueue({ data: [] })
        enqueue({ data: [] }) // no deposit booked yet
        payTo()
        return listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)
      }
      expect(await left(3943)).toMatchObject({ kind: 'charge', amount: 40000 })
      // The owner's private tax, from the company's account: it never takes the charge with it.
      expect(await left(25000)).toMatchObject({ kind: 'charge', amount: 40000 })
    })

    it('asks for what a part payment leaves, and for nothing when that is a few kronor', async () => {
      enqueue({ data: [] })
      enqueue(drawn(-3943))
      enqueue({ data: [] })
      enqueue(onItsWay(3000))
      payTo()
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toMatchObject({ kind: 'negative_balance', amount: 943 })
      enqueue({ data: [] })
      enqueue(drawn(-3943))
      enqueue({ data: [] })
      enqueue(onItsWay(3900))
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
    })

    it('asks for the older debt alone when a charge was drawn yesterday, and paying that clears it', async () => {
      const yesterday = { data: [{ transaktionsdatum: '2026-12-16', belopp_skatteverket: -10000 }] }
      enqueue({ data: [] })
      enqueue(drawn(-15000))
      enqueue(yesterday)
      enqueue({ data: [] })
      payTo()
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toMatchObject({ balance: -15000, amount: 5000 })
      enqueue({ data: [] })
      enqueue(drawn(-15000))
      enqueue(yesterday)
      enqueue(onItsWay(5000))
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
    })

    it('asks for the next charge as before once the debt is on its way', async () => {
      enqueue({ data: [upcoming('2027-01-12', 1587)] })
      enqueue(drawn(-3943))
      enqueue({ data: [] })
      enqueue(onItsWay(3943))
      payTo()
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toMatchObject({ kind: 'charge', due: '2027-01-12', amount: 1587 })
    })

    it('reads no bank row for a coming charge: one may pay another skattekonto, and would hide the charge', async () => {
      bankRows.read = async () => {
        throw new Error('not for a charge')
      }
      enqueue({ data: [upcoming('2026-12-28', 8000)] })
      enqueue(drawn(0))
      enqueue({ data: [] })
      payTo()
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY, { failClosed: true })).resolves.toMatchObject({ kind: 'charge', amount: 8000 })
    })

    it('never asks for a day that puts money in: the next day that draws is the next charge', async () => {
      const back = { transaktionsdatum: '2026-12-21', forfallodatum: '2026-12-21', belopp_skatteverket: 20000 }
      enqueue({ data: [back] })
      enqueue(drawn(500))
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
      // It is on the account when the next charge is drawn, and pays for it.
      enqueue({ data: [back, upcoming('2027-01-12', 1587)] })
      enqueue(drawn(500))
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
      enqueue({ data: [back, upcoming('2027-01-12', 21587)] })
      enqueue(drawn(500))
      enqueue({ data: [] })
      payTo()
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toMatchObject({ kind: 'charge', due: '2027-01-12', charge: 21587, amount: 1087 })
    })

    it('asks as it always has by a saldo some days old: no debt, and no bank row read', async () => {
      bankRows.read = async () => {
        throw new Error('not for an old saldo')
      }
      enqueue({ data: [upcoming('2027-01-12', 1587)] })
      enqueue(drawn(-3943, '2026-12-13T05:00:00Z'))
      enqueue({ data: [] })
      payTo()
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY, { failClosed: true })).resolves.toMatchObject({
        kind: 'charge',
        due: '2027-01-12',
        amount: 5530,
      })
    })

    it('reads no deposit later than the saldo: that saldo does not hold it', async () => {
      enqueue({ data: [] })
      enqueue(drawn(-3943, '2026-12-15T05:00:00Z'))
      enqueue({ data: [] })
      enqueue({ data: [{ amount: 3943, status: 'executed', requested_execution_date: '2026-12-14', executed_at: '2026-12-14T07:00:00Z', provider_payment_id: 'p1', signing: null }] })
      enqueue({ data: [] })
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
      expect(findCalls('skattekonto_transactions', 'gt')).toContainEqual(['belopp_skatteverket', 0])
      // Both reads of booked rows stop at the saldo's day: the debt's and the deposits'.
      expect(findCalls('skattekonto_transactions', 'lte')).toEqual([
        ['transaktionsdatum', '2026-12-15'],
        ['transaktionsdatum', '2026-12-15'],
      ])
    })

    it('says nothing when the rows cannot be read, and throws where a payment is sized by it', async () => {
      enqueue({ data: [] })
      enqueue(drawn(-3943))
      enqueue({ data: null, error: { message: 'timeout' } })
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY)).resolves.toBeNull()
      enqueue({ data: [] })
      enqueue(drawn(-3943))
      enqueue({ data: null, error: { message: 'timeout' } })
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY, { failClosed: true })).rejects.toThrow()
    })

    it('throws when the bank rows cannot be read and a payment is sized by them', async () => {
      bankRows.read = async () => {
        throw new Error('timeout')
      }
      enqueue({ data: [] })
      enqueue(drawn(-3943))
      enqueue({ data: [] })
      enqueue({ data: [] })
      await expect(listSkattekontoPaymentDue(supabase, COMPANY, THURSDAY, { failClosed: true })).rejects.toThrow()
    })
  })

  describe('a bank payment that goes out on a later day than the charge is due', () => {
    // Made-up figures: the 14 December charge is an employer contribution
    // and the preliminary tax, and the company has already signed January's
    // employer contribution, of the same amount, for 14 January.
    const december = {
      data: [
        { transaktionsdatum: '2026-12-14', forfallodatum: '2026-12-14', belopp_skatteverket: -1800 },
        { transaktionsdatum: '2026-12-14', forfallodatum: '2026-12-14', belopp_skatteverket: -12400 },
      ],
    }
    const payment = (day: string) => ({
      data: [{ amount: '1800.00', status: 'accepted', executed_at: null, requested_execution_date: day, signing: { status: 'signed', signing_started_at: '2026-12-04T09:00:00Z' } }],
    })
    const at = (iso: string) => vi.useFakeTimers({ now: new Date(iso), toFake: ['Date'] })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('does not cover it: the whole shortfall is asked for', async () => {
      at('2026-12-10T13:00:00Z')
      enqueue(december)
      enqueue(snapshot(900))
      enqueue(payment('2027-01-14'))
      enqueue({ data: company })
      enqueue({ data: null })
      const due = await listSkattekontoPaymentDue(supabase, COMPANY, '2026-12-10')
      expect(due).toMatchObject({ due: '2026-12-14', charge: 14200, balance: 900, amount: 13300 })
      expect(String(findCall('payment_orders', 'select')?.[0])).toContain('requested_execution_date')
    })

    it('covers it when the bank executes it on the due date or before', async () => {
      at('2026-12-10T13:00:00Z')
      for (const day of ['2026-12-11', '2026-12-14']) {
        enqueue(december)
        enqueue(snapshot(900))
        enqueue(payment(day))
        enqueue({ data: company })
        enqueue({ data: company }) // company_settings: the number's reader
        enqueue({ data: null })
        expect(await listSkattekontoPaymentDue(supabase, COMPANY, '2026-12-10'), day).toMatchObject({ amount: 11500 })
      }
    })
  })

  it('without a snapshot counts the payments on their way but no executed one', async () => {
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -2500 }],
    })
    enqueue({ data: null })
    enqueue({
      data: [
        { amount: 1000, status: 'accepted', requested_execution_date: '2026-09-11', executed_at: null },
        { amount: 2500, status: 'executed', executed_at: '2026-09-07T09:00:00Z' },
      ],
    })
    enqueue({ data: company })
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ charge: 2500, balance: null, amount: 1500 })
  })

  it('keeps the whole shortfall when the payments cannot be read', async () => {
    enqueue({
      data: [{ transaktionsdatum: '2026-09-12', forfallodatum: '2026-09-12', belopp_skatteverket: -1000 }],
    })
    enqueue(snapshot(0))
    enqueue({ error: { message: 'boom' } })
    enqueue({ data: company })
    enqueue({ data: null })
    const due = await listSkattekontoPaymentDue(supabase, COMPANY, TODAY)
    expect(due).toMatchObject({ amount: 1000 })
  })
})

describe('countUnclassifiedDocuments', () => {
  beforeEach(() => reset())

  it('asks only about documents uploaded in the last REVIEW_RECENT_DAYS days: typed history is not a to-do', async () => {
    enqueue({ count: 2 })
    expect(await countUnclassifiedDocuments(supabase, COMPANY)).toBe(2)
    const since = findCall('document_classifications', 'gte') as [string, string] | undefined
    expect(since?.[0]).toBe('document_attachments.created_at')
    const days = (Date.now() - new Date(since![1]).getTime()) / 86_400_000
    expect(Math.round(days)).toBe(REVIEW_RECENT_DAYS)
    expect(findCalls('document_classifications', 'is')).toEqual(expect.arrayContaining([['document_attachments.journal_entry_id', null]]))
    expect(findCalls('document_classifications', 'eq')).toEqual(expect.arrayContaining([['document_attachments.admission_state', 'admitted']]))
  })

  // The receipt of an expense an employee sent in is decided under Utlägg while its report is open
  // (lib/documents/expense-report-hold.ts): Dokument asks about it in neither queue.
  it('leaves out the receipts open employee expense reports hold', async () => {
    enqueue({ count: 3 })
    enqueue({ data: [{ document_id: 'doc-held' }] }) // the open reports' receipts
    enqueue({ count: 1 }) // the queue among them
    expect(await countUnclassifiedDocuments(supabase, COMPANY)).toBe(2)
    expect(findCall('employee_expense_reports', 'in')).toEqual(['status', ['pending', 'approving']])
    expect(findCalls('document_classifications', 'in')).toEqual([['document_id', ['doc-held']]])
  })

  it('reads no expense reports for an empty queue, and counts it whole when that read fails', async () => {
    enqueue({ count: 0 })
    expect(await countUnclassifiedDocuments(supabase, COMPANY)).toBe(0)
    expect(findCall('employee_expense_reports', 'select')).toBeUndefined()

    reset()
    enqueue({ count: 2 })
    enqueue({ error: { code: '57014', message: 'statement timeout' } })
    expect(await countUnclassifiedDocuments(supabase, COMPANY)).toBe(2)
  })
})

describe('countHeldDocuments', () => {
  beforeEach(() => reset())

  it('counts the documents held at the door, without the receipts open employee expense reports hold', async () => {
    enqueue({ count: 2 })
    enqueue({ data: [{ document_id: 'doc-held' }] })
    enqueue({ count: 2 })
    expect(await countHeldDocuments(supabase, COMPANY)).toBe(0)
    expect(findCalls('document_attachments', 'eq')).toEqual(expect.arrayContaining([['admission_state', 'held']]))
    expect(findCalls('document_attachments', 'in')).toEqual([['id', ['doc-held']]])
  })

  it('counts the queue as it is when no expense report holds a receipt', async () => {
    enqueue({ count: 4 })
    enqueue({ data: [] })
    expect(await countHeldDocuments(supabase, COMPANY)).toBe(4)
  })
})


describe('countFailedPeppolDeliveries', () => {
  beforeEach(() => reset())

  it('counts the ids the membership-checked SQL function returns on the session client', async () => {
    enqueue({ data: ['inv-1', 'inv-2'] })
    await expect(countFailedPeppolDeliveries(supabase, COMPANY)).resolves.toBe(2)
    expect(mockSupabase.rpc).toHaveBeenCalledWith('peppol_failed_invoice_ids', expect.objectContaining({ p_company_id: COMPANY }))
    // No table read: peppol_deliveries is not granted to authenticated.
    expect(mockSupabase.from).not.toHaveBeenCalled()
  })

  it('soft-fails to 0 on query error', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(countFailedPeppolDeliveries(supabase, COMPANY)).resolves.toBe(0)
  })
})
