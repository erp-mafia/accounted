import { describe, it, expect } from 'vitest'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { HouseworkTypeSchema } from '../schemas'
import { STANDARD_VOUCHER_SERIES_MAP } from '@/lib/bookkeeping/voucher-series-resolver'
import { parseCustomIssuanceLines } from '@/lib/invoices/issuance-custom-lines'
import { makeInvoice } from '@/tests/helpers'
import {
  // Enums
  EntityTypeSchema,
  CustomerTypeSchema,
  SupplierTypeSchema,
  InvoiceDocumentTypeSchema,
  VatTreatmentSchema,
  AccountingMethodSchema,
  CurrencySchema,
  TransactionCategorySchema,
  JournalEntrySourceTypeSchema,
  AccountTypeSchema,
  NormalBalanceSchema,
  DeadlineTypeSchema,
  DeadlinePrioritySchema,
  TaxDeadlineTypeSchema,
  MomsPeriodSchema,
  DocumentUploadSourceSchema,
  // Invoice schemas
  CreateInvoiceItemSchema,
  CreateInvoiceSchema,
  UpdateInvoiceSchema,
  CreateCreditNoteSchema,
  InvoicePreviewSchema,
  InvoiceEmailPreviewSchema,
  SendInvoiceSchema,
  MarkInvoicePaidSchema,
  CreateRecurringScheduleSchema,
  UpdateRecurringScheduleSchema,
  // Customer schemas
  CreateCustomerSchema,
  // Supplier schemas
  CreateSupplierSchema,
  // Supplier invoice schemas
  CreateSupplierInvoiceItemSchema,
  CreateSupplierInvoiceSchema,
  MarkSupplierInvoicePaidSchema,
  // Journal entry schemas
  CreateJournalEntryLineSchema,
  CreateJournalEntrySchema,
  InlineRattelseLineSchema,
  // Single-side line rule (#2551): the other schemas it is applied to
  MarkInvoiceSentSchema,
  BulkBookSchema,
  OpeningBalanceExecuteSchema,
  CreateExpenseClaimSchema,
  // Transaction schemas
  CategorizeTransactionSchema,
  BookTransactionSchema,
  MatchInvoiceSchema,
  MatchSupplierInvoiceSchema,
  MatchBatchSchema,
  // Settings schemas
  UpdateSettingsSchema,
  // Fiscal period schemas
  CreateFiscalPeriodSchema,
  // Deadline schemas
  CreateDeadlineSchema,
  // Account schemas
  CreateAccountSchema,
  UpdateAccountSchema,
  // Reconciliation schemas
  BankLinkSchema,
  RunReconciliationSchema,
  // Update schemas
  UpdateCustomerSchema,
  UpdateSupplierSchema,
  UpdateSupplierInvoiceSchema,
  // Correct/evaluate schemas
  CorrectJournalEntrySchema,
  // Report query schemas
  VatDeclarationQuerySchema,
  // Employee schemas
  CreateEmployeeSchema,
  UpdateEmployeeSchema,
} from '../schemas'
import { MAX_BANK_ROW_SPLIT, MAX_BANK_ROW_VOUCHER_LINKS } from '@/lib/reconciliation/limits'
import { payoutFeeLines } from '@/lib/bookkeeping/payout-fee-lines'

// ============================================================
// Helpers: minimal valid objects for composition
// ============================================================

const validUuid = '550e8400-e29b-41d4-a716-446655440000'

function validInvoiceItem(overrides = {}) {
  return { description: 'Consulting', quantity: 10, unit: 'tim', unit_price: 1000, ...overrides }
}

function validInvoice(overrides = {}) {
  return {
    customer_id: validUuid,
    invoice_date: '2025-03-15',
    due_date: '2025-04-14',
    currency: 'SEK' as const,
    items: [validInvoiceItem()],
    ...overrides,
  }
}

function validCustomer(overrides = {}) {
  return { name: 'Acme AB', customer_type: 'swedish_business' as const, ...overrides }
}

function validSupplier(overrides = {}) {
  return { name: 'Leverantör AB', supplier_type: 'swedish_business' as const, ...overrides }
}

function validSupplierInvoiceItem(overrides = {}) {
  return { description: 'Material', amount: 5000, account_number: '4010', ...overrides }
}

function validSupplierInvoice(overrides = {}) {
  return {
    supplier_id: validUuid,
    supplier_invoice_number: 'F-2025-001',
    invoice_date: '2025-03-01',
    due_date: '2025-03-31',
    items: [validSupplierInvoiceItem()],
    ...overrides,
  }
}

/** A line as the invoice takes it: which VAT rates a line can have is read off the invoice around it. */
function parseSupplierLine(item: Record<string, unknown>) {
  return CreateSupplierInvoiceSchema.safeParse(validSupplierInvoice({ items: [item] }))
}

function validJournalEntryLine(overrides = {}) {
  return { account_number: '1930', debit_amount: 1000, credit_amount: 0, ...overrides }
}

function validJournalEntry(overrides = {}) {
  return {
    fiscal_period_id: validUuid,
    entry_date: '2025-03-15',
    description: 'Bank deposit',
    lines: [
      validJournalEntryLine({ account_number: '1930', debit_amount: 1000, credit_amount: 0 }),
      validJournalEntryLine({ account_number: '3001', debit_amount: 0, credit_amount: 1000 }),
    ],
    ...overrides,
  }
}

// ============================================================
// Enum schema tests
// ============================================================

describe('Enum schemas', () => {
  it('EntityTypeSchema accepts valid values', () => {
    expect(EntityTypeSchema.safeParse('enskild_firma').success).toBe(true)
    expect(EntityTypeSchema.safeParse('aktiebolag').success).toBe(true)
  })

  it('EntityTypeSchema rejects invalid values', () => {
    expect(EntityTypeSchema.safeParse('llc').success).toBe(false)
    expect(EntityTypeSchema.safeParse('').success).toBe(false)
    expect(EntityTypeSchema.safeParse(123).success).toBe(false)
  })

  it('CustomerTypeSchema accepts all 4 types', () => {
    for (const val of ['individual', 'swedish_business', 'eu_business', 'non_eu_business']) {
      expect(CustomerTypeSchema.safeParse(val).success).toBe(true)
    }
  })

  it('SupplierTypeSchema accepts 3 types', () => {
    for (const val of ['swedish_business', 'eu_business', 'non_eu_business']) {
      expect(SupplierTypeSchema.safeParse(val).success).toBe(true)
    }
    // individual is not a valid supplier type
    expect(SupplierTypeSchema.safeParse('individual').success).toBe(false)
  })

  it('VatTreatmentSchema accepts all 6 treatments', () => {
    const treatments = ['standard_25', 'reduced_12', 'reduced_6', 'reverse_charge', 'export', 'exempt']
    for (const val of treatments) {
      expect(VatTreatmentSchema.safeParse(val).success).toBe(true)
    }
  })

  it('CurrencySchema accepts supported currencies', () => {
    for (const c of ['SEK', 'EUR', 'USD', 'GBP', 'NOK', 'DKK', 'CHF', 'CAD', 'AUD']) {
      expect(CurrencySchema.safeParse(c).success).toBe(true)
    }
    expect(CurrencySchema.safeParse('JPY').success).toBe(false)
  })

  it('TransactionCategorySchema accepts all 16 categories', () => {
    const categories = [
      'income_services', 'income_products', 'income_other',
      'expense_equipment', 'expense_software', 'expense_travel',
      'expense_office', 'expense_marketing', 'expense_professional_services',
      'expense_education', 'expense_bank_fees', 'expense_card_fees',
      'expense_currency_exchange', 'expense_other',
      'private', 'uncategorized',
    ]
    for (const c of categories) {
      expect(TransactionCategorySchema.safeParse(c).success).toBe(true)
    }
    expect(TransactionCategorySchema.safeParse('unknown').success).toBe(false)
  })

  it('JournalEntrySourceTypeSchema accepts all source types', () => {
    const sources = [
      'manual', 'bank_transaction', 'invoice_created', 'invoice_paid',
      'invoice_cash_payment', 'credit_note', 'salary_payment',
      'opening_balance', 'year_end', 'storno', 'correction',
      'import', 'system', 'supplier_invoice_registered',
      'supplier_invoice_paid', 'supplier_invoice_cash_payment', 'supplier_credit_note',
      'vat_settlement',
    ]
    for (const s of sources) {
      expect(JournalEntrySourceTypeSchema.safeParse(s).success).toBe(true)
    }
  })

  it('AccountTypeSchema covers all account classes', () => {
    for (const t of ['asset', 'equity', 'liability', 'revenue', 'expense']) {
      expect(AccountTypeSchema.safeParse(t).success).toBe(true)
    }
  })

  it('InvoiceDocumentTypeSchema accepts all document types', () => {
    for (const t of ['invoice', 'proforma', 'delivery_note']) {
      expect(InvoiceDocumentTypeSchema.safeParse(t).success).toBe(true)
    }
  })

  it('AccountingMethodSchema accepts accrual and cash', () => {
    expect(AccountingMethodSchema.safeParse('accrual').success).toBe(true)
    expect(AccountingMethodSchema.safeParse('cash').success).toBe(true)
    expect(AccountingMethodSchema.safeParse('hybrid').success).toBe(false)
  })

  it('MomsPeriodSchema accepts reporting periods', () => {
    for (const p of ['monthly', 'quarterly', 'yearly']) {
      expect(MomsPeriodSchema.safeParse(p).success).toBe(true)
    }
  })

  it('DeadlineTypeSchema and DeadlinePrioritySchema', () => {
    for (const t of ['delivery', 'invoicing', 'report', 'tax', 'other']) {
      expect(DeadlineTypeSchema.safeParse(t).success).toBe(true)
    }
    for (const p of ['critical', 'important', 'normal']) {
      expect(DeadlinePrioritySchema.safeParse(p).success).toBe(true)
    }
  })

  it('TaxDeadlineTypeSchema accepts all Swedish tax deadlines', () => {
    const types = [
      'moms_monthly', 'moms_quarterly', 'moms_yearly', 'f_skatt',
      'arbetsgivardeklaration', 'inkomstdeklaration_ef', 'inkomstdeklaration_ab',
      'arsredovisning', 'arsstamma', 'periodisk_sammanstallning',
    ]
    for (const t of types) {
      expect(TaxDeadlineTypeSchema.safeParse(t).success).toBe(true)
    }
    // Retired: replaced by the statutory arsstamma deadline (ABL 7:10).
    expect(TaxDeadlineTypeSchema.safeParse('bokslut').success).toBe(false)
  })

  it('NormalBalanceSchema', () => {
    for (const b of ['debit', 'credit']) {
      expect(NormalBalanceSchema.safeParse(b).success).toBe(true)
    }
  })

  it('DocumentUploadSourceSchema accepts all sources', () => {
    for (const s of ['camera', 'file_upload', 'email', 'e_invoice', 'scan', 'api', 'system']) {
      expect(DocumentUploadSourceSchema.safeParse(s).success).toBe(true)
    }
  })
})

// ============================================================
// Invoice schemas
// ============================================================

describe('CreateInvoiceSchema: ROT/RUT line completeness', () => {
  const paths = (r: { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } }) =>
    r.success ? [] : r.error!.issues.map((i) => i.path.join('.'))
  const rutLine = (extra: Record<string, unknown>) => validInvoiceItem({ deduction_type: 'rut', ...extra })

  it('requires a same-kind arbetstyp and hours > 0 on invoice documents', () => {
    expect(paths(CreateInvoiceSchema.safeParse(validInvoice({ items: [rutLine({})] })))).toEqual(
      expect.arrayContaining(['items.0.work_type', 'items.0.labor_hours']),
    )
    expect(paths(CreateInvoiceSchema.safeParse(validInvoice({ items: [rutLine({ work_type: 'BYGG', labor_hours: 2 })] })))).toEqual(['items.0.work_type'])
    expect(CreateInvoiceSchema.safeParse(validInvoice({ items: [rutLine({ work_type: 'STAD', labor_hours: 2 })] })).success).toBe(true)
    // Schablontjänst: no hours needed
    expect(CreateInvoiceSchema.safeParse(validInvoice({ items: [rutLine({ work_type: 'TVATT' })] })).success).toBe(true)
  })

  it('does not apply to proformas / delivery notes (server nulls the fields) nor to text rows', () => {
    expect(CreateInvoiceSchema.safeParse(validInvoice({ document_type: 'proforma', items: [rutLine({})] })).success).toBe(true)
    expect(CreateInvoiceSchema.safeParse(validInvoice({ items: [validInvoiceItem({ line_type: 'text', description: '', deduction_type: 'rut' })] })).success).toBe(true)
  })

  it('applies to UpdateInvoiceSchema too', () => {
    const { save_as_draft: _s, ...body } = validInvoice({ items: [rutLine({})] }) as Record<string, unknown>
    expect(UpdateInvoiceSchema.safeParse(body).success).toBe(false)
    expect(UpdateInvoiceSchema.safeParse({ ...body, items: [rutLine({ work_type: 'STAD', labor_hours: 1 })] }).success).toBe(true)
  })
})

describe('invoice QR mode (one QR code per invoice)', () => {
  it('lets an invoice choose its QR code, or inherit the company default with null', () => {
    for (const qr_mode of ['auto', 'bank_app', 'swish', 'payment_link', 'none', null]) {
      const created = CreateInvoiceSchema.safeParse(validInvoice({ qr_mode }))
      expect(created.success, String(qr_mode)).toBe(true)
      expect(created.data?.qr_mode).toBe(qr_mode)
      expect(UpdateInvoiceSchema.safeParse(validInvoice({ qr_mode })).success, String(qr_mode)).toBe(true)
    }
    // Omitted stays omitted: a draft edit without it keeps the stored choice.
    expect(CreateInvoiceSchema.safeParse(validInvoice()).data).not.toHaveProperty('qr_mode')
  })

  it('refuses a value that is not a mode', () => {
    expect(CreateInvoiceSchema.safeParse(validInvoice({ qr_mode: 'all' })).success).toBe(false)
    expect(UpdateInvoiceSchema.safeParse(validInvoice({ qr_mode: '' })).success).toBe(false)
  })

  it('lets the company settings choose the default, and keeps accepting the superseded switch', () => {
    expect(UpdateSettingsSchema.safeParse({ invoice_qr_mode: 'payment_link' }).success).toBe(true)
    expect(UpdateSettingsSchema.safeParse({ invoice_qr_mode: null }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ invoice_qr_mode: 'qr' }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ invoice_show_payment_qr: true }).success).toBe(true)
  })
})

// The editor's live preview renders a form that is still being filled in.
describe('InvoicePreviewSchema', () => {
  it('accepts a draft with no customer, no rows and empty dates yet', () => {
    const parsed = InvoicePreviewSchema.safeParse({ customer_id: '', invoice_date: '', qr_mode: '', payment_cash_account_id: '' })
    expect(parsed.success).toBe(true)
    expect(parsed.data).toMatchObject({
      customer_id: null,
      invoice_date: null,
      qr_mode: null,
      payment_cash_account_id: null,
      items: [],
    })
  })

  it('accepts a row being typed: empty description, cleared number fields', () => {
    const parsed = InvoicePreviewSchema.safeParse({
      items: [{ description: '', quantity: null, unit: null, unit_price: null, vat_rate: null }],
    })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.items[0]).toMatchObject({ description: '', quantity: 0, unit: '', unit_price: 0 })
  })

  it('takes every field the write path uses', () => {
    const parsed = InvoicePreviewSchema.safeParse({
      delivery_date: '2026-07-01',
      ore_rounding: false,
      vat_treatment: 'export',
      delivery_country: 'no',
      deduction_apartment_number: '1102',
      deduction_brf_org_number: '769600-1234',
      qr_mode: 'swish',
      payment_cash_account_id: '6f1c2a3e-0000-4000-8000-000000000003',
      credited_invoice_id: '6f1c2a3e-0000-4000-8000-000000000002',
    })
    expect(parsed.success).toBe(true)
    expect(parsed.data).toMatchObject({ delivery_country: 'NO', vat_treatment: 'export', ore_rounding: false })
  })

  it.each([
    ['a string quantity', { items: [{ description: 'x', quantity: '1', unit: 'st', unit_price: 1 }] }],
    ['an impossible date', { invoice_date: '2026-02-30' }],
    ['an unknown QR mode', { qr_mode: 'all' }],
    ['a customer id that is not a uuid', { customer_id: 'customer-1' }],
    ['a delivery country that is no country', { delivery_country: 'XX' }],
  ])('refuses %s', (_label, input) => {
    expect(InvoicePreviewSchema.safeParse(input).success).toBe(false)
  })
})

describe('per-send email texts', () => {
  it('lets a send replace the subject and the message, within limits', () => {
    expect(SendInvoiceSchema.safeParse({ email_subject: 'Faktura {fakturanummer}', email_body: 'Hej!' }).success).toBe(true)
    expect(SendInvoiceSchema.safeParse({ email_subject: null, email_body: null }).success).toBe(true)
    expect(SendInvoiceSchema.safeParse({ email_subject: 'x'.repeat(200) }).success).toBe(true)
    expect(SendInvoiceSchema.safeParse({ email_subject: 'x'.repeat(201) }).success).toBe(false)
    expect(SendInvoiceSchema.safeParse({ email_body: 'x'.repeat(5000) }).success).toBe(true)
    expect(SendInvoiceSchema.safeParse({ email_body: 'x'.repeat(5001) }).success).toBe(false)
  })

  it('previews the same texts with the draft', () => {
    expect(InvoiceEmailPreviewSchema.safeParse({ email_subject: 'Hej', items: [] }).success).toBe(true)
    expect(InvoiceEmailPreviewSchema.safeParse({ email_subject: 'x'.repeat(201) }).success).toBe(false)
  })
})

