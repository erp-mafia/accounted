/**
 * Integration tests for POST /api/v1/companies/:companyId/invoices/:id/mark-paid.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Whether a credit note is active: mocked so it takes no slot in the Supabase
// mock; the read is pinned by lib/invoices/__tests__/active-credit-note.test.ts.
const { mockHasActiveCreditNote } = vi.hoisted(() => ({ mockHasActiveCreditNote: vi.fn(async (..._args: unknown[]) => false) }))
vi.mock('@/lib/invoices/active-credit-note', () => ({ invoiceCreditedInFull: mockHasActiveCreditNote }))
// No payment of the same amount and date in these tests: same-payment.test.ts covers the question itself.
vi.mock('@/lib/invoices/same-payment', () => ({ askSamePayment: vi.fn(async () => ({ ok: true, beside: null })) }))

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `mark-paid route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
    )
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(),
  }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

// Stub the journal-entry helpers; route flow is what we're testing.
vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createInvoicePaymentJournalEntry: vi.fn().mockResolvedValue({
    id: 'jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj',
  }),
  createInvoiceCashEntry: vi.fn().mockResolvedValue({
    id: 'kkkkkkkk-kkkk-4kkk-8kkk-kkkkkkkkkkkk',
  }),
}))
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: vi.fn().mockResolvedValue({
    id: 'llllllll-llll-4lll-8lll-llllllllllll',
  }),
  findFiscalPeriod: vi.fn().mockResolvedValue('fp-1'),
}))

// Issue #1259: settling the invoice retires the suggestion pointers at it.
// Mocked so the assertion is on the orchestration; the helper's own query
// shape is pinned by lib/invoices/__tests__/clear-settled-invoice-suggestions.test.ts.
const { mockClearSuggestions } = vi.hoisted(() => ({ mockClearSuggestions: vi.fn() }))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: mockClearSuggestions,
}))

// A posted payment voucher the invoice update then refuses is makulerad.
const { mockCancelOrphan } = vi.hoisted(() => ({ mockCancelOrphan: vi.fn() }))
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  cancelOrphanedPaymentEntry: mockCancelOrphan,
}))

const mockRefundCreditNote = vi.fn()
vi.mock('@/lib/invoices/refund-credit-note', () => ({
  refundCreditNote: (...args: unknown[]) => mockRefundCreditNote(...args),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import {
  createInvoicePaymentJournalEntry as mockedPayment,
  createInvoiceCashEntry as mockedCash,
} from '@/lib/bookkeeping/invoice-entries'
import { createJournalEntry as mockedCreateJournalEntry } from '@/lib/bookkeeping/engine'
import { askSamePayment } from '@/lib/invoices/same-payment'
import { POST as markPaid } from '../route'
import { eventBus } from '@/lib/events'
import { createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockPayment = mockedPayment as ReturnType<typeof vi.fn>
const mockCash = mockedCash as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INVOICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ID = 'user-1'

function makeRequest(url: string, body?: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'idem1234-1010-4abc-8def-1234567890ab',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
}
function detailParams(companyId: string, id: string) {
  return { params: Promise.resolve({ companyId, id }) }
}

const SENT_INVOICE = {
  id: INVOICE_ID,
  invoice_number: '2026-0042',
  customer_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  invoice_date: '2026-05-12',
  due_date: '2026-06-11',
  status: 'sent',
  document_type: 'invoice',
  currency: 'SEK',
  subtotal: 10000,
  vat_amount: 2500,
  total: 12500,
  remaining_amount: 12500,
  paid_amount: 0,
  paid_at: null,
  vat_treatment: 'standard_25',
  moms_ruta: '05',
  credited_invoice_id: null,
  customer: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Acme AB' },
  items: [{ sort_order: 0, description: 'x', quantity: 1, unit: 'st', unit_price: 10000, line_total: 10000, vat_rate: 25, vat_amount: 2500 }],
}
const PAID_INVOICE = {
  ...SENT_INVOICE,
  status: 'paid',
  remaining_amount: 0,
  paid_amount: 12500,
  paid_at: '2026-05-12T12:00:00Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:write'],
    mode: 'live',
  })
})

describe('POST /api/v1/companies/:companyId/invoices/:id/mark-paid', () => {
  it('books a full payment under faktureringsmetoden (accrual default)', async () => {
    const { supabase, calls } = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: SENT_INVOICE, error: null },
          { data: PAID_INVOICE, error: null },
        ],
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      })
    mockServiceClient.mockReturnValue(
      supabase,
    )

    const paidHandler = vi.fn()
    eventBus.on('invoice.paid', paidHandler)

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('paid')
    expect(body.data.remaining_amount).toBe(0)
    expect(body.data.paid_at).toBe('2026-05-12T12:00:00Z')
    expect(body.data.journal_entry_id).toBe('jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj')
    expect(mockPayment).toHaveBeenCalled()
    expect(mockCash).not.toHaveBeenCalled()
    // invoice.paid must fire so registered webhooks fan out (issue #825).
    expect(paidHandler).toHaveBeenCalledTimes(1)
    expect(paidHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: COMPANY_ID,
        userId: USER_ID,
        paymentAmount: 12500,
        invoice: expect.objectContaining({ paid_at: '2026-05-12T12:00:00Z' }),
      }),
    )
    const invoiceUpdate = calls.find((call) => call.table === 'invoices' && call.method === 'update')
    expect(invoiceUpdate?.args[0]).toMatchObject({ paid_at: '2026-05-12T12:00:00Z' })
    // #2019: the AR sub-ledger row (what the kontantmetod cut-off reads) is
    // written with the voucher and no bank transaction, before the update.
    const paymentInsert = calls.find(
      (call) => call.table === 'invoice_payments' && call.method === 'insert',
    )
    expect(paymentInsert?.args[0]).toMatchObject({
      user_id: USER_ID,
      company_id: COMPANY_ID,
      invoice_id: INVOICE_ID,
      payment_date: '2026-05-12',
      amount: 12500,
      currency: 'SEK',
      journal_entry_id: 'jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj',
      transaction_id: null,
    })
    expect(calls.findIndex((c) => c.table === 'invoice_payments' && c.method === 'insert'))
      .toBeLessThan(calls.findIndex((c) => c.table === 'invoices' && c.method === 'update'))
    // Issue #1259: the invoice is settled, so no transaction may keep pointing
    // at it as a match suggestion.
    expect(mockClearSuggestions).toHaveBeenCalledTimes(1)
    expect(mockClearSuggestions).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      'invoice',
      INVOICE_ID,
    )
  })

  it('uses the cash-basis booking when accounting_method=cash', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: SENT_INVOICE, error: null },
          { data: PAID_INVOICE, error: null },
        ],
        company_settings: { data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(mockCash).toHaveBeenCalled()
    expect(mockPayment).not.toHaveBeenCalled()
  })

  it('fetches journal_entry_id in the pre-flight select but keeps it out of the response select', async () => {
    const { supabase, calls } = createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: SENT_INVOICE, error: null },
            { data: PAID_INVOICE, error: null },
          ],
          company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
          invoice_payments: { data: { id: 'ip-1' }, error: null },
        })
    mockServiceClient.mockReturnValue(
      supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(res.status).toBe(200)

    const invoiceSelects = calls.filter((c) => c.table === 'invoices' && c.method === 'select')
    // Pre-flight select must fetch journal_entry_id: invoiceAlreadyBooked
    // routing reads it; omitting it silently forces the cash path.
    expect(invoiceSelects.length).toBeGreaterThanOrEqual(2)
    expect(String(invoiceSelects[0].args[0])).toContain('journal_entry_id')
    // ...and deduction_total: the ROT/RUT settlement derivation reads it, and
    // the mock harness ignores projections, so without this assertion the
    // route can green-test while fetching a row that lacks the column.
    expect(String(invoiceSelects[0].args[0])).toContain('deduction_total')
    // ...and external_invoice_number: the only number a self-billed invoice
    // has, and what its payment verifikat names.
    expect(String(invoiceSelects[0].args[0])).toContain('external_invoice_number')
    // ...and ore_rounding: without the invoice's own choice the payment is
    // rounded by the company's setting, whatever the invoice prints.
    expect(String(invoiceSelects[0].args[0])).toContain('ore_rounding')
    // ...and deduction_reclaimed_total: with the deduction alone, a part-paid
    // invoice whose deduction was refused looks as if nothing had been paid.
    expect(String(invoiceSelects[0].args[0])).toContain('deduction_reclaimed_total')
    // Response select (the update's .select) keeps the public contract unchanged.
    expect(String(invoiceSelects[1].args[0])).not.toContain('journal_entry_id')
    expect(String(invoiceSelects[1].args[0])).not.toContain('deduction_total')
    expect(String(invoiceSelects[1].args[0])).not.toContain('external_invoice_number')
    expect(String(invoiceSelects[1].args[0])).not.toContain('ore_rounding')
    expect(String(invoiceSelects[1].args[0])).not.toContain('deduction_reclaimed_total')
  })

  it('clears AR (payment entry) when a cash-method company pays an invoice booked at send', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          {
            // Booked at send under accrual: registration entry linked.
            data: { ...SENT_INVOICE, journal_entry_id: 'rrrrrrrr-rrrr-4rrr-8rrr-rrrrrrrrrrrr' },
            error: null,
          },
          { data: PAID_INVOICE, error: null },
        ],
        company_settings: { data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    // Already-booked → clearing entry (Dr 1930 / Cr 1510), NOT a cash entry:
    // a cash entry here would re-recognise revenue + VAT (double-booking).
    expect(mockPayment).toHaveBeenCalled()
    expect(mockCash).not.toHaveBeenCalled()
  })

  it('does not write journal_entry_id back to the invoice row (registration semantics)', async () => {
    const { supabase, calls } = createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: SENT_INVOICE, error: null },
            { data: PAID_INVOICE, error: null },
          ],
          company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
          invoice_payments: { data: { id: 'ip-1' }, error: null },
        })
    mockServiceClient.mockReturnValue(
      supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(res.status).toBe(200)

    // The column means "registration entry at issuance"; writing the payment
    // entry id would make a kontantmetoden invoice look registered.
    const update = calls.find((c) => c.table === 'invoices' && c.method === 'update')
    expect(update).toBeDefined()
    expect(Object.keys(update!.args[0] as Record<string, unknown>)).not.toContain('journal_entry_id')

    // The payment entry id still reaches the caller via the response body.
    const body = await res.json()
    expect(body.data.journal_entry_id).toBe('jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj')
  })

  it('returns 400 INVOICE_PAID_LINES_UNBALANCED when custom lines do not balance', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: SENT_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          lines: [
            { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 4000 }, // unbalanced
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_PAID_LINES_UNBALANCED')
  })

  it('returns 400 INVOICE_PAID_LINES_UNBALANCED when custom lines balance only before each line is rounded', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: SENT_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          lines: [
            { account_number: '1930', debit_amount: 100.004, credit_amount: 0 },
            { account_number: '6570', debit_amount: 100.004, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 200.01 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_PAID_LINES_UNBALANCED')
  })

  describe('the same part payment sent again', () => {
    const SEEN = '11111111-1111-4111-8111-111111111111'
    const PART_PAID = { ...SENT_INVOICE, status: 'partially_paid', paid_amount: 8000, remaining_amount: 4500 }
    const details = { journal_entry_id: SEEN, voucher: 'B7', payment_date: '2026-05-12', amount: 8000, currency: 'SEK', recorded_at: '2026-05-12T09:00:00Z', invoice_id: INVOICE_ID }
    const ROWS = [
      { account_number: '1930', debit_amount: 8000, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 8000 },
    ]
    const post = (body: Record<string, unknown>, opts: { dryRun?: boolean; invoice?: Record<string, unknown> } = {}) => {
      mockServiceClient.mockReturnValue(
        createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: opts.invoice ?? PART_PAID, error: null },
          company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
          invoice_payments: { data: { id: 'ip-1' }, error: null },
        }).supabase,
      )
      return markPaid(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid${opts.dryRun ? '?dry_run=true' : ''}`, {
          payment_date: '2026-05-12',
          lines: ROWS,
          ...body,
        }),
        detailParams(COMPANY_ID, INVOICE_ID),
      )
    }

    // 8 000 is more than the 4 500 left: the answer is still the payment on the invoice.
    it.each([false, true])('answers 409 with the payment that is on the invoice (dry run: %s)', async (dryRun) => {
      vi.mocked(askSamePayment).mockResolvedValueOnce({ ok: false, code: 'PAYMENT_ALREADY_RECORDED', details })
      const res = await post({ force: true }, { dryRun })
      expect(res.status).toBe(409)
      const { error } = await res.json()
      expect(error).toMatchObject({ code: 'PAYMENT_ALREADY_RECORDED', details })
      expect(vi.mocked(askSamePayment).mock.calls[0].slice(1)).toEqual([
        COMPANY_ID,
        { side: 'customer', invoiceId: INVOICE_ID, currency: 'SEK', amount: 8000, paymentDate: '2026-05-12', lines: ROWS },
        undefined,
      ])
      expect(mockedCreateJournalEntry).not.toHaveBeenCalled()
    })

    it('hands on the payment the caller saw, on an invoice and on a credit note', async () => {
      await post({ expected_journal_entry_id: SEEN }, { dryRun: true })
      expect(vi.mocked(askSamePayment).mock.calls[0][3]).toBe(SEEN)

      mockRefundCreditNote.mockResolvedValue({ ok: false, code: 'CREDIT_NOTE_REFUND_RACE' })
      await post({ expected_journal_entry_id: SEEN }, { invoice: { ...PART_PAID, credited_invoice_id: 'inv-0' } })
      expect(mockRefundCreditNote.mock.calls[0][3]).toMatchObject({
        beside: { journalEntryId: SEEN, actor: { user_id: USER_ID, actor_id: 'ak_1', actor_type: 'api_key', actor_label: 'CI key' } },
      })
    })

    it('refuses while the payments the invoice holds cannot be read', async () => {
      vi.mocked(askSamePayment).mockRejectedValueOnce(new Error('statement timeout'))
      const res = await post({}, { dryRun: true })
      expect(res.status).toBe(500)
      expect(mockedCreateJournalEntry).not.toHaveBeenCalled()
    })

    it('answers 400 when what the caller saw is not a verifikat id', async () => {
      expect((await post({ expected_journal_entry_id: 'B7' })).status).toBe(400)
      expect(askSamePayment).not.toHaveBeenCalled()
    })
  })

  it('returns 400 MATCH_AMOUNT_EXCEEDS_REMAINING when custom lines overpay the invoice', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: SENT_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      }).supabase,
    )

    // 15000 paid against a 12500 remaining → shared planInvoicePayment guard
    // rejects BEFORE any journal entry is booked.
    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          lines: [
            { account_number: '1930', debit_amount: 15000, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 15000 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('MATCH_AMOUNT_EXCEEDS_REMAINING')
    expect(mockPayment).not.toHaveBeenCalled()
  })

  it('returns 400 INVOICE_PAID_ORE_LEFT when lines settle in full but leave öre on 1510 the issue verifikat rounded', async () => {
    // 999,75 issued as Dr 1510 1 000 / Cr 3740 0,25: lines that credit 1510
    // the reskontra figure would mark it paid with 0,25 left on 1510.
    const ORE_INVOICE = { ...SENT_INVOICE, total: 999.75, remaining_amount: 999.75, journal_entry_id: 'je-issue' }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: ORE_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        'rpc:document_carried_sek': { data: { ok: true, sek: 1000 }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`, {
        lines: [
          { account_number: '1930', debit_amount: 999.75, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 999.75 },
        ],
      }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_PAID_ORE_LEFT')
    expect(body.error.details).toMatchObject({ carried: 1000, cleared: 999.75, left: 0.25 })
    expect(mockPayment).not.toHaveBeenCalled()
  })

  it('accepts the kontantmetoden ROT payment entry: the 1513 leg is not customer money', async () => {
    // remaining_amount is stored net of the ROT/RUT deduction; the cash entry
    // still books the gross shape with a 1513 debit for Skatteverket's share.
    // Summing all debits (124 000) used to reject every such invoice against
    // the 86 800 remaining by exactly deduction_total.
    const ROT_INVOICE = {
      ...SENT_INVOICE,
      subtotal: 99200,
      vat_amount: 24800,
      total: 124000,
      deduction_total: 37200,
      remaining_amount: 86800,
    }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: ROT_INVOICE, error: null },
          { data: { ...ROT_INVOICE, status: 'paid', remaining_amount: 0, paid_amount: 86800, paid_at: '2026-08-29T12:00:00Z' }, error: null },
        ],
        company_settings: { data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        transactions: { data: [], error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-08-29',
          lines: [
            { account_number: '1930', debit_amount: 86800, credit_amount: 0 },
            { account_number: '1513', debit_amount: 37200, credit_amount: 0 },
            { account_number: '3001', debit_amount: 0, credit_amount: 99200 },
            { account_number: '2611', debit_amount: 0, credit_amount: 24800 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('paid')
    expect(body.data.remaining_amount).toBe(0)
    expect(body.data.paid_amount).toBe(86800)
  })

  it('rejects the cash-shaped 1513 lines on a ROT invoice already booked at send', async () => {
    // Booked-at-send accrual ROT invoice: 1513 was debited in the
    // registration entry, so a 1513 debit in the PAYMENT lines would double
    // 1513 and double-count revenue + VAT. The 1513 exclusion must be gated
    // off, leaving the gross sum (124 000) to trip the overpayment guard
    // against the net remaining (86 800), exactly as before the fix.
    const BOOKED_ROT_INVOICE = {
      ...SENT_INVOICE,
      subtotal: 99200,
      vat_amount: 24800,
      total: 124000,
      deduction_total: 37200,
      remaining_amount: 86800,
      journal_entry_id: 'rrrrrrrr-rrrr-4rrr-8rrr-rrrrrrrrrrrr',
    }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: BOOKED_ROT_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        transactions: { data: [], error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          lines: [
            { account_number: '1930', debit_amount: 86800, credit_amount: 0 },
            { account_number: '1513', debit_amount: 37200, credit_amount: 0 },
            { account_number: '3001', debit_amount: 0, credit_amount: 99200 },
            { account_number: '2611', debit_amount: 0, credit_amount: 24800 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('MATCH_AMOUNT_EXCEEDS_REMAINING')
    expect(mockPayment).not.toHaveBeenCalled()
    expect(mockCash).not.toHaveBeenCalled()
  })

  it('still rejects when the bank leg alone overpays a ROT invoice', async () => {
    const ROT_INVOICE = {
      ...SENT_INVOICE,
      total: 124000,
      deduction_total: 37200,
      remaining_amount: 86800,
    }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: ROT_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        transactions: { data: [], error: null },
      }).supabase,
    )

    // 90 000 to the bank exceeds the 86 800 customer share even after the
    // 1513 exclusion: the overpayment guard must still fire.
    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          lines: [
            { account_number: '1930', debit_amount: 90000, credit_amount: 0 },
            { account_number: '1513', debit_amount: 37200, credit_amount: 0 },
            { account_number: '3001', debit_amount: 0, credit_amount: 127200 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('MATCH_AMOUNT_EXCEEDS_REMAINING')
    expect(mockPayment).not.toHaveBeenCalled()
    expect(mockCash).not.toHaveBeenCalled()
  })

  it('absorbs an öresavrundning overshoot on SEK custom lines (rounded "Att betala")', async () => {
    // Invoice stored with öre (1234.75); the PDF shows 1235.00 and the customer
    // pays that. The 3740 line carries the residual and the invoice settles in
    // full instead of being rejected as an overpayment.
    const ORE_INVOICE = {
      ...SENT_INVOICE,
      subtotal: 987.8,
      vat_amount: 246.95,
      total: 1234.75,
      remaining_amount: 1234.75,
    }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: ORE_INVOICE, error: null },
          { data: { ...ORE_INVOICE, status: 'paid', remaining_amount: 0, paid_amount: 1234.75 }, error: null },
        ],
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        transactions: { data: [], error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          lines: [
            { account_number: '1930', debit_amount: 1235, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 1234.75 },
            { account_number: '3740', debit_amount: 0, credit_amount: 0.25 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('paid')
    expect(body.data.remaining_amount).toBe(0)
  })

  it('returns 400 INVOICE_PAID_NOT_PAYABLE for draft invoices', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...SENT_INVOICE, status: 'draft' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_PAID_NOT_PAYABLE')
  })

  describe('the same documents as every other door', () => {
    function client(invoice: Record<string, unknown>) {
      return createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: invoice, error: null },
          { data: [{ id: INVOICE_ID }], error: null },
          { data: PAID_INVOICE, error: null },
        ],
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null },
        transactions: { data: [], error: null },
        invoice_payments: { data: { id: 'pay-1' }, error: null },
      })
    }
    const url = `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`

    it('refuses an invoice with a credit note draft, as the dashboard does', async () => {
      mockServiceClient.mockReturnValue(client(SENT_INVOICE).supabase)
      mockHasActiveCreditNote.mockResolvedValueOnce(true)

      const res = await markPaid(makeRequest(url), detailParams(COMPANY_ID, INVOICE_ID))
      const body = await res.json()

      expect(res.status).toBe(400)
      expect(body.error.code).toBe('INVOICE_PAID_NOT_PAYABLE')
      expect(body.error.details).toEqual({ reason: 'active_credit_note' })
      expect(mockPayment).not.toHaveBeenCalled()
    })

    it('refuses a följesedel with the code every door answers', async () => {
      mockServiceClient.mockReturnValue(client({ ...SENT_INVOICE, document_type: 'delivery_note' }).supabase)

      const res = await markPaid(makeRequest(url), detailParams(COMPANY_ID, INVOICE_ID))
      const body = await res.json()

      expect(res.status).toBe(400)
      expect(body.error.code).toBe('INVOICE_PAID_NOT_PAYABLE')
      expect(body.error.details).toEqual({ reason: 'delivery_note' })
    })

    it('refuses a payment date ahead of today, on a dry run too', async () => {
      mockServiceClient.mockReturnValue(client(SENT_INVOICE).supabase)

      const res = await markPaid(makeRequest(`${url}?dry_run=true`, { payment_date: '2099-01-01' }), detailParams(COMPANY_ID, INVOICE_ID))
      const body = await res.json()

      expect(res.status).toBe(400)
      expect(body.error.code).toBe('PAYMENT_DATE_IN_FUTURE')
    })
  })

  // #1717: a partially_paid invoice is payable on every door, as on the
  // dashboard; the remaining amount is booked against 1510.
  it('books the remaining amount of a partially_paid invoice', async () => {
    const { supabase, calls } = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        {
          data: {
            ...SENT_INVOICE,
            status: 'partially_paid',
            journal_entry_id: 'rrrrrrrr-rrrr-4rrr-8rrr-rrrrrrrrrrrr',
            paid_amount: 5000,
            remaining_amount: 7500,
          },
          error: null,
        },
        { data: PAID_INVOICE, error: null },
      ],
      company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
      invoice_payments: { data: { id: 'ip-1' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(mockPayment).toHaveBeenCalledTimes(1)
    const update = calls.find((c) => c.table === 'invoices' && c.method === 'update')
    expect(update?.args[0]).toMatchObject({ status: 'paid', paid_amount: 12500, remaining_amount: 0 })
  })

  it.each(['paid', 'credited', 'cancelled'])('still refuses a %s invoice', async (status) => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...SENT_INVOICE, status }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('INVOICE_PAID_NOT_PAYABLE')
    expect(mockPayment).not.toHaveBeenCalled()
  })

  // A kreditfaktura: the door records the refund of its credit instead.
  describe('credit notes', () => {
    const CREDIT_NOTE = {
      ...SENT_INVOICE, external_invoice_number: 'S2264', total: -12500, credited_invoice_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    }
    const refunded = {
      ok: true,
      amount: 12500,
      owedAfter: 0,
      lines: [
        { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 12500 },
      ],
      paidAmount: -12500,
      refundedAt: '2026-05-12T12:00:00Z',
    }

    beforeEach(() => {
      mockServiceClient.mockReturnValue(
        createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: CREDIT_NOTE, error: null },
        }).supabase,
      )
    })

    it('records the refund and answers with it', async () => {
      mockRefundCreditNote.mockResolvedValue({ ...refunded, dryRun: false, journalEntryId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })

      const res = await markPaid(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`, { payment_date: '2026-05-12' }),
        detailParams(COMPANY_ID, INVOICE_ID),
      )

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.data).toMatchObject({ journal_entry_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', refunded_amount: 12500 })
      expect(mockRefundCreditNote.mock.calls[0][3]).toMatchObject({ refundDate: '2026-05-12', settlementAccountNumber: '1930', dryRun: false })
      expect(mockPayment).not.toHaveBeenCalled()
    })

    it('previews the refund on a dry run', async () => {
      mockRefundCreditNote.mockResolvedValue({ ...refunded, dryRun: true, journalEntryId: null })

      const res = await markPaid(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid?dry_run=true`),
        detailParams(COMPANY_ID, INVOICE_ID),
      )

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.data.dry_run).toBe(true)
      expect(body.data.preview).toMatchObject({ refunded_amount: 12500, paid_amount: -12500, would_create_journal_entry: true })
      expect(body.data.preview).not.toHaveProperty('external_invoice_number')
      expect(mockRefundCreditNote.mock.calls[0][3]).toMatchObject({ dryRun: true })
    })

    it('answers a refused refund with its code', async () => {
      mockRefundCreditNote.mockResolvedValue({ ok: false, code: 'CREDIT_NOTE_REFUND_UNSUPPORTED', details: { reason: 'rot_rut' } })

      const res = await markPaid(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`),
        detailParams(COMPANY_ID, INVOICE_ID),
      )

      expect(res.status).toBe(409)
      const body = await res.json()
      expect(body.error.code).toBe('CREDIT_NOTE_REFUND_UNSUPPORTED')
      expect(body.error.details.reason).toBe('rot_rut')
    })
  })

  it('dry-run names the primary bank account the commit would debit', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: SENT_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        cash_accounts: { data: { id: 'ca-1', ledger_account: '1931', enabled: true, currency: 'SEK' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid?dry_run=true`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect((await res.json()).data.preview.payment_account).toBe('1931')
    expect(mockPayment).not.toHaveBeenCalled()
  })

  // crm#1823: the caller names the account the money landed on.
  describe('payment_account', () => {
    const tables = () => ({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: { data: SENT_INVOICE, error: null },
      company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
      cash_accounts: {
        data: [
          { ledger_account: '1930', enabled: true },
          { ledger_account: '1931', enabled: true },
          { ledger_account: '1935', enabled: true },
        ],
        error: null,
      },
      invoice_payments: { data: { id: 'ip-1' }, error: null },
    })
    const url = (dryRun: boolean) =>
      `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid${dryRun ? '?dry_run=true' : ''}`

    it('dry-run names the account the body asked for', async () => {
      mockServiceClient.mockReturnValue(createTableMockSupabase(tables()).supabase)
      const res = await markPaid(
        makeRequest(url(true), { payment_date: '2026-05-12', payment_account: '1930' }),
        detailParams(COMPANY_ID, INVOICE_ID),
      )
      expect(res.status).toBe(200)
      expect((await res.json()).data.preview.payment_account).toBe('1930')
      expect(mockPayment).not.toHaveBeenCalled()
    })

    it('the commit debits it', async () => {
      mockServiceClient.mockReturnValue(createTableMockSupabase(tables()).supabase)
      mockPayment.mockResolvedValueOnce({ id: 'je-1' })
      const res = await markPaid(
        makeRequest(url(false), { payment_date: '2026-05-12', payment_account: '1930' }),
        detailParams(COMPANY_ID, INVOICE_ID),
      )
      expect(res.status).toBe(200)
      expect(mockPayment.mock.calls[0][8]).toBe('1930')
    })

    it('refuses an account the company holds no cash account for, on a dry run too, booking nothing', async () => {
      for (const dryRun of [true, false]) {
        mockServiceClient.mockReturnValue(createTableMockSupabase(tables()).supabase)
        const res = await markPaid(
          makeRequest(url(dryRun), { payment_date: '2026-05-12', payment_account: '1940' }),
          detailParams(COMPANY_ID, INVOICE_ID),
        )
        expect(res.status).toBe(400)
        const body = await res.json()
        expect(body.error.code).toBe('INVOICE_PAID_PAYMENT_ACCOUNT_INVALID')
        expect(body.error.details.available_payment_accounts).toEqual(['1930', '1931', '1935'])
      }
      expect(mockPayment).not.toHaveBeenCalled()
    })

    it('returns 400 VALIDATION_ERROR when sent together with custom lines', async () => {
      mockServiceClient.mockReturnValue(createTableMockSupabase(tables()).supabase)
      const res = await markPaid(
        makeRequest(url(false), {
          payment_account: '1930',
          lines: [
            { account_number: '1930', debit_amount: 12500, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 12500 },
          ],
        }),
        detailParams(COMPANY_ID, INVOICE_ID),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
      expect(mockPayment).not.toHaveBeenCalled()
    })
  })

  it('dry-run previews the post-payment state without booking', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: SENT_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid?dry_run=true`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.status).toBe('paid')
    expect(body.data.preview.remaining_amount).toBe(0)
    expect(body.data.preview.would_create_journal_entry).toBe(true)
    expect(mockPayment).not.toHaveBeenCalled()
  })

  // The commit refuses a payment whose verifikat is posted and not linked; a
  // preview that said yes would mislead.
  it.each([
    ['names the verifikat', { data: [{ id: 'je-standing', source_id: INVOICE_ID, source_type: 'invoice_paid', voucher_series: 'A', voucher_number: 7 }], error: null }, 409],
    ['refuses when the books cannot be read', { data: null, error: { message: 'timeout' } }, 500],
  ])('dry-run of a payment posted already %s', async (_label, entries, status) => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [{ data: SENT_INVOICE, error: null }, { data: [], error: null }],
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: [], error: null },
        journal_entries: entries,
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid?dry_run=true`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(status)
    if (status === 409) {
      expect((await res.json()).error).toMatchObject({
        code: 'VOUCHER_POSTED_NOT_LINKED',
        details: { journal_entry_id: 'je-standing', voucher: 'A7' },
      })
    }
  })

  it('returns 404 INVOICE_PAID_NOT_FOUND when invoice does not belong to company', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: null, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_PAID_NOT_FOUND')
  })

  it('returns 409 INVOICE_PAID_LIKELY_DUPLICATE when a matching unlinked transaction exists', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: SENT_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        transactions: {
          data: [
            {
              id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
              date: '2026-05-10',
              amount: 12500,
              description: 'Inbetalning Acme AB',
              merchant_name: 'Acme AB',
              reference: null,
            },
          ],
          error: null,
        },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates).toHaveLength(1)
    expect(body.error.details.candidates[0].match_reason).toBe('name_amount_fuzzy')
    expect(mockPayment).not.toHaveBeenCalled()
  })

  it('proceeds when force=true even if a matching transaction exists', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: SENT_INVOICE, error: null },
          { data: PAID_INVOICE, error: null },
        ],
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        // transactions queue not consulted: force=true short-circuits the guard
      }).supabase,
    )

    const res = await markPaid(
      new Request(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer test-fixture-not-a-real-key',
            'Content-Type': 'application/json',
            // Fresh idempotency key for the force retry (the original is body-hash bound)
            'Idempotency-Key': 'idem2222-2222-4abc-8def-1234567890ab',
          },
          body: JSON.stringify({ force: true, payment_date: '2026-05-12' }),
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('paid')
    expect(mockPayment).toHaveBeenCalled()
  })

  it('dry-run surfaces 409 INVOICE_PAID_LIKELY_DUPLICATE before previewing', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: SENT_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        transactions: {
          data: [
            {
              id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
              date: '2026-05-10',
              amount: 12500,
              description: 'Inbetalning Acme AB',
              merchant_name: 'Acme AB',
              reference: null,
            },
          ],
          error: null,
        },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid?dry_run=true`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_PAID_LIKELY_DUPLICATE')
    expect(mockPayment).not.toHaveBeenCalled()
  })

  it('rejects keys without invoices:write scope', async () => {
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      scopes: ['invoices:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(403)
  })

  it('returns 401 when no bearer token is supplied', async () => {
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)

    const res = await markPaid(
      new Request(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'idem4041-4041-4abc-8def-1234567890ab',
          },
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(401)
    expect(mockPayment).not.toHaveBeenCalled()
  })

  // ------------------------------------------------------------------
  // Foreign-currency unit handling.
  // total / paid_amount / remaining_amount are stored in the INVOICE currency;
  // custom lines are journal lines and therefore SEK.
  // ------------------------------------------------------------------

  const EUR_INVOICE = {
    ...SENT_INVOICE,
    currency: 'EUR',
    exchange_rate: 11.4967,
    subtotal: 800,
    vat_amount: 200,
    total: 1000,
    total_sek: 11496.7,
    remaining_amount: 1000,
    paid_amount: 0,
  }

  it('converts a SEK custom-line payment to invoice currency on a EUR invoice (partial)', async () => {
    const { supabase, calls } = createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: EUR_INVOICE, error: null },
            {
              data: { ...EUR_INVOICE, status: 'partially_paid', remaining_amount: 500, paid_amount: 500 },
              error: null,
            },
          ],
          company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
          invoice_payments: { data: { id: 'ip-1' }, error: null },
          transactions: {
            data: [
              {
                id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
                date: '2026-05-10',
                amount: 5748.35,
                description: 'Inbetalning Acme AB',
                merchant_name: 'Acme AB',
                reference: null,
              },
            ],
            error: null,
          },
        })
    mockServiceClient.mockReturnValue(
      supabase,
    )

    const paidHandler = vi.fn()
    eventBus.on('invoice.paid', paidHandler)

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          lines: [
            { account_number: '1930', debit_amount: 5748.35, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 5748.35 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    // 500 EUR is still owed: invoice.paid means fully paid, so a partial
    // never fires it (lib/invoices/paid-events.ts).
    expect(paidHandler).not.toHaveBeenCalled()

    // The persisted ledger math is the assertion that matters: both values in
    // EUR, never 5 748,35 and never a negative remainder.
    const update = calls.find((c) => c.table === 'invoices' && c.method === 'update')
    expect(update).toBeDefined()
    expect(update!.args[0]).toMatchObject({
      status: 'partially_paid',
      paid_amount: 500,
      remaining_amount: 500,
    })
    // The guard compares in invoice currency now, so this stays a partial and
    // the transactions scan never runs: the matching bank row above would
    // otherwise have 409'd a perfectly valid partial payment.
    expect(calls.some((c) => c.table === 'transactions')).toBe(false)
    // Issue #1259: a partially paid invoice is still matchable, so the
    // suggestions pointing at it must survive.
    expect(mockClearSuggestions).not.toHaveBeenCalled()
  })

  it('pays the whole remainder when SEK lines clear what 1510 carries: at the rate it read as an overpayment', async () => {
    // 126.39 NOK at 0.9512 registered 120.23; 120.23 / 0.9512 is 126.40.
    const NOK_INVOICE = {
      ...EUR_INVOICE,
      currency: 'NOK',
      exchange_rate: 0.9512,
      subtotal: 126.39,
      vat_amount: 0,
      total: 126.39,
      total_sek: 120.22,
      remaining_amount: 126.39,
    }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: NOK_INVOICE, error: null },
          { data: { ...NOK_INVOICE, status: 'paid', remaining_amount: 0, paid_amount: 126.39 }, error: null },
        ],
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        transactions: { data: [], error: null },
        'rpc:document_carried_sek': { data: { ok: true, sek: 120.23 }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          lines: [
            { account_number: '1930', debit_amount: 120.23, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 120.23 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({ status: 'paid', remaining_amount: 0 })
  })

  it('settles a EUR invoice in full when the bank paid more and the lines book the gain on 3960', async () => {
    // 1 000 EUR booked at 11 496,70 kr; 12 000 kr arrived. The 3960 credit is
    // part of the bank debit but pays nothing of the invoice.
    const { supabase, calls } = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: EUR_INVOICE, error: null },
        { data: { ...EUR_INVOICE, status: 'paid', remaining_amount: 0, paid_amount: 1000 }, error: null },
      ],
      company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
      invoice_payments: { data: { id: 'ip-1' }, error: null },
      transactions: { data: [], error: null },
      'rpc:document_carried_sek': { data: { ok: true, sek: 11496.7 }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          lines: [
            { account_number: '1930', debit_amount: 12000, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 11496.7 },
            { account_number: '3960', debit_amount: 0, credit_amount: 503.3 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    // What the door wrote, not the mocked re-read: paid in full, in EUR.
    const update = calls.find((c) => c.table === 'invoices' && c.method === 'update')
    expect(update!.args[0]).toMatchObject({ status: 'paid', paid_amount: 1000, remaining_amount: 0 })
  })

  it('still runs the duplicate guard when the converted SEK lines settle a EUR invoice in full', async () => {
    // The complement of the test above: 11 496,70 kr at 11,4967 is exactly the
    // 1 000 EUR remaining, so this IS a full settlement and the advisory must
    // still fire. Converting for the comparison must not disable the guard on
    // foreign-currency invoices.
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: EUR_INVOICE, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
        transactions: {
          // In kronor: the candidate lookup scans transactions.amount, which is SEK.
          data: [
            {
              id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
              date: '2026-05-10',
              amount: 11496.7,
              description: 'Inbetalning Acme AB',
              merchant_name: 'Acme AB',
              reference: null,
            },
          ],
          error: null,
        },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          lines: [
            { account_number: '1930', debit_amount: 11496.7, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 11496.7 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates[0].id).toBe('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')
  })

  it('returns 400 MATCH_INVOICE_BOOKING_RATE_MISSING when a EUR invoice carries no exchange rate', async () => {
    // 11 496,70 kr against a 1 000 EUR invoice with no rate on file. Defaulting
    // the rate to 1 would read the payment as 11 496,70 EUR.
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...EUR_INVOICE, exchange_rate: null, total_sek: null }, error: null },
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          lines: [
            { account_number: '1930', debit_amount: 11496.7, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 11496.7 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    // Same code the bank-match path throws for the same condition
    // (lib/bookkeeping/invoice-payment-lines.ts).
    expect(body.error.code).toBe('MATCH_INVOICE_BOOKING_RATE_MISSING')
    expect(body.error.details.currency).toBe('EUR')
    expect(mockPayment).not.toHaveBeenCalled()
  })

  it('still pays a rate-less EUR invoice in full when no custom lines are supplied', async () => {
    const { supabase, calls } = createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [
            { data: { ...EUR_INVOICE, exchange_rate: null, total_sek: null }, error: null },
            {
              data: { ...EUR_INVOICE, exchange_rate: null, status: 'paid', remaining_amount: 0, paid_amount: 1000 },
              error: null,
            },
          ],
          company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
          invoice_payments: { data: { id: 'ip-1' }, error: null },
        })
    mockServiceClient.mockReturnValue(
      supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const update = calls.find((c) => c.table === 'invoices' && c.method === 'update')
    expect(update!.args[0]).toMatchObject({ status: 'paid', paid_amount: 1000, remaining_amount: 0 })
  })
})

describe('POST /api/v1/companies/:companyId/invoices/:id/mark-paid: custom line dimensions', () => {
  function supabaseForPartial() {
    return createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: SENT_INVOICE, error: null },
        {
          data: { ...SENT_INVOICE, status: 'partially_paid', remaining_amount: 7500, paid_amount: 5000 },
          error: null,
        },
      ],
      company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
      invoice_payments: { data: { id: 'ip-1' }, error: null },
      transactions: { data: [], error: null },
    }).supabase
  }

  it('keeps each custom line its own dimensions, as the dashboard mark-paid does', async () => {
    mockServiceClient.mockReturnValue(supabaseForPartial())

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          lines: [
            { account_number: '1930', debit_amount: 5000, credit_amount: 0, dimensions: { '6': 'P1' } },
            {
              account_number: '1510',
              debit_amount: 0,
              credit_amount: 5000,
              line_description: 'Delbetalning',
              dimensions: { '6': 'P1', '1': 'KS1' },
            },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const createEntry = mockedCreateJournalEntry as ReturnType<typeof vi.fn>
    expect(createEntry).toHaveBeenCalledTimes(1)
    const input = createEntry.mock.calls[0][3] as {
      source_type: string
      lines: Array<{ account_number: string; dimensions?: Record<string, string> }>
    }
    expect(input.source_type).toBe('invoice_paid')
    expect(input.lines.map((l) => [l.account_number, l.dimensions])).toEqual([
      ['1930', { '6': 'P1' }],
      ['1510', { '6': 'P1', '1': 'KS1' }],
    ])
  })

  it('leaves untagged custom lines untagged', async () => {
    mockServiceClient.mockReturnValue(supabaseForPartial())

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          lines: [
            { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: 5000 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const input = (mockedCreateJournalEntry as ReturnType<typeof vi.fn>).mock.calls[0][3] as {
      lines: Array<{ dimensions?: Record<string, string> }>
    }
    for (const line of input.lines) expect(line.dimensions).toBeUndefined()
  })

  it('returns 400 for a custom line whose dimension bag is invalid, booking nothing', async () => {
    mockServiceClient.mockReturnValue(supabaseForPartial())

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          lines: [
            { account_number: '1930', debit_amount: 5000, credit_amount: 0, dimensions: { projekt: 'P1' } },
            { account_number: '1510', debit_amount: 0, credit_amount: 5000 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(mockedCreateJournalEntry).not.toHaveBeenCalled()
  })
})

// The v1 door books through settleInvoicePayment, the dashboard's write path.
describe('POST /api/v1/companies/:companyId/invoices/:id/mark-paid: the shared settlement', () => {
  it('loads every item column the booking builders read (ROT/RUT share, override accounts)', async () => {
    // A kontantmetod ROT invoice books Dr 1930 share + Dr 1513 only when the
    // items carry deduction_type/_amount; an override revenue account books
    // on that account only when the item carries revenue_account.
    const { supabase, calls } = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: SENT_INVOICE, error: null },
        { data: [{ id: INVOICE_ID }], error: null },
        { data: PAID_INVOICE, error: null },
      ],
      company_settings: { data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null },
      invoice_payments: { data: { id: 'ip-1' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(mockCash).toHaveBeenCalledTimes(1)
    const preflight = String(calls.find((c) => c.table === 'invoices' && c.method === 'select')?.args[0])
    const items = preflight.slice(preflight.indexOf('items:invoice_items('))
    for (const column of ['deduction_type', 'deduction_amount', 'work_type', 'revenue_account', 'line_type', 'article_id', 'accrual_period_start']) {
      expect(items).toContain(column)
    }
  })

  it('makulerar the posted voucher when the invoice update loses the race', async () => {
    const { supabase, calls } = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: SENT_INVOICE, error: null },
        // CAS update matched no row: a concurrent payment or credit won.
        { data: [], error: null },
      ],
      company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
      invoice_payments: { data: { id: 'ip-1' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('INVOICE_PAID_RACE')
    expect(mockCancelOrphan).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      USER_ID,
      'jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj',
      expect.any(String),
    )
    expect(calls.some((c) => c.table === 'invoice_payments' && c.method === 'delete')).toBe(true)
  })

  it('makulerar the posted voucher when the invoice update fails', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: SENT_INVOICE, error: null },
          { data: null, error: { message: 'boom', code: 'XX000' } },
        ],
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(500)
    expect((await res.json()).error.code).toBe('INVOICE_PAID_BOOK_FAILED')
    expect(mockCancelOrphan).toHaveBeenCalledTimes(1)
  })

  it('tags custom lines on a never-booked kontantmetod invoice as a cash payment', async () => {
    const { supabase } = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: SENT_INVOICE, error: null },
        { data: [{ id: INVOICE_ID }], error: null },
        { data: PAID_INVOICE, error: null },
      ],
      company_settings: { data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null },
      invoice_payments: { data: { id: 'ip-1' }, error: null },
      transactions: { data: [], error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        {
          payment_date: '2026-05-12',
          force: true,
          lines: [
            { account_number: '1930', debit_amount: 12500, credit_amount: 0 },
            { account_number: '3001', debit_amount: 0, credit_amount: 10000 },
            { account_number: '2611', debit_amount: 0, credit_amount: 2500 },
          ],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const input = (mockedCreateJournalEntry as ReturnType<typeof vi.fn>).mock.calls[0][3] as {
      source_type: string
    }
    expect(input.source_type).toBe('invoice_cash_payment')
  })

  // It is read for the verifikat's text only. These two answers are built from
  // the row the route holds, not from the projection the other answers read.
  it.each([
    ['a dry run', true],
    ['a commit whose re-read failed', false],
  ])("keeps the customer's number of a self-billed invoice, the öresavrundning and a refused deduction out of the answer to %s", async (_answer, dryRun) => {
    const selfBilled = {
      ...SENT_INVOICE, invoice_number: null, external_invoice_number: 'S2263', is_self_billed: true, journal_entry_id: 'je-sale',
      ore_rounding: true, deduction_reclaimed_total: 0,
    }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: dryRun
          ? { data: selfBilled, error: null }
          : [
              { data: selfBilled, error: null },
              { data: [{ id: INVOICE_ID }], error: null },
              { data: null, error: { message: 'timeout' } },
            ],
        company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
        invoice_payments: { data: { id: 'ip-1' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid${dryRun ? '?dry_run=true' : ''}`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const { data } = await res.json()
    const answer = dryRun ? data.preview : data
    expect(answer).toMatchObject({ id: INVOICE_ID, status: 'paid' })
    expect(answer).not.toHaveProperty('external_invoice_number')
    expect(answer).not.toHaveProperty('ore_rounding')
    expect(answer).not.toHaveProperty('deduction_reclaimed_total')
  })

  it('answers with the invoice as stored after the payment', async () => {
    const { supabase, calls } = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: SENT_INVOICE, error: null },
        { data: [{ id: INVOICE_ID }], error: null },
        { data: PAID_INVOICE, error: null },
      ],
      company_settings: { data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null },
      invoice_payments: { data: { id: 'ip-1' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/mark-paid`,
        { payment_date: '2026-05-12' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({
      id: INVOICE_ID,
      invoice_number: '2026-0042',
      status: 'paid',
      paid_amount: 12500,
      remaining_amount: 0,
      journal_entry_id: 'jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj',
    })
    // The re-read is the public projection: no items, customer or
    // registration journal_entry_id.
    const selects = calls.filter((c) => c.table === 'invoices' && c.method === 'select')
    const reread = String(selects[selects.length - 1].args[0])
    expect(reread).not.toContain('items:')
    expect(reread).not.toContain('customer:')
    expect(reread).not.toContain('journal_entry_id')
  })
})

