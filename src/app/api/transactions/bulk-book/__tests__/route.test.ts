import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  createMockRequest,
  createMockRouteParams,
  parseJsonResponse,
  createQueuedMockSupabase,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()
// Whether the underlag is booked already (lib/operations/booked-invoice-warning.ts,
// tested there): here only that the door asks and obeys.
const bookedInvoiceWarningsMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []))
vi.mock('@/lib/operations/booked-invoice-warning', () => ({
  bookedInvoiceWarnings: (...args: unknown[]) => bookedInvoiceWarningsMock(...args),
}))
// suggestion_log is recorded around every booking; its own reads and writes
// are covered in lib/suggestion-log, not by this file's queued client.
// Booking review rules (accounted#130): none unless a test sets them.
const blockRules = vi.hoisted(() => ({ list: [] as unknown[] }))
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: vi.fn(async () => blockRules.list),
}))
vi.mock('@/lib/suggestion-log/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: vi.fn(async (_supabase: unknown, companyId: string) => ({ companyId, byTransaction: new Map() })),
  recordDecisions: vi.fn(async () => undefined),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/events/bus', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue(undefined) },
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

// applyTemplate is the pure ratio/VAT expander used by the route. The
// route test stubs it so we don't need a real template object.
// The company's skattekonto account (PH 175): read only for a system
// template that names 1630.
vi.mock('@/lib/skatteverket/skattekonto-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-account')>()),
  resolveSkattekontoAccount: vi.fn(async () => '1630'),
}))

vi.mock('@/lib/bookkeeping/template-library', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/template-library')>()),
  applyTemplate: vi.fn(),
}))

// Stubbed so the queued mock stays aligned with the route's own
// queries; the helper's behaviour is covered in
// lib/transactions/__tests__/inbox-underlag.test.ts.
vi.mock('@/lib/transactions/inbox-underlag', () => ({
  propagateUnderlagForBookedTransaction: vi.fn().mockResolvedValue(undefined),
}))

// A row linked onto an existing verifikat teaches its bank text (crm#1746);
// the learner is tested in lib/transactions/__tests__/link-learning.test.ts.
vi.mock('@/lib/transactions/link-learning', () => ({
  learnFromBankLink: vi.fn().mockResolvedValue({ outcome: 'learned' }),
}))

// The verifikat's other bank-fed accounts meet their open rows after the
// booking; the helper is tested in lib/reconciliation/__tests__/voucher-bank-link.test.ts.
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOtherAccountRows: vi.fn().mockResolvedValue({ linked: 0, suggested: 0 }),
}))

// The booking-time duplicate guard runs several queries of its own per tx;
// stubbing it keeps the queued supabase mock aligned with the route's queries.
// Detection behaviour is covered in
// lib/transactions/__tests__/booking-duplicate-detection.test.ts.
vi.mock('@/lib/transactions/booking-duplicate-detection', () => ({
  detectBookingDuplicate: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: vi.fn().mockResolvedValue(undefined),
}))
// The company's VAT account classification, read by the importmoms guard
// (lib/bookkeeping/import-vat-base.ts, tested there) only when a line can
// carry importmoms: the BAS map alone here.
vi.mock('@/lib/reports/vat-revenue-accounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/vat-revenue-accounts')>()),
  fetchDynamicVatAccounts: vi.fn(async () => ({
    accounts: [], mappingByAccount: new Map(), explicitAccounts: new Set(),
    rateByAccount: new Map(), staticRateByAccount: new Map(),
    rcBasisRateByAccount: new Map(), unconfiguredRevenueAccounts: new Map(),
    unconfiguredVatAccounts: new Map(),
  })),
}))

// The filed-momsperiod question reads the rows and dry-runs the booking
// (lib/transactions/filed-vat-bulk-book.ts, tested there and through the real
// dry run in its chain test). Stubbed, so the queued client stays aligned
// with the booking's own queries: no question unless a test sets one.
const filedVat = vi.hoisted(() => ({ filedPeriodBulkBookWarning: vi.fn() }))
vi.mock('@/lib/transactions/filed-vat-bulk-book', () => filedVat)
// The question about rows dated after today reads the rows
// (lib/transactions/dated-ahead-booking.ts, tested there): stubbed the same
// way, no question unless a test sets one.
const datedAhead = vi.hoisted(() => ({ bulkBookDatedAheadWarning: vi.fn() }))
vi.mock('@/lib/transactions/dated-ahead-booking', () => datedAhead)
// The question about the moms on leasing or hiring a personbil reads the
// template and dry-runs the booking (lib/transactions/personbil-vat-booking.ts,
// tested there): stubbed the same way.
const personbil = vi.hoisted(() => ({ personbilVatBulkBookWarning: vi.fn() }))
vi.mock('@/lib/transactions/personbil-vat-booking', () => personbil)

import { POST } from '../route'
import { eventBus } from '@/lib/events/bus'
import { applyTemplate } from '@/lib/bookkeeping/template-library'
import { resolveSkattekontoAccount } from '@/lib/skatteverket/skattekonto-account'
import { propagateUnderlagForBookedTransaction } from '@/lib/transactions/inbox-underlag'
import { learnFromBankLink } from '@/lib/transactions/link-learning'
import { detectBookingDuplicate } from '@/lib/transactions/booking-duplicate-detection'
import { linkOtherAccountRows } from '@/lib/reconciliation/voucher-bank-link'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import { recordDecisions } from '@/lib/suggestion-log/record'

const TX1 = '11111111-1111-4111-8111-111111111111'
const TX2 = '22222222-2222-4222-8222-222222222222'
const TPL = '33333333-3333-4333-8333-333333333333'
const JE = '44444444-4444-4444-8444-444444444444'

