/**
 * Coverage for POST /api/v1/companies/:companyId/supplier-invoices/:id/mark-paid.
 *
 * The settled-suggestion cleanup (issue #1259): a supplier invoice paid
 * through the API must not leave bank transactions pointing at it as an
 * import-time match suggestion, and a PARTIAL payment must leave those
 * suggestions alone because the invoice is still matchable.
 *
 * The duplicate-payment guard (issue #2299): this door had none, so an agent
 * could book a payment the bank feed already carried. Same shared detector
 * as the dashboard route.
 *
 * payment_account (issue #2550): the schema accepted the field but the route
 * never read it, so every API payment credited 1930 regardless. The assertions
 * below pin the value onto the generator call itself, on both the accrual and
 * the cash path, because that argument is the only thing that decides which
 * account the verifikat credits.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `mark-paid route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
    )
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

// No payment of the same amount and date in these tests: same-payment.test.ts covers the question itself.
vi.mock('@/lib/invoices/same-payment', () => ({ askSamePayment: vi.fn(async () => ({ ok: true, beside: null })) }))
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

// Journal-entry helpers are stubbed: the route flow is what we test here.
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({
  createSupplierInvoicePaymentEntry: vi.fn().mockResolvedValue({ id: 'je-si-payment' }),
  createSupplierInvoiceCashEntry: vi.fn().mockResolvedValue({ id: 'je-si-cash' }),
}))
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: vi.fn().mockResolvedValue({ id: 'je-custom' }),
  findFiscalPeriod: vi.fn().mockResolvedValue('fp-1'),
  reverseEntry: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({
  anchorSupplierInvoiceDocument: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn().mockResolvedValue({ locked: false, fiscal_period_id: 'fp-1' }),
}))

// Issue #1259: settling the invoice retires the suggestion pointers at it.
// Mocked so the assertion is on the orchestration; the helper's own query
// shape is pinned by lib/invoices/__tests__/clear-settled-invoice-suggestions.test.ts.
const { mockClearSuggestions } = vi.hoisted(() => ({ mockClearSuggestions: vi.fn() }))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: mockClearSuggestions,
}))

// Issue #2366: force leaves a behandlingshistorik record. Mocked for the same
// reason as above: the helper re-runs the detector and writes the audit row
// with its own service-role client, and its payload is pinned by
// lib/invoices/__tests__/duplicate-guard-history.test.ts.
const { mockRecordGuardBypass } = vi.hoisted(() => ({ mockRecordGuardBypass: vi.fn() }))
vi.mock('@/lib/invoices/duplicate-guard-history', () => ({
  recordSamePaymentOverride: vi.fn(),
  recordSupplierInvoiceDuplicateGuardBypass: mockRecordGuardBypass,
}))

// The registration-first planner (defer_invoice_booking) has its own suite;
// here it answers per test, by default "nothing to book first".
vi.mock('@/lib/supplier-invoices/registration-first', () => ({
  planRegistrationBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  bookRegistrationBeforeSettlement: vi.fn(async () => ({
    ok: true,
    journalEntryId: null,
    bookedHere: false,
    warnings: [],
  })),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import {
  bookRegistrationBeforeSettlement,
  planRegistrationBeforeSettlement,
} from '@/lib/supplier-invoices/registration-first'
import {
  createSupplierInvoiceCashEntry,
  createSupplierInvoicePaymentEntry,
} from '@/lib/bookkeeping/supplier-invoice-entries'
import { AccountsNotInChartError } from '@/lib/bookkeeping/errors'
import { askSamePayment } from '@/lib/invoices/same-payment'
import { POST as markPaid } from '../route'
import { eventBus } from '@/lib/events'
import { createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockPaymentEntry = createSupplierInvoicePaymentEntry as ReturnType<typeof vi.fn>
const mockCashEntry = createSupplierInvoiceCashEntry as ReturnType<typeof vi.fn>

// Positional argument index of `paymentAccount` on both generators. Pinned
// here so a signature change surfaces as one failing constant rather than as
// assertions that quietly read the wrong slot.
const PAYMENT_ACCOUNT_ARG = 8

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SI_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ID = 'user-1'

function makeRequest(body?: unknown, opts: { dryRun?: boolean } = {}): Request {
  return new Request(
    `https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}/mark-paid${opts.dryRun ? '?dry_run=true' : ''}`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-fixture-not-a-real-key',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem1234-1010-4abc-8def-1234567890ab',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
  )
}
function detailParams() {
  return { params: Promise.resolve({ companyId: COMPANY_ID, id: SI_ID }) }
}

const APPROVED_SI = {
  id: SI_ID,
  supplier_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  status: 'approved',
  currency: 'SEK',
  exchange_rate: null,
  total: 1000,
  paid_amount: 0,
  remaining_amount: 1000,
  supplier_invoice_number: 'LF-1',
  arrival_number: 1,
  invoice_date: '2026-05-01',
  due_date: '2026-05-31',
  received_date: '2026-05-01',
  is_credit_note: false,
  credited_invoice_id: null,
  payment_journal_entry_id: null,
  registration_journal_entry_id: 'je-registration',
  vat_treatment: 'standard_25',
  reverse_charge: false,
  subtotal: 800,
  vat_amount: 200,
  default_dimensions: null,
  supplier: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Leverantör AB', supplier_type: 'swedish_business' },
  items: [],
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['suppliers:write'],
    mode: 'live',
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices/:id/mark-paid', () => {
  it('retires the settled invoice suggestions on a full payment (issue #1259)', async () => {
    const { supabase, calls } = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: [
          { data: APPROVED_SI, error: null },
          {
            data: {
              ...APPROVED_SI,
              status: 'paid',
              paid_amount: 1000,
              remaining_amount: 0,
              paid_at: '2026-05-12T12:00:00Z',
            },
            error: null,
          },
        ],
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
      })
    mockServiceClient.mockReturnValue(
      supabase,
    )

    const paidHandler = vi.fn()
    eventBus.on('supplier_invoice.paid', paidHandler)

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('paid')
    expect(body.data.paid_at).toBe('2026-05-12T12:00:00Z')
    const invoiceUpdate = calls.find(
      (call) => call.table === 'supplier_invoices' && call.method === 'update',
    )
    expect(invoiceUpdate?.args[0]).toMatchObject({ paid_at: '2026-05-12T12:00:00Z' })
    expect(paidHandler).toHaveBeenCalledTimes(1)
    expect(paidHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        supplierInvoice: expect.objectContaining({ paid_at: '2026-05-12T12:00:00Z' }),
      }),
    )
    expect(mockClearSuggestions).toHaveBeenCalledTimes(1)
    expect(mockClearSuggestions).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      'supplier_invoice',
      SI_ID,
    )
  })

  describe('the same part payment sent again', () => {
    const SEEN = '11111111-1111-4111-8111-111111111111'
    const post = (body: Record<string, unknown>, opts: { dryRun?: boolean } = {}) => {
      mockServiceClient.mockReturnValue(
        createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          supplier_invoices: { data: { ...APPROVED_SI, status: 'partially_paid', paid_amount: 400, remaining_amount: 600 }, error: null },
          company_settings: { data: { accounting_method: 'accrual' }, error: null },
          supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
        }).supabase,
      )
      return markPaid(makeRequest({ amount: 400, payment_date: '2026-05-12', ...body }, opts), detailParams())
    }

    it.each([false, true])('answers 409 with the payment that is on the invoice (dry run: %s)', async (dryRun) => {
      const details = { journal_entry_id: SEEN, voucher: 'E7', payment_date: '2026-05-12', amount: 400, currency: 'SEK', recorded_at: '2026-05-12T09:00:00Z', invoice_id: SI_ID }
      vi.mocked(askSamePayment).mockResolvedValueOnce({ ok: false, code: 'PAYMENT_ALREADY_RECORDED', details })
      const res = await post({ force: true }, { dryRun })
      expect(res.status).toBe(409)
      expect((await res.json()).error).toMatchObject({ code: 'PAYMENT_ALREADY_RECORDED', details })
      expect(mockPaymentEntry).not.toHaveBeenCalled()
    })

    it('hands on the payment the caller saw, and refuses one that is not a verifikat id', async () => {
      await post({ expected_journal_entry_id: SEEN }, { dryRun: true })
      expect(vi.mocked(askSamePayment).mock.calls[0][3]).toBe(SEEN)
      expect((await post({ expected_journal_entry_id: 'E7' })).status).toBe(400)
      expect(askSamePayment).toHaveBeenCalledTimes(1)
    })
  })

  it('leaves the suggestions alone on a partial payment: the invoice is still matchable', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: [
          { data: APPROVED_SI, error: null },
          {
            data: { ...APPROVED_SI, status: 'partially_paid', paid_amount: 400, remaining_amount: 600 },
            error: null,
          },
        ],
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
      }).supabase,
    )

    const paidHandler = vi.fn()
    eventBus.on('supplier_invoice.paid', paidHandler)

    const res = await markPaid(
      makeRequest({ payment_date: '2026-05-12', amount: 400 }),
      detailParams(),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('partially_paid')
    expect(mockClearSuggestions).not.toHaveBeenCalled()
    // 600 is still owed: supplier_invoice.paid means fully paid.
    expect(paidHandler).not.toHaveBeenCalled()
  })

  const hi3gRow = {
    id: 'tx-hi3g',
    date: '2026-05-11',
    amount: -1000,
    description: 'HI3G',
    merchant_name: null,
    reference: null,
    journal_entry_id: null,
    currency: 'SEK',
    amount_sek: null,
    exchange_rate: null,
  }
  const hi3gSI = {
    ...APPROVED_SI,
    supplier: { ...APPROVED_SI.supplier, name: 'Hi3G Access AB' },
  }

  it('returns 409 SI_PAID_LIKELY_DUPLICATE when an outbound bank row carries the abbreviated supplier text (issue #2299)', async () => {
    const { supabase, calls } = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: hi3gSI, error: null },
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        transactions: { data: [hi3gRow], error: null },
      })
    mockServiceClient.mockReturnValue(
      supabase,
    )

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SI_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates.map((c: { id: string; match_reason: string }) => [c.id, c.match_reason]))
      .toEqual([['tx-hi3g', 'name_amount_fuzzy']])
    // Nothing was booked and nothing was flipped.
    expect(calls.some((c) => c.table === 'supplier_invoices' && c.method === 'update')).toBe(false)
    expect(calls.some((c) => c.table === 'supplier_invoice_payments' && c.method === 'insert')).toBe(false)
    // The probe is the first distinctive token on both name columns, nested
    // with the currency clause into ONE .or(), outbound.
    const sweep = calls.filter((c) => c.table === 'transactions')
    expect(sweep.filter((c) => c.method === 'or').map((c) => c.args)).toEqual([[
      'and(or(currency.is.null,currency.eq.SEK),or(merchant_name.ilike.*hi3g*,description.ilike.*hi3g*))',
    ]])
    expect(sweep.map((c) => c.args)).toContainEqual(['amount', 0])
  })

  it('force: true bypasses the guard and books the payment', async () => {
    const { supabase, calls } = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: [
          { data: hi3gSI, error: null },
          { data: { ...hi3gSI, status: 'paid', paid_amount: 1000, remaining_amount: 0 }, error: null },
        ],
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        transactions: { data: [hi3gRow], error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
      })
    mockServiceClient.mockReturnValue(
      supabase,
    )

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12', force: true }), detailParams())

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('paid')
    // The BLOCKING sweep is skipped: the route reaches the booking without
    // querying transactions. The re-detection that feeds the record happens
    // inside the mocked helper, not here.
    expect(calls.some((c) => c.table === 'transactions')).toBe(false)
    // Issue #2366: the override is recorded against the voucher it produced,
    // with the API-key actor the sibling v1 routes record.
    expect(mockRecordGuardBypass).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId: COMPANY_ID,
        invoice: expect.objectContaining({
          id: SI_ID,
          supplier_invoice_number: 'LF-1',
          supplier_name: 'Hi3G Access AB',
        }),
        paymentAmount: 1000,
        paymentDate: '2026-05-12',
        journalEntryId: 'je-si-payment',
        actor: {
          user_id: USER_ID,
          actor_id: 'ak_1',
          actor_type: 'api_key',
          actor_label: 'CI key',
        },
      }),
    )
  })

  it('force on a partial payment records nothing: the guard never ran there', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: [
          { data: hi3gSI, error: null },
          { data: { ...hi3gSI, status: 'partially_paid', paid_amount: 400, remaining_amount: 600 }, error: null },
        ],
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
      }).supabase,
    )

    const res = await markPaid(
      makeRequest({ payment_date: '2026-05-12', amount: 400, force: true }),
      detailParams(),
    )

    expect(res.status).toBe(200)
    expect(mockRecordGuardBypass).not.toHaveBeenCalled()
  })

  it('a partial payment skips the guard: it is an explicit, deliberate action', async () => {
    const { supabase, calls } = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: [
          { data: hi3gSI, error: null },
          { data: { ...hi3gSI, status: 'partially_paid', paid_amount: 400, remaining_amount: 600 }, error: null },
        ],
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        transactions: { data: [hi3gRow], error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
      })
    mockServiceClient.mockReturnValue(
      supabase,
    )

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12', amount: 400 }), detailParams())

    expect(res.status).toBe(200)
    expect(calls.some((c) => c.table === 'transactions')).toBe(false)
  })

  it('400 INVOICE_PAID_LINES_UNBALANCED for custom lines that balance only before each line is rounded', async () => {
    const { supabase } = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: hi3gSI, error: null },
      company_settings: { data: { accounting_method: 'accrual' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(
      makeRequest({
        payment_date: '2026-05-12',
        lines: [
          { account_number: '2440', debit_amount: 100.004, credit_amount: 0 },
          { account_number: '6570', debit_amount: 100.004, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 200.01 },
        ],
      }),
      detailParams(),
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('INVOICE_PAID_LINES_UNBALANCED')
    expect(mockPaymentEntry).not.toHaveBeenCalled()
  })

  describe('payment_account (issue #2550)', () => {
    // Never registered under faktureringsmetoden, so mark-paid takes the
    // kontantmetoden branch and books expense + ingående moms here.
    const CASH_SI = {
      ...APPROVED_SI,
      registration_journal_entry_id: null,
      items: [
        {
          id: 'item-1',
          sort_order: 0,
          description: 'Konsultarvode',
          quantity: 1,
          unit: 'st',
          unit_price: 800,
          line_total: 1000,
          account_number: '6530',
          vat_code: 'SE25',
          vat_rate: 25,
          vat_amount: 200,
        },
      ],
    }

    function accrualClient() {
      return createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: [
          { data: APPROVED_SI, error: null },
          {
            data: { ...APPROVED_SI, status: 'paid', paid_amount: 1000, remaining_amount: 0 },
            error: null,
          },
        ],
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
      })
    }

    it('credits the requested account on the accrual path', async () => {
      mockServiceClient.mockReturnValue(accrualClient().supabase)

      const res = await markPaid(
        makeRequest({ payment_date: '2026-05-12', payment_account: '1940' }),
        detailParams(),
      )

      expect(res.status).toBe(200)
      expect(mockPaymentEntry).toHaveBeenCalledTimes(1)
      expect(mockPaymentEntry.mock.calls[0][PAYMENT_ACCOUNT_ARG]).toBe('1940')
    })

    it('credits the requested account on the cash path', async () => {
      mockServiceClient.mockReturnValue(
        createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          supplier_invoices: [
            { data: CASH_SI, error: null },
            { data: { ...CASH_SI, status: 'paid', paid_amount: 1000, remaining_amount: 0 }, error: null },
          ],
          company_settings: { data: { accounting_method: 'cash' }, error: null },
          supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
        }).supabase,
      )

      const res = await markPaid(
        makeRequest({ payment_date: '2026-05-12', payment_account: '1940' }),
        detailParams(),
      )

      expect(res.status).toBe(200)
      expect(mockCashEntry).toHaveBeenCalledTimes(1)
      expect(mockCashEntry.mock.calls[0][PAYMENT_ACCOUNT_ARG]).toBe('1940')
      expect(mockPaymentEntry).not.toHaveBeenCalled()
    })

    // The cash entry books the invoice's rows: with none it had no amounts,
    // and the engine refused it only at posting.
    it.each([false, true])('an invoice without rows returns 409 SI_CASH_NO_ROWS and books nothing (dry run %s)', async (dryRun) => {
      const { supabase, calls } = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: { ...CASH_SI, items: [] }, error: null },
        company_settings: { data: { accounting_method: 'cash' }, error: null },
      })
      mockServiceClient.mockReturnValue(supabase)

      const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }, { dryRun }), detailParams())
      const body = (await res.json()) as { error: { code: string } }

      expect(res.status).toBe(409)
      expect(body.error.code).toBe('SI_CASH_NO_ROWS')
      expect(mockCashEntry).not.toHaveBeenCalled()
      // Nothing of the books: only the idempotency record the v1 wrapper keeps.
      const writes = calls.filter((c) => (c.method === 'insert' || c.method === 'update') && c.table !== 'idempotency_keys')
      expect(writes).toEqual([])
    })

    it('omitting payment_account books on the primary bank account', async () => {
      const { supabase, setTable } = accrualClient()
      setTable('cash_accounts', { data: { id: 'ca-1', ledger_account: '1931', enabled: true, currency: 'SEK' }, error: null })
      mockServiceClient.mockReturnValue(supabase)

      const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())

      expect(res.status).toBe(200)
      // This door deliberately does NOT read company_settings
      // .last_supplier_payment_account: that is the dashboard dialog's
      // pre-fill, a person's last choice and no statement about this payment.
      expect(mockPaymentEntry.mock.calls[0][PAYMENT_ACCOUNT_ARG]).toBe('1931')
    })

    it('dry-run names the primary bank account when no account is named', async () => {
      mockServiceClient.mockReturnValue(
        createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          supplier_invoices: { data: APPROVED_SI, error: null },
          company_settings: { data: { accounting_method: 'accrual' }, error: null },
          cash_accounts: { data: { id: 'ca-1', ledger_account: '1931', enabled: true, currency: 'SEK' }, error: null },
        }).supabase,
      )

      const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }, { dryRun: true }), detailParams())

      expect(res.status).toBe(200)
      expect((await res.json()).data.preview.payment_account).toBe('1931')
      expect(mockPaymentEntry).not.toHaveBeenCalled()
    })

    it('dry-run answers the rows with their periodisering', async () => {
      const period = {
        accrual_period_start: '2026-05-01',
        accrual_period_end: '2027-04-30',
        accrual_balance_account: '1790',
      }
      const mock = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: { ...APPROVED_SI, items: [{ ...CASH_SI.items[0], ...period }] }, error: null },
        company_settings: { data: { accounting_method: 'accrual' }, error: null },
      })
      mockServiceClient.mockReturnValue(mock.supabase)

      const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }, { dryRun: true }), detailParams())

      expect(res.status).toBe(200)
      expect((await res.json()).data.preview.items).toEqual([expect.objectContaining(period)])
      expect(mock.payloads('supplier_invoices', 'select')[0]).toMatch(
        /items:supplier_invoice_items\([^)]*accrual_period_start, accrual_period_end, accrual_balance_account/,
      )
    })

    it('dry-run reports the account the commit would credit', async () => {
      mockServiceClient.mockReturnValue(
        createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          supplier_invoices: { data: APPROVED_SI, error: null },
          company_settings: { data: { accounting_method: 'accrual' }, error: null },
        }).supabase,
      )

      const res = await markPaid(
        makeRequest({ payment_date: '2026-05-12', payment_account: '1940' }, { dryRun: true }),
        detailParams(),
      )

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.data.dry_run).toBe(true)
      expect(body.data.preview.payment_account).toBe('1940')
      expect(mockPaymentEntry).not.toHaveBeenCalled()
    })

    it('an account outside the chart returns 400 and books nothing', async () => {
      const { supabase, calls } = accrualClient()
      mockServiceClient.mockReturnValue(supabase)
      mockPaymentEntry.mockRejectedValueOnce(new AccountsNotInChartError(['1999']))

      const res = await markPaid(
        makeRequest({ payment_date: '2026-05-12', payment_account: '1999' }),
        detailParams(),
      )

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
      expect(body.error.details.account_numbers).toEqual(['1999'])
      // Strict-mode: no status flip, no payment row.
      expect(calls.some((c) => c.table === 'supplier_invoices' && c.method === 'update')).toBe(false)
      expect(calls.some((c) => c.table === 'supplier_invoice_payments' && c.method === 'insert')).toBe(false)
    })

    it('a resultatkonto returns 400 SI_PAID_ACCOUNT_NOT_ALLOWED and books nothing', async () => {
      const { supabase, calls } = accrualClient()
      mockServiceClient.mockReturnValue(supabase)

      const res = await markPaid(
        makeRequest({ payment_date: '2026-05-12', payment_account: '3740' }),
        detailParams(),
      )

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('SI_PAID_ACCOUNT_NOT_ALLOWED')
      expect(body.error.details.payment_account).toBe('3740')
      expect(mockPaymentEntry).not.toHaveBeenCalled()
      expect(calls.some((c) => c.table === 'supplier_invoices' && c.method === 'update')).toBe(false)
    })
  })
})

describe('POST .../supplier-invoices/:id/mark-paid: foreign currency books SEK (#2955)', () => {
  // createSupplierInvoicePaymentEntry(supabase, companyId, userId, invoice,
  // paymentAmount, paymentDate, exchangeRateDifference, ...)
  const SEK_ARG = 4
  const FX_DIFF_ARG = 6

  // 37.50 USD at 9.6414, registered at 361.55 kr on 2440.
  const USD_SI = {
    ...APPROVED_SI,
    currency: 'USD',
    exchange_rate: 9.6414,
    total: 37.5,
    total_sek: 361.55,
    subtotal: 37.5,
    vat_amount: 0,
    remaining_amount: 37.5,
    registration_journal_entry_id: 'je-reg',
  }

  /** The invoice, then the resolver's ledger read, then the commit. */
  function usdClient(opts: { sharedRegistration?: boolean } = {}) {
    return createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: [
        { data: USD_SI, error: null },
        { data: { ...USD_SI, status: 'paid', paid_amount: 37.5, remaining_amount: 0 }, error: null },
      ],
      company_settings: { data: { accounting_method: 'accrual' }, error: null },
      supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
      'rpc:document_carried_sek': {
        data: opts.sharedRegistration ? { ok: false, reason: 'registration_voucher_shared' } : { ok: true, sek: 361.55 },
        error: null,
      },
    })
  }

  it('returns 401 without a valid API key', async () => {
    mockValidate.mockResolvedValue({ error: 'invalid api key', status: 401 })
    mockServiceClient.mockReturnValue(usdClient().supabase)
    const res = await markPaid(makeRequest({ exchange_rate_difference: 0 }), detailParams())
    expect(res.status).toBe(401)
    expect(mockPaymentEntry).not.toHaveBeenCalled()
  })

  it('returns 404 for an invoice outside the company', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: null, error: null },
      }).supabase,
    )
    const res = await markPaid(makeRequest({ exchange_rate_difference: 0 }), detailParams())
    expect(res.status).toBe(404)
  })

  it('37.50 USD clears the 361.55 kr the registration put on 2440, not 37.50 kr', async () => {
    const { supabase, calls } = usdClient()
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(
      makeRequest({ payment_date: '2026-05-12', exchange_rate_difference: 0 }),
      detailParams(),
    )

    expect(res.status).toBe(200)
    expect(mockPaymentEntry).toHaveBeenCalledTimes(1)
    expect(mockPaymentEntry.mock.calls[0][SEK_ARG]).toBe(361.55)
    expect(mockPaymentEntry.mock.calls[0][FX_DIFF_ARG]).toBeUndefined()
    // The door reads the registration link it routes and resolves on.
    const invoiceSelect = calls.find((c) => c.table === 'supplier_invoices' && c.method === 'select')
    expect(String(invoiceSelect?.args[0])).toContain('registration_journal_entry_id')
    const paymentRow = calls.find((c) => c.table === 'supplier_invoice_payments' && c.method === 'insert')
    expect(paymentRow?.args[0]).toMatchObject({ amount: 37.5, currency: 'USD', exchange_rate_difference: 0 })
  })

  it('amount_sek derives the kursdifferens from the ledger SEK and records it', async () => {
    const { supabase, calls } = usdClient()
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12', amount_sek: 365 }), detailParams())

    expect(res.status).toBe(200)
    expect(mockPaymentEntry.mock.calls[0][SEK_ARG]).toBe(361.55)
    expect(mockPaymentEntry.mock.calls[0][FX_DIFF_ARG]).toBe(-3.45)
    const paymentRow = calls.find((c) => c.table === 'supplier_invoice_payments' && c.method === 'insert')
    expect(paymentRow?.args[0]).toMatchObject({ exchange_rate_difference: -3.45 })
  })

  it('amount_sek together with exchange_rate_difference is a 400', async () => {
    mockServiceClient.mockReturnValue(usdClient().supabase)
    const res = await markPaid(
      makeRequest({ payment_date: '2026-05-12', amount_sek: 365, exchange_rate_difference: 0 }),
      detailParams(),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(mockPaymentEntry).not.toHaveBeenCalled()
  })

  it('an ambiguous ledger is a 409 and nothing is booked or flipped', async () => {
    const { supabase, calls } = usdClient({ sharedRegistration: true })
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(
      makeRequest({ payment_date: '2026-05-12', exchange_rate_difference: 0 }),
      detailParams(),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SI_PAID_SEK_UNRESOLVED')
    expect(body.error.details.reason).toBe('registration_voucher_shared')
    expect(mockPaymentEntry).not.toHaveBeenCalled()
    expect(calls.some((c) => c.table === 'supplier_invoices' && c.method === 'update')).toBe(false)
  })

  // The select used to omit registration_journal_entry_id, so this door
  // routed every kontantmetoden payment to the cash entry, even for an
  // invoice registered on 2440 before the company switched method: expense
  // and ingående moms booked a second time, the 2440 credit never cleared.
  // The mock returns every column whatever the select asks for, so each test
  // also pins the column onto the select the routing depends on.
  describe('routes on the booking state, not the current accounting method', () => {
    function cashCompanyClient(si: typeof APPROVED_SI | typeof USD_SI) {
      return createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: [
          { data: si, error: null },
          { data: { ...si, status: 'paid', paid_amount: si.total, remaining_amount: 0 }, error: null },
        ],
        company_settings: { data: { accounting_method: 'cash' }, error: null },
        supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
        'rpc:document_carried_sek': { data: { ok: true, sek: 361.55 }, error: null },
      })
    }

    it('kontantmetoden, SEK invoice with a registration verifikat: clears 2440, no second cash entry', async () => {
      const { supabase, calls } = cashCompanyClient(APPROVED_SI)
      mockServiceClient.mockReturnValue(supabase)

      const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())

      expect(res.status).toBe(200)
      expect(mockPaymentEntry).toHaveBeenCalledTimes(1)
      expect(mockPaymentEntry.mock.calls[0][SEK_ARG]).toBe(1000)
      expect(mockCashEntry).not.toHaveBeenCalled()
      const invoiceSelect = calls.find((c) => c.table === 'supplier_invoices' && c.method === 'select')
      expect(String(invoiceSelect?.args[0])).toContain('registration_journal_entry_id')
    })

    it('kontantmetoden, registered foreign invoice: the SEK outcome is required like under accrual', async () => {
      const { supabase, calls } = cashCompanyClient(USD_SI)
      mockServiceClient.mockReturnValue(supabase)

      const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(body.error.details.issues[0].field).toBe('exchange_rate_difference')
      expect(mockPaymentEntry).not.toHaveBeenCalled()
      expect(mockCashEntry).not.toHaveBeenCalled()
      const invoiceSelect = calls.find((c) => c.table === 'supplier_invoices' && c.method === 'select')
      expect(String(invoiceSelect?.args[0])).toContain('registration_journal_entry_id')
    })
  })

  it('dry-run shows the SEK the commit would clear and the kursdifferens', async () => {
    mockServiceClient.mockReturnValue(usdClient().supabase)

    const res = await markPaid(
      makeRequest({ payment_date: '2026-05-12', amount_sek: 365 }, { dryRun: true }),
      detailParams(),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview).toMatchObject({
      payment_amount: 37.5,
      payment_amount_sek: 361.55,
      exchange_rate_difference: -3.45,
    })
    expect(mockPaymentEntry).not.toHaveBeenCalled()
  })
})