describe('CreateInvoiceSchema', () => {
  it('accepts a valid invoice', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice())
    expect(result.success).toBe(true)
  })

  it('accepts invoice with optional fields', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      document_type: 'proforma',
      your_reference: 'John Doe',
      our_reference: 'Jane Doe',
      notes: 'Net 30',
    }))
    expect(result.success).toBe(true)
  })

  it('payment_link_url accepts a valid https URL', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      payment_link_url: 'https://buy.stripe.com/test_abc123',
    }))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.payment_link_url).toBe('https://buy.stripe.com/test_abc123')
    }
  })

  it.each([
    ['an emptied field', '', null],
    ['one that was not sent', undefined, undefined],
  ])('payment_link_url tells %s apart', (_label, payment_link_url, read) => {
    expect(UpdateInvoiceSchema.parse(validInvoice({ payment_link_url })).payment_link_url).toBe(read)
  })

  it('payment_link_url rejects non-https and malformed values', () => {
    const bad = [
      'http://buy.stripe.com/abc', // plaintext link in a customer email
      'javascript:alert(1)',
      'not a url',
      `https://pay.example.se/${'a'.repeat(2049)}`, // over the 2048 cap
    ]
    for (const value of bad) {
      expect(
        CreateInvoiceSchema.safeParse(validInvoice({ payment_link_url: value })).success,
      ).toBe(false)
    }
  })

  it('accepts invoice with per-line VAT rates', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      items: [
        validInvoiceItem({ vat_rate: 0.25 }),
        validInvoiceItem({ description: 'Food', vat_rate: 0.12 }),
        validInvoiceItem({ description: 'Books', vat_rate: 0.06 }),
      ],
    }))
    expect(result.success).toBe(true)
  })

  it('rejects missing customer_id', () => {
    const { customer_id: _, ...rest } = validInvoice()
    const result = CreateInvoiceSchema.safeParse(rest)
    expect(result.success).toBe(false)
  })

  it('rejects invalid customer_id (not UUID)', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({ customer_id: 'not-a-uuid' }))
    expect(result.success).toBe(false)
  })

  it('rejects invalid date format', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({ invoice_date: '15/03/2025' }))
    expect(result.success).toBe(false)
  })

  it('rejects invalid currency', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({ currency: 'JPY' }))
    expect(result.success).toBe(false)
  })

  it('rejects empty items array', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({ items: [] }))
    expect(result.success).toBe(false)
    if (!result.success) {
      const itemsError = result.error.issues.find(i => i.path.includes('items'))
      expect(itemsError?.message).toContain('At least one item')
    }
  })

  it('rejects item with empty description', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      items: [validInvoiceItem({ description: '' })],
    }))
    expect(result.success).toBe(false)
  })

  // #3553: a 0 x 0 information row and a deduction as a negative quantity
  // ride beside a billable row.
  it('accepts an item with zero quantity beside a billable one', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      items: [validInvoiceItem(), validInvoiceItem({ quantity: 0, unit_price: 0 })],
    }))
    expect(result.success).toBe(true)
  })

  it('accepts an item with negative quantity beside a billable one', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      items: [validInvoiceItem({ quantity: 10 }), validInvoiceItem({ quantity: -5 })],
    }))
    expect(result.success).toBe(true)
  })

  it('rejects vat_rate > 100', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      items: [validInvoiceItem({ vat_rate: 101 })],
    }))
    expect(result.success).toBe(false)
  })

  it('accepts vat_rate of 25 (standard Swedish VAT)', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      items: [validInvoiceItem({ vat_rate: 25 })],
    }))
    expect(result.success).toBe(true)
  })

  it('accepts vat_rate of 0 (export/exempt)', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      items: [validInvoiceItem({ vat_rate: 0 })],
    }))
    expect(result.success).toBe(true)
  })

  it('rejects invalid document_type', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({ document_type: 'receipt' }))
    expect(result.success).toBe(false)
  })

  it('allows negative unit_price (for discounts)', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      items: [validInvoiceItem({ unit_price: -100 })],
    }))
    expect(result.success).toBe(true)
  })

  // Regression: the dashboard invoice form always sends the self-billing fields
  // (default '' for a normal invoice). Empty strings must read as "not
  // provided", not fail min(1)/isoDate, or every regular invoice create 400s.
  it('treats empty self-billing strings as omitted (not a validation error)', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      external_invoice_number: '',
      self_billing_agreement_ref: '',
      received_date: '',
    }))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.external_invoice_number).toBeUndefined()
      expect(result.data.self_billing_agreement_ref).toBeUndefined()
      expect(result.data.received_date).toBeUndefined()
    }
  })

  it('still accepts real self-billing values', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      is_self_billed: true,
      external_invoice_number: 'CUST-2026-014',
      self_billing_agreement_ref: 'AVTAL-7',
      received_date: '2026-07-07',
    }))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.external_invoice_number).toBe('CUST-2026-014')
      expect(result.data.received_date).toBe('2026-07-07')
    }
  })
})

describe('UpdateInvoiceSchema', () => {
  it('accepts a valid update body', () => {
    const result = UpdateInvoiceSchema.safeParse(validInvoice())
    expect(result.success).toBe(true)
  })

  it('rejects an empty items array', () => {
    const result = UpdateInvoiceSchema.safeParse(validInvoice({ items: [] }))
    expect(result.success).toBe(false)
  })

  it('rejects an invalid item shape', () => {
    const result = UpdateInvoiceSchema.safeParse(validInvoice({
      items: [validInvoiceItem({ description: '' })],
    }))
    expect(result.success).toBe(false)
  })

  it('drops save_as_draft: editing a draft never re-creates it', () => {
    const result = UpdateInvoiceSchema.safeParse(validInvoice({ save_as_draft: true }))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).not.toHaveProperty('save_as_draft')
    }
  })
})

describe('CreateInvoiceItemSchema', () => {
  it('accepts valid item with all fields', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ vat_rate: 0.25 }))
    expect(result.success).toBe(true)
  })

  it('accepts item without vat_rate (uses invoice default)', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem())
    expect(result.success).toBe(true)
  })

  it('rejects non-numeric quantity', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ quantity: 'ten' }))
    expect(result.success).toBe(false)
  })

  it('accepts amount_only on a row of one unit without a discount', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ quantity: 1, amount_only: true }))
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.amount_only).toBe(true)
  })

  it('refuses amount_only on a row of another quantity, on the quantity', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ quantity: 3, amount_only: true }))
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.map((i) => i.path.join('.'))).toContain('quantity')
  })

  it('refuses amount_only on a discounted row, on the discount', () => {
    const result = CreateInvoiceItemSchema.safeParse(
      validInvoiceItem({ quantity: 1, discount_percent: 10, amount_only: true }),
    )
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.map((i) => i.path.join('.'))).toContain('discount_percent')
  })

  it('accepts orgnr-shaped brf_org_number values', () => {
    for (const value of ['769600-0000', '7696000000', '167696000000']) {
      const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ brf_org_number: value }))
      expect(result.success).toBe(true)
    }
  })

  it('normalizes an empty brf_org_number to null', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ brf_org_number: '' }))
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.brf_org_number).toBeNull()
  })

  it('rejects malformed brf_org_number values', () => {
    // incl. a 12-digit value without the mandatory sekelsiffra 16 prefix
    for (const value of ['---', '123', '76-96000000', 'ABC600-0000', '123456789012']) {
      const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ brf_org_number: value }))
      expect(result.success).toBe(false)
    }
  })

  it('rejects a product row with an empty description', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ description: '   ' }))
    expect(result.success).toBe(false)
  })

  // #3553: a 0 x 0 information row (Peppol carries no text rows) and a
  // deduction as a negative quantity at a positive price.
  it('accepts a product row with zero quantity and price', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ quantity: 0, unit_price: 0 }))
    expect(result.success).toBe(true)
  })

  it('accepts a product row with a negative quantity', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ quantity: -2, unit_price: 1000 }))
    expect(result.success).toBe(true)
  })

  it('rejects a negative quantity on a sales order line', () => {
    const result = CreateInvoiceItemSchema.safeParse(
      validInvoiceItem({ quantity: -1, sales_order_item_id: '00000000-0000-4000-8000-000000000001' }),
    )
    expect(result.success).toBe(false)
  })

  it('rejects a negative quantity on a ROT row: the claim sums positive rows only', () => {
    const result = CreateInvoiceItemSchema.safeParse(
      validInvoiceItem({ quantity: -2, unit_price: 500, deduction_type: 'rot', work_type: 'bygg', labor_hours: 2 }),
    )
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.map((i) => i.path.join('.'))).toContain('quantity')
  })

  it('rejects a product row whose quantity is not a number', () => {
    const result = CreateInvoiceItemSchema.safeParse(validInvoiceItem({ quantity: Number.NaN }))
    expect(result.success).toBe(false)
  })

  it('accepts a free-text row with an empty description and zero amounts', () => {
    const result = CreateInvoiceItemSchema.safeParse({
      line_type: 'text',
      description: '',
      quantity: 0,
      unit: '',
      unit_price: 0,
    })
    expect(result.success).toBe(true)
  })

  it('accepts a free-text row carrying explanatory text', () => {
    const result = CreateInvoiceItemSchema.safeParse({
      line_type: 'text',
      description: 'Arbetet utfört enligt offert 2026-04',
      quantity: 0,
      unit: '',
      unit_price: 0,
    })
    expect(result.success).toBe(true)
  })
})

describe('CreateCreditNoteSchema', () => {
  it('accepts valid credit note reference', () => {
    const result = CreateCreditNoteSchema.safeParse({ credited_invoice_id: validUuid })
    expect(result.success).toBe(true)
  })

  it('accepts credit note with reason', () => {
    const result = CreateCreditNoteSchema.safeParse({
      credited_invoice_id: validUuid,
      reason: 'Duplicate billing',
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing credited_invoice_id', () => {
    const result = CreateCreditNoteSchema.safeParse({})
    expect(result.success).toBe(false)
  })

  it('rejects non-UUID credited_invoice_id', () => {
    const result = CreateCreditNoteSchema.safeParse({ credited_invoice_id: 'INV-001' })
    expect(result.success).toBe(false)
  })
})

describe('MarkInvoicePaidSchema', () => {
  it('accepts empty object (all fields optional)', () => {
    const result = MarkInvoicePaidSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('accepts payment_date', () => {
    const result = MarkInvoicePaidSchema.safeParse({ payment_date: '2024-07-15' })
    expect(result.success).toBe(true)
  })

  it('accepts exchange_rate_difference (positive gain)', () => {
    const result = MarkInvoicePaidSchema.safeParse({ exchange_rate_difference: 200 })
    expect(result.success).toBe(true)
  })

  it('accepts exchange_rate_difference (negative loss)', () => {
    const result = MarkInvoicePaidSchema.safeParse({ exchange_rate_difference: -300 })
    expect(result.success).toBe(true)
  })

  it('accepts all fields together', () => {
    const result = MarkInvoicePaidSchema.safeParse({
      payment_date: '2024-07-15',
      exchange_rate_difference: 150.50,
      notes: 'Paid via Wise',
    })
    expect(result.success).toBe(true)
  })

  // crm#1823: the account the payment landed on.
  it('accepts a 19xx payment_account', () => {
    const result = MarkInvoicePaidSchema.safeParse({ payment_account: '1931' })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.payment_account).toBe('1931')
  })

  it('rejects a payment_account outside 19xx, or sent as a number', () => {
    expect(MarkInvoicePaidSchema.safeParse({ payment_account: '1686' }).success).toBe(false)
    expect(MarkInvoicePaidSchema.safeParse({ payment_account: '2440' }).success).toBe(false)
    expect(MarkInvoicePaidSchema.safeParse({ payment_account: 1931 }).success).toBe(false)
  })

  it('rejects payment_account together with custom lines', () => {
    const result = MarkInvoicePaidSchema.safeParse({
      payment_account: '1931',
      lines: [
        { account_number: '1930', debit_amount: 100, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 100 },
      ],
    })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0].path).toEqual(['payment_account'])
  })

  it('rejects invalid payment_date format', () => {
    const result = MarkInvoicePaidSchema.safeParse({ payment_date: '15/07/2024' })
    expect(result.success).toBe(false)
  })

  it('rejects non-number exchange_rate_difference', () => {
    const result = MarkInvoicePaidSchema.safeParse({ exchange_rate_difference: 'big gain' })
    expect(result.success).toBe(false)
  })
})

// ============================================================
// Customer schemas
// ============================================================

describe('CreateCustomerSchema', () => {
  it('accepts valid customer with minimal fields', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer())
    expect(result.success).toBe(true)
  })

  it('accepts customer with all optional fields', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({
      email: 'billing@acme.se',
      phone: '+46701234567',
      contact_person: 'Anna Andersson',
      invoice_email_cc_addresses: ['finance@acme.se'],
      invoice_email_bcc_addresses: ['archive@acme.se'],
      address_line1: 'Storgatan 1',
      address_line2: 'Box 123',
      postal_code: '111 22',
      city: 'Stockholm',
      country: 'Sweden',
      org_number: '556123-4567',
      vat_number: 'SE556123456701',
      default_payment_terms: 30,
      notes: 'Key account',
    }))
    expect(result.success).toBe(true)
  })

  it('rejects empty name', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({ name: '' }))
    expect(result.success).toBe(false)
  })

  it('rejects missing name', () => {
    const { name: _, ...rest } = validCustomer()
    const result = CreateCustomerSchema.safeParse(rest)
    expect(result.success).toBe(false)
  })

  it('rejects invalid customer_type', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({ customer_type: 'government' }))
    expect(result.success).toBe(false)
  })

  it('rejects invalid email format', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({ email: 'not-an-email' }))
    expect(result.success).toBe(false)
  })

  it('accepts valid email', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({ email: 'test@example.com' }))
    expect(result.success).toBe(true)
  })

  it('reads an empty or whitespace-only email as no email', () => {
    for (const email of ['', '   ']) {
      const result = CreateCustomerSchema.safeParse(validCustomer({ email }))
      expect(result.success).toBe(true)
      expect(result.data?.email).toBeUndefined()
    }
  })

  it('rejects negative payment terms', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({ default_payment_terms: -10 }))
    expect(result.success).toBe(false)
  })

  it('accepts zero payment terms (betalning direkt, issue #2070)', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({ default_payment_terms: 0 }))
    expect(result.success).toBe(true)
  })

  it('rejects payment terms above 365 days', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({ default_payment_terms: 366 }))
    expect(result.success).toBe(false)
  })

  it('rejects non-integer payment terms', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({ default_payment_terms: 30.5 }))
    expect(result.success).toBe(false)
  })

  it('rejects more than 19 customer invoice copy recipients across CC and BCC', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({
      invoice_email_cc_addresses: Array.from(
        { length: 10 },
        (_, index) => `copy-${index}@example.test`,
      ),
      invoice_email_bcc_addresses: Array.from(
        { length: 10 },
        (_, index) => `archive-${index}@example.test`,
      ),
    }))
    expect(result.success).toBe(false)
  })
})

// The customer's own Peppol id: one parser (parseCustomerPeppolId) behind
// every door that writes a customer.
describe('customer peppol_id', () => {
  it('stores the normalised scheme:identifier on create and update', () => {
    const created = CreateCustomerSchema.safeParse(validCustomer({ peppol_id: ' 0088: 7300010000001 ' }))
    expect(created.success && created.data.peppol_id).toBe('0088:7300010000001')
    const updated = UpdateCustomerSchema.safeParse({ peppol_id: '0007:556677-8899' })
    expect(updated.success && updated.data.peppol_id).toBe('0007:5566778899')
  })

  it("reads '' and null as none, and leaves an omitted id out of an update", () => {
    for (const none of ['', '  ', null]) {
      const created = CreateCustomerSchema.safeParse(validCustomer({ peppol_id: none }))
      expect(created.success && created.data.peppol_id).toBeNull()
      const updated = UpdateCustomerSchema.safeParse({ peppol_id: none })
      expect(updated.success && updated.data.peppol_id).toBeNull()
    }
    const untouched = UpdateCustomerSchema.safeParse({ name: 'Acme AB' })
    expect(untouched.success && 'peppol_id' in untouched.data).toBe(false)
  })

  it('refuses an id it cannot read, naming the field and the rule', () => {
    for (const [written, rule] of [
      ['7300010000001', /scheme:id/],
      ['9999:123', /scheme is not recognised/],
      ['0088:12345', /13 digits/],
      ['0088:7300010000002', /check digit/],
      ['0007:5566778898', /valid Swedish organisation number/],
      ['0007:800101-1231', /personal identity number/],
    ] as const) {
      for (const result of [
        CreateCustomerSchema.safeParse(validCustomer({ peppol_id: written })),
        UpdateCustomerSchema.safeParse({ peppol_id: written }),
      ]) {
        expect(result.success, written).toBe(false)
        if (result.success) continue
        expect(result.error.issues[0].path).toEqual(['peppol_id'])
        expect(result.error.issues[0].message).toMatch(rule)
      }
    }
  })
})

// Where an individual's personnummer lands (#1707 follow-up). Synthetic
// personnummer throughout, never a real one.
describe('CreateCustomerSchema: personnummer placement', () => {
  it('moves a personnummer-shaped org_number on an individual into personal_number', () => {
    const result = CreateCustomerSchema.safeParse({
      name: 'Anna Andersson',
      customer_type: 'individual',
      org_number: '19900101-1234',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.personal_number).toBe('19900101-1234')
      expect(result.data.org_number).toBeUndefined()
    }
  })

  it('strips whitespace from the moved value so it matches the personnummer input forms', () => {
    const result = CreateCustomerSchema.safeParse({
      name: 'Anna Andersson',
      customer_type: 'individual',
      org_number: '19900101 1234',
    })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.personal_number).toBe('199001011234')
  })

  it('drops org_number when it duplicates personal_number', () => {
    const result = CreateCustomerSchema.safeParse({
      name: 'Anna Andersson',
      customer_type: 'individual',
      org_number: '199001011234',
      personal_number: '19900101-1234',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.personal_number).toBe('19900101-1234')
      expect(result.data.org_number).toBeUndefined()
    }
  })

  it('rejects an org_number that is a different personnummer than personal_number', () => {
    const result = CreateCustomerSchema.safeParse({
      name: 'Anna Andersson',
      customer_type: 'individual',
      org_number: '19850505-5555',
      personal_number: '19900101-1234',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.path.join('.') === 'org_number')).toBe(true)
    }
  })

  it('still rejects a personnummer-shaped org_number on a foreign business customer', () => {
    for (const customer_type of ['eu_business', 'non_eu_business'] as const) {
      const result = CreateCustomerSchema.safeParse({
        name: 'Auslandsfirma GmbH',
        customer_type,
        country: 'DE',
        org_number: '19900101-1234',
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.path.join('.') === 'org_number')).toBe(true)
      }
    }
  })

  // #2367: a Swedish enskild firma has no organisationsnummer of its own, so
  // the owner's personnummer IS the firm's org number. It stays in org_number
  // (it is not rerouted to personal_number, which is for privatpersoner) and
  // the list surfaces mask it.
  it('accepts a personnummer-shaped org_number on a Swedish business (enskild firma)', () => {
    const result = CreateCustomerSchema.safeParse(validCustomer({ org_number: '19900101-1234' }))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.org_number).toBe('19900101-1234')
      expect(result.data.personal_number).toBeUndefined()
    }
  })

  it('leaves a legal-entity organisationsnummer alone on a business', () => {
    const result = CreateCustomerSchema.safeParse({ name: 'X', customer_type: 'swedish_business', org_number: '556677-8899' })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.org_number).toBe('556677-8899')
      expect(result.data.personal_number).toBeUndefined()
    }
  })

  it('refuses a legal-entity organisationsnummer on an individual, which has no org number', () => {
    const result = CreateCustomerSchema.safeParse({ name: 'X', customer_type: 'individual', org_number: '556677-8899' })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].path).toEqual(['org_number'])
    }
  })

  it('accepts an empty org_number on an individual', () => {
    const result = CreateCustomerSchema.safeParse({ name: 'X', customer_type: 'individual', org_number: '' })
    expect(result.success).toBe(true)
  })
})

// ============================================================
// Supplier schemas
// ============================================================

describe('CreateSupplierSchema', () => {
  it('accepts valid supplier with minimal fields', () => {
    const result = CreateSupplierSchema.safeParse(validSupplier())
    expect(result.success).toBe(true)
  })

  it('accepts supplier with payment details', () => {
    const result = CreateSupplierSchema.safeParse(validSupplier({
      bankgiro: '5050-1055',
      plusgiro: '12345-6',
      iban: 'SE1234567890123456789',
      bic: 'ESSESESS',
      default_expense_account: '4010',
      default_payment_terms: 30,
      default_currency: 'SEK',
    }))
    expect(result.success).toBe(true)
  })

  it('rejects empty name', () => {
    const result = CreateSupplierSchema.safeParse(validSupplier({ name: '' }))
    expect(result.success).toBe(false)
  })

  it('rejects invalid supplier_type', () => {
    const result = CreateSupplierSchema.safeParse(validSupplier({ supplier_type: 'individual' }))
    expect(result.success).toBe(false)
  })

  it('rejects invalid expense account format', () => {
    const result = CreateSupplierSchema.safeParse(validSupplier({ default_expense_account: '40' }))
    expect(result.success).toBe(false)
  })

  it('accepts valid 4-digit expense account', () => {
    const result = CreateSupplierSchema.safeParse(validSupplier({ default_expense_account: '6200' }))
    expect(result.success).toBe(true)
  })

  // The web form submits untouched optional inputs as '' (Björn 2026-08-17:
  // saving with the field left blank failed "Kontonummer måste vara 4 siffror").
  it('treats empty-string expense account as absent', () => {
    const result = CreateSupplierSchema.safeParse(validSupplier({ default_expense_account: '' }))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.default_expense_account).toBeUndefined()
    }
  })

  it('treats empty-string email as absent', () => {
    const result = CreateSupplierSchema.safeParse(validSupplier({ email: '' }))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.email).toBeUndefined()
    }
  })

  // #2391: the form asks for XXXXXX-XXXX, the extractor emits bare digits;
  // storage is the 10-digit key so the matcher's exact key finds the row.
  it('stores a Swedish org number as its 10-digit key whatever the caller typed', () => {
    for (const typed of ['556677-8899', '5566778899', '556677 8899', '165566778899']) {
      const result = CreateSupplierSchema.safeParse(validSupplier({ org_number: typed }))
      expect(result.success, typed).toBe(true)
      if (result.success) expect(result.data.org_number).toBe('5566778899')
    }
  })

  it('stores a foreign registration number or a VAT number as typed', () => {
    for (const typed of ['DK12345678', 'BE0123456789', 'SE556677889901', '556677889901']) {
      const result = CreateSupplierSchema.safeParse(
        validSupplier({ supplier_type: 'eu_business', country: 'DK', org_number: typed }),
      )
      expect(result.success, typed).toBe(true)
      if (result.success) expect(result.data.org_number).toBe(typed)
    }
  })

  it('canonicalises org_number on update too', () => {
    const result = UpdateSupplierSchema.safeParse({ org_number: '556677-8899' })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.org_number).toBe('5566778899')
    const untouched = UpdateSupplierSchema.safeParse({ name: 'Renamed AB' })
    expect(untouched.success).toBe(true)
    if (untouched.success) expect(untouched.data.org_number).toBeUndefined()
  })
})

