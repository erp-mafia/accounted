import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createQueuedMockSupabase,
  makeInvoice,
  makeCustomer,
  makeCompanySettings,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import type { Logger } from '@/lib/logger'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))
// The draft was not saved again in these tests: invoice-as-read.test.ts covers the check itself.
vi.mock('@/lib/invoices/invoice-as-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-as-read')>()),
  invoiceLinesAsRead: vi.fn(async () => true),
}))

// A draft under a VAT registration abroad fits it unless a test says otherwise: registration-issue.test.ts covers the check itself.
const mockRegistrationRefusal = vi.fn()
vi.mock('@/lib/invoices/registration-issue', () => ({
  registrationIssueRefusal: async (...args: unknown[]) => (await mockRegistrationRefusal(...args)) ?? null,
}))

// The service role, asked only when the caller's own client did not reach the invoice.
const service = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: () => service.supabase,
}))

const mockEnsureInvoiceNumber = vi.fn()
vi.mock('@/lib/invoices/ensure-invoice-number', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/ensure-invoice-number')>()),
  ensureInvoiceNumber: (...args: unknown[]) => mockEnsureInvoiceNumber(...args),
}))

const mockRenderToBuffer = vi.fn()
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: (...args: unknown[]) => mockRenderToBuffer(...args),
  Document: vi.fn(),
  Page: vi.fn(),
  Text: vi.fn(),
  View: vi.fn(),
  StyleSheet: { create: (s: unknown) => s },
}))

vi.mock('@/lib/invoices/pdf-template', () => ({
  InvoicePDF: vi.fn().mockReturnValue('mock-pdf-element'),
  brandingFromCompanySettings: vi.fn().mockReturnValue({}),
}))

const mockCreateInvoiceJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createInvoiceJournalEntry: (...args: unknown[]) =>
    mockCreateInvoiceJournalEntry(...args),
}))

const mockCreateSchedules = vi.fn()
vi.mock('@/lib/bookkeeping/accruals/from-invoices', () => ({
  createSchedulesForCustomerInvoice: (...args: unknown[]) => mockCreateSchedules(...args),
}))

const mockUploadDocument = vi.fn()
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: (...args: unknown[]) => mockUploadDocument(...args),
}))

const mockRecordManualInvoiceDelivery = vi.fn()
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  recordManualInvoiceDelivery: (...args: unknown[]) => mockRecordManualInvoiceDelivery(...args),
}))

const mockRenewPaymentLink = vi.fn()
vi.mock('@/lib/extensions/payment-links', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/extensions/payment-links')>()),
  renewPaymentLinkOfEarlierTry: async (...args: unknown[]) => (await mockRenewPaymentLink(...args)) ?? [],
}))

const mockSettleInvoicePayment = vi.fn()
vi.mock('@/lib/invoices/settle-invoice-payment', () => ({
  settleInvoicePayment: (...args: unknown[]) => mockSettleInvoicePayment(...args),
}))

// No rate to be had unless a test gives one: a foreign draft keeps the one it holds.
const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args),
}))

import {
  archiveIssuedInvoicePdf,
  emailRefusal,
  issuable,
  issueAndBookInvoice,
  lacksMomsRuta,
  markInvoiceSentAndBook,
} from '../issue-and-book-invoice'
import { invoiceLinesAsRead } from '../invoice-as-read'
import { unlinkedVerifikatRefusal } from '../unlinked-verifikat'
import { noFiscalYearMessages } from '../no-fiscal-year-messages'
import { AccountsNotInChartError } from '@/lib/bookkeeping/errors'
import { InvoicePDF } from '@/lib/invoices/pdf-template'
import type { CompanySettings, InvoicePaymentAccount, VatTreatment } from '@/types'
import type { PrintedDefaultPayee } from '@/lib/invoices/invoice-payee'

const log: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => log,
}

const customer = makeCustomer({ id: 'cust-1' })
const settings = makeCompanySettings({
  accounting_method: 'accrual',
  entity_type: 'enskild_firma',
  bankgiro: '123-4567',
}) as CompanySettings

function makeDraft(overrides: Record<string, unknown> = {}) {
  return {
    ...makeInvoice({ id: 'inv-1', invoice_number: 'F-2026010', status: 'draft' }),
    document_type: 'invoice' as const,
    credited_invoice_id: null,
    customer,
    items: [],
    ...overrides,
  }
}

function issue(invoice = makeDraft(), theSettings = settings) {
  return issueAndBookInvoice({
    supabase: mockSupabase as never,
    companyId: 'company-1',
    userId: 'user-1',
    invoice: invoice as never,
    settings: theSettings,
    log,
  })
}

describe('issuable', () => {
  const settings = makeCompanySettings({ bankgiro: '123-4567', vat_registered: true, vat_number: 'SE556677889901' })

  it('passes an ordinary draft', () => {
    expect(issuable(makeInvoice({ status: 'draft', total: 1250 }), settings)).toBeNull()
  })

  it('refuses a credit note without a link: it has no original to name', () => {
    expect(issuable(makeInvoice({ status: 'draft', total: -1250, credited_invoice_id: null }), settings)).toEqual({
      code: 'INVOICE_CREDIT_NOTE_NOT_ISSUABLE',
    })
  })

  it('refuses a company with no payment account, naming the currency', () => {
    const noAccount = makeCompanySettings({ bankgiro: null, plusgiro: null, iban: null, bank_name: null, clearing_number: null, account_number: null, vat_registered: false })
    expect(issuable(makeInvoice({ status: 'draft', total: 1250, currency: 'SEK' }), noAccount)).toEqual({
      code: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
      details: { currency: 'SEK' },
    })
  })

  it('refuses a registered company with no VAT number', () => {
    const noVatNumber = makeCompanySettings({ bankgiro: '123-4567', vat_registered: true, vat_number: null })
    expect(issuable(makeInvoice({ status: 'draft', total: 1250 }), noVatNumber)).toEqual({
      code: 'INVOICE_SEND_VAT_NUMBER_MISSING',
    })
  })

  it("refuses a Swedish invoice whose lines still have a registration's VAT account: a save that stopped half way", () => {
    const line = (over: Record<string, unknown>) => ({ line_type: 'product', vat_rate: 0, vat_account: null, ...over })
    const draft = (over: Record<string, unknown>, lines: Record<string, unknown>[]) =>
      ({ ...makeInvoice({ status: 'draft', total: 1250, ...over }), items: lines }) as Parameters<typeof issuable>[0]
    expect(issuable(draft({}, [line({}), line({ vat_account: '2680' })]), settings)).toEqual({ code: 'INVOICE_VAT_REGISTRATION_CHANGED' })
    expect(issuable(draft({}, [line({})]), settings)).toBeNull()
    expect(
      issuable(draft({ vat_treatment: 'foreign_registration', seller_vat_number: 'NL123456789B13' }, [line({ vat_rate: 21, vat_account: '2680' })]), settings),
    ).toBeNull()
  })

  it('reads the frozen payee: run after the snapshot, an account on the invoice counts', () => {
    const noAccount = makeCompanySettings({ bankgiro: null, plusgiro: null, iban: null, bank_name: null, clearing_number: null, account_number: null, vat_registered: false })
    const withPayee = makeInvoice({ status: 'draft', total: 1250, payment_details: { bankgiro: '123-4567' } as never })
    expect(issuable(withPayee, noAccount)).toBeNull()
  })
})

