/**
 * An exact OCR payment booked with nobody confirming, through the confirm
 * route's own booking (bookSupplierBankMatch) with only the engine stubbed:
 * under kontantmetoden the payment is the cost booking (the invoice's lines,
 * their ingående moms and the bank), under faktureringsmetoden it clears
 * leverantörsskulder, a filed momsdeklaration it would change leaves it for a
 * person before anything posts, and a person's confirmation of the same row
 * at the same moment wins the row claim: the verifikat posted here is
 * cancelled and nothing is booked twice.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { getActor } from '@/lib/bookkeeping/actor-context'
import type { CreateJournalEntryInput, SupplierInvoice, SupplierInvoiceItem } from '@/types'

vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  findFiscalPeriod: vi.fn(),
  createJournalEntry: vi.fn(),
  cancelOrphanedEntry: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/settlement-account', () => ({ resolveSettlementAccount: vi.fn(async () => '1930') }))
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({ anchorSupplierInvoiceDocument: vi.fn(async () => null) }))
vi.mock('@/lib/invoices/match-log', () => ({ logMatchEvent: vi.fn(async () => undefined) }))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({ clearSettledInvoiceSuggestions: vi.fn(async () => undefined) }))
vi.mock('@/lib/invoices/paid-events', () => ({ emitSupplierInvoicePaidIfSettled: vi.fn(async () => undefined) }))
const { mockFiled } = vi.hoisted(() => ({ mockFiled: vi.fn() }))
vi.mock('@/lib/vat/voucher-filed-period-warning', () => ({ filedPeriodVoucherWarning: mockFiled }))

const mockDetect = vi.hoisted(() => vi.fn())
vi.mock('@/lib/invoices/duplicate-payment-detection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/duplicate-payment-detection')>()),
  detectDuplicatePaymentVoucher: mockDetect,
}))

const { createJournalEntry, findFiscalPeriod, cancelOrphanedEntry } = await import('@/lib/bookkeeping/engine')
const { logMatchEvent } = await import('@/lib/invoices/match-log')
const { autoBookSupplierPayment, SUPPLIER_AUTO_BOOK_ACTOR_LABEL } = await import('../supplier-payment-auto-book')

const mockedCreate = vi.mocked(createJournalEntry)
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never
const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const SUPPLIER = '00000000-0000-4000-8000-00000000b001'
const INVOICE = '00000000-0000-4000-8000-000000000001'
const TX = '00000000-0000-4000-8000-0000000a0001'
const OCR = '400123456789'

const ITEMS = [
  { id: 'item-0', sort_order: 0, description: 'Skärmar', quantity: 1, unit_price: 1000, line_total: 1000, account_number: '5410', vat_rate: 0.25, vat_amount: 250, dimensions: {} },
  { id: 'item-1', sort_order: 1, description: 'Pärmar', quantity: 1, unit_price: 200, line_total: 200, account_number: '6110', vat_rate: 0.25, vat_amount: 50, dimensions: {} },
] as unknown as SupplierInvoiceItem[]

function invoice(overrides: Partial<SupplierInvoice> = {}): SupplierInvoice {
  return {
    id: INVOICE,
    company_id: COMPANY,
    supplier_id: SUPPLIER,
    arrival_number: 80,
    supplier_invoice_number: 'F-4000',
    invoice_date: '2026-11-01',
    due_date: '2026-11-30',
    status: 'registered',
    currency: 'SEK',
    exchange_rate: null,
    subtotal: 1200,
    vat_amount: 300,
    vat_amount_sek: 300,
    total: 1500,
    total_sek: 1500,
    vat_treatment: 'standard_25',
    reverse_charge: false,
    payment_reference: OCR,
    paid_amount: 0,
    remaining_amount: 1500,
    registration_journal_entry_id: null,
    document_id: null,
    supplier: { id: SUPPLIER, name: 'Kontorsbolaget AB', supplier_type: 'swedish_business' },
    items: ITEMS,
    ...overrides,
  } as unknown as SupplierInvoice
}

const row = {
  id: TX,
  company_id: COMPANY,
  date: '2026-11-28',
  amount: -1500,
  currency: 'SEK',
  amount_sek: null,
  reference: '4001 2345 6789',
  description: 'Bg-betalning',
  cash_account_id: '00000000-0000-4000-8000-00000000ca01',
  journal_entry_id: null,
  supplier_invoice_id: null,
  potential_supplier_invoice_id: null,
  is_ignored: false,
  document_id: null,
}

const has = (chain: { method: string }[], method: string) => chain.some((c) => c.method === method)

function supabaseFor(opts: { accountingMethod: 'accrual' | 'cash'; invoice: SupplierInvoice; personWonRow?: boolean }) {
  return createTableMockSupabase({
    company_settings: { data: { accounting_method: opts.accountingMethod } },
    // The re-read, then the row claim's compare-and-set: a person's
    // confirmation that took the row first leaves the claim nothing.
    transactions: (chain) => (has(chain, 'update') ? { data: opts.personWonRow ? [] : [{ id: TX }] } : { data: row }),
    supplier_invoices: (chain) => (has(chain, 'update') ? { data: [{ id: INVOICE }] } : { data: opts.invoice }),
    supplier_invoice_payments: { data: { id: 'pay-1' } },
    document_attachments: { data: null },
    chart_of_accounts: { data: [] },
    business_events: { data: null },
  })
}

let actorAtPosting: unknown

beforeEach(async () => {
  vi.clearAllMocks()
  vi.stubEnv('POSTING_EVENTS', '')
  eventBus.clear()
  actorAtPosting = undefined
  mockFiled.mockResolvedValue(null)
  const real = await vi.importActual<typeof import('@/lib/invoices/duplicate-payment-detection')>('@/lib/invoices/duplicate-payment-detection')
  mockDetect.mockImplementation(real.detectDuplicatePaymentVoucher)
  vi.mocked(findFiscalPeriod).mockResolvedValue('00000000-0000-4000-8000-00000000f001')
  mockedCreate.mockImplementation(async (_sb, _c, _u, input: CreateJournalEntryInput) => {
    actorAtPosting = getActor()
    return { id: 'je-auto', ...input } as never
  })
  vi.mocked(cancelOrphanedEntry).mockResolvedValue({ data: null, error: null } as never)
})

const book = (supabase: ReturnType<typeof supabaseFor>['supabase']) =>
  autoBookSupplierPayment({ supabase: supabase as never, companyId: COMPANY, userId: USER, log }, TX, INVOICE, 0.98)

const postedLines = () =>
  (mockedCreate.mock.calls[0]?.[3] as CreateJournalEntryInput).lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])

describe('an exact OCR supplier payment booked with nobody confirming', () => {
  it('under kontantmetoden books the cost, its ingående moms and the bank, as the system', async () => {
    const { supabase } = supabaseFor({ accountingMethod: 'cash', invoice: invoice() })

    expect(await book(supabase)).toEqual({ ok: true, journalEntryId: 'je-auto', invoiceStatus: 'paid' })

    expect(mockedCreate).toHaveBeenCalledTimes(1)
    const lines = postedLines()
    expect(lines).toEqual(
      expect.arrayContaining([
        ['5410', 1000, 0],
        ['6110', 200, 0],
        ['2641', 300, 0],
        ['1930', 0, 1500],
      ]),
    )
    expect(lines.some(([account]) => account === '2440')).toBe(false)
    expect((mockedCreate.mock.calls[0][3] as CreateJournalEntryInput).entry_date).toBe('2026-11-28')
    expect(actorAtPosting).toMatchObject({ type: 'system', label: SUPPLIER_AUTO_BOOK_ACTOR_LABEL })
    // The filed-period check read the cost booking itself, on the bank's date.
    expect(mockFiled).toHaveBeenCalledTimes(1)
    const [, , posting, subject] = mockFiled.mock.calls[0]
    expect(subject).toBe('bank_row')
    expect(posting.entry_date).toBe('2026-11-28')
    expect(posting.lines.map((l: { account_number: string }) => l.account_number)).toEqual(expect.arrayContaining(['5410', '6110', '2641', '1930']))
    expect(vi.mocked(logMatchEvent).mock.calls[0]?.[3]).toBe('auto_matched')
  })

  it('under faktureringsmetoden clears leverantörsskulder against the bank', async () => {
    const { supabase } = supabaseFor({ accountingMethod: 'accrual', invoice: invoice({ registration_journal_entry_id: '00000000-0000-4000-8000-00000000e001' }) })

    expect(await book(supabase)).toMatchObject({ ok: true, invoiceStatus: 'paid' })

    expect(postedLines()).toEqual([
      ['2440', 1500, 0],
      ['1930', 0, 1500],
    ])
  })

  it('posts nothing when the booking would change a filed momsdeklaration', async () => {
    mockFiled.mockResolvedValue({ code: 'VOUCHER_IN_FILED_VAT_PERIOD', message_sv: '', message_en: '', details: { tax_period: '2026-11' } })
    const { supabase } = supabaseFor({ accountingMethod: 'cash', invoice: invoice() })

    expect(await book(supabase)).toMatchObject({
      ok: false,
      code: 'MATCH_SI_UNATTENDED_FILED_VAT_PERIOD',
      details: { entry_date: '2026-11-28', tax_period: '2026-11' },
    })
    expect(mockedCreate).not.toHaveBeenCalled()
  })

  it('posts nothing when it cannot be read whether a verifikat already books the payment', async () => {
    mockDetect.mockRejectedValue(new Error('statement timeout'))
    const { supabase } = supabaseFor({ accountingMethod: 'cash', invoice: invoice() })

    expect(await book(supabase)).toMatchObject({ ok: false, code: 'BANK_ROW_READ_FAILED', details: { read: 'duplicate_check' } })
    expect(mockedCreate).not.toHaveBeenCalled()
  })

  it('books once when a person confirms the same row at the same moment: the verifikat posted here is cancelled', async () => {
    const { supabase } = supabaseFor({ accountingMethod: 'accrual', invoice: invoice({ registration_journal_entry_id: '00000000-0000-4000-8000-00000000e001' }), personWonRow: true })

    expect(await book(supabase)).toMatchObject({ ok: false, code: 'MATCH_SI_TX_ALREADY_BOOKED' })
    expect(vi.mocked(cancelOrphanedEntry)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(cancelOrphanedEntry).mock.calls[0]).toContain('je-auto')
  })
})