// ============================================================
// Supplier invoice schemas
// ============================================================

describe('CreateSupplierInvoiceSchema', () => {
  it('accepts valid supplier invoice', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(validSupplierInvoice())
    expect(result.success).toBe(true)
  })

  it('accepts invoice with all optional fields', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(validSupplierInvoice({
      delivery_date: '2025-03-15',
      currency: 'EUR',
      exchange_rate: 11.35,
      vat_treatment: 'reverse_charge',
      reverse_charge: true,
      payment_reference: 'OCR-123456',
      notes: 'Quarterly supply',
    }))
    expect(result.success).toBe(true)
  })

  it('rejects missing supplier_id', () => {
    const { supplier_id: _, ...rest } = validSupplierInvoice()
    const result = CreateSupplierInvoiceSchema.safeParse(rest)
    expect(result.success).toBe(false)
  })

  it('rejects empty supplier invoice number', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({ supplier_invoice_number: '' })
    )
    expect(result.success).toBe(false)
  })

  // crm#1039: the column refuses a value with no visible character
  // (supplier_invoices_number_not_blank); registering by hand still needs a
  // number, so a blank one is a 400 here, not a database error later.
  it('rejects a whitespace-only supplier invoice number with the required message', () => {
    for (const number of ['   ', '\t\n']) {
      const result = CreateSupplierInvoiceSchema.safeParse(validSupplierInvoice({ supplier_invoice_number: number }))
      expect(result.success).toBe(false)
      expect(result.error?.issues[0]?.message).toBe('Supplier invoice number is required')
    }
  })

  it('keeps a real number exactly as typed', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(validSupplierInvoice({ supplier_invoice_number: ' 4711 ' }))
    expect(result.success && result.data.supplier_invoice_number).toBe(' 4711 ')
  })

  it('UpdateSupplierInvoiceSchema refuses a blank number and accepts an omitted one', () => {
    expect(UpdateSupplierInvoiceSchema.safeParse({ supplier_invoice_number: '  ' }).success).toBe(false)
    expect(UpdateSupplierInvoiceSchema.safeParse({ notes: 'x' }).success).toBe(true)
    expect(UpdateSupplierInvoiceSchema.safeParse({ supplier_invoice_number: 'LF-2' }).success).toBe(true)
  })

  it('rejects empty items array', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({ items: [] })
    )
    expect(result.success).toBe(false)
  })

  it('rejects item with invalid account number', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({
        items: [validSupplierInvoiceItem({ account_number: 'abc' })],
      })
    )
    expect(result.success).toBe(false)
  })

  it('rejects zero exchange rate', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({ exchange_rate: 0 })
    )
    expect(result.success).toBe(false)
  })

  it('rejects negative exchange rate', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({ exchange_rate: -1.5 })
    )
    expect(result.success).toBe(false)
  })

  // The DB CHECK supplier_invoices_exchange_rate_check reads
  // `exchange_rate IS NULL OR (exchange_rate > 0 AND exchange_rate < 100000)`.
  // The schema had no ceiling at all, so a fat-fingered rate reached Postgres
  // and came back as a 23514 the route surfaced as a 500. These three pin the
  // mirror to the constraint, exclusivity included.
  it('rejects an exchange rate at or above the DB ceiling of 100000', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({ exchange_rate: 250000 })
    )
    expect(result.success).toBe(false)
    const issue = result.error?.issues.find((i) => i.path.join('.') === 'exchange_rate')
    expect(issue?.message).toContain('100 000')
  })

  it('rejects exactly 100000: the CHECK bound is exclusive', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({ exchange_rate: 100000 })
    )
    expect(result.success).toBe(false)
  })

  it('accepts 99999.99, just inside the exclusive ceiling', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({ exchange_rate: 99999.99 })
    )
    expect(result.success).toBe(true)
  })

  it('accepts item with legacy quantity/unit_price fields', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({
        items: [validSupplierInvoiceItem({ quantity: 10, unit: 'st', unit_price: 500 })],
      })
    )
    expect(result.success).toBe(true)
  })

  // Issue #2553: the per-item vat_amount ceiling assumes 25 % when a line
  // omits vat_rate; only the parent sees the vat_treatment that actually
  // decides the rate.
  describe('vat_treatment cross-field rules', () => {
    for (const treatment of ['exempt', 'export'] as const) {
      it(`rejects a non-zero vat_rate under vat_treatment '${treatment}'`, () => {
        const result = CreateSupplierInvoiceSchema.safeParse(
          validSupplierInvoice({
            vat_treatment: treatment,
            items: [validSupplierInvoiceItem({ vat_rate: 0.25 })],
          })
        )
        expect(result.success).toBe(false)
        expect(result.error?.issues.some((i) => i.path.join('.') === 'items.0.vat_rate')).toBe(true)
      })

      it(`rejects a non-zero vat_amount under vat_treatment '${treatment}'`, () => {
        const result = CreateSupplierInvoiceSchema.safeParse(
          validSupplierInvoice({
            vat_treatment: treatment,
            items: [validSupplierInvoiceItem({ vat_amount: 1250 })],
          })
        )
        expect(result.success).toBe(false)
        expect(result.error?.issues.some((i) => i.path.join('.') === 'items.0.vat_amount')).toBe(true)
      })

      it(`accepts a ${treatment} invoice whose lines carry no VAT at all`, () => {
        const result = CreateSupplierInvoiceSchema.safeParse(
          validSupplierInvoice({ vat_treatment: treatment })
        )
        expect(result.success).toBe(true)
      })
    }

    it('caps a manual vat_amount at the reduced_12 rate when the line omits vat_rate', () => {
      // 5000 x 0.12 = 600; the item-level check alone would allow up to 1250.
      const over = CreateSupplierInvoiceSchema.safeParse(
        validSupplierInvoice({
          vat_treatment: 'reduced_12',
          items: [validSupplierInvoiceItem({ vat_amount: 1250 })],
        })
      )
      expect(over.success).toBe(false)
      const ok = CreateSupplierInvoiceSchema.safeParse(
        validSupplierInvoice({
          vat_treatment: 'reduced_12',
          items: [validSupplierInvoiceItem({ vat_amount: 600 })],
        })
      )
      expect(ok.success).toBe(true)
    })

    it('leaves standard_25 alone', () => {
      const result = CreateSupplierInvoiceSchema.safeParse(
        validSupplierInvoice({
          vat_treatment: 'standard_25',
          items: [validSupplierInvoiceItem({ vat_rate: 0.25, vat_amount: 1250 })],
        })
      )
      expect(result.success).toBe(true)
    })
  })
})

// crm#1367: a received document's VAT, per rate and per line.
describe('CreateSupplierInvoiceSchema: the document\'s VAT', () => {
  it('accepts a vat_breakdown with one entry per rate', () => {
    const result = CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({ vat_breakdown: [{ vat_rate: 0.25, vat_amount: 1250 }] }),
    )
    expect(result.success).toBe(true)
  })

  it('refuses a rate stated twice, and a percent rate', () => {
    expect(CreateSupplierInvoiceSchema.safeParse(validSupplierInvoice({
      vat_breakdown: [{ vat_rate: 0.25, vat_amount: 1250 }, { vat_rate: 0.25, vat_amount: 1 }],
    })).success).toBe(false)
    expect(CreateSupplierInvoiceSchema.safeParse(validSupplierInvoice({
      vat_breakdown: [{ vat_rate: 25, vat_amount: 1250 }],
    })).success).toBe(false)
  })

  it.each([
    ['reverse charge', { reverse_charge: true }],
    ['exempt', { vat_treatment: 'exempt' }],
    ['export', { vat_treatment: 'export' }],
  ])('refuses a vat_breakdown under %s', (_label, overrides) => {
    const result = CreateSupplierInvoiceSchema.safeParse(validSupplierInvoice({
      ...overrides,
      items: [validSupplierInvoiceItem({ vat_rate: 0 })],
      vat_breakdown: [{ vat_rate: 0.25, vat_amount: 1250 }],
    }))
    expect(result.success).toBe(false)
    expect(result.error?.issues.some((i) => i.path.join('.') === 'vat_breakdown')).toBe(true)
  })

  it('lets a negative line carry its negative VAT, never the opposite sign', () => {
    const negative = validSupplierInvoiceItem({ amount: -2107.7, vat_rate: 0.25 })
    // -2 107,70 x 25 % = -526,925, -526,92 rounded; an öre of rounding either way.
    expect(parseSupplierLine({ ...negative, vat_amount: -526.93 }).success).toBe(true)
    expect(parseSupplierLine({ ...negative, vat_amount: -526.94 }).success).toBe(false)
    expect(parseSupplierLine({ ...negative, vat_amount: 526.92 }).success).toBe(false)
    expect(parseSupplierLine({ ...validSupplierInvoiceItem(), vat_amount: -1 }).success).toBe(false)
    expect(parseSupplierLine({ ...validSupplierInvoiceItem(), vat_amount: 0 }).success).toBe(true)
  })
})

describe('CreateSupplierInvoiceSchema: a line', () => {
  it('accepts valid item', () => {
    const result = parseSupplierLine(validSupplierInvoiceItem())
    expect(result.success).toBe(true)
  })

  it('rejects item with 3-digit account number', () => {
    const result = parseSupplierLine(
      validSupplierInvoiceItem({ account_number: '401' })
    )
    expect(result.success).toBe(false)
  })

  it('rejects item with 5-digit account number', () => {
    const result = parseSupplierLine(
      validSupplierInvoiceItem({ account_number: '40100' })
    )
    expect(result.success).toBe(false)
  })

  it('accepts vat_rate within valid range', () => {
    for (const rate of [0, 0.06, 0.12, 0.25]) {
      const result = parseSupplierLine(
        validSupplierInvoiceItem({ vat_rate: rate })
      )
      expect(result.success).toBe(true)
    }
  })

  it('rejects percent-shaped or non-statutory vat_rate (decimal convention, issue #310)', () => {
    // 25/12/6 are the percent-integer shape (books 2500 % VAT if accepted),
    // 0.19 is a foreign decimal rate, 100 is the old max() boundary.
    for (const rate of [25, 12, 6, 0.19, 100]) {
      const result = parseSupplierLine(
        validSupplierInvoiceItem({ vat_rate: rate })
      )
      expect(result.success).toBe(false)
    }
  })

  it('rejects percent-shaped vat_rate with a unit hint in the message', () => {
    const result = parseSupplierLine(
      validSupplierInvoiceItem({ vat_rate: 25 })
    )
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].message).toMatch(/decimal fraction/)
    }
  })

  it('accepts vat_amount up to line_total * vat_rate', () => {
    const result = parseSupplierLine(
      validSupplierInvoiceItem({ amount: 5000, vat_rate: 0.25, vat_amount: 1250 })
    )
    expect(result.success).toBe(true)
  })

  it('accepts partial-deduction vat_amount (bilförmån 50%)', () => {
    const result = parseSupplierLine(
      validSupplierInvoiceItem({ amount: 5000, vat_rate: 0.25, vat_amount: 625 })
    )
    expect(result.success).toBe(true)
  })

  it('rejects vat_amount above line_total * vat_rate', () => {
    const result = parseSupplierLine(
      validSupplierInvoiceItem({ amount: 5000, vat_rate: 0.25, vat_amount: 2000 })
    )
    expect(result.success).toBe(false)
  })

  it('accepts vat_amount with 1-öre rounding tolerance', () => {
    const result = parseSupplierLine(
      validSupplierInvoiceItem({ amount: 100.04, vat_rate: 0.25, vat_amount: 25.02 })
    )
    expect(result.success).toBe(true)
  })

  it('accepts apply_slp as an optional boolean (särskild löneskatt opt-in)', () => {
    const flagged = parseSupplierLine(
      validSupplierInvoiceItem({ account_number: '7412', vat_rate: 0, apply_slp: true })
    )
    expect(flagged.success).toBe(true)

    const omitted = parseSupplierLine(validSupplierInvoiceItem())
    expect(omitted.success).toBe(true)
  })

  it('rejects non-boolean apply_slp', () => {
    const result = parseSupplierLine(
      validSupplierInvoiceItem({ apply_slp: 'yes' })
    )
    expect(result.success).toBe(false)
  })

  it('works with quantity * unit_price line total', () => {
    const overByABit = parseSupplierLine(
      validSupplierInvoiceItem({
        amount: undefined,
        quantity: 4,
        unit_price: 100,
        vat_rate: 0.25,
        vat_amount: 200,
      })
    )
    expect(overByABit.success).toBe(false)
    const exact = parseSupplierLine(
      validSupplierInvoiceItem({
        amount: undefined,
        quantity: 4,
        unit_price: 100,
        vat_rate: 0.25,
        vat_amount: 100,
      })
    )
    expect(exact.success).toBe(true)
  })
})