// crm#2080: a faktura to a business names its seller and buyer with name and
// address (ML 17 kap 24 § p.5-6). A förenklad faktura may leave them out (ML
// 17 kap 26-28 §§): at most 4 000 kr including moms, or a seller outside the
// VAT register at any amount, never where the buyer in another EU country
// pays the VAT. A sale to a private person needs neither unless it is
// construction work (10-11 §§).
describe('issuable: seller and buyer name and address', () => {
  const settings = makeCompanySettings({ bankgiro: '123-4567', vat_registered: true, vat_number: 'SE556677889901' })
  const noAddress = { address_line1: null, address_line2: null, postal_code: null, city: null }
  const draft = (overrides: Record<string, unknown> = {}) =>
    makeInvoice({ status: 'draft', total: 12500, customer: makeCustomer(), ...overrides })

  it('refuses a seller without an address on a full faktura', () => {
    expect(issuable(draft(), makeCompanySettings({ ...settings, ...noAddress }))).toEqual({
      code: 'INVOICE_SEND_SELLER_ADDRESS_MISSING',
    })
  })

  it('refuses a seller without a name on a full faktura', () => {
    expect(issuable(draft(), makeCompanySettings({ ...settings, company_name: '  ' }))).toEqual({
      code: 'INVOICE_SEND_SELLER_ADDRESS_MISSING',
    })
  })

  it('passes a förenklad faktura without the seller address: its organisationsnummer identifies it', () => {
    expect(issuable(draft({ total: 1000 }), makeCompanySettings({ ...settings, ...noAddress }))).toBeNull()
  })

  it('refuses a buyer without an address over 4 000 kr including moms', () => {
    expect(issuable(draft({ customer: makeCustomer(noAddress) }), settings)).toEqual({
      code: 'INVOICE_SEND_BUYER_ADDRESS_MISSING',
    })
  })

  it('refuses a buyer with a street but no postal code or town', () => {
    const streetOnly = makeCustomer({ ...noAddress, address_line1: 'Storgatan 1' })
    expect(issuable(draft({ customer: streetOnly }), settings)?.code).toBe('INVOICE_SEND_BUYER_ADDRESS_MISSING')
  })

  it('passes a buyer and a seller with a postal code and a town but no street', () => {
    const placeOnly = { ...noAddress, postal_code: '111 22', city: 'Stockholm' }
    expect(issuable(draft({ customer: makeCustomer(placeOnly) }), makeCompanySettings({ ...settings, ...placeOnly }))).toBeNull()
  })

  it('passes a buyer without an address at 4 000 kr: a förenklad faktura', () => {
    expect(issuable(draft({ total: 4000, customer: makeCustomer(noAddress) }), settings)).toBeNull()
  })

  it('refuses a buyer without an address on an EU sale under 4 000 kr', () => {
    const euBuyer = makeCustomer({ ...noAddress, customer_type: 'eu_business', country: 'DE' })
    expect(issuable(draft({ total: 1000, vat_treatment: 'reverse_charge', customer: euBuyer }), settings)?.code).toBe(
      'INVOICE_SEND_BUYER_ADDRESS_MISSING',
    )
  })

  it('passes a domestic reverse-charge sale under 4 000 kr without the buyer address: 27 § excludes only an EU buyer', () => {
    const invoice = draft({ total: 1000, vat_treatment: 'reverse_charge_domestic', customer: makeCustomer(noAddress) })
    expect(issuable(invoice, settings)).toBeNull()
  })

  it('passes a sale to a private person without either address', () => {
    const privatePerson = makeCustomer({ ...noAddress, customer_type: 'individual' })
    expect(issuable(draft({ customer: privatePerson, items: [] }), makeCompanySettings({ ...settings, ...noAddress }))).toBeNull()
  })

  it('passes an exempt supply without VAT: 17 kap. 12 § frees it from the invoice', () => {
    const rent = draft({ total: 15000, vat_amount: 0, customer: makeCustomer(noAddress), items: [{ vat_rate: 0, line_type: 'product' }] })
    expect(issuable(rent, settings)).toBeNull()
  })

  it('refuses construction work for a private person over 4 000 kr without the buyer address', () => {
    const privatePerson = makeCustomer({ ...noAddress, customer_type: 'individual' })
    const rot = draft({ customer: privatePerson, items: [{ deduction_type: 'rot' }] })
    expect(issuable(rot, settings)?.code).toBe('INVOICE_SEND_BUYER_ADDRESS_MISSING')
  })

  it('measures a foreign invoice in kronor', () => {
    const eur = { currency: 'EUR', exchange_rate: 11.5, payment_details: { iban: 'DE89370400440532013000' }, customer: makeCustomer(noAddress) }
    expect(issuable(draft({ ...eur, total: 500 }), settings)?.code).toBe('INVOICE_SEND_BUYER_ADDRESS_MISSING')
    expect(issuable(draft({ ...eur, total: 300 }), settings)).toBeNull()
  })

  it('passes a buyer without an address at a seller outside the VAT register, at any amount', () => {
    const momsfri = makeCompanySettings({ ...settings, vat_registered: false, vat_number: null })
    expect(issuable(draft({ total: 50000, vat_treatment: 'exempt', customer: makeCustomer(noAddress) }), momsfri)).toBeNull()
  })

  it('asks nothing of a quote, a proforma or a följesedel', () => {
    const bare = makeCompanySettings({ ...settings, ...noAddress })
    for (const document_type of ['quote', 'proforma', 'delivery_note'] as const) {
      expect(issuable(draft({ document_type, customer: makeCustomer(noAddress) }), bare)).toBeNull()
    }
  })
})

describe('issuable: the VAT in kronor (ML 17 kap. 29 §)', () => {
  const settings = makeCompanySettings({ bankgiro: '123-4567', vat_registered: true, vat_number: 'SE556677889901' })
  const euro = (overrides: Record<string, unknown> = {}) =>
    makeInvoice({
      status: 'draft', currency: 'EUR', subtotal: 1000, vat_amount: 250, total: 1250,
      exchange_rate: null, exchange_rate_date: null, subtotal_sek: null, vat_amount_sek: null, total_sek: null,
      payment_details: { iban: 'DE89370400440532013000' }, customer, ...overrides,
    } as never)

  it('refuses Swedish VAT in another currency without a rate, whether its kronor are missing or the default 0', () => {
    for (const vat_amount_sek of [null, 0]) {
      expect(issuable(euro({ vat_amount_sek }), settings)).toEqual({ code: 'INVOICE_SEND_RATE_MISSING', details: { currency: 'EUR' } })
    }
  })

  it.each<[string, Record<string, unknown>]>([
    ['with its kronor', { exchange_rate: 11.5, subtotal_sek: 11500, vat_amount_sek: 2875, total_sek: 14375 }],
    ['with a rate and no stored kronor, which no later read would fill in', { exchange_rate: 11.5 }],
    ['without VAT', { vat_treatment: 'export', vat_amount: 0, total: 1000 }],
    ['with the VAT of a registration in another country', { vat_treatment: 'foreign_registration', seller_vat_number: 'NL123456789B13' }],
    ['that is a quote', { document_type: 'quote' }],
    ['that is a proforma', { document_type: 'proforma' }],
  ])('passes one %s', (_what, overrides) => {
    expect(issuable(euro(overrides), settings)).toBeNull()
  })
})

describe('emailRefusal', () => {
  it('refuses a följesedel, only that', () => {
    expect(emailRefusal({ document_type: 'delivery_note' })).toEqual({ code: 'INVOICE_SEND_DELIVERY_NOTE' })
    for (const document_type of ['invoice', 'proforma', 'quote'] as const) {
      expect(emailRefusal({ document_type }), document_type).toBeNull()
    }
  })
})