describe('POST .../supplier-invoices/:id/mark-paid: one payment path with the dashboard', () => {
  function client(paymentRows: { data: unknown; error: unknown }[]) {
    return createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: APPROVED_SI, error: null },
      company_settings: { data: { accounting_method: 'accrual' }, error: null },
      transactions: { data: [], error: null },
      supplier_invoice_payments: paymentRows,
    })
  }

  it('refuses an amount above what the invoice still owes with the plan\'s own code', async () => {
    mockServiceClient.mockReturnValue(client([{ data: { id: 'pay-1' }, error: null }]).supabase)

    const res = await markPaid(makeRequest({ amount: 1500, payment_date: '2026-05-12' }), detailParams())
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.error.code).toBe('MATCH_SI_AMOUNT_EXCEEDS_REMAINING')
    expect(body.error.details).toMatchObject({ remaining_amount: 1000, excess: 500 })
    expect(mockPaymentEntry).not.toHaveBeenCalled()
  })

  it('a payment row that cannot be written takes the voucher back: the invoice stays open', async () => {
    const { supabase, calls } = client([{ data: null, error: { message: 'insert failed' } }])
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12', force: true }), detailParams())
    const body = await res.json()

    expect(res.status).toBe(500)
    expect(body.error.code).toBe('SI_PAID_FAILED')
    expect(calls.some((c) => c.table === 'supplier_invoices' && c.method === 'update')).toBe(false)
  })
})