describe('POST /api/transactions/bulk-book', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    blockRules.list = []
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
  })

  // accounted#130 step 2: a row a booking review rule matches is booked on
  // its own from its review, never in a samlingsverifikat.
  it('refuses a samlingsverifikat with a row a booking review rule matches, before the RPC', async () => {
    const rule = {
      id: 'r-1', rule_id: 'r-1', version: 1, accounts: ['3001'], counterparty_key: 'kund', counterparty_label: 'Kund AB',
      amount_from_sek: 150, vat_treatment: null, note: null, valid_from: '2026-10-29T00:00:00Z', created_by: 'u-1',
      created_at: '2026-10-29T00:00:00Z', revoked_at: null, revoked_by: null, revoked_reason: null,
    }
    blockRules.list = [rule]
    try {
      enqueue({
        data: [
          { id: TX1, amount: 100, currency: 'SEK', description: 'Insättning', merchant_name: 'Kund AB', date: '2026-06-05' },
          { id: TX2, amount: 200, currency: 'SEK', description: 'Insättning', merchant_name: 'Kund AB', date: '2026-06-05' },
        ],
        error: null,
      })
      enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
      enqueue({ data: [{ account_number: '1930' }, { account_number: '3001' }], error: null })
      enqueue({ data: [], error: null })
      const response = await POST(
        createMockRequest('/api/transactions/bulk-book', {
          method: 'POST',
          body: {
            tx_ids: [TX1, TX2],
            entry_description: 'Samlingsverifikation',
            manual_lines: [
              { account_number: '1930', debit_amount: 300, credit_amount: 0, currency: 'SEK' },
              { account_number: '3001', debit_amount: 0, credit_amount: 300, currency: 'SEK' },
            ],
          },
        }),
        createMockRouteParams({}),
      )
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { transaction_ids: string[] } } }>(response)
      expect(status, JSON.stringify(body)).toBe(409)
      expect(body.error.code).toBe('BOOKING_REVIEW_BULK_REFUSED')
      expect(body.error.details.transaction_ids).toEqual([TX2])
      expect(mockSupabase.rpc).not.toHaveBeenCalledWith('bulk_book_transactions', expect.anything())
    } finally {
      blockRules.list = []
    }
  })

  it('returns 401 when unauthenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1], existing_journal_entry_id: JE },
    })
    const response = await POST(request)
    expect(response.status).toBe(401)
  })

  it('returns 400 when neither template_id nor existing_journal_entry_id is set', async () => {
    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1] },
    })
    const response = await POST(request)
    expect(response.status).toBe(400)
  })

  it('returns 400 when both template_id and existing_journal_entry_id are set', async () => {
    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: {
        tx_ids: [TX1],
        template_id: TPL,
        existing_journal_entry_id: JE,
        mode: 'one_line_per_tx',
        entry_description: 'Test',
      },
    })
    const response = await POST(request)
    expect(response.status).toBe(400)
  })

  it('link path passes through to RPC and returns the success envelope', async () => {
    // Currency gate tx fetch (hoisted: runs on every path).
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-06-05' },
        { id: TX2, amount: 200, currency: 'SEK', description: 'Swish 2', date: '2026-06-05' },
      ],
      error: null,
    })
    // RPC returns the link-existing happy path.
    enqueue({
      data: {
        ok: true,
        mode: 'link_existing',
        journal_entry_id: JE,
        voucher_series: 'A',
        voucher_number: 12,
        linked_tx_count: 2,
        tx_sum: 300,
      },
      error: null,
    })
    // Event re-fetch (empty is fine for the test).
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: {
        tx_ids: [TX1, TX2],
        existing_journal_entry_id: JE,
      },
    })
    const response = await POST(request)
    const { status, body } = await parseJsonResponse<{
      data: { mode: string; journal_entry_id: string; linked_tx_count: number }
    }>(response)
    expect(status).toBe(200)
    expect(body.data.mode).toBe('link_existing')
    expect(body.data.journal_entry_id).toBe(JE)
    expect(body.data.linked_tx_count).toBe(2)
    // Linking posts no new verifikat: nothing to announce as committed.
    expect(eventBus.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'journal_entry.committed' }))
    // Every booked tx gets its matched inbox items completed against the
    // samlingsverifikat (underlag link + consumed stamp).
    expect(propagateUnderlagForBookedTransaction).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      TX1,
      JE,
    )
    expect(propagateUnderlagForBookedTransaction).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      TX2,
      JE,
    )
    // Two rows on one verifikat are a samlingsverifikat: nothing is learned (crm#1746).
    expect(learnFromBankLink).not.toHaveBeenCalled()
  })

  it('one row linked onto an existing verifikat teaches its bank text from it, at once (crm#1746)', async () => {
    enqueue({
      data: [{ id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-06-05' }],
      error: null,
    })
    enqueue({
      data: { ok: true, mode: 'link_existing', journal_entry_id: JE, voucher_series: 'A', voucher_number: 12, linked_tx_count: 1, tx_sum: 100 },
      error: null,
    })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1], existing_journal_entry_id: JE },
    })
    const response = await POST(request, createMockRouteParams({}))

    expect(response.status).toBe(200)
    expect(learnFromBankLink).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      { transactionId: TX1, journalEntryId: JE },
      'explicit',
    )
  })

  // Who decided: the RPC hands these to commit_journal_entry, so the
  // samlingsverifikat records the signed-in user and bulk_accept
  // (migration 20261011140000). Before, it recorded neither.
  it('hands bulk_accept and the signed-in user to the RPC', async () => {
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-06-05' },
        { id: TX2, amount: 200, currency: 'SEK', description: 'Swish 2', date: '2026-06-05' },
      ],
      error: null,
    })
    enqueue({
      data: { ok: true, mode: 'link_existing', journal_entry_id: JE, linked_tx_count: 2, tx_sum: 300 },
      error: null,
    })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request, createMockRouteParams({}))

    expect(response.status).toBe(200)
    expect(mockSupabase.rpc).toHaveBeenCalledWith(
      'bulk_book_transactions',
      expect.objectContaining({
        p_commit_method: 'bulk_accept',
        p_actor_type: 'user',
        p_actor_label: null,
      }),
    )
  })

  it('create-new path fetches template, expands per mode, and calls RPC', async () => {
    // Tx fetch (hoisted for the currency gate): 2 incomes totalling 300.
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-06-05' },
        { id: TX2, amount: 200, currency: 'SEK', description: 'Swish 2', date: '2026-06-05' },
      ],
      error: null,
    })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    // Template fetch.
    enqueue({
      data: {
        id: TPL,
        name: 'Försäljning 25%',
        lines: [
          { account: '1930', label: 'Bank', side: 'debit', type: 'settlement' },
          { account: '3001', label: 'Försäljning', side: 'credit', type: 'business', ratio: 0.8 },
          { account: '2611', label: 'Utg moms 25%', side: 'credit', type: 'vat', vat_rate: 0.25 },
        ],
        is_active: true,
        // The service re-applies the btl_select visibility rule (the v1 door
        // runs as the service role), so the fixture carries its owner.
        is_system: true,
      },
      error: null,
    })

    enqueue({
      data: [
        { account_number: '1930', is_active: true },
        { account_number: '2611', is_active: true },
        { account_number: '3001', is_active: true },
      ],
      error: null,
    }) // chart_of_accounts: the template's accounts are active

    // applyTemplate stub: return a balanced 3-line set per call.
    vi.mocked(applyTemplate).mockImplementation((_lines, total) => [
      { account_number: '1930', debit_amount: String(total), credit_amount: '', line_description: 'Bank' },
      { account_number: '3001', debit_amount: '', credit_amount: String(total * 0.8), line_description: 'Försäljning' },
      { account_number: '2611', debit_amount: '', credit_amount: String(total * 0.2), line_description: 'Utg moms 25%' },
    ])

    // Account dimension rules pre-check (PR10) - none configured.
    enqueue({ data: [], error: null })
    // RPC returns happy path.
    enqueue({
      data: {
        ok: true,
        mode: 'create_new',
        journal_entry_id: JE,
        voucher_series: 'A',
        voucher_number: 13,
        linked_tx_count: 2,
        tx_sum: 300,
      },
      error: null,
    })
    // The engine door reloads the posted samlingsverifikat for the event.
    const posted = { id: JE, company_id: 'company-1', status: 'posted', voucher_series: 'A', voucher_number: 13, lines: [] }
    enqueue({ data: posted, error: null })
    // Event re-fetch.
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: {
        tx_ids: [TX1, TX2],
        template_id: TPL,
        mode: 'one_line_per_tx',
        entry_description: 'Samlingsverifikation 2026-06-05',
      },
    })
    const response = await POST(request)
    const { status, body } = await parseJsonResponse<{
      data: { mode: string; journal_entry_id: string }
    }>(response)
    expect(status).toBe(200)
    expect(body.data.mode).toBe('create_new')
    expect(body.data.journal_entry_id).toBe(JE)
    // Template expansion was invoked once per tx in one_line_per_tx mode.
    expect(vi.mocked(applyTemplate)).toHaveBeenCalledTimes(2)
    // The new samlingsverifikat is announced like any engine commit, so
    // webhook subscribers and the event log hear about it.
    expect(eventBus.emit).toHaveBeenCalledWith({
      type: 'journal_entry.committed',
      payload: { entry: posted, userId: 'user-1', companyId: 'company-1' },
    })
    // Its lines on other bank-fed accounts meet their open rows, the rows'
    // own ledger (one per row) left out.
    expect(vi.mocked(linkOtherAccountRows)).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'user-1',
      expect.objectContaining({ journalEntryId: JE, entryDate: '2026-06-05' }),
      ['1930', '1930'], expect.anything(),
    )
  })

  it('books a system skattekonto template on 2012 for a firm that runs the skattekonto there (PH 175)', async () => {
    vi.mocked(resolveSkattekontoAccount).mockResolvedValueOnce('2012')
    enqueue({
      data: [{ id: TX1, amount: -3000, currency: 'SEK', description: 'Skatteverket', date: '2026-06-05' }],
      error: null,
    })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({
      data: {
        id: TPL,
        name: 'Insättning skattekonto',
        lines: [
          { account: '1630', label: 'Skattekonto', side: 'debit', type: 'business', ratio: 1 },
          { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1 },
        ],
        is_active: true,
        is_system: true,
      },
      error: null,
    })
    vi.mocked(applyTemplate).mockImplementation((_lines, total) => [
      { account_number: '2012', debit_amount: String(total), credit_amount: '', line_description: 'Skattekonto' },
      { account_number: '1930', debit_amount: '', credit_amount: String(total), line_description: 'Bank' },
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: { ok: true, mode: 'create_new', journal_entry_id: JE, voucher_series: 'A', voucher_number: 14, linked_tx_count: 1, tx_sum: -3000 }, error: null })
    enqueue({ data: { id: JE, company_id: 'company-1', status: 'posted', voucher_series: 'A', voucher_number: 14, lines: [] }, error: null })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1], template_id: TPL, mode: 'sum_per_account', entry_description: 'Skattekonto juni' },
    })
    await POST(request, { params: Promise.resolve({}) })
    const [lines] = vi.mocked(applyTemplate).mock.calls[0]
    expect(lines.map((l) => l.account)).toEqual(['2012', '1930'])
    expect(resolveSkattekontoAccount).toHaveBeenCalledTimes(1)
  })

  it('maps RPC structured failure code to errorResponseFromCode', async () => {
    // Currency gate tx fetch.
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-06-05' },
        { id: TX2, amount: 200, currency: 'SEK', description: 'Swish 2', date: '2026-06-06' },
      ],
      error: null,
    })
    enqueue({
      data: { ok: false, code: 'BULK_BOOK_DATE_MISMATCH', details: { expected: '2026-06-05', got: '2026-06-06' } },
      error: null,
    })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('BULK_BOOK_DATE_MISMATCH')
  })

  // GitHub #3507: rows linked to a verifikat whose bank leg another row
  // already settled are refused by the RPC with the single doors' code, and
  // answered with their message naming the verifikat.
  it('answers a link refused for a consumed bank leg with 409 VOUCHER_BANK_LEG_CONSUMED and the Swedish message', async () => {
    enqueue({
      data: [
        { id: TX1, amount: -1400, currency: 'SEK', description: 'Hyra del 1', date: '2026-07-03' },
        { id: TX2, amount: -1400, currency: 'SEK', description: 'Hyra del 2', date: '2026-07-03' },
      ],
      error: null,
    })
    enqueue({
      data: {
        ok: false,
        code: 'VOUCHER_BANK_LEG_CONSUMED',
        details: {
          journal_entry_id: JE,
          voucher_series: 'A',
          voucher_number: 12,
          account: '1930',
          tx_sum: -2800,
          booked: -2800,
          held: -2800,
          remaining: 0,
        },
      },
      error: null,
    })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)
    expect(status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_BANK_LEG_CONSUMED')
    expect(body.error.message).toBe(
      'Verifikat A-12 bokför -2800 på 1930, och -2800 av det är redan kopplat till andra transaktioner (kvar: 0). ' +
        'De 2 transaktionerna på sammanlagt -2800 ryms inte i verifikatet. Är de egna affärshändelser, bokför dem som egna verifikat. ' +
        'Är den andra kopplingen fel, koppla från den transaktionen först.',
    )
    // Nothing was linked: no row is announced as reconciled.
    expect(eventBus.emit).not.toHaveBeenCalled()
    expect(propagateUnderlagForBookedTransaction).not.toHaveBeenCalled()
  })
})