describe('lacksMomsRuta', () => {
  const momsfriSale = { vat_treatment: 'exempt', moms_ruta: null, vat_amount: 0 } as const
  const outsideTheRegister = { vat_registered: false }
  const registered = { vat_registered: true }

  it('is false for a momsfri sale: a seller outside the VAT register, exempt, no VAT', () => {
    expect(lacksMomsRuta(momsfriSale, outsideTheRegister)).toBe(false)
  })

  it('is false for any row with a ruta, whoever sells', () => {
    for (const settings of [registered, outsideTheRegister]) {
      expect(lacksMomsRuta({ ...momsfriSale, moms_ruta: '05', vat_treatment: 'standard_25' }, settings)).toBe(false)
    }
  })

  it('is true for an exempt row at a registered seller: the treatment of a 0 % import is a guess', () => {
    expect(lacksMomsRuta(momsfriSale, registered)).toBe(true)
  })

  it('is true for an exempt row with VAT on it, whoever sells', () => {
    for (const settings of [registered, outsideTheRegister]) {
      expect(lacksMomsRuta({ ...momsfriSale, vat_amount: 152 }, settings)).toBe(true)
    }
  })

  it('is true for a row read without its VAT', () => {
    const { vat_amount: _unread, ...row } = momsfriSale
    expect(lacksMomsRuta(row as typeof momsfriSale, outsideTheRegister)).toBe(true)
  })

  // A Record, so a new treatment does not compile until it says whether its
  // sale states a ruta: lacksMomsRuta itself would refuse it without a word.
  const STATES_A_RUTA: Record<VatTreatment, boolean> = {
    standard_25: true,
    reduced_12: true,
    reduced_6: true,
    reverse_charge: true,
    reverse_charge_domestic: true,
    export: true,
    exempt: false,
    outside_scope: false,
    foreign_registration: false,
  }

  it('is false under a VAT registration in another country, with VAT on it too: that VAT is declared there', () => {
    expect(lacksMomsRuta({ ...momsfriSale, vat_treatment: 'foreign_registration', vat_amount: 210 }, registered)).toBe(false)
  })

  it('is false for an outside_scope row without VAT, whoever sells: no supply in Sweden, no ruta', () => {
    for (const settings of [registered, outsideTheRegister]) {
      expect(lacksMomsRuta({ ...momsfriSale, vat_treatment: 'outside_scope' }, settings)).toBe(false)
    }
  })

  it('is true for an outside_scope row with VAT on it', () => {
    expect(lacksMomsRuta({ ...momsfriSale, vat_treatment: 'outside_scope', vat_amount: 25 }, registered)).toBe(true)
  })

  it.each(Object.keys(STATES_A_RUTA).filter((treatment) => STATES_A_RUTA[treatment as VatTreatment]))(
    'is true for %s, which states one, whoever sells',
    (treatment) => {
      const vat_treatment = treatment as VatTreatment
      for (const settings of [registered, outsideTheRegister]) {
        expect(lacksMomsRuta({ ...momsfriSale, vat_treatment }, settings)).toBe(true)
      }
    },
  )
})