// Reported under the company's VAT registration in another country: that
// country's rates, which the service holds to the registration itself.
describe('CreateSupplierInvoiceSchema: under a VAT registration in another country', () => {
  const underRegistration = (item: Record<string, unknown>, header: Record<string, unknown> = {}) =>
    CreateSupplierInvoiceSchema.safeParse(
      validSupplierInvoice({ vat_registration_id: '6f1d9b1e-3c58-4b0e-9f39-0a1f6f6f2f10', ...header, items: [validSupplierInvoiceItem(item)] }),
    )

  it('takes the country\'s rates on lines, on the self-assessed VAT and in vat_breakdown', () => {
    expect(underRegistration({ vat_rate: 0.21 }).success).toBe(true)
    expect(underRegistration({ vat_rate: 0.055 }).success).toBe(true)
    expect(underRegistration({ vat_rate: 0, reverse_charge_rate: 0.21 }, { registration_purchase: 'eu_acquisition' }).success).toBe(true)
    expect(underRegistration({ vat_rate: 0.21 }, { vat_breakdown: [{ vat_rate: 0.21, vat_amount: 1050 }] }).success).toBe(true)
  })

  it('takes a line that is VAT alone: import VAT paid to Customs', () => {
    expect(underRegistration({ amount: 0, vat_rate: 0.21, vat_amount: 2100 }).success).toBe(true)
  })

  it('still refuses a rate in percent', () => {
    expect(underRegistration({ vat_rate: 21 }).success).toBe(false)
    expect(underRegistration({ vat_rate: 0, reverse_charge_rate: 21 }).success).toBe(false)
  })

  it('refuses the same rates on an ordinary invoice, on the field that has them', () => {
    const issuesOf = (invoice: Record<string, unknown>) =>
      CreateSupplierInvoiceSchema.safeParse(validSupplierInvoice(invoice)).error?.issues.map((i) => i.path.join('.'))
    expect(issuesOf({ items: [validSupplierInvoiceItem({ vat_rate: 0.21 })] })).toEqual(['items.0.vat_rate'])
    expect(issuesOf({ reverse_charge: true, items: [validSupplierInvoiceItem({ vat_rate: 0, reverse_charge_rate: 0.21 })] }))
      .toEqual(['items.0.reverse_charge_rate'])
    expect(issuesOf({ vat_breakdown: [{ vat_rate: 0.21, vat_amount: 1050 }] })).toEqual(['vat_breakdown.0.vat_rate'])
    // A rate in percent is said once, and the words hold with and without a registration.
    expect(issuesOf({ items: [validSupplierInvoiceItem({ vat_rate: 25 })] })).toEqual(['items.0.vat_rate'])
    expect(issuesOf({ vat_breakdown: [{ vat_rate: 25, vat_amount: 1050 }] })).toEqual(['vat_breakdown.0.vat_rate'])
    expect(underRegistration({ vat_rate: 21 }).error?.issues.map((i) => i.message)).toEqual([
      expect.stringMatching(/not percent: 0, 0\.06, 0\.12 or 0\.25, or with vat_registration_id one of that registration's rates/),
    ])
    expect(issuesOf({ items: [validSupplierInvoiceItem({ amount: 0, vat_rate: 0.25, vat_amount: 2100 })] })).toEqual(['items.0.vat_amount'])
  })
})

describe('MarkSupplierInvoicePaidSchema', () => {
  it('accepts empty object (all optional)', () => {
    const result = MarkSupplierInvoicePaidSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('accepts full payment details', () => {
    const result = MarkSupplierInvoicePaidSchema.safeParse({
      amount: 5000,
      payment_date: '2025-03-31',
      exchange_rate_difference: -12.50,
      notes: 'Paid via bank transfer',
    })
    expect(result.success).toBe(true)
  })

  it('rejects zero amount', () => {
    const result = MarkSupplierInvoicePaidSchema.safeParse({ amount: 0 })
    expect(result.success).toBe(false)
  })

  it('rejects negative amount', () => {
    const result = MarkSupplierInvoicePaidSchema.safeParse({ amount: -100 })
    expect(result.success).toBe(false)
  })

  it('rejects invalid payment_date format', () => {
    const result = MarkSupplierInvoicePaidSchema.safeParse({ payment_date: '2025/03/31' })
    expect(result.success).toBe(false)
  })

  it('allows negative exchange_rate_difference (loss)', () => {
    const result = MarkSupplierInvoicePaidSchema.safeParse({ exchange_rate_difference: -50.25 })
    expect(result.success).toBe(true)
  })
})

// ============================================================
// Journal entry schemas
// ============================================================

// Issue #2551: a journal line carries one side. Both sides above zero
// self-cancels, the totals still balance, the entry posts as a nollverifikat
// and storno can never undo it. Every line schema whose rows reach the engine
// carries the shared `isSingleSidedLine` refinement, so the dashboard, the v1
// API and the MCP tools that post through v1 all refuse the shape with the
// same Swedish message.
describe('single-side line rule (#2551)', () => {
  const BOTH_SIDES_MESSAGE = 'En verifikationsrad kan inte ha belopp i både debet och kredit.'

  function bothSidesIssue(result: { success: boolean; error?: { issues: Array<{ message: string }> } }) {
    expect(result.success).toBe(false)
    return result.error!.issues.find((i) => i.message === BOTH_SIDES_MESSAGE)
  }

  it('CreateJournalEntryLineSchema rejects a line with both sides above zero', () => {
    const result = CreateJournalEntryLineSchema.safeParse({
      account_number: '1930',
      debit_amount: 100,
      credit_amount: 100,
    })
    expect(bothSidesIssue(result)).toBeDefined()
  })

  it('CreateJournalEntryLineSchema still accepts either single side, and a zero line', () => {
    expect(
      CreateJournalEntryLineSchema.safeParse({ account_number: '1930', debit_amount: 100, credit_amount: 0 }).success
    ).toBe(true)
    expect(
      CreateJournalEntryLineSchema.safeParse({ account_number: '3001', debit_amount: 0, credit_amount: 100 }).success
    ).toBe(true)
    // A zero line is the balance check's business, not this rule's.
    expect(
      CreateJournalEntryLineSchema.safeParse({ account_number: '1930', debit_amount: 0, credit_amount: 0 }).success
    ).toBe(true)
  })

  it('CreateJournalEntrySchema rejects the reported nollverifikat, which balances on totals', () => {
    const entry = validJournalEntry({
      lines: [
        { account_number: '1930', debit_amount: 100, credit_amount: 100 },
        { account_number: '1930', debit_amount: 50, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 50 },
      ],
    })
    const result = CreateJournalEntrySchema.safeParse(entry)
    const issue = bothSidesIssue(result)
    expect(issue).toBeDefined()
    // The issue names the offending line, not the whole entry.
    const paths = result.success ? [] : result.error.issues.map((i) => i.path.join('.'))
    expect(paths).toContain('lines.0')
  })

  it('CreateJournalEntrySchema rejects both sides even when they do not cancel', () => {
    const result = CreateJournalEntrySchema.safeParse(
      validJournalEntry({
        lines: [
          { account_number: '1930', debit_amount: 100, credit_amount: 40 },
          { account_number: '3001', debit_amount: 0, credit_amount: 60 },
        ],
      })
    )
    expect(bothSidesIssue(result)).toBeDefined()
  })

  it('CreateJournalEntrySchema still accepts a normal two-sided entry', () => {
    expect(CreateJournalEntrySchema.safeParse(validJournalEntry()).success).toBe(true)
  })

  it('InlineRattelseLineSchema rejects a both-sides replacement line', () => {
    const result = InlineRattelseLineSchema.safeParse({
      account_number: '1930',
      debit_amount: 100,
      credit_amount: 100,
    })
    expect(bothSidesIssue(result)).toBeDefined()
  })

  it('MarkInvoicePaidSchema rejects a both-sides payment line', () => {
    const result = MarkInvoicePaidSchema.safeParse({
      lines: [
        { account_number: '1930', debit_amount: 100, credit_amount: 100 },
        { account_number: '1510', debit_amount: 0, credit_amount: 0 },
      ],
    })
    expect(bothSidesIssue(result)).toBeDefined()
  })

  // The documented exception. parseCustomIssuanceLines owns the rule on this
  // path and returns the targeted INVOICE_MARK_SENT_LINES_INVALID; a
  // refinement here would fire first and downgrade that to a generic 400.
  it('MarkInvoiceSentSchema leaves the rule to parseCustomIssuanceLines', () => {
    const result = MarkInvoiceSentSchema.safeParse({
      lines: [
        { account_number: '1510', debit_amount: 125, credit_amount: 125 },
        { account_number: '3001', debit_amount: 0, credit_amount: 100 },
      ],
    })
    expect(result.success).toBe(true)
    expect(
      parseCustomIssuanceLines({
        lines: [
          { account_number: '1510', debit_amount: 125, credit_amount: 125 },
          { account_number: '3001', debit_amount: 0, credit_amount: 100 },
        ],
      }, makeInvoice())
    ).toMatchObject({ ok: false, error: 'invalid_lines', details: { reason: 'both_sides', index: 0 } })
  })

  it('MarkSupplierInvoicePaidSchema rejects a both-sides payment line', () => {
    const result = MarkSupplierInvoicePaidSchema.safeParse({
      lines: [
        { account_number: '2440', debit_amount: 100, credit_amount: 100 },
        { account_number: '1930', debit_amount: 0, credit_amount: 0 },
      ],
    })
    expect(bothSidesIssue(result)).toBeDefined()
  })

  it('MatchInvoiceSchema rejects a both-sides override line', () => {
    const result = MatchInvoiceSchema.safeParse({
      invoice_id: validUuid,
      lines: [
        { account_number: '1930', debit_amount: 100, credit_amount: 100 },
        { account_number: '1510', debit_amount: 0, credit_amount: 0 },
      ],
    })
    expect(bothSidesIssue(result)).toBeDefined()
  })

  it('BulkBookSchema rejects a both-sides manual line', () => {
    const result = BulkBookSchema.safeParse({
      tx_ids: [validUuid],
      entry_description: 'Samlingsverifikation',
      manual_lines: [
        { account_number: '1930', debit_amount: 100, credit_amount: 100 },
        { account_number: '3001', debit_amount: 0, credit_amount: 100 },
      ],
    })
    expect(bothSidesIssue(result)).toBeDefined()
  })

  it('BulkBookSchema still accepts one-sided manual lines', () => {
    const result = BulkBookSchema.safeParse({
      tx_ids: [validUuid],
      entry_description: 'Samlingsverifikation',
      manual_lines: [
        { account_number: '1930', debit_amount: 100, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 100 },
      ],
    })
    expect(result.success).toBe(true)
  })

  it('OpeningBalanceExecuteSchema rejects a both-sides IB line', () => {
    const result = OpeningBalanceExecuteSchema.safeParse({
      fiscal_period_id: validUuid,
      lines: [
        { account_number: '1930', debit_amount: 100, credit_amount: 100 },
        { account_number: '2081', debit_amount: 0, credit_amount: 0 },
      ],
    })
    expect(bothSidesIssue(result)).toBeDefined()
  })

  it('CreateExpenseClaimSchema rejects a both-sides advanced line', () => {
    const result = CreateExpenseClaimSchema.safeParse({
      description: 'Taxi',
      expense_date: '2026-03-15',
      amount: 100,
      expense_account: '5800',
      lines: [
        { account_number: '5800', debit_amount: 100, credit_amount: 100 },
        { account_number: '2893', debit_amount: 0, credit_amount: 0 },
      ],
    })
    expect(bothSidesIssue(result)).toBeDefined()
  })
})

describe('CreateJournalEntrySchema', () => {
  it('accepts valid balanced entry', () => {
    const result = CreateJournalEntrySchema.safeParse(validJournalEntry())
    expect(result.success).toBe(true)
  })

  it('accepts entry with optional source_type', () => {
    const result = CreateJournalEntrySchema.safeParse(
      validJournalEntry({ source_type: 'manual' })
    )
    expect(result.success).toBe(true)
  })

  it('accepts entry with all source types', () => {
    const sourceTypes = [
      'manual', 'bank_transaction', 'invoice_created', 'invoice_paid',
      'storno', 'correction', 'system',
    ]
    for (const source_type of sourceTypes) {
      const result = CreateJournalEntrySchema.safeParse(
        validJournalEntry({ source_type })
      )
      expect(result.success).toBe(true)
    }
  })

  it('rejects entry with only one line (not double-entry)', () => {
    const result = CreateJournalEntrySchema.safeParse(
      validJournalEntry({ lines: [validJournalEntryLine()] })
    )
    expect(result.success).toBe(false)
    if (!result.success) {
      const linesError = result.error.issues.find(i => i.path.includes('lines'))
      expect(linesError?.message).toContain('two lines')
    }
  })

  it('rejects entry with empty lines', () => {
    const result = CreateJournalEntrySchema.safeParse(
      validJournalEntry({ lines: [] })
    )
    expect(result.success).toBe(false)
  })

  it('rejects missing description', () => {
    const { description: _, ...rest } = validJournalEntry()
    const result = CreateJournalEntrySchema.safeParse(rest)
    expect(result.success).toBe(false)
  })

  it('rejects empty description', () => {
    const result = CreateJournalEntrySchema.safeParse(
      validJournalEntry({ description: '' })
    )
    expect(result.success).toBe(false)
  })

  it('rejects invalid fiscal_period_id', () => {
    const result = CreateJournalEntrySchema.safeParse(
      validJournalEntry({ fiscal_period_id: 'not-uuid' })
    )
    expect(result.success).toBe(false)
  })

  it('rejects invalid entry_date format', () => {
    const result = CreateJournalEntrySchema.safeParse(
      validJournalEntry({ entry_date: '2025-3-15' })
    )
    expect(result.success).toBe(false)
  })
})

describe('CreateJournalEntryLineSchema', () => {
  it('accepts valid debit line', () => {
    const result = CreateJournalEntryLineSchema.safeParse(
      validJournalEntryLine({ debit_amount: 1000, credit_amount: 0 })
    )
    expect(result.success).toBe(true)
  })

  it('accepts valid credit line', () => {
    const result = CreateJournalEntryLineSchema.safeParse(
      validJournalEntryLine({ debit_amount: 0, credit_amount: 1000 })
    )
    expect(result.success).toBe(true)
  })

  it('accepts line with currency info', () => {
    const result = CreateJournalEntryLineSchema.safeParse({
      account_number: '1930',
      debit_amount: 11350,
      credit_amount: 0,
      currency: 'EUR',
      amount_in_currency: 1000,
      exchange_rate: 11.35,
    })
    expect(result.success).toBe(true)
  })

  it('accepts line with cost center and project', () => {
    const result = CreateJournalEntryLineSchema.safeParse({
      ...validJournalEntryLine(),
      cost_center: 'CC-100',
      project: 'PROJ-2025-01',
    })
    expect(result.success).toBe(true)
  })

  it('rejects invalid account number', () => {
    const result = CreateJournalEntryLineSchema.safeParse(
      validJournalEntryLine({ account_number: '19' })
    )
    expect(result.success).toBe(false)
  })

  it('rejects account number with letters', () => {
    const result = CreateJournalEntryLineSchema.safeParse(
      validJournalEntryLine({ account_number: '193a' })
    )
    expect(result.success).toBe(false)
  })

  it('rejects negative debit_amount', () => {
    const result = CreateJournalEntryLineSchema.safeParse(
      validJournalEntryLine({ debit_amount: -100 })
    )
    expect(result.success).toBe(false)
  })

  it('rejects negative credit_amount', () => {
    const result = CreateJournalEntryLineSchema.safeParse(
      validJournalEntryLine({ credit_amount: -100 })
    )
    expect(result.success).toBe(false)
  })

  it('defaults debit_amount and credit_amount to 0', () => {
    const result = CreateJournalEntryLineSchema.safeParse({ account_number: '1930' })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.debit_amount).toBe(0)
      expect(result.data.credit_amount).toBe(0)
    }
  })
})

// ============================================================
// Transaction schemas
// ============================================================

describe('CategorizeTransactionSchema', () => {
  it('accepts minimal categorization (private)', () => {
    const result = CategorizeTransactionSchema.safeParse({ is_business: false })
    expect(result.success).toBe(true)
  })

  it('accepts business categorization with details', () => {
    const result = CategorizeTransactionSchema.safeParse({
      is_business: true,
      category: 'expense_office',
      vat_treatment: 'standard_25',
    })
    expect(result.success).toBe(true)
  })

  it('accepts account override', () => {
    const result = CategorizeTransactionSchema.safeParse({
      is_business: true,
      category: 'expense_equipment',
      account_override: '1250',
    })
    expect(result.success).toBe(true)
  })

  it('accepts the basis box of a reverse charge, and only on a reverse charge', () => {
    const base = { is_business: true, category: 'expense_software' }
    for (const reverse_charge_kind of ['eu_goods', 'eu_services', 'non_eu_services']) {
      expect(CategorizeTransactionSchema.safeParse({ ...base, vat_treatment: 'reverse_charge', reverse_charge_kind }).success).toBe(true)
    }
    expect(CategorizeTransactionSchema.safeParse({ ...base, vat_treatment: 'standard_25', reverse_charge_kind: 'non_eu_services' }).success).toBe(false)
    expect(CategorizeTransactionSchema.safeParse({ ...base, reverse_charge_kind: 'non_eu_services' }).success).toBe(false)
    expect(CategorizeTransactionSchema.safeParse({ ...base, vat_treatment: 'reverse_charge', reverse_charge_kind: 'usa' }).success).toBe(false)
  })

  it('rejects missing is_business', () => {
    const result = CategorizeTransactionSchema.safeParse({ category: 'private' })
    expect(result.success).toBe(false)
  })

  it('rejects non-boolean is_business', () => {
    const result = CategorizeTransactionSchema.safeParse({ is_business: 'yes' })
    expect(result.success).toBe(false)
  })

  it('rejects invalid category', () => {
    const result = CategorizeTransactionSchema.safeParse({
      is_business: true,
      category: 'food',
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid account_override format', () => {
    const result = CategorizeTransactionSchema.safeParse({
      is_business: true,
      account_override: '12',
    })
    expect(result.success).toBe(false)
  })
})

describe('BookTransactionSchema', () => {
  it('accepts valid booking', () => {
    const result = BookTransactionSchema.safeParse({
      fiscal_period_id: validUuid,
      entry_date: '2025-03-15',
      description: 'Office supplies',
      lines: [
        { account_number: '6100', debit_amount: 800, credit_amount: 0 },
        { account_number: '2641', debit_amount: 200, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
      ],
    })
    expect(result.success).toBe(true)
  })

  it('rejects empty description', () => {
    const result = BookTransactionSchema.safeParse({
      fiscal_period_id: validUuid,
      entry_date: '2025-03-15',
      description: '',
      lines: [validJournalEntryLine()],
    })
    expect(result.success).toBe(false)
  })

  it('rejects empty lines', () => {
    const result = BookTransactionSchema.safeParse({
      fiscal_period_id: validUuid,
      entry_date: '2025-03-15',
      description: 'Test',
      lines: [],
    })
    expect(result.success).toBe(false)
  })
})

describe('MatchInvoiceSchema', () => {
  it('accepts valid invoice_id', () => {
    const result = MatchInvoiceSchema.safeParse({ invoice_id: validUuid })
    expect(result.success).toBe(true)
  })

  it('rejects missing invoice_id', () => {
    const result = MatchInvoiceSchema.safeParse({})
    expect(result.success).toBe(false)
  })

  it('rejects non-UUID invoice_id', () => {
    const result = MatchInvoiceSchema.safeParse({ invoice_id: 'INV-001' })
    expect(result.success).toBe(false)
  })

  // manual_exchange_rate lands in invoice_payments.payment_exchange_rate,
  // whose CHECK is `> 0 AND < 100000`. The old `.max(100000)` was inclusive:
  // exactly 100000 passed Zod and then violated the constraint.
  it('rejects exactly 100000 for manual_exchange_rate (exclusive CHECK)', () => {
    const result = MatchInvoiceSchema.safeParse({
      invoice_id: validUuid,
      manual_exchange_rate: 100000,
    })
    expect(result.success).toBe(false)
  })

  it('accepts 99999.99 for manual_exchange_rate', () => {
    const result = MatchInvoiceSchema.safeParse({
      invoice_id: validUuid,
      manual_exchange_rate: 99999.99,
    })
    expect(result.success).toBe(true)
  })

  it('rejects a zero or negative manual_exchange_rate', () => {
    expect(MatchInvoiceSchema.safeParse({
      invoice_id: validUuid,
      manual_exchange_rate: 0,
    }).success).toBe(false)
    expect(MatchInvoiceSchema.safeParse({
      invoice_id: validUuid,
      manual_exchange_rate: -11.5,
    }).success).toBe(false)
  })
})

describe('MatchSupplierInvoiceSchema', () => {
  it('accepts valid supplier_invoice_id', () => {
    const result = MatchSupplierInvoiceSchema.safeParse({ supplier_invoice_id: validUuid })
    expect(result.success).toBe(true)
  })

  it('rejects missing supplier_invoice_id', () => {
    const result = MatchSupplierInvoiceSchema.safeParse({})
    expect(result.success).toBe(false)
  })
})

// ============================================================
// Settings schemas
// ============================================================

describe('UpdateSettingsSchema', () => {
  it('accepts empty update (no changes)', () => {
    const result = UpdateSettingsSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('accepts partial update', () => {
    const result = UpdateSettingsSchema.safeParse({
      company_name: 'My AB',
    })
    expect(result.success).toBe(true)
  })

  it('rejects more than 19 fixed invoice copy recipients in total', () => {
    const result = UpdateSettingsSchema.safeParse({
      invoice_email_cc_addresses: Array.from(
        { length: 10 },
        (_, index) => `copy-${index}@example.test`,
      ),
      invoice_email_bcc_addresses: Array.from(
        { length: 10 },
        (_, index) => `archive-${index}@example.test`,
      ),
    })

    expect(result.success).toBe(false)
  })

  it('accepts empty strings when clearing nested invoice payment account fields', () => {
    const result = UpdateSettingsSchema.safeParse({
      invoice_payment_accounts: {
        SEK: {
          clearing_number: '',
          account_number: '',
          bankgiro: '',
          plusgiro: '',
          iban: '',
          bic: '',
        },
      },
    })

    expect(result.success).toBe(true)
  })

  it('accepts a USD payment account with routing number + account number + BIC and no IBAN', () => {
    const result = UpdateSettingsSchema.safeParse({
      invoice_payment_accounts: {
        USD: {
          bank_name: 'Wise US Inc',
          bic: 'trwius35xxx',
          bank_code: '084 009 519',
          foreign_account_number: '9600 0012 3456 7890',
        },
      },
    })

    expect(result.success).toBe(true)
    if (result.success) {
      const usd = result.data.invoice_payment_accounts?.USD
      expect(usd?.bic).toBe('TRWIUS35XXX')
      expect(usd?.bank_code).toBe('084009519')
      expect(usd?.foreign_account_number).toBe('9600001234567890')
    }
  })

  it('accepts a GBP payment account with a dashed sort code', () => {
    const result = UpdateSettingsSchema.safeParse({
      invoice_payment_accounts: {
        GBP: { bic: 'NWBKGB2L', bank_code: '60-16-13', foreign_account_number: '31926819' },
      },
    })
    expect(result.success).toBe(true)
  })

  it('accepts an AUD payment account with a BSB + account number + BIC and no IBAN', () => {
    const result = UpdateSettingsSchema.safeParse({
      invoice_payment_accounts: {
        AUD: { bic: 'EXMPAU2S', bank_code: '123-456', foreign_account_number: '12345678' },
      },
    })
    expect(result.success).toBe(true)
  })

  it('rejects a USD payment account with neither IBAN nor the full routing triple', () => {
    const result = UpdateSettingsSchema.safeParse({
      invoice_payment_accounts: {
        USD: { bank_code: '084009519', foreign_account_number: '9600001234567890' },
      },
    })
    expect(result.success).toBe(false)
  })

  it('still requires an IBAN for an EUR payment account even with a routing triple', () => {
    const result = UpdateSettingsSchema.safeParse({
      invoice_payment_accounts: {
        EUR: { bic: 'DEUTDEFF', bank_code: '37040044', foreign_account_number: '0532013000' },
      },
    })
    expect(result.success).toBe(false)
  })

  it('accepts null when clearing the legacy SEK bank account mirror', () => {
    const result = UpdateSettingsSchema.safeParse({
      bank_name: null,
      clearing_number: null,
      account_number: null,
      bankgiro: null,
      plusgiro: null,
      swish: null,
      iban: null,
      bic: null,
    })

    expect(result.success).toBe(true)
  })

  it('accepts and normalizes a non-Swedish IBAN in the legacy SEK mirror', () => {
    const result = UpdateSettingsSchema.safeParse({
      iban: 'gb29 nwbk 6016 1331 9268 19',
    })

    expect(result.success).toBe(true)
    if (result.success) expect(result.data.iban).toBe('GB29NWBK60161331926819')
  })

  it('accepts a positive next_arrival_number (supplier-invoice start floor)', () => {
    const result = UpdateSettingsSchema.safeParse({ next_arrival_number: 248 })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.next_arrival_number).toBe(248)
    }
  })

  it('rejects a non-positive next_arrival_number', () => {
    expect(UpdateSettingsSchema.safeParse({ next_arrival_number: 0 }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ next_arrival_number: -5 }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ next_arrival_number: 1.5 }).success).toBe(false)
  })

  it('accepts a next_quote_number where an offert series continues, and nothing that is not a whole number from 1', () => {
    expect(UpdateSettingsSchema.safeParse({ next_quote_number: 13 }).success).toBe(true)
    expect(UpdateSettingsSchema.safeParse({ next_quote_number: 0 }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ next_quote_number: 1.5 }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ next_quote_number: 1_000_000_000 }).success).toBe(false)
  })

  it('accepts vat_registered: true with required vat_number and moms_period', () => {
    const result = UpdateSettingsSchema.safeParse({
      vat_registered: true,
      vat_number: 'SE556123456701',
      moms_period: 'quarterly',
    })
    expect(result.success).toBe(true)
  })

  it('accepts vat_registered: true without vat_number at schema level (route-level check uses effective state)', () => {
    const result = UpdateSettingsSchema.safeParse({
      vat_registered: true,
      moms_period: 'quarterly',
    })
    expect(result.success).toBe(true)
  })

  it('accepts vat_registered: true without moms_period at schema level (route-level check uses effective state)', () => {
    const result = UpdateSettingsSchema.safeParse({
      vat_registered: true,
      vat_number: 'SE556123456701',
    })
    expect(result.success).toBe(true)
  })

  it('normalises vat_number (lowercase, spaces, hyphens) to the canonical SE+12 form', () => {
    const result = UpdateSettingsSchema.safeParse({
      vat_registered: true,
      vat_number: 'se 556123-4567 01',
      moms_period: 'quarterly',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.vat_number).toBe('SE556123456701')
    }
  })

  it('rejects vat_number with 14 digits (the SE + 12-digit personnummer + 01 bug)', () => {
    const result = UpdateSettingsSchema.safeParse({
      vat_registered: true,
      vat_number: 'SE19900101123401',
      moms_period: 'quarterly',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const vatError = result.error.issues.find(i => i.path.includes('vat_number'))
      expect(vatError?.message).toContain('SE följt av 12 siffror')
    }
  })

  it('allows aktiebolag with kontantmetoden (BFL 5 kap. 2 §)', () => {
    const result = UpdateSettingsSchema.safeParse({
      entity_type: 'aktiebolag',
      accounting_method: 'cash',
    })
    expect(result.success).toBe(true)
  })

  it('allows aktiebolag with faktureringsmetoden', () => {
    const result = UpdateSettingsSchema.safeParse({
      entity_type: 'aktiebolag',
      accounting_method: 'accrual',
    })
    expect(result.success).toBe(true)
  })

  it('allows enskild firma with kontantmetoden', () => {
    const result = UpdateSettingsSchema.safeParse({
      entity_type: 'enskild_firma',
      accounting_method: 'cash',
    })
    expect(result.success).toBe(true)
  })

  it('accepts full update', () => {
    const result = UpdateSettingsSchema.safeParse({
      entity_type: 'aktiebolag',
      company_name: 'Tech AB',
      org_number: '556123-4567',
      f_skatt: true,
      vat_registered: true,
      vat_number: 'SE556123456701',
      moms_period: 'quarterly',
      fiscal_year_start_month: 7,
      accounting_method: 'accrual',
      invoice_default_days: 30,
    })
    expect(result.success).toBe(true)
  })

  it('enforces BFL 3 kap: enskild firma must start in January', () => {
    const result = UpdateSettingsSchema.safeParse({
      entity_type: 'enskild_firma',
      fiscal_year_start_month: 7,
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const bflError = result.error.issues.find(i =>
        i.path.includes('fiscal_year_start_month')
      )
      expect(bflError?.message).toContain('BFL')
    }
  })

  it('allows enskild firma with January start', () => {
    const result = UpdateSettingsSchema.safeParse({
      entity_type: 'enskild_firma',
      fiscal_year_start_month: 1,
    })
    expect(result.success).toBe(true)
  })

  it('allows aktiebolag with any start month', () => {
    for (let month = 1; month <= 12; month++) {
      const result = UpdateSettingsSchema.safeParse({
        entity_type: 'aktiebolag',
        fiscal_year_start_month: month,
      })
      expect(result.success).toBe(true)
    }
  })

  it('rejects fiscal_year_start_month out of range', () => {
    expect(UpdateSettingsSchema.safeParse({ fiscal_year_start_month: 0 }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ fiscal_year_start_month: 13 }).success).toBe(false)
  })

  it('rejects invalid accounting_method', () => {
    const result = UpdateSettingsSchema.safeParse({ accounting_method: 'hybrid' })
    expect(result.success).toBe(false)
  })

  it('accepts null moms_period (unregistered)', () => {
    const result = UpdateSettingsSchema.safeParse({ moms_period: null })
    expect(result.success).toBe(true)
  })

  it('validates tax deadline filing-profile fields', () => {
    expect(UpdateSettingsSchema.safeParse({
      vat_taxable_base_over_40m: true,
      vat_has_eu_trade: true,
      vat_filing_method: 'electronic',
      periodisk_sammanstallning_enabled: true,
      periodisk_sammanstallning_filing_method: 'paper',
    }).success).toBe(true)
    expect(UpdateSettingsSchema.safeParse({ vat_filing_method: 'fax' }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({
      periodisk_sammanstallning_filing_method: 'fax',
    }).success).toBe(false)
  })

  it('rejects invalid email', () => {
    const result = UpdateSettingsSchema.safeParse({ email: 'not-email' })
    expect(result.success).toBe(false)
  })

  it('rejects non-integer invoice_default_days', () => {
    const result = UpdateSettingsSchema.safeParse({ invoice_default_days: 30.5 })
    expect(result.success).toBe(false)
  })

  describe('swish', () => {
    it('accepts a Swish-företag number (123XXXXXXX)', () => {
      const result = UpdateSettingsSchema.safeParse({ swish: '1234567890' })
      expect(result.success).toBe(true)
      if (result.success) expect(result.data.swish).toBe('1234567890')
    })

    it('accepts a Swedish mobile number (07XXXXXXXX)', () => {
      const result = UpdateSettingsSchema.safeParse({ swish: '0701234567' })
      expect(result.success).toBe(true)
      if (result.success) expect(result.data.swish).toBe('0701234567')
    })

    it('strips whitespace and hyphens before validating', () => {
      const result = UpdateSettingsSchema.safeParse({ swish: '123 456 78 90' })
      expect(result.success).toBe(true)
      if (result.success) expect(result.data.swish).toBe('1234567890')
    })

    it('rejects a non-Swish-företag, non-mobile number', () => {
      const result = UpdateSettingsSchema.safeParse({ swish: '0123456789' })
      expect(result.success).toBe(false)
    })

    it('accepts empty string for clearing the value', () => {
      const result = UpdateSettingsSchema.safeParse({ swish: '' })
      expect(result.success).toBe(true)
    })

    it('accepts invoice_show_swish toggle', () => {
      const result = UpdateSettingsSchema.safeParse({ invoice_show_swish: false })
      expect(result.success).toBe(true)
    })
  })

  describe('send_invoice_reminders', () => {
    it('accepts the kill-switch toggle', () => {
      const result = UpdateSettingsSchema.safeParse({ send_invoice_reminders: false })
      expect(result.success).toBe(true)
    })
  })

  describe('reminder day thresholds', () => {
    it('accepts integer thresholds from 1 through 365', () => {
      const result = UpdateSettingsSchema.safeParse({
        reminder_days_level_1: 7,
        reminder_days_level_2: 21,
        reminder_days_level_3: 365,
      })

      expect(result.success).toBe(true)
    })

    it.each([0, 366, 1.5])('rejects invalid threshold %s', (days) => {
      const result = UpdateSettingsSchema.safeParse({ reminder_days_level_1: days })

      expect(result.success).toBe(false)
    })
  })

  describe('invoice_email_texts', () => {
    it('accepts a valid nested partial', () => {
      const result = UpdateSettingsSchema.safeParse({
        invoice_email_texts: { sv: { body: 'Tack för din beställning!' } },
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.invoice_email_texts).toEqual({
          sv: { body: 'Tack för din beställning!' },
        })
      }
    })

    it('accepts both languages with all four fields', () => {
      const result = UpdateSettingsSchema.safeParse({
        invoice_email_texts: {
          sv: {
            subject: 'Faktura {fakturanummer}',
            greeting: 'Hejsan,',
            body: 'Här kommer fakturan.',
            signoff: 'Allt gott,',
          },
          en: {
            subject: 'Invoice {fakturanummer}',
            greeting: 'Hello,',
            body: 'Please find the invoice attached.',
            signoff: 'Best,',
          },
        },
      })
      expect(result.success).toBe(true)
    })

    it('accepts null to clear all overrides', () => {
      const result = UpdateSettingsSchema.safeParse({ invoice_email_texts: null })
      expect(result.success).toBe(true)
      if (result.success) expect(result.data.invoice_email_texts).toBeNull()
    })

    it('rejects body over 2000 characters', () => {
      const result = UpdateSettingsSchema.safeParse({
        invoice_email_texts: { sv: { body: 'x'.repeat(2001) } },
      })
      expect(result.success).toBe(false)
    })

    it('rejects subject over 200 characters', () => {
      const result = UpdateSettingsSchema.safeParse({
        invoice_email_texts: { sv: { subject: 'x'.repeat(201) } },
      })
      expect(result.success).toBe(false)
    })

    it('rejects a non-string field value', () => {
      const result = UpdateSettingsSchema.safeParse({
        invoice_email_texts: { sv: { subject: 123 } },
      })
      expect(result.success).toBe(false)
    })

    it('strips unknown keys inside a language object', () => {
      const result = UpdateSettingsSchema.safeParse({
        invoice_email_texts: { sv: { body: 'Hej', subjct: 'typo' } },
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.invoice_email_texts).toEqual({ sv: { body: 'Hej' } })
      }
    })

    it('rejects a bare string as the column value', () => {
      const result = UpdateSettingsSchema.safeParse({ invoice_email_texts: 'Tack!' })
      expect(result.success).toBe(false)
    })
  })

  describe('reminder_text_overrides', () => {
    it('accepts a valid nested partial', () => {
      const result = UpdateSettingsSchema.safeParse({
        reminder_text_overrides: { level_2: { body: 'Betala nu, tack.' } },
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.reminder_text_overrides).toEqual({
          level_2: { body: 'Betala nu, tack.' },
        })
      }
    })

    it('accepts all three levels with subject and body', () => {
      const result = UpdateSettingsSchema.safeParse({
        reminder_text_overrides: {
          level_1: { subject: 'Påminnelse: {fakturanummer}', body: 'Vänligen betala.' },
          level_2: { subject: 'Andra påminnelsen', body: 'Betala omgående.' },
          level_3: { subject: 'Inkassovarning', body: 'Sista påminnelsen innan inkasso.' },
        },
      })
      expect(result.success).toBe(true)
    })

    it('accepts null to clear all overrides', () => {
      const result = UpdateSettingsSchema.safeParse({ reminder_text_overrides: null })
      expect(result.success).toBe(true)
      if (result.success) expect(result.data.reminder_text_overrides).toBeNull()
    })

    it('rejects body over 2000 characters', () => {
      const result = UpdateSettingsSchema.safeParse({
        reminder_text_overrides: { level_1: { body: 'x'.repeat(2001) } },
      })
      expect(result.success).toBe(false)
    })

    it('rejects subject over 200 characters', () => {
      const result = UpdateSettingsSchema.safeParse({
        reminder_text_overrides: { level_1: { subject: 'x'.repeat(201) } },
      })
      expect(result.success).toBe(false)
    })

    it('rejects a non-string field value', () => {
      const result = UpdateSettingsSchema.safeParse({
        reminder_text_overrides: { level_1: { subject: 123 } },
      })
      expect(result.success).toBe(false)
    })

    it('strips unknown keys inside a level object', () => {
      const result = UpdateSettingsSchema.safeParse({
        reminder_text_overrides: { level_1: { body: 'Hej', subjct: 'typo' } },
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.reminder_text_overrides).toEqual({ level_1: { body: 'Hej' } })
      }
    })

    it('rejects a bare string as the column value', () => {
      const result = UpdateSettingsSchema.safeParse({ reminder_text_overrides: 'Betala!' })
      expect(result.success).toBe(false)
    })
  })

  describe('default_voucher_series_per_source_type', () => {
    it('accepts a partial map that omits source types (regression: Zod 4 enum-keyed z.record is exhaustive)', () => {
      const result = UpdateSettingsSchema.safeParse({
        default_voucher_series_per_source_type: { manual: 'A', bank_transaction: 'C' },
      })
      expect(result.success).toBe(true)
    })

    it('accepts an empty map', () => {
      expect(
        UpdateSettingsSchema.safeParse({ default_voucher_series_per_source_type: {} }).success,
      ).toBe(true)
    })

    it('rejects a series value that is not a single A-Z letter', () => {
      const result = UpdateSettingsSchema.safeParse({
        default_voucher_series_per_source_type: { manual: 'ab' },
      })
      expect(result.success).toBe(false)
    })

    it('rejects an unknown source_type key', () => {
      const result = UpdateSettingsSchema.safeParse({
        default_voucher_series_per_source_type: { not_a_source_type: 'A' },
      })
      expect(result.success).toBe(false)
    })

    it('accepts the full standard set, which the settings action sends with every source type', () => {
      const result = UpdateSettingsSchema.safeParse({
        default_voucher_series_per_source_type: { ...STANDARD_VOUCHER_SERIES_MAP },
      })
      expect(result.success).toBe(true)
      expect(result.data?.default_voucher_series_per_source_type).toEqual(STANDARD_VOUCHER_SERIES_MAP)
    })
  })

  describe('receipt_voucher_series', () => {
    it('accepts one letter A-Z', () => {
      expect(UpdateSettingsSchema.parse({ receipt_voucher_series: 'K' }).receipt_voucher_series).toBe('K')
    })

    it('clears with null or an empty string, stored as null', () => {
      expect(UpdateSettingsSchema.parse({ receipt_voucher_series: null }).receipt_voucher_series).toBeNull()
      expect(UpdateSettingsSchema.parse({ receipt_voucher_series: '' }).receipt_voucher_series).toBeNull()
    })

    it('leaves the setting alone when absent', () => {
      expect('receipt_voucher_series' in UpdateSettingsSchema.parse({ company_name: 'X' })).toBe(false)
    })

    it.each(['k', 'KV', '1', ' K'])('rejects %j: a series is one letter A-Z', (value) => {
      expect(UpdateSettingsSchema.safeParse({ receipt_voucher_series: value }).success).toBe(false)
    })
  })

  describe('voucher_series_labels', () => {
    it('accepts a map of letters to names and trims the names', () => {
      const result = UpdateSettingsSchema.safeParse({
        voucher_series_labels: { L: '  Lön ', N: 'Utlägg' },
      })
      expect(result.success).toBe(true)
      expect(result.data?.voucher_series_labels).toEqual({ L: 'Lön', N: 'Utlägg' })
    })

    it('strips empty names so a cleared field removes the name', () => {
      const result = UpdateSettingsSchema.safeParse({
        voucher_series_labels: { L: 'Lön', K: '', M: '   ' },
      })
      expect(result.success).toBe(true)
      expect(result.data?.voucher_series_labels).toEqual({ L: 'Lön' })
    })

    it('accepts an empty map', () => {
      const result = UpdateSettingsSchema.safeParse({ voucher_series_labels: {} })
      expect(result.success).toBe(true)
      expect(result.data?.voucher_series_labels).toEqual({})
    })

    it('rejects keys that are not a single uppercase letter', () => {
      expect(UpdateSettingsSchema.safeParse({ voucher_series_labels: { l: 'Lön' } }).success).toBe(false)
      expect(UpdateSettingsSchema.safeParse({ voucher_series_labels: { AB: 'Lön' } }).success).toBe(false)
      expect(UpdateSettingsSchema.safeParse({ voucher_series_labels: { '': 'Lön' } }).success).toBe(false)
    })

    it('rejects a name longer than 40 characters', () => {
      const result = UpdateSettingsSchema.safeParse({
        voucher_series_labels: { L: 'x'.repeat(41) },
      })
      expect(result.success).toBe(false)
    })

    it('rejects a non-string name', () => {
      const result = UpdateSettingsSchema.safeParse({ voucher_series_labels: { L: 7 } })
      expect(result.success).toBe(false)
    })
  })

  // Swedbank's own ids for payment files (crm#1117, lib/payments/swedbank.ts).
  describe('Swedbank payment-file ids', () => {
    it('accepts both ids in Swedbank format', () => {
      const result = UpdateSettingsSchema.safeParse({
        swedbank_signer_id: '123456789ORI0001',
        swedbank_corporate_pay_id: '123456789CPO0001',
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.swedbank_signer_id).toBe('123456789ORI0001')
        expect(result.data.swedbank_corporate_pay_id).toBe('123456789CPO0001')
      }
    })

    it('normalises what was typed: spaces, hyphens, lower case', () => {
      const result = UpdateSettingsSchema.safeParse({
        swedbank_signer_id: '123456789-ori-0001',
        swedbank_corporate_pay_id: ' 123456789 cpo 0001 ',
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.swedbank_signer_id).toBe('123456789ORI0001')
        expect(result.data.swedbank_corporate_pay_id).toBe('123456789CPO0001')
      }
    })

    it('clears an id with an empty string or null', () => {
      const result = UpdateSettingsSchema.safeParse({ swedbank_signer_id: '', swedbank_corporate_pay_id: null })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.swedbank_signer_id).toBeNull()
        expect(result.data.swedbank_corporate_pay_id).toBeNull()
      }
    })

    it('refuses an org number, a swapped id or a short id, naming the format', () => {
      for (const [field, value, format] of [
        ['swedbank_signer_id', '5566778899', '123456789ORI0001'],
        ['swedbank_signer_id', '123456789CPO0001', '123456789ORI0001'],
        ['swedbank_corporate_pay_id', '123456789ORI0001', '123456789CPO0001'],
        ['swedbank_corporate_pay_id', '12345678CPO0001', '123456789CPO0001'],
      ] as const) {
        const result = UpdateSettingsSchema.safeParse({ [field]: value })
        expect(result.success, `${field}=${value}`).toBe(false)
        if (!result.success) expect(result.error.issues[0].message).toContain(format)
      }
    })

    // Swedbank gives a new company 06 + organisationsnummer + B001 (payments)
    // and R001 (reporting) for its ISO 20022 1.0 file service and tells it to
    // enter them in the business system (agent feedback seq 2321961). The
    // files here follow ISO 2.0, so the number is refused by name.
    it('refuses Swedbank\'s ISO 1.0 agreement number by name in both fields, as typed', () => {
      for (const field of ['swedbank_signer_id', 'swedbank_corporate_pay_id'] as const) {
        for (const typed of ['065566778899B001', '06 556677-8899 b001', '065566778899R001']) {
          const result = UpdateSettingsSchema.safeParse({ [field]: typed })
          expect(result.success, `${field}=${typed}`).toBe(false)
          if (result.success) continue
          expect(result.error.issues).toHaveLength(1)
          const [issue] = result.error.issues
          expect(issue.path).toEqual([field])
          expect(issue.message).toContain('avtalsnummer för ISO 20022 1.0')
          expect(issue.message).toContain('Betala via banken behövs inget filavtal')
          expect(issue.message).toContain('123456789ORI0001')
          expect(issue.message).toContain('123456789CPO0001')
          expect((issue as { params?: { en?: string } }).params?.en).toContain('ISO 20022 1.0 agreement number')
        }
      }
    })

    it('keeps the format refusal for a 16-character id that is not the ISO 1.0 shape', () => {
      for (const typed of ['075566778899B001', '065566778899C001', '0655667788B001']) {
        const result = UpdateSettingsSchema.safeParse({ swedbank_signer_id: typed })
        expect(result.success, typed).toBe(false)
        if (!result.success) expect(result.error.issues[0].message).toBe('SignerID ska ha formatet 123456789ORI0001 (9 siffror, ORI, 4 siffror)')
      }
    })

    it('answers the ISO 1.0 refusal to an agent in English and Swedish', () => {
      const result = UpdateSettingsSchema.safeParse({ swedbank_signer_id: '065566778899B001' })
      expect(result.success).toBe(false)
      if (result.success) return
      const error = getStructuredError(result.error)
      expect(error.code).toBe('VALIDATION_ERROR')
      expect(error.message_en).toContain('swedbank_signer_id: This is Swedbank\'s ISO 20022 1.0 agreement number')
      expect(error.message_en).toContain('Pay through the bank needs no file agreement')
      expect(error.message_sv).toContain('Det här är Swedbanks avtalsnummer för ISO 20022 1.0')
    })
  })

  // Nordea's Signer ID for payment files (crm#1530, lib/payments/nordea.ts).
  describe('Nordea Signer ID', () => {
    it('stores what was typed normalised: spaces, hyphens, lower case', () => {
      for (const typed of ['NB10000123456', 'nb 1000 0123 456', 'NB-10000-123456']) {
        const result = UpdateSettingsSchema.safeParse({ nordea_signer_id: typed })
        expect(result.success, typed).toBe(true)
        if (result.success) expect(result.data.nordea_signer_id).toBe('NB10000123456')
      }
    })

    it('clears it with an empty string or null', () => {
      for (const value of ['', '  ', null]) {
        const result = UpdateSettingsSchema.safeParse({ nordea_signer_id: value })
        expect(result.success).toBe(true)
        if (result.success) expect(result.data.nordea_signer_id).toBeNull()
      }
    })

    it('refuses other characters and more than 35, naming the rule', () => {
      for (const value of ['NB1000/0123', 'Å1234', 'N'.repeat(36)]) {
        const result = UpdateSettingsSchema.safeParse({ nordea_signer_id: value })
        expect(result.success, value).toBe(false)
        if (!result.success) expect(result.error.issues[0].message).toContain('bokstäver och siffror')
      }
    })
  })
})