/**
 * Mixed-currency guard (BFL 4 kap 6 §: one redovisningsvaluta). A
 * samlingsverifikation spanning SEK and EUR has no representable single
 * belopp, so all three request shapes must refuse it with the SAME code the
 * MCP twin uses. Before this, only the template branch checked; manual_lines
 * and existing_journal_entry_id went straight to the RPC, which summed
 * 100 EUR + 100 SEK into the scalar 200.
 */
describe('POST /api/transactions/bulk-book: mixed-currency guard', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  const MIXED_TXS = [
    { id: TX1, amount: 100, currency: 'SEK', description: 'Swish', date: '2026-06-05' },
    { id: TX2, amount: 100, currency: 'EUR', description: 'Stripe', date: '2026-06-05' },
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('refuses a mixed-currency selection on the template branch', async () => {
    enqueue({ data: MIXED_TXS, error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: {
        tx_ids: [TX1, TX2],
        template_id: TPL,
        mode: 'sum_per_account',
        entry_description: 'Samlingsverifikation',
      },
    })
    const response = await POST(request)
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { currencies?: string[] } }
    }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('BULK_BOOK_MIXED_CURRENCY')
  })

  it('refuses a mixed-currency selection on the manual_lines branch', async () => {
    enqueue({ data: MIXED_TXS, error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: {
        tx_ids: [TX1, TX2],
        entry_description: 'Samlingsverifikation',
        manual_lines: [
          { account_number: '1930', debit_amount: 200, credit_amount: 0, currency: 'SEK' },
          { account_number: '3001', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
        ],
      },
    })
    const response = await POST(request)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('BULK_BOOK_MIXED_CURRENCY')
    // Refused before the RPC: the chart-of-accounts lookup never ran either.
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  it('refuses a mixed-currency selection on the existing_journal_entry_id branch', async () => {
    enqueue({ data: MIXED_TXS, error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('BULK_BOOK_MIXED_CURRENCY')
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  it('refuses a homogeneous non-SEK selection with BULK_BOOK_FOREIGN_CURRENCY', async () => {
    // Same currency throughout, but not kronor: the RPC would write the
    // foreign magnitudes into the always-SEK debit/credit columns, so the
    // route refuses before the RPC just like the mixed-currency case.
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'EUR', description: 'Stripe 1', date: '2026-06-05' },
        { id: TX2, amount: 200, currency: 'EUR', description: 'Stripe 2', date: '2026-06-05' },
      ],
      error: null,
    })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: {
        tx_ids: [TX1, TX2],
        entry_description: 'Samlingsverifikation',
        manual_lines: [
          { account_number: '1930', debit_amount: 300, credit_amount: 0, currency: 'EUR' },
          { account_number: '3001', debit_amount: 0, credit_amount: 300, currency: 'EUR' },
        ],
      },
    })
    const response = await POST(request)
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { currency?: string } }
    }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('BULK_BOOK_FOREIGN_CURRENCY')
    expect(body.error.details?.currency).toBe('EUR')
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  it('links a homogeneous non-SEK selection to a posted verifikat through the RPC, which measures it in that currency', async () => {
    // A link posts no line, so no rate is needed: the RPC measures the rows
    // against the verifikat's lines in USD (amount_in_currency).
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'USD', description: 'Stripe 1', date: '2026-12-01' },
        { id: TX2, amount: 25, currency: 'USD', description: 'Stripe 2', date: '2026-12-01' },
      ],
      error: null,
    })
    enqueue({
      data: { ok: true, mode: 'link_existing', journal_entry_id: JE, linked_tx_count: 2, tx_sum: 125 },
      error: null,
    })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ data: { mode: string; tx_sum: number } }>(response)
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ mode: 'link_existing', tx_sum: 125 })
    expect(mockSupabase.rpc).toHaveBeenCalledWith(
      'bulk_book_transactions',
      expect.objectContaining({ p_existing_journal_entry_id: JE, p_new_entry: null }),
    )
  })

  it('passes on the RPC refusal of a verifikat whose line states no amount in the rows\' currency', async () => {
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'USD', description: 'Stripe 1', date: '2026-12-01' },
        { id: TX2, amount: 25, currency: 'USD', description: 'Stripe 2', date: '2026-12-01' },
      ],
      error: null,
    })
    enqueue({
      data: { ok: false, code: 'BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT', details: { account: '1932', currency: 'USD' } },
      error: null,
    })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT')
  })

  it('says why a verifikat reversed since cannot be linked: 409 with its sentence, not an internal error', async () => {
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-12-01' },
        { id: TX2, amount: 25, currency: 'SEK', description: 'Swish 2', date: '2026-12-01' },
      ],
      error: null,
    })
    enqueue({ data: { ok: false, code: 'BULK_BOOK_JE_NOT_POSTED', details: { status: 'reversed' } }, error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: { status?: string } }
    }>(response)
    expect(status).toBe(409)
    expect(body.error).toMatchObject({
      code: 'BULK_BOOK_VOUCHER_NOT_POSTED',
      message: 'Bara bokförda verifikationer kan kopplas till banktransaktioner.',
      details: { status: 'reversed' },
    })
  })

  it('books a single-currency manual_lines selection', async () => {
    // Tx fetch: both SEK.
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'SEK', description: 'Swish', date: '2026-06-05' },
        { id: TX2, amount: 100, currency: 'SEK', description: 'Swish', date: '2026-06-05' },
      ],
      error: null,
    })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    // chart_of_accounts allowlist.
    enqueue({
      data: [{ account_number: '1930' }, { account_number: '3001' }],
      error: null,
    })
    // Dimension rules: none configured.
    enqueue({ data: [], error: null })
    // RPC happy path.
    enqueue({
      data: {
        ok: true,
        mode: 'create_new',
        journal_entry_id: JE,
        voucher_series: 'A',
        voucher_number: 14,
        linked_tx_count: 2,
        tx_sum: 200,
      },
      error: null,
    })
    // Event re-fetch.
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: {
        tx_ids: [TX1, TX2],
        entry_description: 'Samlingsverifikation',
        manual_lines: [
          { account_number: '1930', debit_amount: 200, credit_amount: 0, currency: 'SEK' },
          { account_number: '3001', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
        ],
      },
    })
    const response = await POST(request)
    const { status, body } = await parseJsonResponse<{ data: { mode: string } }>(response)
    expect(status).toBe(200)
    expect(body.data.mode).toBe('create_new')
  })

  // #83: importmoms on 2615 with no ruta 50 line (a company's own mall puts
  // its fiktiv moms there) is refused before the RPC, in the dry run too.
  it('refuses manual_lines that book importmoms with no ruta 50 line, before the RPC', async () => {
    enqueue({
      data: [{ id: TX1, amount: -1000, currency: 'SEK', description: 'Leverantör', date: '2026-06-05' }],
      error: null,
    })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    // chart_of_accounts allowlist.
    enqueue({
      data: [{ account_number: '1930' }, { account_number: '4548' }, { account_number: '2645' }, { account_number: '2615' }],
      error: null,
    })
    // Dimension rules: none configured.
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: {
        tx_ids: [TX1],
        entry_description: 'Import',
        manual_lines: [
          { account_number: '4548', debit_amount: 1000, credit_amount: 0, currency: 'SEK' },
          { account_number: '2645', debit_amount: 250, credit_amount: 0, currency: 'SEK' },
          { account_number: '2615', debit_amount: 0, credit_amount: 250, currency: 'SEK' },
          { account_number: '1930', debit_amount: 0, credit_amount: 1000, currency: 'SEK' },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: Record<string, unknown> } }>(response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('IMPORT_VAT_WITHOUT_BASE')
    expect(body.error.details).toEqual({ import_vat_accounts: ['2615'] })
    expect(body.error.message).toContain('4545, 4546 eller 4547')
    expect(mockSupabase.rpc).not.toHaveBeenCalledWith('bulk_book_transactions', expect.anything())
  })

  it('treats NULL currency as SEK and still books', async () => {
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: null, description: 'Legacy row', date: '2026-06-05' },
        { id: TX2, amount: 100, currency: 'SEK', description: 'Swish', date: '2026-06-05' },
      ],
      error: null,
    })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({ data: [{ account_number: '1930' }, { account_number: '3001' }], error: null })
    enqueue({ data: [], error: null })
    enqueue({
      data: {
        ok: true,
        mode: 'create_new',
        journal_entry_id: JE,
        voucher_series: 'A',
        voucher_number: 15,
        linked_tx_count: 2,
        tx_sum: 200,
      },
      error: null,
    })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: {
        tx_ids: [TX1, TX2],
        entry_description: 'Samlingsverifikation',
        manual_lines: [
          { account_number: '1930', debit_amount: 200, credit_amount: 0, currency: 'SEK' },
          { account_number: '3001', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
        ],
      },
    })
    const response = await POST(request)
    expect(response.status).toBe(200)
  })
})