describe('issueAndBookInvoice', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockRenderToBuffer.mockResolvedValue(Buffer.from('fake-pdf'))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })
    mockCreateSchedules.mockResolvedValue({ created: 0, failed: 0 })
    mockRecordManualInvoiceDelivery.mockResolvedValue({ id: 'delivery-1' })
    mockEnsureInvoiceNumber.mockResolvedValue('F-2026010')
  })

  it('rejects when the payment account is missing, before number allocation', async () => {
    const bare = {
      ...settings,
      invoice_payment_accounts: {},
      clearing_number: null,
      account_number: null,
      bankgiro: null,
      plusgiro: null,
      swish: null,
      iban: null,
    } as CompanySettings

    const result = await issue(makeDraft({ invoice_number: null }), bare)

    expect(result).toEqual({
      ok: false,
      errorCode: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
      details: { currency: 'SEK' },
    })
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('rejects a VAT-registered company without VAT number, before number allocation', async () => {
    const broken = { ...settings, vat_registered: true, vat_number: null } as CompanySettings

    const result = await issue(makeDraft({ invoice_number: null }), broken)

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_SEND_VAT_NUMBER_MISSING' })
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  // crm#2080: the reporter's flow, a buyer with only a name on a 12 500 kr
  // faktura, then a company that skipped its address at onboarding.
  it('rejects a buyer without an address, before number allocation', async () => {
    const nameOnly = makeCustomer({ address_line1: null, address_line2: null, postal_code: null, city: null })

    const result = await issue(makeDraft({ invoice_number: null, customer: nameOnly }))

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_SEND_BUYER_ADDRESS_MISSING' })
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('rejects a company without an address, before number allocation', async () => {
    const noAddress = { ...settings, address_line1: null, postal_code: null, city: null } as CompanySettings

    const result = await issue(makeDraft({ invoice_number: null }), noAddress)

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_SEND_SELLER_ADDRESS_MISSING' })
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  // Nothing is booked at issue here, so no booking refuses it later.
  it.each([
    ['kontantmetoden', { accounting_method: 'cash' }],
    ['deferred booking', { defer_invoice_booking: true }],
  ])('rejects VAT in euro without a rate under %s, before number allocation', async (_what, method) => {
    const euro = {
      invoice_number: null, currency: 'EUR', subtotal: 1000, vat_amount: 250, total: 1250,
      exchange_rate: null, exchange_rate_date: null, subtotal_sek: null, vat_amount_sek: null, total_sek: null,
    }
    const theSettings = { ...settings, ...method, invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } } as unknown as CompanySettings

    const result = await issue(makeDraft(euro), theSettings)

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_SEND_RATE_MISSING', details: { currency: 'EUR' } })
    expect(mockFetchExchangeRate).toHaveBeenCalled()
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
  })

  it('issues for an unregistered company without VAT number', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    const unregistered = {
      ...settings,
      vat_registered: false,
      vat_number: null,
      defer_invoice_booking: true,
    } as CompanySettings

    const result = await issue(makeDraft(), unregistered)

    expect(result).toEqual({ ok: true, journalEntryId: null, partialFailures: [] })
  })

  it('refuses a draft whose customer was deleted, before a number is taken (crm#263)', async () => {
    const result = await issue(makeDraft({ invoice_number: null, customer_id: null, customer: null }))

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_CUSTOMER_MISSING' })
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses an imported draft with a row at a foreign VAT rate, before anything is written', async () => {
    // An imported OSS sale: the row keeps Fortnox's 19 % (DE).
    const oss = makeDraft({
      invoice_number: null,
      currency: 'EUR',
      exchange_rate: 11.5,
      items: [
        { id: 'item-1', line_type: 'product', description: 'Vara DE', quantity: 1, unit: 'st', unit_price: 100, line_total: 100, vat_rate: 19, vat_amount: 19 },
      ],
    })

    const result = await issue(oss)

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_BOOKING_FOREIGN_VAT_RATE', details: { vat_rate: 19 } })
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  describe('a foreign draft', () => {
    const paidInEuro = { ...settings, invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } } as CompanySettings
    const euroDraft = (overrides: Record<string, unknown> = {}) =>
      makeDraft({ currency: 'EUR', invoice_date: '2026-12-21', subtotal: 1000, vat_amount: 250, total: 1250, ...overrides })

    it('saved without a rate is issued and booked at the one read now', async () => {
      const atItsRate = { exchange_rate: 11.2465, exchange_rate_date: '2026-12-21', subtotal_sek: 11246.5, vat_amount_sek: 2811.63, total_sek: 14058.13 }
      mockFetchExchangeRate.mockResolvedValueOnce({ currency: 'EUR', rate: 11.2465, date: '2026-12-21' })
      mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // the rate, on the draft
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
      enqueue({ data: null, error: null }) // journal_entry_id link

      expect(await issue(euroDraft(), paidInEuro)).toEqual({ ok: true, journalEntryId: 'je-1', partialFailures: [] })

      expect(findCalls('invoices', 'update')).toEqual([[atItsRate], [{ status: 'sent' }], [{ journal_entry_id: 'je-1' }]])
      expect(mockCreateInvoiceJournalEntry.mock.calls[0]![3]).toMatchObject(atItsRate)
      // The issue step compares the row with the rate just stored on it.
      expect(findCalls('invoices', 'match').at(-1)).toEqual([expect.objectContaining({ exchange_rate: 11.2465 })])
    })

    it('with edited lines keeps the rate those lines were worked out at', async () => {
      mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
      enqueue({ data: null, error: null }) // journal_entry_id link

      await issueAndBookInvoice({
        supabase: mockSupabase as never,
        companyId: 'company-1',
        userId: 'user-1',
        invoice: euroDraft({ exchange_rate: 11.2235, exchange_rate_date: '2026-12-18', total_sek: 14029.38 }) as never,
        settings: paidInEuro,
        log,
        customLines: [
          { account_number: '1510', debit_amount: 14029.38, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 14029.38 },
        ] as never,
      })

      expect(mockFetchExchangeRate).not.toHaveBeenCalled()
      expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ journal_entry_id: 'je-1' }]])
    })
  })

  it('refuses a draft that no longer fits its VAT registration abroad, before anything is written', async () => {
    mockRegistrationRefusal.mockResolvedValueOnce({ code: 'INVOICE_VAT_REGISTRATION_CHANGED', details: { rows: [1] } })

    const result = await issue(makeDraft({ invoice_number: null, vat_treatment: 'foreign_registration' }))

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_VAT_REGISTRATION_CHANGED', details: { rows: [1] } })
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('fails with INVOICE_CREATE_NUMBER_ASSIGN_FAILED when numbering fails', async () => {
    mockEnsureInvoiceNumber.mockRejectedValue(new Error('sequence exhausted'))

    const result = await issue()

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_CREATE_NUMBER_ASSIGN_FAILED' })
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('answers a series that is behind with its own code, sentence and numbers', async () => {
    const { InvoiceNumberSeriesBehindError } = await import('@/lib/invoices/ensure-invoice-number')
    const behind = new InvoiceNumberSeriesBehindError({ prefix: '', highest_number: 1002, first_allowed: 1003 })
    mockEnsureInvoiceNumber.mockRejectedValue(behind)

    const result = await issue()

    expect(result).toEqual({
      ok: false,
      errorCode: 'INVOICE_NUMBER_SERIES_BEHIND',
      details: { prefix: '', highest_number: 1002, first_allowed: 1003 },
      messageSv: behind.message,
      messageEn: behind.messageEn,
    })
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('returns INVOICE_MARK_SENT_RACE when another request flipped the draft first', async () => {
    enqueue({ data: [], error: null }) // CAS update matches no row
    enqueue({ data: { status: 'sent' }, error: null }) // issued by the other one

    const result = await issue()

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_MARK_SENT_RACE' })
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mockUploadDocument).not.toHaveBeenCalled()
  })

  it('does not issue a draft that was saved again since it was read', async () => {
    enqueue({ data: [], error: null }) // CAS: the row no longer says what was read
    enqueue({ data: { status: 'draft' }, error: null }) // and it is still a draft

    const result = await issue()

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mockUploadDocument).not.toHaveBeenCalled()
  })

  it('compares the VAT registration, the kind of sale and the number it prints with what was read', async () => {
    const registration = { vat_registration_id: 'registration-1', vat_treatment_override: 'standard', seller_vat_number: 'NL123456789B13' }
    enqueue({ data: [], error: null })
    enqueue({ data: { status: 'draft' }, error: null })
    await issue(makeDraft({ vat_treatment: 'foreign_registration', ...registration }))
    expect(findCalls('invoices', 'match')).toEqual([[expect.objectContaining(registration)]])

    reset()
    enqueue({ data: [], error: null })
    enqueue({ data: { status: 'draft' }, error: null })
    await issue(makeDraft({ vat_registration_id: null, vat_treatment_override: null, seller_vat_number: null }))
    for (const column of ['vat_registration_id', 'vat_treatment_override', 'seller_vat_number']) {
      expect(findCalls('invoices', 'is')).toContainEqual([column, null])
    }
  })

  it('does not issue a draft whose lines were saved again since it was read, and leaves it untouched', async () => {
    vi.mocked(invoiceLinesAsRead).mockResolvedValueOnce(false)
    const draft = makeDraft()

    expect(await issue(draft)).toEqual({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(invoiceLinesAsRead).toHaveBeenCalledExactlyOnceWith(mockSupabase, 'inv-1', draft.items)
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mockUploadDocument).not.toHaveBeenCalled()
  })

  it('stays a draft when its lines cannot be read again', async () => {
    vi.mocked(invoiceLinesAsRead).mockRejectedValueOnce(new Error('statement timeout'))

    expect(await issue()).toEqual({ ok: false, errorCode: 'INVOICE_MARK_SENT_STATUS_FAILED' })
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalled()
  })

  it('reports a removed payment account as a change while the invoice is still a draft', async () => {
    enqueue({ data: [], error: null }) // CAS update matches no row
    enqueue({ data: { status: 'draft', payment_cash_account_id: null }, error: null })

    const result = await markInvoiceSentAndBook({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: makeDraft({ payment_cash_account_id: 'removed-account' }) as never,
      settings,
      log,
    })

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('restores the draft and fails closed when the journal entry cannot be created', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    const refusal = new Error('Period locked')
    mockCreateInvoiceJournalEntry.mockRejectedValue(refusal)
    enqueue({ data: null, error: null }) // no verifikat stands
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // rollback update

    const result = await issue()

    // The engine's refusal and its Swedish reason reach the door, so it can
    // answer with the engine's own code (v1, MCP) instead of a generic one.
    expect(result).toEqual({
      ok: false,
      errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED',
      reason: expect.any(String),
      bookingError: refusal,
    })
    // Two invoice updates: the CAS flip and the rollback to draft.
    expect(findCalls('invoices', 'update')).toEqual([
      [{ status: 'sent' }],
      [{ status: 'draft' }],
    ])
    expect(mockUploadDocument).not.toHaveBeenCalled()
  })

  describe('when the session that issued the invoice no longer reaches it', () => {
    // After a company switch in another tab the insert of the verifikat is
    // refused and every other statement matches no row.
    const refusal = { code: '42501', message: 'new row violates row-level security policy for table "journal_entries"' }

    beforeEach(() => {
      service.reset()
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip, before the switch
      mockCreateInvoiceJournalEntry.mockRejectedValue(refusal)
      enqueue({ data: null, error: null }) // the session sees no verifikat
      enqueue({ data: [], error: null }) // and its way back matches no row
    })

    it('puts the draft back on the service role, for this invoice alone', async () => {
      service.enqueue({ data: [], error: null }) // no posted verifikat
      service.enqueue({ data: [{ id: 'inv-1' }], error: null })

      expect(await issue()).toMatchObject({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED' })
      expect(service.findCalls('invoices', 'update')).toEqual([[{ status: 'draft' }]])
      expect(service.findCalls('invoices', 'eq')).toEqual([['id', 'inv-1'], ['company_id', 'company-1'], ['status', 'sent']])
      expect(service.findCalls('invoices', 'is')).toEqual([['journal_entry_id', null]])
    })

    it('leaves it issued when a verifikat the session could not see is posted: a draft would be booked twice', async () => {
      service.enqueue({ data: [{ id: 'je-7' }], error: null })

      expect(await issue()).toMatchObject({ ok: false })
      expect(service.findCalls('journal_entries', 'eq')).toEqual([['company_id', 'company-1'], ['source_id', 'inv-1'], ['status', 'posted']])
      expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }]])
      expect(service.findCalls('invoices', 'update')).toEqual([])
    })

    it('leaves it issued when the books cannot be read', async () => {
      service.enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

      expect(await issue()).toMatchObject({ ok: false })
      expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }]])
      expect(service.findCalls('invoices', 'update')).toEqual([])
      expect(log.error).toHaveBeenCalled()
    })
  })

  describe('when the booking failed although its verifikat may be posted', () => {
    const lostAnswer = new Error('fetch failed')
    const unread = { data: null, error: { message: 'canceling statement due to statement timeout' } }

    beforeEach(() => {
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
      mockCreateInvoiceJournalEntry.mockRejectedValue(lostAnswer)
    })

    it('goes on with the verifikat that was posted: a draft put back would be booked twice', async () => {
      enqueue({ data: { id: 'je-7', status: 'posted' }, error: null })

      expect(await issue()).toEqual({ ok: true, journalEntryId: 'je-7', partialFailures: [] })
      expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ journal_entry_id: 'je-7' }]])
      expect(findCalls('journal_entries', 'eq')).toEqual(
        expect.arrayContaining([['company_id', 'company-1'], ['source_type', 'invoice_created'], ['source_id', 'inv-1']]),
      )
      expect(mockCreateSchedules).toHaveBeenCalled()
      expect(mockUploadDocument).toHaveBeenCalledTimes(1)
    })

    it('keeps the invoice issued when the books cannot be read, and says so', async () => {
      enqueue(unread)
      enqueue(unread)

      expect(await issue()).toEqual({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOKING_UNREAD' })
      expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }]])
      expect(mockUploadDocument).not.toHaveBeenCalled()
    })

    it('puts the draft back when only a reversed verifikat is in the books', async () => {
      enqueue({ data: { id: 'je-old', status: 'reversed' }, error: null })
      enqueue({ data: [{ id: 'inv-1' }], error: null })

      expect(await issue()).toMatchObject({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED' })
      expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
    })
  })

  describe('when the draft already has a verifikat: its booking landed after the draft was put back', () => {
    const paid = () =>
      markInvoiceSentAndBook({
        supabase: mockSupabase as never,
        companyId: 'company-1',
        userId: 'user-1',
        invoice: makeDraft() as never,
        settings,
        log,
        paidAtIssue: { settlementAccountNumber: '1930' },
      })

    it.each([
      ['an ordinary issue', () => issue()],
      ['a kontantfaktura', paid],
    ])('refuses %s with the verifikat, still a draft, and books nothing', async (_label, issueIt) => {
      const refusal = { code: 'VOUCHER_POSTED_NOT_LINKED' as const, details: { journal_entry_id: 'je-cash', voucher: 'A7', invoice_id: 'inv-1' } }
      vi.mocked(unlinkedVerifikatRefusal).mockResolvedValueOnce(refusal)

      expect(await issueIt()).toEqual({ ok: false, errorCode: refusal.code, details: refusal.details })
      expect(vi.mocked(unlinkedVerifikatRefusal)).toHaveBeenCalledWith(mockSupabase, 'company-1', ['inv-1'], 'payment_with_sale')
      expect(findCalls('invoices', 'update')).toEqual([])
      expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
      expect(mockSettleInvoicePayment).not.toHaveBeenCalled()
    })

    it('stays a draft when the books cannot be read', async () => {
      vi.mocked(unlinkedVerifikatRefusal).mockRejectedValueOnce(new Error('statement timeout'))

      expect(await issue()).toEqual({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED' })
      expect(findCalls('invoices', 'update')).toEqual([])
    })
  })

  it('renews the payment link of an earlier try before anything is issued, and says when that failed', async () => {
    const draft = makeDraft()
    const linkFailure = { step: 'payment_link', reason: 'Betalningslänken kunde inte förnyas.' }
    mockRenewPaymentLink.mockImplementationOnce(async () => {
      expect(findCalls('invoices', 'update')).toEqual([])
      return [linkFailure]
    })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-7' })
    enqueue({ data: null, error: null }) // journal_entry_id link

    expect(await issue(draft)).toMatchObject({ ok: true, partialFailures: expect.arrayContaining([linkFailure]) })
    expect(mockRenewPaymentLink).toHaveBeenCalledExactlyOnceWith(mockSupabase, 'company-1', 'user-1', draft, log)
  })

  it.each([
    ['left empty', { payment_cash_account_id: null, autogiro_payer_number: null, delivery_date: null, exchange_rate: null, delivery_country: null, ore_rounding: null, payment_link_url: null }],
    ['filled in', { payment_cash_account_id: null, autogiro_payer_number: '556677', delivery_date: '2026-06-10', exchange_rate: 11.5, delivery_country: 'NO', ore_rounding: false, payment_link_url: 'https://pay.example/1' }],
  ])('issues the draft only as it was read, what is optional %s: what the invoice asks for and how it is booked is compared', async (_case, optional) => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-7' })
    enqueue({ data: null, error: null }) // journal_entry_id link
    const asRead = {
      document_type: 'invoice' as const,
      customer_id: 'customer-1',
      invoice_date: '2026-06-15',
      due_date: '2026-07-15',
      currency: 'SEK' as const,
      subtotal: 1234.57,
      vat_amount: 308.64,
      vat_treatment: 'standard_25' as const,
      total: 1543.21,
      deduction_total: 0,
      default_dimensions: { '1': 'KS 10' },
    }

    expect(await issue(makeDraft({ ...asRead, ...optional }))).toMatchObject({ ok: true })

    const compared = findCalls('invoices', 'match').map(([query]) => Object.fromEntries(Object.entries(query as object).filter(([, value]) => value !== undefined)))
    const empty = Object.entries(optional).filter(([, value]) => value === null)
    const filled = Object.entries(optional).filter(([, value]) => value !== null)
    // A JSON column is compared as the JSON it holds.
    expect(compared).toEqual([{ ...asRead, default_dimensions: '{"1":"KS 10"}', ...Object.fromEntries(filled) }])
    expect(findCalls('invoices', 'is')).toEqual(empty)
  })

  it('compares the payment link as it was renewed on the way, not as it was read', async () => {
    const renewed = { payment_link_url: 'https://pay.example/new', stripe_payment_link_id: 'plink_new' }
    const draft = makeDraft({ payment_link_url: 'https://pay.example/old', stripe_payment_link_id: 'plink_old' })
    mockRenewPaymentLink.mockImplementationOnce(async (_supabase, _companyId, _userId, invoice) => {
      Object.assign(invoice, renewed)
      return []
    })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-7' })
    enqueue({ data: null, error: null }) // journal_entry_id link

    expect(await issue(draft)).toMatchObject({ ok: true })
    expect(findCalls('invoices', 'match')).toEqual([[expect.objectContaining({ payment_link_url: renewed.payment_link_url })]])
  })

  it('books, links, archives the PDF, records delivery and emits invoice.sent', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-7' })
    enqueue({ data: null, error: null }) // journal_entry_id link

    const emitted: string[] = []
    eventBus.on('invoice.sent', async () => {
      emitted.push('invoice.sent')
    })

    const result = await issue()

    expect(result).toEqual({ ok: true, journalEntryId: 'je-7', partialFailures: [] })
    expect(mockCreateInvoiceJournalEntry).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'inv-1' }),
      'enskild_firma',
      customer.name,
      { posting: expect.any(Function) }, // what the door saw, read by the posting port only while POSTING_EVENTS is on
    )
    expect(mockCreateSchedules).toHaveBeenCalled()
    expect(mockUploadDocument).toHaveBeenCalledTimes(1)
    expect(mockRecordManualInvoiceDelivery).toHaveBeenCalledWith({
      supabase: mockSupabase,
      companyId: 'company-1',
      userId: 'user-1',
      invoiceId: 'inv-1',
    })
    expect(emitted).toEqual(['invoice.sent'])
  })

  it('marks sent WITHOUT booking under deferred booking (#967)', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip

    const result = await issue(makeDraft(), {
      ...settings,
      defer_invoice_booking: true,
    } as CompanySettings)

    expect(result).toEqual({ ok: true, journalEntryId: null, partialFailures: [] })
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    // Still a real issuance: underlag archived and delivery recorded.
    expect(mockUploadDocument).toHaveBeenCalledTimes(1)
    expect(mockRecordManualInvoiceDelivery).toHaveBeenCalledTimes(1)
  })

  it('marks a domestic sale sent WITHOUT booking under kontantmetoden: its payment books it', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip

    const result = await issue(makeDraft({ vat_treatment: 'standard_25' }), {
      ...settings,
      accounting_method: 'cash',
    } as CompanySettings)

    expect(result).toEqual({ ok: true, journalEntryId: null, partialFailures: [] })
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  // ML 2023:200 7 kap. 29-30 §§, SFL 35 kap. 2 §: an EU sale is reported for its
  // invoice's period whatever the method, so kontantmetoden books it at issue too.
  it('books an EU sale at issue under kontantmetoden and links it, so its payment clears 1510', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-eu' })
    enqueue({ data: null, error: null }) // journal_entry_id link

    const result = await issue(makeDraft({ vat_treatment: 'reverse_charge' }), {
      ...settings,
      accounting_method: 'cash',
    } as CompanySettings)

    expect(result).toEqual({ ok: true, journalEntryId: 'je-eu', partialFailures: [] })
    expect(mockCreateInvoiceJournalEntry).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'inv-1', vat_treatment: 'reverse_charge' }),
      'enskild_firma',
      customer.name,
      { posting: expect.any(Function) },
    )
    expect(findCalls('invoices', 'update')).toEqual([
      [{ status: 'sent' }],
      [{ journal_entry_id: 'je-eu' }],
    ])
  })

  it('surfaces PDF-archive failures as partial failures, not errors', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-8' })
    enqueue({ data: null, error: null }) // journal_entry_id link
    mockUploadDocument.mockRejectedValue(new Error('Storage offline'))

    const result = await issue()

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.journalEntryId).toBe('je-8')
      expect(result.partialFailures).toEqual([
        expect.objectContaining({ step: 'pdf_archive' }),
      ])
    }
  })
})