describe('POST .../supplier-invoices/:id/mark-paid: a deferred invoice paid before Bokför', () => {
  const UNBOOKED_SI = { ...APPROVED_SI, registration_journal_entry_id: null }
  const registrationEntry = {
    entry_date: '2026-05-01',
    description: 'Leverantörsfaktura LF-1',
    lines: [
      { account_number: '4010', debit_amount: 800, credit_amount: 0, line_description: null },
      { account_number: '2641', debit_amount: 200, credit_amount: 0, line_description: null },
      { account_number: '2440', debit_amount: 0, credit_amount: 1000, line_description: null },
    ],
    total_debit: 1000,
    total_credit: 1000,
    balanced: true,
    note: '',
  }
  const requiredPlan = {
    ok: true as const,
    required: true as const,
    supplierInvoiceId: SI_ID,
    entry: registrationEntry,
    payableSek: 1000,
    createsAccrualSchedules: false,
  }
  function deferredClient() {
    return createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: [
        { data: UNBOOKED_SI, error: null },
        {
          data: {
            ...UNBOOKED_SI,
            status: 'paid',
            paid_amount: 1000,
            remaining_amount: 0,
            payment_journal_entry_id: 'je-si-payment',
            registration_journal_entry_id: 'je-reg-new',
          },
          error: null,
        },
      ],
      company_settings: { data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null },
      transactions: { data: [], error: null },
      supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
    })
  }

  it('returns 401 without a valid API key and plans nothing', async () => {
    mockValidate.mockResolvedValue({ error: 'invalid api key', status: 401 })
    mockServiceClient.mockReturnValue(deferredClient().supabase)
    const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())
    expect(res.status).toBe(401)
    expect(vi.mocked(planRegistrationBeforeSettlement)).not.toHaveBeenCalled()
  })

  it('books the registration first, then the payment, and names both', async () => {
    const { supabase, calls } = deferredClient()
    mockServiceClient.mockReturnValue(supabase)
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: true,
      journalEntryId: 'je-reg-new',
      bookedHere: true,
      warnings: [],
    })

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.data).toMatchObject({
      status: 'paid',
      payment_journal_entry_id: 'je-si-payment',
      registration_journal_entry_id: 'je-reg-new',
    })
    expect(vi.mocked(planRegistrationBeforeSettlement)).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: COMPANY_ID, userId: USER_ID }),
      expect.objectContaining({ id: SI_ID, is_credit_note: false, registration_journal_entry_id: null }),
      { settlementDate: '2026-05-12' },
    )
    const bookOrder = vi.mocked(bookRegistrationBeforeSettlement).mock.invocationCallOrder[0]
    expect(bookOrder).toBeLessThan(mockPaymentEntry.mock.invocationCallOrder[0])
    expect(mockPaymentEntry.mock.calls[0][4]).toBe(1000)
    // The response row carries the registration link the Bokför step set.
    const select = calls.find((c) => c.table === 'supplier_invoices' && c.method === 'select' && String(c.args[0]).includes('registration_journal_entry_id'))
    expect(select).toBeDefined()
  })

  it('dry run shows the registration verifikat and books nothing', async () => {
    mockServiceClient.mockReturnValue(deferredClient().supabase)
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }, { dryRun: true }), detailParams())
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.would_book_registration_first).toBe(true)
    expect(body.data.preview.registration_journal_entry).toEqual(registrationEntry)
    expect(vi.mocked(bookRegistrationBeforeSettlement)).not.toHaveBeenCalled()
    expect(mockPaymentEntry).not.toHaveBeenCalled()
  })

  it('a refused registration refuses the payment with its code and books nothing', async () => {
    const { supabase, calls } = deferredClient()
    mockServiceClient.mockReturnValue(supabase)
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: false,
      code: 'SI_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2025-12-30', registration_first: true, supplier_invoice_id: SI_ID },
    })

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.error.code).toBe('SI_BOOK_NO_FISCAL_PERIOD')
    expect(body.error.details).toMatchObject({ registration_first: true })
    expect(vi.mocked(bookRegistrationBeforeSettlement)).not.toHaveBeenCalled()
    expect(mockPaymentEntry).not.toHaveBeenCalled()
    expect(calls.some((c) => c.table === 'supplier_invoices' && c.method === 'update')).toBe(false)
  })

  it('a typed bookkeeping error from the registration builder answers with its own code', async () => {
    mockServiceClient.mockReturnValue(deferredClient().supabase)
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: false,
      code: 'SI_BOOK_FAILED',
      error: new AccountsNotInChartError(['4010']),
      details: { registration_first: true, supplier_invoice_id: SI_ID },
    })

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
    expect(mockPaymentEntry).not.toHaveBeenCalled()
  })

  it('an invoice booked at registration is paid as before: nothing is booked first', async () => {
    const { supabase } = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: [
        { data: APPROVED_SI, error: null },
        { data: { ...APPROVED_SI, status: 'paid', paid_amount: 1000, remaining_amount: 0 }, error: null },
      ],
      company_settings: { data: { accounting_method: 'accrual' }, error: null },
      transactions: { data: [], error: null },
      supplier_invoice_payments: { data: { id: 'pay-1' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await markPaid(makeRequest({ payment_date: '2026-05-12' }), detailParams())

    expect(res.status).toBe(200)
    expect(vi.mocked(planRegistrationBeforeSettlement)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ registration_journal_entry_id: 'je-registration' }),
      expect.anything(),
    )
    expect(mockPaymentEntry).toHaveBeenCalledTimes(1)
  })
})