/**
 * Booking-time duplicate guard on the samlingsverifikation path (parity with
 * /categorize and /book): before this, bulk-book never called
 * detectBookingDuplicate at all, so a batch containing an already-booked
 * twin minted a second verifikat with no warning.
 */
describe('POST /api/transactions/bulk-book: duplicate guard', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  const SEK_TXS = [
    { id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-06-05' },
    { id: TX2, amount: 200, currency: 'SEK', description: 'Swish 2', date: '2026-06-05' },
  ]

  const CANDIDATE: BookedDuplicateCandidate = {
    transaction_id: null,
    journal_entry_id: '55555555-5555-4555-8555-555555555555',
    voucher_label: 'A17',
    entry_date: '2026-06-05',
    description: 'Swish inbetalning',
    amount: 200,
    account_number: '1930',
    currency: null,
    amount_in_currency: null,
    amount_verified: true,
    unverified_reason: null,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
  })

  it('returns 409 with the candidate and the flagged tx, before the RPC', async () => {
    enqueue({ data: SEK_TXS, error: null })
    // TX1 clean, TX2 flagged (checked in tx_ids order).
    vi.mocked(detectBookingDuplicate)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(CANDIDATE)

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request)
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { transaction_id?: string; candidate?: { journal_entry_id: string } } }
    }>(response)
    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    expect(body.error.details?.transaction_id).toBe(TX2)
    expect(body.error.details?.candidate?.journal_entry_id).toBe(CANDIDATE.journal_entry_id)
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  it('passes intra-batch exclusions so siblings and the link target never flag each other', async () => {
    enqueue({ data: SEK_TXS, error: null })
    // RPC + event re-fetch for the clean pass-through.
    enqueue({
      data: {
        ok: true, mode: 'link_existing', journal_entry_id: JE,
        voucher_series: 'A', voucher_number: 12, linked_tx_count: 2, tx_sum: 300,
      },
      error: null,
    })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request)
    expect(response.status).toBe(200)
    expect(detectBookingDuplicate).toHaveBeenCalledTimes(2)
    expect(detectBookingDuplicate).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ id: TX1, date: '2026-06-05', amount: 100 }),
      { excludeTransactionIds: [TX1, TX2], excludeJournalEntryIds: [JE] },
    )
  })

  it('passes each row\'s provider identity and bank balance, so two Stripe bookings with different ids never pair (crm#1271)', async () => {
    const STRIPE_TXS = SEK_TXS.map((tx, i) => ({
      ...tx,
      external_id: `stripe_acct_A_txn_${i}_fee`,
      import_source: 'stripe',
      bank_connection_id: null,
      balance_after: 10_000 + i,
    }))
    enqueue({ data: STRIPE_TXS, error: null })
    enqueue({
      data: {
        ok: true, mode: 'link_existing', journal_entry_id: JE,
        voucher_series: 'A', voucher_number: 12, linked_tx_count: 2, tx_sum: 300,
      },
      error: null,
    })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request, createMockRouteParams({}))
    expect(response.status).toBe(200)
    expect(detectBookingDuplicate).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({
        id: TX2,
        external_id: 'stripe_acct_A_txn_1_fee',
        import_source: 'stripe',
        bank_connection_id: null,
        balance_after: 10_001,
      }),
      expect.anything(),
    )
  })

  it('force=true books through and records each dismissed candidate in behandlingshistorik', async () => {
    enqueue({ data: SEK_TXS, error: null })
    enqueue({
      data: {
        ok: true, mode: 'link_existing', journal_entry_id: JE,
        voucher_series: 'A', voucher_number: 12, linked_tx_count: 2, tx_sum: 300,
      },
      error: null,
    })
    enqueue({ data: [], error: null })
    // Re-detection under force: TX1 clean, TX2 had the candidate.
    vi.mocked(detectBookingDuplicate)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(CANDIDATE)

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE, force: true },
    })
    const response = await POST(request)
    expect(response.status).toBe(200)
    expect(appendProcessingHistory).toHaveBeenCalledTimes(1)
    expect(appendProcessingHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        aggregateId: TX2,
        eventType: 'BankTransactionDuplicateDismissed',
        payload: expect.objectContaining({
          dismissed_journal_entry_id: CANDIDATE.journal_entry_id,
          via: 'bulk_book_force',
        }),
      }),
    )
    // Each row's decision says whether force bypassed a candidate for it.
    // Linking to an existing verifikat posts no lines: no chart or period check.
    const decisions = vi.mocked(recordDecisions).mock.calls[0][1]
    expect(decisions.map((d) => [d.transactionId, d.checks])).toEqual([
      [TX1, [
        { id: 'already_booked', result: 'pass', detail: null },
        { id: 'currency', result: 'pass', detail: null },
        { id: 'duplicate', result: 'pass', detail: null },
      ]],
      [TX2, [
        { id: 'already_booked', result: 'pass', detail: null },
        { id: 'currency', result: 'pass', detail: null },
        { id: 'duplicate', result: 'warn', detail: `force:journal_entry:${CANDIDATE.journal_entry_id}` },
      ]],
    ])
  })

  it('fails open when detection itself throws (a guard failure never blocks a booking)', async () => {
    enqueue({ data: SEK_TXS, error: null })
    enqueue({
      data: {
        ok: true, mode: 'link_existing', journal_entry_id: JE,
        voucher_series: 'A', voucher_number: 12, linked_tx_count: 2, tx_sum: 300,
      },
      error: null,
    })
    enqueue({ data: [], error: null })
    vi.mocked(detectBookingDuplicate).mockRejectedValue(new Error('detector down'))

    const request = createMockRequest('/api/transactions/bulk-book', {
      method: 'POST',
      body: { tx_ids: [TX1, TX2], existing_journal_entry_id: JE },
    })
    const response = await POST(request)
    expect(response.status).toBe(200)
    // The person is told once, whatever the number of rows.
    expect(((await response.json()) as { warnings?: Array<{ code: string }> }).warnings?.map((w) => w.code)).toEqual(['DUPLICATE_CHECK_FAILED'])
    // The guard that could not run is recorded as such, not as a pass.
    const decisions = vi.mocked(recordDecisions).mock.calls[0][1]
    expect(decisions.map((d) => d.checks?.find((c) => c.id === 'duplicate'))).toEqual([
      { id: 'duplicate', result: 'warn', detail: 'detection_failed' },
      { id: 'duplicate', result: 'warn', detail: 'detection_failed' },
    ])
  })
})