describe('issueAndBookInvoice: kontantfaktura, paid at issue (crm#1281)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockRenderToBuffer.mockResolvedValue(Buffer.from('fake-pdf'))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })
    mockRecordManualInvoiceDelivery.mockResolvedValue({ id: 'delivery-1' })
    mockEnsureInvoiceNumber.mockResolvedValue('F-2026010')
  })

  const paidDraft = () =>
    makeDraft({ invoice_date: '2026-10-17', total: 1250, remaining_amount: 1250, paid_amount: null })

  function issuePaid(theSettings: CompanySettings = settings, invoice = paidDraft()) {
    return issueAndBookInvoice({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: invoice as never,
      settings: theSettings,
      log,
      paidAtIssue: { settlementAccountNumber: '1940' },
    })
  }

  it.each(['accrual', 'cash'] as const)(
    'under %s: no registration verifikat, the whole invoice settled on its date to the chosen account, the receipt archived on that voucher',
    async (method) => {
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
      mockSettleInvoicePayment.mockResolvedValue({
        ok: true,
        newStatus: 'paid',
        newPaidAmount: 1250,
        newRemaining: 0,
        journalEntryId: 'je-cash',
        paidAt: '2026-10-17T12:00:00.000Z',
      })

      const result = await issuePaid({ ...settings, accounting_method: method } as CompanySettings)

      expect(result).toEqual({ ok: true, journalEntryId: 'je-cash', partialFailures: [] })
      // Never a 1510 registration entry: the payment's cash entry is the one verifikat.
      expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
      expect(mockCreateSchedules).not.toHaveBeenCalled()
      expect(mockSettleInvoicePayment).toHaveBeenCalledWith(
        mockSupabase,
        'company-1',
        'user-1',
        expect.objectContaining({
          invoice: expect.objectContaining({ id: 'inv-1', status: 'sent' }),
          paymentAmountInInvoiceCurrency: 1250,
          paymentDate: '2026-10-17',
          accountingMethod: method,
          settlementAccountNumber: '1940',
          paymentSource: 'manual',
          recognizeSaleAtPayment: true,
        }),
      )
      // The archived underlag is the receipt (BETALD), linked to the cash voucher.
      expect(InvoicePDF).toHaveBeenCalledWith(
        expect.objectContaining({ invoice: expect.objectContaining({ status: 'paid', remaining_amount: 0 }) }),
      )
      expect(mockUploadDocument).toHaveBeenCalledWith(
        mockSupabase,
        'user-1',
        'company-1',
        expect.anything(),
        expect.objectContaining({ journal_entry_id: 'je-cash' }),
      )
      expect(mockRecordManualInvoiceDelivery).toHaveBeenCalledTimes(1)
    },
  )

  // The one refusal every door gets (dashboard and v1 mark-sent, the MCP
  // approval): checked before the payee is frozen or a number taken.
  it.each([
    ['not_invoice', { document_type: 'proforma' }, null],
    ['credit_note', { credited_invoice_id: 'inv-0' }, null],
    ['self_billed', { is_self_billed: true }, null],
    ['periodisering', { items: [{ accrual_period_start: '2026-11-01', accrual_period_end: '2027-10-31' }] }, null],
    [
      'custom_lines',
      {},
      [
        { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1250 },
      ],
    ],
    ['dated_ahead', { invoice_date: '2099-01-01' }, undefined],
  ])('refuses %s before anything changes', async (reason, overrides, customLines) => {
    const result = await issueAndBookInvoice({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: { ...paidDraft(), ...overrides } as never,
      settings,
      log,
      customLines: customLines as never,
      paidAtIssue: { settlementAccountNumber: '1940' },
    })

    expect(result).toEqual({
      ok: false,
      errorCode: 'INVOICE_PAID_AT_ISSUE_NOT_ALLOWED',
      details: { reason },
    })
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockSettleInvoicePayment).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
  })

  // An agent's proposal shows the verifikat before it is approved: rounded to
  // whole kronor, or with its öre.
  describe('the öresavrundning an approver was shown', () => {
    async function issueShown(own: boolean | null, oreRoundingShown?: boolean) {
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
      mockSettleInvoicePayment.mockResolvedValue({
        ok: true,
        newStatus: 'paid',
        newPaidAmount: 687.5,
        newRemaining: 0,
        journalEntryId: 'je-cash',
        paidAt: '2026-10-17T12:00:00.000Z',
      })
      const result = await issueAndBookInvoice({
        supabase: mockSupabase as never,
        companyId: 'company-1',
        userId: 'user-1',
        invoice: { ...paidDraft(), total: 687.5, remaining_amount: 687.5, ore_rounding: own } as never,
        settings,
        log,
        paidAtIssue: { settlementAccountNumber: '1940', oreRoundingShown },
      })
      expect(result).toMatchObject({ ok: true, journalEntryId: 'je-cash' })
      const [, , , paid] = mockSettleInvoicePayment.mock.calls[0]
      const [printed] = vi.mocked(InvoicePDF).mock.calls[0] as unknown as [{ invoice: { ore_rounding: boolean | null } }]
      return {
        written: findCalls('invoices', 'update')[0],
        booked: paid.oreRoundingShown,
        // The verifikat and the archived PDF read the same row.
        choices: [paid.invoice.ore_rounding, printed.invoice.ore_rounding],
      }
    }

    it.each([true, false])('%s: a draft without a choice of its own is issued, booked and printed with it', async (shown) => {
      expect(await issueShown(null, shown)).toEqual({
        written: [{ status: 'sent', ore_rounding: shown }],
        booked: shown,
        choices: [shown, shown],
      })
      // Compared with the draft as it was read, not with what is written.
      expect(findCalls('invoices', 'is')).toContainEqual(['ore_rounding', null])
    })

    it('a draft that makes the same choice is booked so, also with 3740 switched off since: the engine then refuses', async () => {
      expect(await issueShown(true, true)).toMatchObject({ booked: true, choices: [true, true] })
    })

    it.each([
      [true, false],
      [false, true],
    ])('a draft that says %s itself keeps that, and is booked as shown (%s) as far as it allows', async (own, shown) => {
      expect(await issueShown(own, shown)).toEqual({ written: [{ status: 'sent' }], booked: shown, choices: [own, own] })
    })

    it.each([
      [null, { status: 'draft', ore_rounding: null }],
      [true, { status: 'draft' }],
    ])('a refused booking leaves the draft with the choice it had: %s', async (own, putBack) => {
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
      mockSettleInvoicePayment.mockResolvedValue({ ok: false, code: 'INVOICE_PAID_NO_FISCAL_PERIOD' })
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore to draft

      const result = await issueAndBookInvoice({
        supabase: mockSupabase as never,
        companyId: 'company-1',
        userId: 'user-1',
        invoice: { ...paidDraft(), total: 687.5, remaining_amount: 687.5, ore_rounding: own } as never,
        settings,
        log,
        paidAtIssue: { settlementAccountNumber: '1940', oreRoundingShown: true },
      })

      expect(result).toMatchObject({ ok: false, errorCode: 'INVOICE_PAID_NO_FISCAL_PERIOD' })
      expect(findCalls('invoices', 'update').at(-1)).toEqual([putBack])
    })

    it("nobody was shown anything (the editor, the API): the company's setting is taken when it is issued", async () => {
      expect(await issueShown(null)).toEqual({ written: [{ status: 'sent' }], booked: undefined, choices: [null, null] })
    })
  })

  // crm#2324: card and Klarna money is a claim on the provider until the
  // payout (1686, or the account the store books the method to), not 19xx.
  it('pays it to 1686 without reading the stores', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    mockSettleInvoicePayment.mockResolvedValue({
      ok: true,
      newStatus: 'paid',
      newPaidAmount: 1250,
      newRemaining: 0,
      journalEntryId: 'je-cash',
      paidAt: '2026-10-17T12:00:00.000Z',
    })

    const result = await issueAndBookInvoice({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: paidDraft() as never,
      settings,
      log,
      paidAtIssue: { settlementAccountNumber: '1686' },
    })

    expect(result).toEqual({ ok: true, journalEntryId: 'je-cash', partialFailures: [] })
    expect(findCalls('webshop_store_settings', 'select')).toEqual([])
    expect(mockSettleInvoicePayment).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      expect.objectContaining({ settlementAccountNumber: '1686', recognizeSaleAtPayment: true }),
    )
  })

  it('books it in the series the store of its webshop order names for the payment method', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    enqueue({ data: { platform: 'woocommerce', store_scope: 'shop.example', payment_method: 'swish', is_paid: true }, error: null }) // the order
    enqueue({ data: { payment_method_account_map: { swish: { mode: 'book', account: '1930', voucher_series: 'S' } } }, error: null }) // its store
    mockSettleInvoicePayment.mockResolvedValue({
      ok: true,
      newStatus: 'paid',
      newPaidAmount: 1250,
      newRemaining: 0,
      journalEntryId: 'je-cash',
      paidAt: '2026-10-17T12:00:00.000Z',
    })

    const result = await issueAndBookInvoice({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: paidDraft() as never,
      settings,
      log,
      paidAtIssue: { settlementAccountNumber: '1930' },
    })

    expect(result).toEqual({ ok: true, journalEntryId: 'je-cash', partialFailures: [] })
    expect(mockSettleInvoicePayment).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      expect.objectContaining({ settlementAccountNumber: '1930', recognizeSaleAtPayment: true, voucherSeries: 'S' }),
    )
  })

  it('takes the company series when the invoice is from no webshop order', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    enqueue({ data: null, error: null }) // no order names the invoice
    mockSettleInvoicePayment.mockResolvedValue({
      ok: true,
      newStatus: 'paid',
      newPaidAmount: 1250,
      newRemaining: 0,
      journalEntryId: 'je-cash',
      paidAt: '2026-10-17T12:00:00.000Z',
    })

    await issueAndBookInvoice({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: paidDraft() as never,
      settings,
      log,
      paidAtIssue: { settlementAccountNumber: '1930' },
    })

    const params = mockSettleInvoicePayment.mock.calls[0][3] as Record<string, unknown>
    expect(params).not.toHaveProperty('voucherSeries')
  })

  it('books nothing and restores the draft when the order cannot be read', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    enqueue({ data: null, error: { message: 'boom' } }) // the order read fails
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore to draft

    const result = await issueAndBookInvoice({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: paidDraft() as never,
      settings,
      log,
      paidAtIssue: { settlementAccountNumber: '1930' },
    })

    expect(result).toEqual(expect.objectContaining({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED' }))
    expect(mockSettleInvoicePayment).not.toHaveBeenCalled()
  })

  it("pays it to an account a store books a payment method to, such as an own 1517 for Klarna", async () => {
    enqueue({
      data: [
        { payment_method_account_map: { klarna: { mode: 'book', account: '1517' }, swish: { mode: 'book', account: '1930' } } },
        { payment_method_account_map: { bacs: { mode: 'invoice' } } },
      ],
      error: null,
    }) // the company's stores
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    mockSettleInvoicePayment.mockResolvedValue({
      ok: true,
      newStatus: 'paid',
      newPaidAmount: 1250,
      newRemaining: 0,
      journalEntryId: 'je-cash',
      paidAt: '2026-10-17T12:00:00.000Z',
    })

    const result = await issueAndBookInvoice({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: paidDraft() as never,
      settings,
      log,
      paidAtIssue: { settlementAccountNumber: '1517' },
    })

    expect(result).toEqual({ ok: true, journalEntryId: 'je-cash', partialFailures: [] })
    expect(findCalls('webshop_store_settings', 'eq')).toEqual([['company_id', 'company-1']])
    expect(mockSettleInvoicePayment).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      expect.objectContaining({ settlementAccountNumber: '1517' }),
    )
  })

  it.each([
    ['a revenue account', '3001'],
    ['the kundfordran a kontantfaktura never has', '1510'],
    ['a provider-looking account no store books to', '1518'],
  ])('refuses %s before anything changes', async (_label, account) => {
    enqueue({
      data: [{ payment_method_account_map: { klarna: { mode: 'book', account: '1517' } } }],
      error: null,
    }) // the company's stores

    const result = await issueAndBookInvoice({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: paidDraft() as never,
      settings,
      log,
      paidAtIssue: { settlementAccountNumber: account },
    })

    expect(result).toEqual({
      ok: false,
      errorCode: 'INVOICE_PAID_AT_ISSUE_ACCOUNT_NOT_ALLOWED',
      details: { account_number: account, provider_accounts: ['1517'] },
    })
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockSettleInvoicePayment).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
  })

  it('restores the draft and answers with the refusal when the payment cannot be booked', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    mockSettleInvoicePayment.mockResolvedValue({
      ok: false,
      code: 'INVOICE_PAID_NO_FISCAL_PERIOD',
      details: { paymentDate: '2026-10-17' },
    })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore to draft

    const result = await issuePaid()

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_PAID_NO_FISCAL_PERIOD' })
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
    // Nothing reaches the customer for a sale the ledger does not have.
    expect(mockUploadDocument).not.toHaveBeenCalled()
    expect(mockRecordManualInvoiceDelivery).not.toHaveBeenCalled()
  })

  it('stays issued when the payment failed but its verifikat stands: a draft would be booked twice', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    mockSettleInvoicePayment.mockResolvedValue({ ok: false, code: 'UPDATE_FAILED', error: new Error('fetch failed') })
    service.reset()
    service.enqueue({ data: [{ id: 'je-cash', voucher_series: 'A', voucher_number: 7 }], error: null }) // posted, never linked

    expect(await issuePaid()).toEqual({
      ok: false,
      errorCode: 'VOUCHER_POSTED_NOT_LINKED',
      details: { journal_entry_id: 'je-cash', voucher: 'A7', invoice_id: 'inv-1' },
    })
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }]])
    expect(service.findCalls('invoices', 'update')).toEqual([])
  })

  it('is not called a draft when the books cannot be read: it stays issued', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    mockSettleInvoicePayment.mockResolvedValue({ ok: false, code: 'BOOKKEEPING_ERROR', error: new Error('fetch failed') })
    service.reset()
    service.enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    expect(await issuePaid()).toEqual({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOKING_UNREAD' })
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }]])
  })

  it('names the race, not the verifikat, when another request settled it first', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    mockSettleInvoicePayment.mockResolvedValue({ ok: false, code: 'INVOICE_PAID_RACE' })
    service.reset()
    service.enqueue({ data: [{ id: 'je-other' }], error: null })

    expect(await issuePaid()).toEqual({ ok: false, errorCode: 'INVOICE_PAID_RACE' })
  })

  it("hands the engine's refusal (a payment account outside the chart) to the door", async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip to sent
    const refusal = new AccountsNotInChartError(['1940'])
    mockSettleInvoicePayment.mockResolvedValue({ ok: false, code: 'BOOKKEEPING_ERROR', error: refusal })
    enqueue({ data: null, error: null }) // made from no webshop order
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore to draft

    const result = await issuePaid()

    expect(result).toEqual({
      ok: false,
      errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED',
      reason: expect.any(String),
      bookingError: refusal,
    })
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
  })
})