// ============================================================
// Fiscal period schemas
// ============================================================

describe('CreateFiscalPeriodSchema', () => {
  it('accepts valid period', () => {
    const result = CreateFiscalPeriodSchema.safeParse({
      name: 'FY 2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
    })
    expect(result.success).toBe(true)
  })

  it('rejects end before start', () => {
    const result = CreateFiscalPeriodSchema.safeParse({
      name: 'FY 2025',
      period_start: '2025-12-31',
      period_end: '2025-01-01',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].message).toContain('before')
    }
  })

  it('accepts the same start and end date: a first year can be one day (BFL 3 kap. 3 §)', () => {
    const result = CreateFiscalPeriodSchema.safeParse({
      name: 'FY 2026',
      period_start: '2026-12-31',
      period_end: '2026-12-31',
    })
    expect(result.success).toBe(true)
  })

  it('rejects empty name', () => {
    const result = CreateFiscalPeriodSchema.safeParse({
      name: '',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid date format', () => {
    const result = CreateFiscalPeriodSchema.safeParse({
      name: 'FY 2025',
      period_start: 'Jan 1, 2025',
      period_end: '2025-12-31',
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================
// Deadline schemas
// ============================================================

describe('CreateDeadlineSchema', () => {
  it('accepts valid deadline', () => {
    const result = CreateDeadlineSchema.safeParse({
      title: 'Momsdeklaration Q1',
      due_date: '2025-05-12',
      deadline_type: 'tax',
    })
    expect(result.success).toBe(true)
  })

  it('accepts deadline with all optional fields', () => {
    const result = CreateDeadlineSchema.safeParse({
      title: 'Momsdeklaration Q1',
      due_date: '2025-05-12',
      due_time: '23:59',
      deadline_type: 'tax',
      priority: 'critical',
      customer_id: validUuid,
      notes: 'Submit via Skatteverket',
      tax_deadline_type: 'moms_quarterly',
      tax_period: '2025-Q1',
      source: 'system',
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing title', () => {
    const result = CreateDeadlineSchema.safeParse({
      due_date: '2025-05-12',
      deadline_type: 'tax',
    })
    expect(result.success).toBe(false)
  })

  it('rejects empty title', () => {
    const result = CreateDeadlineSchema.safeParse({
      title: '',
      due_date: '2025-05-12',
      deadline_type: 'tax',
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid due_time format', () => {
    const result = CreateDeadlineSchema.safeParse({
      title: 'Test',
      due_date: '2025-05-12',
      deadline_type: 'tax',
      due_time: '25:00',
    })
    // Note: regex accepts 25:00: business logic validates actual time values
    // This test documents the current behavior
    const parsed = CreateDeadlineSchema.safeParse({
      title: 'Test',
      due_date: '2025-05-12',
      deadline_type: 'tax',
      due_time: 'noon',
    })
    expect(parsed.success).toBe(false)
  })

  it('accepts due_time with seconds', () => {
    const result = CreateDeadlineSchema.safeParse({
      title: 'Test',
      due_date: '2025-05-12',
      deadline_type: 'tax',
      due_time: '23:59:59',
    })
    expect(result.success).toBe(true)
  })
})

// ============================================================
// Account schemas
// ============================================================

describe('CreateAccountSchema', () => {
  it('accepts valid BAS account', () => {
    const result = CreateAccountSchema.safeParse({
      account_number: '6200',
      account_name: 'Telefon & internet',
      account_type: 'expense',
      normal_balance: 'debit',
    })
    expect(result.success).toBe(true)
  })

  it('accepts with optional plan_type and description', () => {
    const result = CreateAccountSchema.safeParse({
      account_number: '1510',
      account_name: 'Kundfordringar',
      account_type: 'asset',
      normal_balance: 'debit',
      plan_type: 'k1',
      description: 'Accounts receivable from customers',
    })
    expect(result.success).toBe(true)
  })

  it('rejects non-4-digit account number', () => {
    expect(CreateAccountSchema.safeParse({
      account_number: '62',
      account_name: 'Test',
      account_type: 'expense',
      normal_balance: 'debit',
    }).success).toBe(false)

    expect(CreateAccountSchema.safeParse({
      account_number: '62000',
      account_name: 'Test',
      account_type: 'expense',
      normal_balance: 'debit',
    }).success).toBe(false)
  })

  it('rejects account number with letters', () => {
    const result = CreateAccountSchema.safeParse({
      account_number: '620A',
      account_name: 'Test',
      account_type: 'expense',
      normal_balance: 'debit',
    })
    expect(result.success).toBe(false)
  })

  it('rejects empty account_name', () => {
    const result = CreateAccountSchema.safeParse({
      account_number: '6200',
      account_name: '',
      account_type: 'expense',
      normal_balance: 'debit',
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid account_type', () => {
    const result = CreateAccountSchema.safeParse({
      account_number: '6200',
      account_name: 'Test',
      account_type: 'cost',
      normal_balance: 'debit',
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================
// Bank reconciliation schemas
// ============================================================

describe('BankLinkSchema', () => {
  it('accepts valid link', () => {
    const result = BankLinkSchema.safeParse({
      transaction_id: validUuid,
      journal_entry_id: validUuid,
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing transaction_id', () => {
    const result = BankLinkSchema.safeParse({ journal_entry_id: validUuid })
    expect(result.success).toBe(false)
  })

  it('rejects missing journal_entry_id', () => {
    const result = BankLinkSchema.safeParse({ transaction_id: validUuid })
    expect(result.success).toBe(false)
  })

  it('rejects non-UUID values', () => {
    const result = BankLinkSchema.safeParse({
      transaction_id: 'txn-123',
      journal_entry_id: 'je-456',
    })
    expect(result.success).toBe(false)
  })

  it('accepts a split over MAX_BANK_ROW_VOUCHER_LINKS verifikat and refuses one more', () => {
    const slices = (n: number) =>
      Array.from({ length: n }, () => ({ journal_entry_id: crypto.randomUUID(), amount: 100 }))
    expect(BankLinkSchema.safeParse({ transaction_id: validUuid, allocations: slices(MAX_BANK_ROW_VOUCHER_LINKS) }).success).toBe(true)
    expect(BankLinkSchema.safeParse({ transaction_id: validUuid, allocations: slices(MAX_BANK_ROW_VOUCHER_LINKS + 1) }).success).toBe(false)
  })
})

describe('MatchBatchSchema', () => {
  const allocations = (n: number) =>
    Array.from({ length: n }, () => ({ kind: 'customer_invoice' as const, invoice_id: crypto.randomUUID(), amount: 100 }))

  it('accepts a batch over MAX_BANK_ROW_SPLIT invoices (a ROT/RUT payout pays one per buyer)', () => {
    expect(MatchBatchSchema.safeParse({ allocations: allocations(MAX_BANK_ROW_SPLIT) }).success).toBe(true)
  })

  it('refuses one allocation more, naming the cap', () => {
    const result = MatchBatchSchema.safeParse({ allocations: allocations(MAX_BANK_ROW_SPLIT + 1) })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0].message).toBe(`At most ${MAX_BANK_ROW_SPLIT} allocations per batch`)
  })

  // The verifikat's line and the payment row take the amount as it is sent.
  describe('an invoice is allocated whole öre', () => {
    const customer = (amount: number) => ({ kind: 'customer_invoice' as const, invoice_id: validUuid, amount })
    const supplier = (amount: number) => ({ kind: 'supplier_invoice' as const, supplier_invoice_id: validUuid, amount })
    const amountOf = (allocation: object) => MatchBatchSchema.parse({ allocations: [allocation] }).allocations[0].amount

    it.each([['customer', customer], ['supplier', supplier]] as const)('refuses thirds of an öre on a %s invoice', (_kind, allocation) => {
      const result = MatchBatchSchema.safeParse({ allocations: [allocation(33.333)] })
      expect(result.success).toBe(false)
      expect(result.error?.issues.map((issue) => issue.message)).toEqual(['At most two decimals'])
    })

    it.each([['customer', customer], ['supplier', supplier]] as const)('takes a sum the client added up on a %s invoice, and passes it on rounded', (_kind, allocation) => {
      // 10.1 + 0.2 is 10.299999999999999.
      expect(amountOf(allocation(10.1 + 0.2))).toBe(10.3)
      expect(amountOf(allocation(33.33))).toBe(33.33)
      expect(amountOf(allocation(299364653.41))).toBe(299364653.41)
    })

    it('still takes a fee worked out as a percentage: it is rounded where it is booked', () => {
      const batch = MatchBatchSchema.parse({ allocations: [customer(1234.56)], fees: [{ account: '6570', amount: 1234.56 * 0.014 }] })
      expect(payoutFeeLines(batch.fees)).toMatchObject([{ account: '6570', amount: 17.28 }])
    })
  })

  // Issue #131: a payment service's fee on the row.
  describe('fees', () => {
    const fee = (account: string, amount: number, description?: string) => ({ account, amount, ...(description ? { description } : {}) })

    it('takes up to five class 6 rows with an optional text', () => {
      const fees = [fee('6570', 15, 'Stripe'), fee('6040', 1), fee('6064', 1), fee('6570', 1), fee('6590', 1)]
      expect(MatchBatchSchema.safeParse({ allocations: allocations(2), fees }).success).toBe(true)
    })

    it('refuses a sixth row, an account outside class 6, a number account and a zero amount', () => {
      const six = Array.from({ length: 6 }, () => fee('6570', 1))
      expect(MatchBatchSchema.safeParse({ allocations: allocations(2), fees: six }).success).toBe(false)
      for (const account of ['4535', '1930', '657']) {
        const result = MatchBatchSchema.safeParse({ allocations: allocations(2), fees: [fee(account, 1)] })
        expect(result.success).toBe(false)
      }
      expect(MatchBatchSchema.safeParse({ allocations: allocations(2), fees: [{ account: 6570, amount: 1 }] }).success).toBe(false)
      expect(MatchBatchSchema.safeParse({ allocations: allocations(2), fees: [fee('6570', 0)] }).success).toBe(false)
      expect(MatchBatchSchema.safeParse({ allocations: allocations(2), fees: [{ account: '6570', amount: 1, description: 'x'.repeat(101) }] }).success).toBe(false)
    })

    it('refuses fees as large as the invoices they settle', () => {
      const result = MatchBatchSchema.safeParse({ allocations: allocations(2), fees: [fee('6570', 200)] })
      expect(result.success).toBe(false)
      expect(result.error?.issues[0].path).toEqual(['fees'])
      expect(MatchBatchSchema.safeParse({ allocations: allocations(2), fees: [fee('6570', 199.99)] }).success).toBe(true)
    })
  })

  // crm#1954: the rest of a supplier payment pays invoices registered in the
  // bookkeeping kept before, so it is booked against the 2440 balance.
  describe('supplier_debts', () => {
    const supplierAllocations = (n: number) =>
      Array.from({ length: n }, () => ({ kind: 'supplier_invoice' as const, supplier_invoice_id: crypto.randomUUID(), amount: 100 }))
    const debt = (account: string, amount: number, description?: string) => ({ account, amount, ...(description ? { description } : {}) })

    it('takes 244x rows on a supplier batch, larger than the invoices, with an optional text', () => {
      const result = MatchBatchSchema.safeParse({
        allocations: supplierAllocations(2),
        supplier_debts: [debt('2440', 12546.5, 'Faktura 4411'), debt('2448', 1)],
      })
      expect(result.success).toBe(true)
    })

    it('refuses debt rows on a customer batch', () => {
      const result = MatchBatchSchema.safeParse({ allocations: allocations(2), supplier_debts: [debt('2440', 50)] })
      expect(result.success).toBe(false)
      expect(result.error?.issues[0].path).toEqual(['supplier_debts'])
    })

    it('refuses an account outside 244x, a number account, a zero or negative amount and a long text', () => {
      for (const account of ['2450', '2640', '6570', '244']) {
        expect(MatchBatchSchema.safeParse({ allocations: supplierAllocations(1), supplier_debts: [debt(account, 1)] }).success).toBe(false)
      }
      const refused = [
        [{ account: 2440, amount: 1 }],
        [debt('2440', 0)],
        [debt('2440', -5)],
        [{ account: '2440', amount: 1, description: 'x'.repeat(101) }],
      ]
      for (const supplier_debts of refused) {
        expect(MatchBatchSchema.safeParse({ allocations: supplierAllocations(1), supplier_debts }).success).toBe(false)
      }
    })

    it('refuses a sixth extra row, fee and debt rows together', () => {
      const fees = Array.from({ length: 3 }, () => ({ account: '6570', amount: 1 }))
      const threeDebts = Array.from({ length: 3 }, () => debt('2440', 1))
      const result = MatchBatchSchema.safeParse({ allocations: supplierAllocations(2), fees, supplier_debts: threeDebts })
      expect(result.success).toBe(false)
      expect(result.error?.issues[0].path).toEqual(['supplier_debts'])
      expect(
        MatchBatchSchema.safeParse({ allocations: supplierAllocations(2), fees, supplier_debts: threeDebts.slice(1) }).success,
      ).toBe(true)
    })
  })

  // The customer side: a deposit also pays invoices issued in the bookkeeping
  // kept before, so its rest is booked against the 1510 balance.
  describe('customer_receivables', () => {
    const supplierAllocations = (n: number) =>
      Array.from({ length: n }, () => ({ kind: 'supplier_invoice' as const, supplier_invoice_id: crypto.randomUUID(), amount: 100 }))
    const receivable = (account: string, amount: number, description?: string) => ({
      account,
      amount,
      ...(description ? { description } : {}),
    })

    it('takes 151x rows on a customer batch, larger than the invoices, with an optional text', () => {
      const result = MatchBatchSchema.safeParse({
        allocations: allocations(1),
        customer_receivables: [receivable('1510', 1250, 'Faktura 9001'), receivable('1518', 1)],
      })
      expect(result.success).toBe(true)
    })

    it('refuses receivable rows on a supplier batch', () => {
      const result = MatchBatchSchema.safeParse({ allocations: supplierAllocations(2), customer_receivables: [receivable('1510', 50)] })
      expect(result.success).toBe(false)
      expect(result.error?.issues[0].path).toEqual(['customer_receivables'])
    })

    it('refuses an account outside 151x, a number account, a zero or negative amount and a long text', () => {
      for (const account of ['1930', '2440', '1520', '151']) {
        expect(
          MatchBatchSchema.safeParse({ allocations: allocations(1), customer_receivables: [receivable(account, 1)] }).success,
        ).toBe(false)
      }
      const refused = [
        [{ account: 1510, amount: 1 }],
        [receivable('1510', 0)],
        [receivable('1510', -5)],
        [{ account: '1510', amount: 1, description: 'x'.repeat(101) }],
      ]
      for (const customer_receivables of refused) {
        expect(MatchBatchSchema.safeParse({ allocations: allocations(1), customer_receivables }).success).toBe(false)
      }
    })

    it('refuses a sixth extra row, fee and receivable rows together', () => {
      const fees = Array.from({ length: 3 }, () => ({ account: '6570', amount: 1 }))
      const threeRows = Array.from({ length: 3 }, () => receivable('1510', 1))
      const result = MatchBatchSchema.safeParse({ allocations: allocations(2), fees, customer_receivables: threeRows })
      expect(result.success).toBe(false)
      expect(result.error?.issues[0].path).toEqual(['customer_receivables'])
      expect(
        MatchBatchSchema.safeParse({ allocations: allocations(2), fees, customer_receivables: threeRows.slice(1) }).success,
      ).toBe(true)
    })
  })
})

// ============================================================
// Report query schemas
// ============================================================

describe('VatDeclarationQuerySchema', () => {
  it('accepts valid monthly query', () => {
    const result = VatDeclarationQuerySchema.safeParse({
      periodType: 'monthly',
      year: '2025',
      period: '3',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.year).toBe(2025)
      expect(result.data.period).toBe(3)
    }
  })

  it('accepts valid quarterly query', () => {
    const result = VatDeclarationQuerySchema.safeParse({
      periodType: 'quarterly',
      year: '2025',
      period: '2',
    })
    expect(result.success).toBe(true)
  })

  it('coerces string numbers to numbers', () => {
    const result = VatDeclarationQuerySchema.safeParse({
      periodType: 'yearly',
      year: '2025',
      period: '1',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(typeof result.data.year).toBe('number')
      expect(typeof result.data.period).toBe('number')
    }
  })

  it('rejects year below 2000', () => {
    const result = VatDeclarationQuerySchema.safeParse({
      periodType: 'monthly',
      year: '1999',
      period: '1',
    })
    expect(result.success).toBe(false)
  })

  it('rejects year above 2100', () => {
    const result = VatDeclarationQuerySchema.safeParse({
      periodType: 'monthly',
      year: '2101',
      period: '1',
    })
    expect(result.success).toBe(false)
  })

  it('rejects period below 1', () => {
    const result = VatDeclarationQuerySchema.safeParse({
      periodType: 'monthly',
      year: '2025',
      period: '0',
    })
    expect(result.success).toBe(false)
  })

  it('rejects period above 12', () => {
    const result = VatDeclarationQuerySchema.safeParse({
      periodType: 'monthly',
      year: '2025',
      period: '13',
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid periodType', () => {
    const result = VatDeclarationQuerySchema.safeParse({
      periodType: 'biweekly',
      year: '2025',
      period: '1',
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================
// Update schemas (partial variants)
// ============================================================

describe('UpdateCustomerSchema', () => {
  it('accepts empty update (all fields optional)', () => {
    const result = UpdateCustomerSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('accepts partial update', () => {
    const result = UpdateCustomerSchema.safeParse({ name: 'New Name' })
    expect(result.success).toBe(true)
  })

  it('accepts full update (same as create)', () => {
    const result = UpdateCustomerSchema.safeParse(validCustomer({
      email: 'new@acme.se',
      phone: '+46701111111',
    }))
    expect(result.success).toBe(true)
  })

  it('rejects invalid email in partial update', () => {
    const result = UpdateCustomerSchema.safeParse({ email: 'not-email' })
    expect(result.success).toBe(false)
  })

  it('rejects invalid customer_type in partial update', () => {
    const result = UpdateCustomerSchema.safeParse({ customer_type: 'government' })
    expect(result.success).toBe(false)
  })

  it('rejects an invalid customer invoice copy address', () => {
    const result = UpdateCustomerSchema.safeParse({
      invoice_email_cc_addresses: ['not-an-email'],
    })
    expect(result.success).toBe(false)
  })
})

describe('UpdateSupplierSchema', () => {
  it('accepts empty update', () => {
    const result = UpdateSupplierSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('accepts partial update', () => {
    const result = UpdateSupplierSchema.safeParse({
      name: 'New Supplier',
      bankgiro: '5050-1055',
    })
    expect(result.success).toBe(true)
  })

  // The register's one rule set: an update that sends a bankgiro sends one a
  // payment file can route, as a create must.
  it('refuses a bankgiro whose check digit is wrong', () => {
    expect(UpdateSupplierSchema.safeParse({ bankgiro: '999-8888' }).success).toBe(false)
  })

  // Update routes pass fields straight into .update(), where undefined keys
  // are dropped (unchanged) and null writes NULL. An empty string from a
  // cleared form field must therefore become null, or clearing does nothing.
  it('maps empty-string expense account to null so clearing persists', () => {
    const result = UpdateSupplierSchema.safeParse({ default_expense_account: '' })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.default_expense_account).toBeNull()
    }
  })

  it('maps empty-string email to null so clearing persists', () => {
    const result = UpdateSupplierSchema.safeParse({ email: '' })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.email).toBeNull()
    }
  })

  it('leaves omitted fields absent', () => {
    const result = UpdateSupplierSchema.safeParse({ name: 'New Supplier' })
    expect(result.success).toBe(true)
    if (result.success) {
      expect('default_expense_account' in result.data).toBe(false)
      expect('email' in result.data).toBe(false)
    }
  })

  it('still rejects a malformed expense account on update', () => {
    const result = UpdateSupplierSchema.safeParse({ default_expense_account: '54' })
    expect(result.success).toBe(false)
  })

  it('rejects invalid expense account format', () => {
    const result = UpdateSupplierSchema.safeParse({ default_expense_account: '40' })
    expect(result.success).toBe(false)
  })

  it('rejects invalid supplier_type', () => {
    const result = UpdateSupplierSchema.safeParse({ supplier_type: 'individual' })
    expect(result.success).toBe(false)
  })
})

describe('UpdateSupplierInvoiceSchema', () => {
  it('accepts empty update', () => {
    const result = UpdateSupplierInvoiceSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('accepts partial update with dates', () => {
    const result = UpdateSupplierInvoiceSchema.safeParse({
      due_date: '2025-04-30',
      payment_reference: 'OCR-999',
    })
    expect(result.success).toBe(true)
  })

  it('accepts all fields', () => {
    const result = UpdateSupplierInvoiceSchema.safeParse({
      supplier_invoice_number: 'F-2025-002',
      invoice_date: '2025-03-01',
      due_date: '2025-04-01',
      delivery_date: '2025-03-15',
      payment_reference: 'REF-123',
      notes: 'Updated notes',
    })
    expect(result.success).toBe(true)
  })

  it('rejects invalid date format', () => {
    const result = UpdateSupplierInvoiceSchema.safeParse({ due_date: '2025/04/30' })
    expect(result.success).toBe(false)
  })

  it('rejects empty supplier_invoice_number', () => {
    const result = UpdateSupplierInvoiceSchema.safeParse({ supplier_invoice_number: '' })
    expect(result.success).toBe(false)
  })
})

describe('UpdateAccountSchema', () => {
  it('accepts empty update', () => {
    const result = UpdateAccountSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('accepts partial update', () => {
    const result = UpdateAccountSchema.safeParse({
      account_name: 'Nytt kontonamn',
      is_active: false,
    })
    expect(result.success).toBe(true)
  })

  it('accepts nullable fields', () => {
    const result = UpdateAccountSchema.safeParse({
      description: null,
      default_vat_code: null,
      sru_code: null,
    })
    expect(result.success).toBe(true)
  })

  it('rejects empty account_name', () => {
    const result = UpdateAccountSchema.safeParse({ account_name: '' })
    expect(result.success).toBe(false)
  })

  it('rejects non-boolean is_active', () => {
    const result = UpdateAccountSchema.safeParse({ is_active: 'yes' })
    expect(result.success).toBe(false)
  })

  it('accepts a valid default_vat_rate (0/0.06/0.12/0.25/null)', () => {
    expect(UpdateAccountSchema.safeParse({ default_vat_rate: 0 }).success).toBe(true)
    expect(UpdateAccountSchema.safeParse({ default_vat_rate: 0.06 }).success).toBe(true)
    expect(UpdateAccountSchema.safeParse({ default_vat_rate: 0.12 }).success).toBe(true)
    expect(UpdateAccountSchema.safeParse({ default_vat_rate: 0.25 }).success).toBe(true)
    expect(UpdateAccountSchema.safeParse({ default_vat_rate: null }).success).toBe(true)
  })

  it('rejects a default_vat_rate outside the allowed set', () => {
    expect(UpdateAccountSchema.safeParse({ default_vat_rate: 0.2 }).success).toBe(false)
    expect(CreateAccountSchema.safeParse({
      account_number: '3740',
      account_name: 'Öres- och kronutjämning',
      account_type: 'revenue',
      normal_balance: 'debit',
      default_vat_rate: 0.5,
    }).success).toBe(false)
  })

  it('accepts supported account VAT treatments and rejects unknown values', () => {
    expect(UpdateAccountSchema.safeParse({
      default_vat_treatment: 'reverse_charge_eu_goods',
    }).success).toBe(true)
    expect(UpdateAccountSchema.safeParse({
      default_vat_treatment: 'reverse_charge_non_eu_services',
    }).success).toBe(true)
    expect(UpdateAccountSchema.safeParse({ default_vat_treatment: null }).success).toBe(true)
    expect(UpdateAccountSchema.safeParse({ default_vat_treatment: 'eu_purchase' }).success).toBe(false)
  })
})

// ============================================================
// Bank reconciliation new schemas
// ============================================================

describe('RunReconciliationSchema', () => {
  it('accepts empty object (all optional)', () => {
    const result = RunReconciliationSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('accepts full options', () => {
    const result = RunReconciliationSchema.safeParse({
      date_from: '2025-01-01',
      date_to: '2025-03-31',
      dry_run: true,
    })
    expect(result.success).toBe(true)
  })

  it('accepts dry_run false', () => {
    const result = RunReconciliationSchema.safeParse({ dry_run: false })
    expect(result.success).toBe(true)
  })

  it('rejects invalid date_from format', () => {
    const result = RunReconciliationSchema.safeParse({ date_from: '2025/01/01' })
    expect(result.success).toBe(false)
  })

  it('rejects non-boolean dry_run', () => {
    const result = RunReconciliationSchema.safeParse({ dry_run: 'yes' })
    expect(result.success).toBe(false)
  })
})

// ============================================================
// Correct journal entry schema
// ============================================================

describe('CorrectJournalEntrySchema', () => {
  it('accepts valid correction with balanced lines', () => {
    const result = CorrectJournalEntrySchema.safeParse({
      lines: [
        validJournalEntryLine({ account_number: '6200', debit_amount: 500, credit_amount: 0 }),
        validJournalEntryLine({ account_number: '1930', debit_amount: 0, credit_amount: 500 }),
      ],
    })
    expect(result.success).toBe(true)
  })

  it('rejects single line (not double-entry)', () => {
    const result = CorrectJournalEntrySchema.safeParse({
      lines: [validJournalEntryLine()],
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const linesError = result.error.issues.find(i => i.path.includes('lines'))
      expect(linesError?.message).toContain('two lines')
    }
  })

  it('rejects empty lines array', () => {
    const result = CorrectJournalEntrySchema.safeParse({ lines: [] })
    expect(result.success).toBe(false)
  })

  it('rejects missing lines', () => {
    const result = CorrectJournalEntrySchema.safeParse({})
    expect(result.success).toBe(false)
  })

  it('rejects invalid account number in lines', () => {
    const result = CorrectJournalEntrySchema.safeParse({
      lines: [
        validJournalEntryLine({ account_number: '62' }),
        validJournalEntryLine({ account_number: '1930' }),
      ],
    })
    expect(result.success).toBe(false)
  })

  it('accepts an optional description and trims it', () => {
    const result = CorrectJournalEntrySchema.safeParse({
      description: '  Rättelse: Skulder till närstående personer, kortfristig del  ',
      lines: [
        validJournalEntryLine({ account_number: '6200', debit_amount: 500, credit_amount: 0 }),
        validJournalEntryLine({ account_number: '1930', debit_amount: 0, credit_amount: 500 }),
      ],
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.description).toBe('Rättelse: Skulder till närstående personer, kortfristig del')
    }
  })

  it('rejects a blank description (omit it to use the server fallback)', () => {
    const result = CorrectJournalEntrySchema.safeParse({
      description: '   ',
      lines: [
        validJournalEntryLine({ account_number: '6200', debit_amount: 500, credit_amount: 0 }),
        validJournalEntryLine({ account_number: '1930', debit_amount: 0, credit_amount: 500 }),
      ],
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================
// Cross-schema consistency tests
// ============================================================

describe('Cross-schema consistency', () => {
  it('account_number format is enforced identically across schemas', () => {
    // All schemas that accept account_number should use the same 4-digit rule
    const invalidAccounts = ['12', '123', '12345', 'ABCD', '1a3b', '']

    for (const acct of invalidAccounts) {
      // Journal entry line
      expect(CreateJournalEntryLineSchema.safeParse(
        validJournalEntryLine({ account_number: acct })
      ).success).toBe(false)

      // Supplier invoice item
      expect(CreateSupplierInvoiceItemSchema.safeParse(
        validSupplierInvoiceItem({ account_number: acct })
      ).success).toBe(false)

      // Account creation
      expect(CreateAccountSchema.safeParse({
        account_number: acct,
        account_name: 'Test',
        account_type: 'expense',
        normal_balance: 'debit',
      }).success).toBe(false)
    }
  })

  it('date format is enforced identically across schemas', () => {
    const invalidDates = ['2025/03/15', '15-03-2025', 'Mar 15 2025', '2025-3-15', '']

    for (const date of invalidDates) {
      expect(CreateInvoiceSchema.safeParse(
        validInvoice({ invoice_date: date })
      ).success).toBe(false)

      expect(CreateFiscalPeriodSchema.safeParse({
        name: 'Test', period_start: date, period_end: '2025-12-31',
      }).success).toBe(false)

      expect(CreateDeadlineSchema.safeParse({
        title: 'Test', due_date: date, deadline_type: 'tax',
      }).success).toBe(false)
    }
  })

  it('UUID format is enforced identically across schemas', () => {
    const invalidUuids = ['not-a-uuid', '123', '', '550e8400-e29b-41d4-a716']

    for (const id of invalidUuids) {
      expect(CreateInvoiceSchema.safeParse(
        validInvoice({ customer_id: id })
      ).success).toBe(false)

      expect(MatchInvoiceSchema.safeParse({ invoice_id: id }).success).toBe(false)

      expect(BankLinkSchema.safeParse({
        transaction_id: id, journal_entry_id: validUuid,
      }).success).toBe(false)
    }
  })
})

// ============================================================
// Error message quality tests
// ============================================================

describe('Error messages', () => {
  it('provides field path in validation errors', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({
      items: [validInvoiceItem({ description: '' })],
    }))
    expect(result.success).toBe(false)
    if (!result.success) {
      const issue = result.error.issues[0]
      expect(issue.path).toContain('items')
    }
  })

  it('reports all errors, not just the first', () => {
    const result = CreateInvoiceSchema.safeParse({
      // Missing everything
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      // Should report errors for customer_id, invoice_date, due_date, currency, items
      expect(result.error.issues.length).toBeGreaterThanOrEqual(4)
    }
  })

  it('custom messages are human-readable', () => {
    const result = CreateInvoiceSchema.safeParse(validInvoice({ items: [] }))
    expect(result.success).toBe(false)
    if (!result.success) {
      const msg = result.error.issues[0].message
      expect(msg).toMatch(/item/i)
    }
  })
})

// ============================================================
// Integration with existing fixture factories
// ============================================================

describe('Integration with test helpers', () => {
  // These tests demonstrate that Zod schemas align with the fixture factories
  // from tests/helpers.ts, ensuring schema and test data stay in sync.

  it('CreateCustomerSchema matches makeCustomer() shape', () => {
    // Simulate the shape produced by makeCustomer()
    const customerData = {
      name: 'Test Customer 1',
      customer_type: 'swedish_business',
      email: 'customer-1@test.com',
      phone: '+46701234567',
      address_line1: 'Testgatan 1',
      postal_code: '111 22',
      city: 'Stockholm',
      country: 'SE',
      default_payment_terms: 30,
    }
    const result = CreateCustomerSchema.safeParse(customerData)
    expect(result.success).toBe(true)
  })

  it('CreateSupplierSchema matches makeSupplier() shape', () => {
    const supplierData = {
      name: 'Test Supplier 1',
      supplier_type: 'swedish_business',
      email: 'supplier-1@test.com',
      default_expense_account: '4010',
      default_payment_terms: 30,
      default_currency: 'SEK',
    }
    const result = CreateSupplierSchema.safeParse(supplierData)
    expect(result.success).toBe(true)
  })

  it('CreateJournalEntrySchema validates balanced entries from fixture', () => {
    const entryInput = {
      fiscal_period_id: validUuid,
      entry_date: '2025-01-15',
      description: 'Test entry',
      source_type: 'manual',
      lines: [
        { account_number: '1930', debit_amount: 10000, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 8000 },
        { account_number: '2611', debit_amount: 0, credit_amount: 2000 },
      ],
    }
    const result = CreateJournalEntrySchema.safeParse(entryInput)
    expect(result.success).toBe(true)
  })

  it('CreateInvoiceSchema matches makeInvoice() shape', () => {
    const invoiceData = {
      customer_id: validUuid,
      invoice_date: '2025-01-15',
      due_date: '2025-02-14',
      currency: 'SEK',
      items: [
        { description: 'Consulting', quantity: 10, unit: 'tim', unit_price: 1000 },
      ],
    }
    const result = CreateInvoiceSchema.safeParse(invoiceData)
    expect(result.success).toBe(true)
  })

  it('CreateSupplierInvoiceSchema matches makeSupplierInvoice() shape', () => {
    const supplierInvoiceData = {
      supplier_id: validUuid,
      supplier_invoice_number: 'F-2025-001',
      invoice_date: '2025-01-15',
      due_date: '2025-02-14',
      items: [
        { description: 'Materials', amount: 5000, account_number: '4010' },
      ],
    }
    const result = CreateSupplierInvoiceSchema.safeParse(supplierInvoiceData)
    expect(result.success).toBe(true)
  })
})

// ============================================================
// Employee bank-account validation (CreateEmployeeSchema)
// ============================================================

describe('CreateEmployeeSchema salary amount and bank details', () => {
  const baseEmployee = {
    first_name: 'Anna',
    last_name: 'Andersson',
    personnummer: '199001011234',
    employment_type: 'employee' as const,
    employment_start: '2026-01-01',
    salary_type: 'monthly' as const,
    monthly_salary: 30000,
    f_skatt_status: 'a_skatt' as const,
    is_sidoinkomst: false,
    tax_table_number: 33,
    tax_municipality: 'Stockholm',
  }

  it('accepts an employee with no bank details', () => {
    const result = CreateEmployeeSchema.safeParse(baseEmployee)
    expect(result.success).toBe(true)
  })

  it('refuses a monthly salary of 0 and points to the run without employees', () => {
    const result = CreateEmployeeSchema.safeParse({ ...baseEmployee, monthly_salary: 0 })
    expect(result.success).toBe(false)
    const issue = result.error?.issues.find((i) => i.path[0] === 'monthly_salary')
    expect(issue?.message).toContain('lönekörningen går att göra utan anställda')
  })

  it('asks for a missing monthly salary without that pointer', () => {
    const result = CreateEmployeeSchema.safeParse({ ...baseEmployee, monthly_salary: undefined })
    const issue = result.error?.issues.find((i) => i.path[0] === 'monthly_salary')
    expect(issue?.message).toBe('Månadslön krävs och måste vara större än 0 för månadslöneform')
  })

  it('accepts a valid clearing + account pair', () => {
    const result = CreateEmployeeSchema.safeParse({
      ...baseEmployee,
      clearing_number: '6000',
      bank_account_number: '1234567',
    })
    expect(result.success).toBe(true)
  })

  it('accepts a 5-digit Swedbank clearing', () => {
    const result = CreateEmployeeSchema.safeParse({
      ...baseEmployee,
      clearing_number: '83279',
      bank_account_number: '1234567',
    })
    expect(result.success).toBe(true)
  })

  it('rejects a malformed clearing number', () => {
    const result = CreateEmployeeSchema.safeParse({
      ...baseEmployee,
      clearing_number: '12',
      bank_account_number: '1234567',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes('clearing_number'))).toBe(true)
    }
  })

  it('rejects a clearing without an account', () => {
    const result = CreateEmployeeSchema.safeParse({
      ...baseEmployee,
      clearing_number: '6000',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes('bank_account_number'))).toBe(true)
    }
  })
})

// ============================================================
// Employee update contract (#3008): null clears, an absent key is unchanged
// ============================================================

describe('employee semestertillagg_rate bound (crm#1529)', () => {
  // The employee forms send the percentage field as a fraction; a
  // kollektivavtal tillägg such as 0,8 % (0.008) must fit the 0..0.05 bound.
  it('accepts 0,8 % on create and update, and defaults to the statutory 0,43 %', () => {
    const create = {
      first_name: 'Anna',
      last_name: 'Andersson',
      personnummer: '199001011234',
      employment_start: '2026-01-01',
      salary_type: 'monthly' as const,
      monthly_salary: 30000,
      f_skatt_status: 'a_skatt' as const,
      tax_table_number: 33,
      tax_municipality: 'Stockholm',
      vacation_rule: 'sammaloneregeln' as const,
    }
    const created = CreateEmployeeSchema.safeParse({ ...create, semestertillagg_rate: 0.008 })
    expect(created.success && created.data.semestertillagg_rate).toBe(0.008)
    const defaulted = CreateEmployeeSchema.safeParse(create)
    expect(defaulted.success && defaulted.data.semestertillagg_rate).toBe(0.0043)
    expect(UpdateEmployeeSchema.safeParse({ semestertillagg_rate: 0.008 }).success).toBe(true)
  })

  it('refuses a percentage typed as a fraction above 5 %', () => {
    expect(UpdateEmployeeSchema.safeParse({ semestertillagg_rate: 0.8 }).success).toBe(false)
    expect(UpdateEmployeeSchema.safeParse({ semestertillagg_rate: -0.001 }).success).toBe(false)
  })
})

describe('UpdateEmployeeSchema clearing optional fields', () => {
  // Every column that is nullable in the database (and in types Employee).
  const CLEARABLE = [
    'employment_end',
    'monthly_salary',
    'hourly_rate',
    'tax_table_number',
    'tax_municipality',
    'clearing_number',
    'bank_account_number',
    'vacation_pay_rate',
    'email',
    'phone',
    'address_line1',
    'postal_code',
    'city',
    'fora_fok_id',
    'fora_fok_start_date',
    'vaxa_stod_start',
    'vaxa_stod_end',
    'jamkning_percentage',
    'jamkning_valid_from',
    'jamkning_valid_to',
    'extra_tax_amount',
    'extra_tax_percentage',
    'employee_number',
    'workplace_street',
    'workplace_city',
    'arbetsstallenummer',
    'foreign_social_insurance_from',
    'foreign_social_insurance_to',
  ]

  it.each(CLEARABLE)('accepts null for %s and keeps it in the parsed patch', (field) => {
    const result = UpdateEmployeeSchema.safeParse({ [field]: null })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data).toEqual({ [field]: null })
  })

  it('accepts null on exactly the nullable columns, nothing else', () => {
    const acceptsNull = Object.entries(UpdateEmployeeSchema.shape)
      .filter(([, schema]) => schema.safeParse(null).success)
      .map(([field]) => field)
      .sort()
    expect(acceptsNull).toEqual([...CLEARABLE].sort())
  })

  it.each([
    'first_name',
    'last_name',
    'employment_type',
    'employment_start',
    'employment_degree',
    'salary_type',
    'tax_column',
    'is_sidoinkomst',
    'f_skatt_status',
    'vacation_rule',
    'vaxa_stod_eligible',
  ])('rejects null for the NOT NULL column %s', (field) => {
    expect(UpdateEmployeeSchema.safeParse({ [field]: null }).success).toBe(false)
  })

  it('leaves an absent key absent (no default leaks into a sparse patch)', () => {
    const result = UpdateEmployeeSchema.safeParse({ first_name: 'Anna' })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data).toEqual({ first_name: 'Anna' })
  })

  it.each(['not-a-date', '2026/06/30', '30-06-2026', ''])('still rejects a malformed employment_end %j', (value) => {
    expect(UpdateEmployeeSchema.safeParse({ employment_end: value }).success).toBe(false)
  })

  it('still accepts a well-formed employment_end', () => {
    expect(UpdateEmployeeSchema.safeParse({ employment_end: '2026-06-30' }).success).toBe(true)
  })

  it('treats a null salary as missing when the patch switches salary type', () => {
    const result = UpdateEmployeeSchema.safeParse({ salary_type: 'monthly', monthly_salary: null })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0].path).toEqual(['monthly_salary'])
  })

  it('refuses enabling Växa-stöd while clearing its start date in the same body', () => {
    const result = UpdateEmployeeSchema.safeParse({ vaxa_stod_eligible: true, vaxa_stod_start: null })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0].path).toEqual(['vaxa_stod_start'])
  })

  it('keeps the end-before-start refinements working next to a null date', () => {
    expect(UpdateEmployeeSchema.safeParse({ vaxa_stod_start: '2026-06-01', vaxa_stod_end: null }).success).toBe(true)
    expect(UpdateEmployeeSchema.safeParse({ vaxa_stod_start: '2026-06-01', vaxa_stod_end: '2026-01-01' }).success).toBe(false)
    expect(UpdateEmployeeSchema.safeParse({ jamkning_valid_from: '2026-06-01', jamkning_valid_to: null }).success).toBe(true)
    expect(UpdateEmployeeSchema.safeParse({ jamkning_valid_from: '2026-06-01', jamkning_valid_to: '2026-01-01' }).success).toBe(false)
  })

  it('leaves the create schema optional-only: null is not a create value', () => {
    const result = CreateEmployeeSchema.safeParse({
      first_name: 'Anna',
      last_name: 'Andersson',
      personnummer: '199001011234',
      employment_start: '2026-01-01',
      employment_end: null,
      monthly_salary: 30000,
      tax_table_number: 33,
      tax_municipality: 'Stockholm',
    })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.some((i) => i.path[0] === 'employment_end')).toBe(true)
  })
})

describe('CreateRecurringScheduleSchema send_hour', () => {
  const base = {
    customer_id: '550e8400-e29b-41d4-a716-446655440000',
    name: 'Retainer',
    day_of_month: 15,
    items: [{ description: 'Service', quantity: 1, unit_price: 1000 }],
  }

  it('defaults send_hour to 8 when omitted', () => {
    const result = CreateRecurringScheduleSchema.safeParse(base)
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.send_hour).toBe(8)
  })

  it('accepts a valid send_hour', () => {
    const result = CreateRecurringScheduleSchema.safeParse({ ...base, send_hour: 14 })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.send_hour).toBe(14)
  })

  it('rejects an out-of-range send_hour', () => {
    expect(CreateRecurringScheduleSchema.safeParse({ ...base, send_hour: 24 }).success).toBe(false)
    expect(CreateRecurringScheduleSchema.safeParse({ ...base, send_hour: -1 }).success).toBe(false)
  })
})

describe('CreateRecurringScheduleSchema interval_months', () => {
  const base = {
    customer_id: '550e8400-e29b-41d4-a716-446655440000',
    name: 'Retainer',
    day_of_month: 15,
    items: [{ description: 'Service', quantity: 1, unit_price: 1000 }],
  }

  it('defaults interval_months to 1 (monthly) when omitted', () => {
    const result = CreateRecurringScheduleSchema.safeParse(base)
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.interval_months).toBe(1)
  })

  it('accepts quarterly, half-yearly, yearly and every-other-year intervals', () => {
    for (const interval of [3, 6, 12, 24]) {
      const result = CreateRecurringScheduleSchema.safeParse({ ...base, interval_months: interval })
      expect(result.success).toBe(true)
      if (result.success) expect(result.data.interval_months).toBe(interval)
    }
  })

  it('rejects out-of-range or fractional intervals', () => {
    expect(CreateRecurringScheduleSchema.safeParse({ ...base, interval_months: 0 }).success).toBe(false)
    expect(CreateRecurringScheduleSchema.safeParse({ ...base, interval_months: 25 }).success).toBe(false)
    expect(CreateRecurringScheduleSchema.safeParse({ ...base, interval_months: 1.5 }).success).toBe(false)
  })

  it('holds an update to the same range', () => {
    expect(UpdateRecurringScheduleSchema.safeParse({ interval_months: 24 }).success).toBe(true)
    expect(UpdateRecurringScheduleSchema.safeParse({ interval_months: 25 }).success).toBe(false)
  })
})

describe('CreateSalaryLineItemSchema: derived-only item types', () => {
  it("rejects manual 'oresavrundning' lines (only the calculator may write them)", async () => {
    const { CreateSalaryLineItemSchema, UpdateSalaryLineItemSchema } = await import('../schemas')
    const base = {
      salary_run_employee_id: '3f0a2f60-0000-4000-8000-000000000001',
      description: 'Öresavrundning',
      amount: 0.4,
    }
    expect(
      CreateSalaryLineItemSchema.safeParse({ ...base, item_type: 'oresavrundning' }).success,
    ).toBe(false)
    expect(
      CreateSalaryLineItemSchema.safeParse({ ...base, item_type: 'bonus' }).success,
    ).toBe(true)
    expect(UpdateSalaryLineItemSchema.safeParse({ item_type: 'oresavrundning' }).success).toBe(false)
    expect(UpdateSalaryLineItemSchema.safeParse({ item_type: 'bonus' }).success).toBe(true)
  })

  it("accepts 'unpaid_leave', which a run whose pay lines are given takes as sent", async () => {
    const { CreateSalaryLineItemSchema, UpdateSalaryLineItemSchema } = await import('../schemas')
    const row = {
      salary_run_employee_id: '3f0a2f60-0000-4000-8000-000000000001',
      description: 'Tjänstledighet',
      amount: -1500,
      item_type: 'unpaid_leave',
    }
    expect(CreateSalaryLineItemSchema.safeParse(row).success).toBe(true)
    expect(UpdateSalaryLineItemSchema.safeParse({ item_type: 'unpaid_leave' }).success).toBe(true)
  })
})

describe('HouseworkTypeSchema (articles.housework_type)', () => {
  it('stores a Skatteverket work-type code upper-cased', () => {
    expect(HouseworkTypeSchema.parse('stad')).toBe('STAD')
    expect(HouseworkTypeSchema.parse('BYGG')).toBe('BYGG')
  })

  it('accepts the bare kind ROT / RUT (deduction only, no arbetstyp pre-fill)', () => {
    expect(HouseworkTypeSchema.parse('rut')).toBe('RUT')
    expect(HouseworkTypeSchema.parse('ROT')).toBe('ROT')
  })

  it('treats empty string as clear and passes null/undefined through', () => {
    expect(HouseworkTypeSchema.parse('')).toBeNull()
    expect(HouseworkTypeSchema.parse('   ')).toBeNull()
    expect(HouseworkTypeSchema.parse(null)).toBeNull()
    expect(HouseworkTypeSchema.parse(undefined)).toBeUndefined()
  })

  it('rejects values the invoice editor could never interpret', () => {
    for (const bad of ['1', '0', 'Ja', 'SNICKERI', 'RUT-städning']) {
      expect(HouseworkTypeSchema.safeParse(bad).success).toBe(false)
    }
  })
})

describe('salary calculation policy and engångsskatt shapes', () => {
  it('UpdateSettingsSchema stores the full policy object with defaults filled', async () => {
    const { UpdateSettingsSchema: Schema } = await import('../schemas')
    const result = Schema.safeParse({ salary_calculation_policy: { sick_rate: 'annual_hourly' } })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.salary_calculation_policy).toEqual({
        partial_month: 'workdays',
        sick_rate: 'annual_hourly',
        short_leave_rate: 'daily_divisor',
        long_leave: 'workdays',
        leave_context: 'all_registered',
        net_rounding: 'up',
        one_off_tax_rounding: 'truncate',
        vacation_day_value: 'daily_divisor',
      })
    }
    expect(Schema.safeParse({ salary_calculation_policy: { sick_rate: 'hourly' } }).success).toBe(false)
    expect(Schema.safeParse({ salary_calculation_policy: { extra: 'x' } }).success).toBe(false)
    expect(Schema.safeParse({ salary_calculation_policy: 'workdays' }).success).toBe(false)
  })

  it('CreateSalaryLineItemSchema takes one_off_tax_percent in 0-100, nullable, optional', async () => {
    const { CreateSalaryLineItemSchema: Schema, UpdateSalaryLineItemSchema: Patch } = await import('../schemas')
    const base = {
      salary_run_employee_id: '11111111-1111-4111-8111-111111111111',
      item_type: 'bonus',
      description: 'Bonus',
      amount: 5000,
    }
    expect(Schema.safeParse(base).success).toBe(true)
    expect(Schema.safeParse({ ...base, one_off_tax_percent: 30 }).success).toBe(true)
    expect(Schema.safeParse({ ...base, one_off_tax_percent: null }).success).toBe(true)
    expect(Schema.safeParse({ ...base, one_off_tax_percent: 100.5 }).success).toBe(false)
    expect(Schema.safeParse({ ...base, one_off_tax_percent: -1 }).success).toBe(false)
    expect(Patch.safeParse({ one_off_tax_percent: null }).success).toBe(true)
  })
})

describe('CreateJournalEntryLineSchema: cost_center/project aliases follow the bag value rule', () => {
  const line = (extra: Record<string, unknown>) => ({ account_number: '5010', debit_amount: 100, credit_amount: 0, ...extra })

  it('accepts a normal alias and trims it, like the bag it lands in', () => {
    const result = CreateJournalEntryLineSchema.safeParse(line({ cost_center: '  KS01 ', project: 'P100' }))
    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ cost_center: 'KS01', project: 'P100' })
  })

  it('still accepts a blank alias, which means untagged', () => {
    expect(CreateJournalEntryLineSchema.safeParse(line({ cost_center: '', project: '   ' })).success).toBe(true)
  })

  it('refuses an alias the jel_dimensions_well_formed CHECK would refuse, as a validation error', () => {
    for (const bad of [{ cost_center: 'K'.repeat(41) }, { project: 'P"1' }, { project: 'P{1}' }]) {
      const result = CreateJournalEntryLineSchema.safeParse(line(bad))
      expect(result.success).toBe(false)
    }
  })
})

describe('vacation_days_per_year: 25-day minimum except with vacation_rule none (agent feedback seq 828138)', () => {
  const owner = {
    first_name: 'Test',
    last_name: 'Testsson',
    personnummer: '199001011234',
    employment_type: 'company_owner' as const,
    employment_start: '2026-01-01',
    salary_type: 'monthly' as const,
    monthly_salary: 30000,
    f_skatt_status: 'a_skatt' as const,
    is_sidoinkomst: false,
    tax_table_number: 33,
    tax_municipality: 'Stockholm',
  }

  it('accepts 0 days for a company owner with vacation_rule none', () => {
    const result = CreateEmployeeSchema.safeParse({ ...owner, vacation_rule: 'none', vacation_days_per_year: 0 })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.vacation_days_per_year).toBe(0)
  })

  it('refuses 20 days under any other rule', () => {
    for (const rule of ['procentregeln', 'sammaloneregeln', 'semesterersattning']) {
      const result = CreateEmployeeSchema.safeParse({ ...owner, vacation_rule: rule, vacation_days_per_year: 20 })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.map((i) => i.path.join('.'))).toContain('vacation_days_per_year')
      }
    }
  })

  it('refuses fewer than 25 days with the default rule (procentregeln)', () => {
    expect(CreateEmployeeSchema.safeParse({ ...owner, vacation_days_per_year: 24 }).success).toBe(false)
  })

  it('keeps the 0-40 bounds and the 25 default', () => {
    expect(CreateEmployeeSchema.safeParse({ ...owner, vacation_rule: 'none', vacation_days_per_year: -1 }).success).toBe(false)
    expect(CreateEmployeeSchema.safeParse({ ...owner, vacation_days_per_year: 41 }).success).toBe(false)
    const parsed = CreateEmployeeSchema.safeParse(owner)
    expect(parsed.success && parsed.data.vacation_days_per_year).toBe(25)
  })

  it('update: checks the pair when the body carries both keys', () => {
    expect(UpdateEmployeeSchema.safeParse({ vacation_rule: 'none', vacation_days_per_year: 0 }).success).toBe(true)
    expect(UpdateEmployeeSchema.safeParse({ vacation_rule: 'procentregeln', vacation_days_per_year: 20 }).success).toBe(false)
    // One key alone is left to the merged-row rule (employee-update-rules).
    expect(UpdateEmployeeSchema.safeParse({ vacation_days_per_year: 0 }).success).toBe(true)
  })
})

describe('employee schemas: the tjänsteställe answer (AGI fält 245, 246, 060)', () => {
  const NEW_EMPLOYEE = {
    first_name: 'Anna',
    last_name: 'Ek',
    personnummer: '199001011234',
    employment_type: 'employee' as const,
    employment_start: '2026-01-01',
    salary_type: 'monthly' as const,
    monthly_salary: 35000,
    f_skatt_status: 'a_skatt' as const,
    is_sidoinkomst: false,
    tax_table_number: 33,
    tax_municipality: 'Stockholm',
  }

  it('creates an employee with the address and its ort, with several, or with neither', () => {
    expect(CreateEmployeeSchema.safeParse({ ...NEW_EMPLOYEE, workplace_street: 'Storgatan 1', workplace_city: 'Sundsvall', arbetsstallenummer: 4711 }).success).toBe(true)
    expect(CreateEmployeeSchema.safeParse({ ...NEW_EMPLOYEE, workplace_several: true }).success).toBe(true)
    expect(CreateEmployeeSchema.safeParse(NEW_EMPLOYEE).success).toBe(true)
  })

  it('reads the stödområde tick, and adds nothing when it was not sent', () => {
    const created = CreateEmployeeSchema.parse({ ...NEW_EMPLOYEE, regional_support: true })
    expect(created.regional_support).toBe(true)
    // Sent as undefined or left out: the insert names no column the database may lack.
    expect(CreateEmployeeSchema.parse(NEW_EMPLOYEE)).not.toHaveProperty('regional_support')
    expect(UpdateEmployeeSchema.parse({ regional_support: false })).toMatchObject({ regional_support: false })
    expect(UpdateEmployeeSchema.parse({ phone: '0701234567' })).not.toHaveProperty('regional_support')
    expect(UpdateEmployeeSchema.safeParse({ regional_support: 'ja' }).success).toBe(false)
  })

  it('reads the idrottsersättning tick, which needs no tax table, and adds nothing when it was not sent', () => {
    const noTable = { ...NEW_EMPLOYEE, tax_table_number: undefined, tax_municipality: undefined }
    expect(CreateEmployeeSchema.safeParse({ ...noTable, sports_compensation: true }).success).toBe(true)
    expect(CreateEmployeeSchema.safeParse({ ...noTable, sports_compensation: false }).success).toBe(false)
    expect(CreateEmployeeSchema.parse(NEW_EMPLOYEE)).not.toHaveProperty('sports_compensation')
    expect(UpdateEmployeeSchema.parse({ phone: '0701234567' })).not.toHaveProperty('sports_compensation')
    expect(UpdateEmployeeSchema.safeParse({ sports_compensation: 'ja' }).success).toBe(false)
  })

  it('reads the dates of an A1 certificate, both or neither, and adds nothing when they were not sent', () => {
    const certificate = { foreign_social_insurance_from: '2026-12-01', foreign_social_insurance_to: '2027-11-30' }
    expect(CreateEmployeeSchema.parse({ ...NEW_EMPLOYEE, ...certificate })).toMatchObject(certificate)
    expect(CreateEmployeeSchema.parse(NEW_EMPLOYEE)).not.toHaveProperty('foreign_social_insurance_from')
    expect(CreateEmployeeSchema.safeParse({ ...NEW_EMPLOYEE, foreign_social_insurance_from: '2026-12-01' }).success).toBe(false)
    expect(CreateEmployeeSchema.safeParse({ ...NEW_EMPLOYEE, ...certificate, foreign_social_insurance_to: '2026-11-30' }).success).toBe(false)

    expect(UpdateEmployeeSchema.parse({ phone: '0701234567' })).not.toHaveProperty('foreign_social_insurance_to')
    // One date alone is checked against the stored one (employee-update-rules.ts).
    expect(UpdateEmployeeSchema.safeParse({ foreign_social_insurance_to: '2027-11-30' }).success).toBe(true)
    expect(UpdateEmployeeSchema.safeParse({ foreign_social_insurance_from: null, foreign_social_insurance_to: null }).success).toBe(true)
    expect(UpdateEmployeeSchema.safeParse({ ...certificate, foreign_social_insurance_to: null }).success).toBe(false)
    expect(UpdateEmployeeSchema.safeParse({ foreign_social_insurance_to: 'nästa år' }).success).toBe(false)
    expect(UpdateEmployeeSchema.safeParse({ foreign_social_insurance_to: '2027-02-30' }).success).toBe(false)
  })

  it('refuses half an address, an address next to several, and what TEXT50 cannot hold', () => {
    const half = CreateEmployeeSchema.safeParse({ ...NEW_EMPLOYEE, workplace_street: 'Storgatan 1' })
    expect(half.success).toBe(false)
    if (!half.success) expect(half.error.issues[0].path).toEqual(['workplace_city'])
    expect(CreateEmployeeSchema.safeParse({ ...NEW_EMPLOYEE, workplace_street: 'Storgatan 1', workplace_city: 'Sundsvall', workplace_several: true }).success).toBe(false)
    expect(CreateEmployeeSchema.safeParse({ ...NEW_EMPLOYEE, workplace_street: 'x'.repeat(51), workplace_city: 'Sundsvall' }).success).toBe(false)
    expect(CreateEmployeeSchema.safeParse({ ...NEW_EMPLOYEE, workplace_street: '<a>', workplace_city: 'Sundsvall' }).success).toBe(false)
    expect(UpdateEmployeeSchema.safeParse({ arbetsstallenummer: 100000 }).success).toBe(false)
  })
})

describe("UpdateSettingsSchema: the company's tjänsteställe (AGI fält 245, 246)", () => {
  it('takes street and ort together, or clears both, and leaves a save without them alone', () => {
    expect(UpdateSettingsSchema.safeParse({ agi_workplace_street: ' Kontorsvägen 2 ', agi_workplace_city: 'Umeå' }).data).toMatchObject({
      agi_workplace_street: 'Kontorsvägen 2',
      agi_workplace_city: 'Umeå',
    })
    expect(UpdateSettingsSchema.safeParse({ agi_workplace_street: null, agi_workplace_city: null }).success).toBe(true)
    expect(UpdateSettingsSchema.safeParse({ salary_pay_day: 25 }).success).toBe(true)
  })

  it('refuses one without the other, and what TEXT50 cannot hold', () => {
    const half = UpdateSettingsSchema.safeParse({ agi_workplace_street: 'Kontorsvägen 2' })
    expect(half.success).toBe(false)
    expect(half.error?.issues[0]?.path).toEqual(['agi_workplace_city'])
    expect(UpdateSettingsSchema.safeParse({ agi_workplace_street: 'x'.repeat(51), agi_workplace_city: 'Umeå' }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ agi_workplace_street: 'Gata <1>', agi_workplace_city: 'Umeå' }).success).toBe(false)
  })
})