/**
 * The shared bulk-book service runs the whole dimension policy
 * (enforceBulkBookDimensionPolicy), registry validation included, before the
 * RPC: the RPC books in SQL and never passes through the engine's checks.
 */
describe('POST /api/transactions/bulk-book: dimension policy', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const emptyParams = { params: Promise.resolve({}) }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
  })

  function manualLinesBody(dimensions: Record<string, string>) {
    return {
      tx_ids: [TX1],
      entry_description: 'Samlingsverifikation',
      manual_lines: [
        { account_number: '1930', debit_amount: 100, credit_amount: 0, currency: 'SEK' },
        { account_number: '3001', debit_amount: 0, credit_amount: 100, currency: 'SEK', dimensions },
      ],
    }
  }

  it('refuses an archived dimension value with 400 before the RPC', async () => {
    enqueue({ data: [{ id: TX1, amount: 100, currency: 'SEK', description: 'Swish', date: '2026-06-05' }], error: null })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({ data: [{ account_number: '1930' }, { account_number: '3001' }], error: null }) // chart allowlist
    enqueue({ data: [], error: null }) // account_dimension_rules
    enqueue({ data: { dimensions_enabled: true }, error: null })
    enqueue({ data: [{ id: 'dim-proj', sie_dim_no: 6, name: 'Projekt', is_active: true }], error: null })
    enqueue({ data: [{ dimension_id: 'dim-proj', code: 'P001', is_active: false }], error: null })

    const response = await POST(
      createMockRequest('/api/transactions/bulk-book', { method: 'POST', body: manualLinesBody({ '6': 'P001' }) }),
      emptyParams,
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('DIMENSION_VALIDATION_FAILED')
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  it('books when the tagged value is registered and active', async () => {
    enqueue({ data: [{ id: TX1, amount: 100, currency: 'SEK', description: 'Swish', date: '2026-06-05' }], error: null })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({ data: [{ account_number: '1930' }, { account_number: '3001' }], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: { dimensions_enabled: true }, error: null })
    enqueue({ data: [{ id: 'dim-proj', sie_dim_no: 6, name: 'Projekt', is_active: true }], error: null })
    enqueue({ data: [{ dimension_id: 'dim-proj', code: 'P001', is_active: true }], error: null })
    enqueue({
      data: { ok: true, mode: 'create_new', journal_entry_id: JE, voucher_series: 'A', voucher_number: 15, linked_tx_count: 1, tx_sum: 100 },
      error: null,
    })
    enqueue({ data: [], error: null }) // event re-fetch

    const response = await POST(
      createMockRequest('/api/transactions/bulk-book', { method: 'POST', body: manualLinesBody({ '6': 'P001' }) }),
      emptyParams,
    )

    expect(response.status).toBe(200)
    expect(mockSupabase.rpc).toHaveBeenCalledWith(
      'bulk_book_transactions',
      expect.objectContaining({
        p_new_entry: expect.objectContaining({
          lines: expect.arrayContaining([expect.objectContaining({ account_number: '3001', dimensions: { '6': 'P001' } })]),
        }),
      })
    )
  })
})

// crm#1313: the header default_dimensions tag the business lines only. The
// bank side and the moms lines stay untagged, as categorize books them; a
// line's own bag is the caller's explicit choice and is kept as given.
describe('POST /api/transactions/bulk-book: default_dimensions on business lines only', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const emptyParams = { params: Promise.resolve({}) }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
  })

  function postedLines(): Array<{ account_number: string; dimensions?: Record<string, string> }> {
    const call = mockSupabase.rpc.mock.calls.find((c) => c[0] === 'bulk_book_transactions')
    expect(call).toBeDefined()
    return (call![1] as { p_new_entry: { lines: Array<{ account_number: string; dimensions?: Record<string, string> }> } })
      .p_new_entry.lines
  }

  function enqueueCommit() {
    enqueue({ data: [], error: null }) // account_dimension_rules
    enqueue({ data: { dimensions_enabled: false }, error: null }) // registry toggle: free text
    enqueue({
      data: { ok: true, mode: 'create_new', journal_entry_id: JE, voucher_series: 'A', voucher_number: 16, linked_tx_count: 1, tx_sum: 125 },
      error: null,
    })
    enqueue({ data: [], error: null }) // event re-fetch
  }

  it('template path: the settlement and vat lines stay untagged', async () => {
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-06-05' },
        { id: TX2, amount: 200, currency: 'SEK', description: 'Swish 2', date: '2026-06-05' },
      ],
      error: null,
    })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({
      data: {
        id: TPL,
        name: 'Försäljning 25%',
        lines: [
          { account: '1930', label: 'Bank', side: 'debit', type: 'settlement' },
          { account: '3001', label: 'Försäljning', side: 'credit', type: 'business', ratio: 0.8 },
          { account: '2611', label: 'Utg moms 25%', side: 'credit', type: 'vat', vat_rate: 0.25 },
        ],
        is_active: true,
        is_system: false,
        company_id: 'company-1',
      },
      error: null,
    })
    enqueue({
      data: [
        { account_number: '1930', is_active: true },
        { account_number: '2611', is_active: true },
        { account_number: '3001', is_active: true },
      ],
      error: null,
    }) // chart_of_accounts: the template's accounts are active
    vi.mocked(applyTemplate).mockImplementation((_lines, total) => [
      { account_number: '1930', debit_amount: String(total), credit_amount: '', line_description: 'Bank' },
      { account_number: '3001', debit_amount: '', credit_amount: String(total * 0.8), line_description: 'Försäljning' },
      { account_number: '2611', debit_amount: '', credit_amount: String(total * 0.2), line_description: 'Utg moms 25%' },
    ])
    enqueueCommit()

    const response = await POST(
      createMockRequest('/api/transactions/bulk-book', {
        method: 'POST',
        body: {
          tx_ids: [TX1, TX2],
          template_id: TPL,
          mode: 'one_line_per_tx',
          entry_description: 'Samlingsverifikation 2026-06-05',
          default_dimensions: { '6': 'P001' },
        },
      }),
      emptyParams,
    )

    expect(response.status).toBe(200)
    const lines = postedLines()
    expect(lines).toHaveLength(6)
    for (const line of lines) {
      if (line.account_number === '3001') expect(line.dimensions).toEqual({ '6': 'P001' })
      else expect(line.dimensions).toBeUndefined()
    }
  })

  it('template path: a tag the mall sets on its business line wins over the header default, per key', async () => {
    enqueue({
      data: [{ id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-06-05' }],
      error: null,
    })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({
      data: {
        id: TPL,
        name: 'Försäljning 25%',
        lines: [
          { account: '1930', label: 'Bank', side: 'debit', type: 'settlement' },
          { account: '3001', label: 'Försäljning', side: 'credit', type: 'business', ratio: 0.8, dimensions: { '6': 'P777' } },
          { account: '2611', label: 'Utg moms 25%', side: 'credit', type: 'vat', vat_rate: 0.25 },
        ],
        is_active: true,
        is_system: false,
        company_id: 'company-1',
      },
      error: null,
    })
    enqueue({
      data: [
        { account_number: '1930', is_active: true },
        { account_number: '2611', is_active: true },
        { account_number: '3001', is_active: true },
      ],
      error: null,
    }) // chart_of_accounts: the template's accounts are active
    // As applyTemplate answers: the mall's bag on its business line only.
    vi.mocked(applyTemplate).mockImplementation((_lines, total) => [
      { account_number: '1930', debit_amount: String(total), credit_amount: '', line_description: 'Bank' },
      { account_number: '3001', debit_amount: '', credit_amount: String(total * 0.8), line_description: 'Försäljning', dimensions: { '6': 'P777' } },
      { account_number: '2611', debit_amount: '', credit_amount: String(total * 0.2), line_description: 'Utg moms 25%' },
    ])
    enqueueCommit()

    const response = await POST(
      createMockRequest('/api/transactions/bulk-book', {
        method: 'POST',
        body: {
          tx_ids: [TX1],
          template_id: TPL,
          mode: 'sum_per_account',
          entry_description: 'Samlingsverifikation 2026-06-05',
          default_dimensions: { '1': 'KS01', '6': 'P001' },
        },
      }),
      emptyParams,
    )

    expect(response.status).toBe(200)
    expect(postedLines().map((l) => [l.account_number, l.dimensions])).toEqual([
      ['1930', undefined],
      ['3001', { '1': 'KS01', '6': 'P777' }],
      ['2611', undefined],
    ])
  })

  it('template path: the mall\'s own tags are booked without a header default', async () => {
    enqueue({
      data: [{ id: TX1, amount: 100, currency: 'SEK', description: 'Swish 1', date: '2026-06-05' }],
      error: null,
    })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({
      data: {
        id: TPL,
        name: 'Försäljning',
        lines: [
          { account: '1930', label: 'Bank', side: 'debit', type: 'settlement' },
          { account: '3001', label: 'Försäljning', side: 'credit', type: 'business', ratio: 1, dimensions: { '6': 'P777' } },
        ],
        is_active: true,
        is_system: false,
        company_id: 'company-1',
      },
      error: null,
    })
    enqueue({
      data: [
        { account_number: '1930', is_active: true },
        { account_number: '3001', is_active: true },
      ],
      error: null,
    }) // chart_of_accounts: the template's accounts are active
    vi.mocked(applyTemplate).mockImplementation((_lines, total) => [
      { account_number: '1930', debit_amount: String(total), credit_amount: '', line_description: 'Bank' },
      { account_number: '3001', debit_amount: '', credit_amount: String(total), line_description: 'Försäljning', dimensions: { '6': 'P777' } },
    ])
    enqueueCommit()

    const response = await POST(
      createMockRequest('/api/transactions/bulk-book', {
        method: 'POST',
        body: { tx_ids: [TX1], template_id: TPL, mode: 'sum_per_account', entry_description: 'Samlingsverifikation 2026-06-05' },
      }),
      emptyParams,
    )

    expect(response.status).toBe(200)
    expect(postedLines().map((l) => [l.account_number, l.dimensions])).toEqual([
      ['1930', undefined],
      ['3001', { '6': 'P777' }],
    ])
  })

  it('manual path: the bank line and the moms line stay untagged', async () => {
    enqueue({ data: [{ id: TX1, amount: 125, currency: 'SEK', description: 'Swish', date: '2026-06-05', cash_account_id: null }], error: null })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({ data: [{ account_number: '1930' }, { account_number: '3001' }, { account_number: '2611' }], error: null })
    enqueue({ data: [], error: null }) // cash_accounts: no enabled SEK account, so the row settles on 1930
    enqueueCommit()

    const response = await POST(
      createMockRequest('/api/transactions/bulk-book', {
        method: 'POST',
        body: {
          tx_ids: [TX1],
          entry_description: 'Samlingsverifikation',
          default_dimensions: { '6': 'P001' },
          manual_lines: [
            { account_number: '1930', debit_amount: 125, credit_amount: 0, currency: 'SEK' },
            { account_number: '3001', debit_amount: 0, credit_amount: 100, currency: 'SEK', dimensions: { '1': 'KS01' } },
            { account_number: '2611', debit_amount: 0, credit_amount: 25, currency: 'SEK' },
          ],
        },
      }),
      emptyParams,
    )

    expect(response.status).toBe(200)
    expect(postedLines().map((l) => [l.account_number, l.dimensions])).toEqual([
      ['1930', undefined],
      ['3001', { '1': 'KS01', '6': 'P001' }],
      ['2611', undefined],
    ])
  })

  it('manual path: a row settling on a ledger outside 19xx (Stripe on 1686) keeps that bank line untagged, and a line\'s own bag is kept', async () => {
    enqueue({ data: [{ id: TX1, amount: 125, currency: 'SEK', description: 'Stripe', date: '2026-06-05', cash_account_id: 'ca-stripe' }], error: null })
    enqueue({ data: [], error: null }) // the gate: no posted verifikat booked from the rows (#203)
    enqueue({ data: [{ account_number: '1686' }, { account_number: '3004' }, { account_number: '1930' }], error: null })
    enqueue({ data: { ledger_account: '1686', currency: 'SEK' }, error: null }) // the row's cash account
    enqueueCommit()

    const response = await POST(
      createMockRequest('/api/transactions/bulk-book', {
        method: 'POST',
        body: {
          tx_ids: [TX1],
          entry_description: 'Stripe',
          default_dimensions: { '6': 'P001' },
          manual_lines: [
            { account_number: '1686', debit_amount: 125, credit_amount: 0, currency: 'SEK', dimensions: { '1': 'KS01' } },
            { account_number: '3004', debit_amount: 0, credit_amount: 125, currency: 'SEK' },
          ],
        },
      }),
      emptyParams,
    )

    expect(response.status).toBe(200)
    expect(postedLines().map((l) => [l.account_number, l.dimensions])).toEqual([
      ['1686', { '1': 'KS01' }],
      ['3004', { '6': 'P001' }],
    ])
  })
})