describe('markInvoiceSentAndBook', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
  })

  it('never issues an invoice without a customer, whichever path calls it (crm#263)', async () => {
    const result = await markInvoiceSentAndBook({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: makeDraft({ customer_id: null, customer: null }) as never,
      settings,
      log,
    })

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_CUSTOMER_MISSING' })
    // Refused before the status flip: the draft is untouched.
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })
})

// An invoice dated after the company's last fiscal year (dated in 2027 with
// years up to 2026) has no open period for its verifikat: the generator
// answers null. That is the person's to fix, so the issue says so, by the
// date, instead of a 500 that names no cause.
describe('an invoice date without an open fiscal period', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockEnsureInvoiceNumber.mockResolvedValue(undefined)
    mockCreateInvoiceJournalEntry.mockResolvedValue(null)
  })

  const nextYear = () => makeDraft({ invoice_date: '2027-01-07' })

  it('refuses with INVOICE_BOOK_NO_FISCAL_PERIOD when no fiscal year covers the date, and the invoice stays a draft', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore to draft
    enqueue({ data: { bookkeeping_locked_through: null }, error: null }) // company lock date
    enqueue({ data: null, error: null }) // no fiscal period covers 2027-01-07

    const result = await issue(nextYear())

    expect(result).toEqual({
      ok: false,
      errorCode: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2027-01-07' },
      messageSv:
        'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår, eller ändra fakturadatumet. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.',
      messageEn:
        'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years, or change the invoice date. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.',
    })
    // The flip and its undo: nothing is issued, booked or delivered.
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
    // The period is read for the invoice date, not today.
    expect(findCalls('fiscal_periods', 'lte')).toEqual([['period_start', '2027-01-07']])
    expect(mockUploadDocument).not.toHaveBeenCalled()
    expect(mockRecordManualInvoiceDelivery).not.toHaveBeenCalled()
  })

  it('answers a date in a closed year with PERIOD_LOCKED, as the Bokför step does', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore to draft
    enqueue({ data: { bookkeeping_locked_through: null }, error: null })
    enqueue({ data: { id: 'fp-2025', is_closed: true, locked_at: '2026-02-01T00:00:00Z' }, error: null })

    const result = await issue(makeDraft({ invoice_date: '2025-12-20' }))

    expect(result).toEqual({
      ok: false,
      errorCode: 'PERIOD_LOCKED',
      details: { reason: 'period_is_closed', fiscal_period_id: 'fp-2025', invoice_date: '2025-12-20' },
    })
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
  })

  it('says the invoice is issued, never that it is a draft, when the draft could not be put back', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    enqueue({ data: null, error: { message: 'connection reset' } }) // restore to draft fails

    const result = await issue(nextYear())

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_MARK_SENT_BOOKING_UNREAD' })
    // No period was read for a refusal it would not give.
    expect(findCalls('fiscal_periods', 'select')).toEqual([])
  })

  it('keeps INVOICE_MARK_SENT_BOOK_FAILED when the periods cannot be read', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore to draft
    enqueue({ data: null, error: { message: 'connection reset' } }) // company lock date unreadable

    const result = await issue(nextYear())

    expect(result).toEqual({
      ok: false,
      errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED',
      reason: 'Ingen öppen bokföringsperiod hittades för fakturans datum.',
    })
  })

  it('offers another date only for a draft: an issued invoice keeps its date', () => {
    expect(noFiscalYearMessages('2027-01-07', true)).toEqual({
      messageSv:
        'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår, eller ändra fakturadatumet. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.',
      messageEn:
        'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years, or change the invoice date. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.',
    })
    expect(noFiscalYearMessages('2027-01-07', false)).toEqual({
      messageSv:
        'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår och försök igen. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.',
      messageEn:
        'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years and try again. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.',
    })
  })

  const pinned: PrintedDefaultPayee = { cashAccountId: 'acct-default', payee: { bankgiro: '123-4567' } as InvoicePaymentAccount }
  const issuePinned = (invoice = makeDraft()) => markInvoiceSentAndBook({
    supabase: mockSupabase as never,
    companyId: 'company-1',
    userId: 'user-1',
    invoice: invoice as never,
    settings,
    log,
    printedDefaultPayee: pinned,
  })

  it('issues with the printed default pinned (account and details in the status flip)', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: null, error: null }) // journal link

    const invoice = makeDraft()
    await issuePinned(invoice)

    expect(invoice).toMatchObject({ payment_cash_account_id: pinned.cashAccountId, payment_details: pinned.payee })

    expect(findCalls('invoices', 'update')[0]).toEqual([
      { status: 'sent', payment_cash_account_id: 'acct-default', payment_details: { bankgiro: '123-4567' } },
    ])
  })

  it('answers INVOICE_PAYEE_CHANGED when the default changed after the render, and books nothing', async () => {
    enqueue({ data: null, error: { message: 'INVOICE_PAYEE_CHANGED', code: 'P0001' } }) // trigger refusal

    const result = await issuePinned()

    expect(result).toEqual({ ok: false, errorCode: 'INVOICE_PAYEE_CHANGED' })
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('unpins the printed default when the issue is undone back to a draft', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    mockCreateInvoiceJournalEntry.mockRejectedValue(new Error('Period locked'))
    enqueue({ data: [], error: null }) // no standing sale
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore to draft

    service.reset()
    service.enqueue({ data: [], error: null }) // verify there is no posted journal entry

    await issuePinned()

    expect(service.findCalls('invoices', 'update')).toEqual([])

    expect(findCalls('invoices', 'update')[1]).toEqual([
      { status: 'draft', payment_cash_account_id: null, payment_details: null },
    ])
  })

  it('gives every door of the issue step the same refusal (markInvoiceSentAndBook)', async () => {
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS flip
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore to draft

    const result = await markInvoiceSentAndBook({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: nextYear() as never,
      settings,
      log,
    })

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2027-01-07' },
      messageSv: expect.stringContaining('2027-01-07'),
      messageEn: expect.stringContaining('2027-01-07'),
    })
  })
})

describe('archiveIssuedInvoicePdf', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockRenderToBuffer.mockResolvedValue(Buffer.from('fake-pdf'))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })
  })

  function archive(invoice: ReturnType<typeof makeDraft>) {
    return archiveIssuedInvoicePdf({
      supabase: mockSupabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      invoice: invoice as never,
      settings,
      journalEntryId: 'je-1',
      log,
    })
  }

  it('archives the payment-link QR with the "Markera som skickad" PDF, like the send route', async () => {
    // The fixture's bankgiro has a wrong check digit and there is no Swish,
    // so auto reaches the payment link.
    const result = await archive(makeDraft({ payment_link_url: 'https://pay.example.test/inv-1' }))

    expect(result).toBeNull()
    expect(InvoicePDF).toHaveBeenCalledTimes(1)
    expect(InvoicePDF).toHaveBeenCalledWith(
      expect.objectContaining({
        // Rendered as sent (the stale draft row would stamp UTKAST).
        invoice: expect.objectContaining({ status: 'sent' }),
        paymentQr: expect.objectContaining({
          kind: 'payment_link',
          imageDataUrl: expect.stringMatching(/^data:image\/png;base64,/),
        }),
      }),
    )
    expect(mockUploadDocument).toHaveBeenCalledTimes(1)
  })

  it('passes no QR when nothing on the invoice can carry one', async () => {
    await archive(makeDraft())

    expect(InvoicePDF).toHaveBeenCalledWith(expect.objectContaining({ paymentQr: null }))
  })

  it("keeps the kontantfaktura's PDF also when the öre paid beside paid_amount cannot be read", async () => {
    enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    expect(await archive(makeDraft({ status: 'paid', total: 687.5, paid_amount: 687.5 }))).toBeNull()

    expect(InvoicePDF).toHaveBeenCalledWith(
      expect.objectContaining({ invoice: expect.objectContaining({ status: 'paid', paid_amount: 687.5, payment_ore: 0 }) }),
    )
    expect(mockUploadDocument).toHaveBeenCalledTimes(1)
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('paid_amount'), expect.objectContaining({ code: '57014' }))
  })
})