/**
 * A new samlingsverifikat dated in a momsperiod whose declaration is filed,
 * with lines that declaration reads, is asked about before it is booked
 * (lib/transactions/filed-vat-bulk-book.ts).
 */
describe('POST /api/transactions/bulk-book: the filed-momsperiod question', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const WARNING = {
    code: 'VAT_PERIOD_ALREADY_FILED',
    message_sv: 'Bokföringen ändrar underlaget för en momsdeklaration som redan är inlämnad: 2026-Q3 (inlämnad 2026-11-11). Bokför du ändå kan deklarationen behöva rättas.',
    message_en: 'The booking changes the figures behind a VAT return already filed: 2026-Q3 (filed 2026-11-11). If it is made, the return may need correcting.',
    details: { entry_date: '2026-09-27', filed_periods: [] },
  }
  const BODY = {
    tx_ids: [TX1, TX2],
    entry_description: 'Samlingsverifikation',
    manual_lines: [
      { account_number: '1930', debit_amount: 200, credit_amount: 0, currency: 'SEK' },
      { account_number: '3001', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
    ],
  }
  /** The queue of 'books a single-currency manual_lines selection'. */
  function enqueueBooking(mode: 'create_new' | 'link_existing' = 'create_new') {
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'SEK', description: 'Swish', date: '2026-09-27' },
        { id: TX2, amount: 100, currency: 'SEK', description: 'Swish', date: '2026-09-27' },
      ],
      error: null,
    })
    enqueue({ data: [], error: null })
    enqueue({ data: [{ account_number: '1930' }, { account_number: '3001' }], error: null })
    enqueue({ data: [], error: null })
    enqueue({
      data: { ok: true, mode, journal_entry_id: JE, voucher_series: 'A', voucher_number: 14, linked_tx_count: 2, tx_sum: 200 },
      error: null,
    })
    enqueue({ data: [], error: null })
  }
  const post = (body: Record<string, unknown>) =>
    POST(createMockRequest('/api/transactions/bulk-book', { method: 'POST', body }), createMockRouteParams({}))
  const acknowledged = () =>
    vi.mocked(appendProcessingHistory).mock.calls.filter(([event]) => event.eventType === 'VoucherWarningsAcknowledged')

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
    filedVat.filedPeriodBulkBookWarning.mockResolvedValue(null)
  })

  it('refuses with 409 and the warning until the person confirms, and books nothing', async () => {
    filedVat.filedPeriodBulkBookWarning.mockResolvedValue(WARNING)

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: unknown[] } } }>(await post(BODY))

    expect(status).toBe(409)
    expect(body.error.code).toBe('BULK_BOOK_VAT_PERIOD_FILED')
    expect(body.error.details.warnings).toEqual([WARNING])
    expect(mockSupabase.from).not.toHaveBeenCalled()
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
    expect(filedVat.filedPeriodBulkBookWarning).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      expect.objectContaining({ tx_ids: [TX1, TX2] }),
    )
  })

  it('books with the confirmation and records the verifikat as booked past the warning', async () => {
    filedVat.filedPeriodBulkBookWarning.mockResolvedValue(WARNING)
    enqueueBooking()

    const { status, body } = await parseJsonResponse<{ data: { journal_entry_id: string } }>(
      await post({ ...BODY, confirm_filed_vat_period: true }),
    )

    expect(status, JSON.stringify(body)).toBe(200)
    expect(body.data.journal_entry_id).toBe(JE)
    // The answer stays at the door: the question is asked about the booking
    // alone, and neither it nor the RPC is handed the field.
    const asked = filedVat.filedPeriodBulkBookWarning.mock.calls[0][1] as Record<string, unknown>
    expect(asked).not.toHaveProperty('confirm_filed_vat_period')
    expect(asked.tx_ids).toEqual([TX1, TX2])
    expect(JSON.stringify(mockSupabase.rpc.mock.calls)).not.toContain('confirm_filed_vat_period')
    expect(acknowledged()).toHaveLength(1)
    expect(acknowledged()[0][0]).toMatchObject({
      aggregateId: JE,
      payload: { journal_entry_id: JE, door: 'dashboard_bulk_book', codes: ['VAT_PERIOD_ALREADY_FILED'] },
      actor: { type: 'user', id: 'user-1' },
    })
  })

  it('records nothing on a verifikat the booking did not create (rows linked to one already posted)', async () => {
    filedVat.filedPeriodBulkBookWarning.mockResolvedValue(WARNING)
    enqueueBooking('link_existing')

    const { status } = await parseJsonResponse(await post({ ...BODY, confirm_filed_vat_period: true }))

    expect(status).toBe(200)
    expect(acknowledged()).toHaveLength(0)
  })

  it('books without a question, and records nothing, when the check says nothing', async () => {
    enqueueBooking()

    const { status } = await parseJsonResponse(await post(BODY))

    expect(status).toBe(200)
    expect(acknowledged()).toHaveLength(0)
  })

  it('a confirmation sent for a booking the check says nothing about records nothing', async () => {
    enqueueBooking()

    const { status } = await parseJsonResponse(await post({ ...BODY, confirm_filed_vat_period: true }))

    expect(status).toBe(200)
    expect(acknowledged()).toHaveLength(0)
  })
})

// A new samlingsverifikat dated after today is asked as a typed verifikat is
// (VOUCHER_NEEDS_CONFIRMATION, acknowledged_warnings).
describe('POST /api/transactions/bulk-book: the date-ahead question', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const AHEAD = {
    code: 'VOUCHER_DATED_AHEAD',
    message_sv: 'Verifikationen är daterad 2027-01-20, efter dagens datum 2026-12-16. Stäm av datumet mot underlaget.',
    message_en: "The voucher is dated 2027-01-20, after today's date 2026-12-16. Check the date against the underlag.",
    details: { entry_date: '2027-01-20', today: '2026-12-16' },
  }
  const HIRE = {
    code: 'PERSONBIL_VAT_ABOVE_HALF',
    message_sv: 'Verifikationen drar av mer än hälften av momsen på leasing eller hyra av personbil på 5820 (ingående moms 250,00 kr).',
    message_en: 'The voucher deducts more than half the VAT on leasing or hiring a passenger car on 5820 (input VAT 250,00 kr).',
    details: { accounts: ['5820'], input_vat: 250, personbil_base: 1000, deductible_ceiling: 125 },
  }
  const BODY = {
    tx_ids: [TX1, TX2],
    entry_description: 'Samlingsverifikation',
    manual_lines: [
      { account_number: '1930', debit_amount: 200, credit_amount: 0, currency: 'SEK' },
      { account_number: '3001', debit_amount: 0, credit_amount: 200, currency: 'SEK' },
    ],
  }
  function enqueueBooking() {
    enqueue({
      data: [
        { id: TX1, amount: 100, currency: 'SEK', description: 'Swish', date: '2027-01-20' },
        { id: TX2, amount: 100, currency: 'SEK', description: 'Swish', date: '2027-01-20' },
      ],
      error: null,
    })
    enqueue({ data: [], error: null })
    enqueue({ data: [{ account_number: '1930' }, { account_number: '3001' }], error: null })
    enqueue({ data: [], error: null })
    enqueue({
      data: { ok: true, mode: 'create_new', journal_entry_id: JE, voucher_series: 'A', voucher_number: 14, linked_tx_count: 2, tx_sum: 200 },
      error: null,
    })
    enqueue({ data: [], error: null })
  }
  const post = (body: Record<string, unknown>) =>
    POST(createMockRequest('/api/transactions/bulk-book', { method: 'POST', body }), createMockRouteParams({}))
  const acknowledged = () =>
    vi.mocked(appendProcessingHistory).mock.calls.filter(([event]) => event.eventType === 'VoucherWarningsAcknowledged')

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
    filedVat.filedPeriodBulkBookWarning.mockResolvedValue(null)
    datedAhead.bulkBookDatedAheadWarning.mockResolvedValue(null)
    personbil.personbilVatBulkBookWarning.mockResolvedValue(null)
    bookedInvoiceWarningsMock.mockResolvedValue([])
  })

  it('refuses with VOUCHER_NEEDS_CONFIRMATION and the warning until the code is acknowledged, and books nothing', async () => {
    datedAhead.bulkBookDatedAheadWarning.mockResolvedValue(AHEAD)

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: unknown[] } } }>(await post(BODY))

    expect(status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(body.error.details.warnings).toEqual([AHEAD])
    expect(mockSupabase.from).not.toHaveBeenCalled()
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
    expect(datedAhead.bulkBookDatedAheadWarning).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      expect.objectContaining({ tx_ids: [TX1, TX2] }),
    )
  })

  it('books with the code acknowledged and records the verifikat as booked past the warning', async () => {
    datedAhead.bulkBookDatedAheadWarning.mockResolvedValue(AHEAD)
    enqueueBooking()

    const { status, body } = await parseJsonResponse<{ data: { journal_entry_id: string } }>(
      await post({ ...BODY, acknowledged_warnings: ['VOUCHER_DATED_AHEAD'] }),
    )

    expect(status, JSON.stringify(body)).toBe(200)
    expect(body.data.journal_entry_id).toBe(JE)
    // The answer stays at the door: neither the question nor the RPC is handed it.
    const asked = datedAhead.bulkBookDatedAheadWarning.mock.calls[0][1] as Record<string, unknown>
    expect(asked).not.toHaveProperty('acknowledged_warnings')
    expect(JSON.stringify(mockSupabase.rpc.mock.calls)).not.toContain('acknowledged_warnings')
    expect(acknowledged()).toHaveLength(1)
    expect(acknowledged()[0][0]).toMatchObject({
      aggregateId: JE,
      payload: { journal_entry_id: JE, door: 'dashboard_bulk_book', codes: ['VOUCHER_DATED_AHEAD'] },
    })
  })

  it('books without a question, and records nothing, when the rows are not dated ahead', async () => {
    enqueueBooking()

    const { status } = await parseJsonResponse(await post(BODY))

    expect(status).toBe(200)
    expect(acknowledged()).toHaveLength(0)
  })

  it('asks about too much moms on hiring a personbil in the same answer, and books past both', async () => {
    datedAhead.bulkBookDatedAheadWarning.mockResolvedValue(AHEAD)
    personbil.personbilVatBulkBookWarning.mockResolvedValue(HIRE)

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: unknown[] } } }>(
      await post({ ...BODY, acknowledged_warnings: ['VOUCHER_DATED_AHEAD'] }),
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(body.error.details.warnings).toEqual([AHEAD, HIRE])
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
    expect(personbil.personbilVatBulkBookWarning).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      expect.objectContaining({ tx_ids: [TX1, TX2], manual_lines: BODY.manual_lines }),
    )

    enqueueBooking()
    const booked = await post({ ...BODY, acknowledged_warnings: ['VOUCHER_DATED_AHEAD', 'PERSONBIL_VAT_ABOVE_HALF'] })
    expect(booked.status).toBe(200)
    expect(acknowledged()[0][0]).toMatchObject({ payload: { codes: ['VOUCHER_DATED_AHEAD', 'PERSONBIL_VAT_ABOVE_HALF'] } })
  })

  it('asks about rows whose underlag is booked already, naming the verifikat, and books past it', async () => {
    const BOOKED = {
      code: 'INVOICE_ALREADY_BOOKED',
      message_sv: 'Fakturanummer 1042 från Exempel AB är redan bokfört på verifikat A123. Är det en kopia ska den inte bokföras igen.',
      message_en: 'Invoice number 1042 from Exempel AB is already booked on voucher A123. If this is a copy, do not book it again.',
      details: { journal_entry_id: 'je-123', voucher: 'A123', matched_on: 'number' },
    }
    bookedInvoiceWarningsMock.mockResolvedValue([BOOKED])

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { warnings: unknown[] } } }>(await post(BODY))

    expect(status).toBe(409)
    expect(body.error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(body.error.details.warnings).toEqual([BOOKED])
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
    expect(bookedInvoiceWarningsMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      { transactionIds: [TX1, TX2], lines: expect.any(Function) },
      expect.anything(),
    )

    enqueueBooking()
    const booked = await post({ ...BODY, acknowledged_warnings: ['INVOICE_ALREADY_BOOKED'] })
    expect(booked.status).toBe(200)
    expect(acknowledged()[0][0]).toMatchObject({ payload: { codes: ['INVOICE_ALREADY_BOOKED'] } })
  })
})
