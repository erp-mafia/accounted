import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { Customer, Invoice, InvoiceItem } from '@/types'

const mockBuild = vi.fn()
vi.mock('@/lib/invoices/build-invoice-write', () => ({
  buildInvoiceWriteData: (...args: unknown[]) => mockBuild(...args),
}))
const mockPayee = vi.fn()
vi.mock('@/lib/invoices/invoice-payee', () => ({
  resolveInvoicePayeeChoice: (...args: unknown[]) => mockPayee(...args),
}))

import { copyInputForCustomer, copyInvoiceToCustomers, rowRatesFitTarget, sameVatDefaults } from '../copy-to-customers'
import { canCopyInvoiceToCustomers } from '../copy-to-customers-rules'

const { supabase, enqueue, findCall, findCalls, reset } = createQueuedMockSupabase()

const SOURCE_ID = '0b6a1c2d-0000-4000-8000-000000000001'
const MEMBER_A = '0b6a1c2d-0000-4000-8000-00000000000a'
const MEMBER_B = '0b6a1c2d-0000-4000-8000-00000000000b'

function item(overrides: Partial<InvoiceItem>): InvoiceItem {
  return {
    id: 'item',
    invoice_id: SOURCE_ID,
    sort_order: 0,
    line_type: 'product',
    description: 'Medlemsavgift 2027',
    quantity: 1,
    unit: 'st',
    unit_price: 400,
    line_total: 400,
    vat_rate: 0,
    vat_amount: 0,
    ...overrides,
  } as InvoiceItem
}

function source(overrides: Partial<Invoice> = {}, items: InvoiceItem[] = [item({})]): Invoice & { items: InvoiceItem[] } {
  return {
    id: SOURCE_ID,
    customer_id: 'first-member',
    status: 'draft',
    document_type: 'invoice',
    invoice_number: null,
    invoice_date: '2027-01-02',
    due_date: '2027-01-31',
    delivery_date: null,
    currency: 'SEK',
    your_reference: 'The first member only',
    our_reference: 'Kassören',
    invoice_marking: 'First member marking',
    notes: 'Avgiften för 2027.',
    credited_invoice_id: null,
    journal_entry_id: null,
    is_self_billed: false,
    is_late_interest_invoice: false,
    quote_status: null,
    total: 400,
    payment_cash_account_id: null,
    payment_link_url: 'https://pay.example/one-member',
    vat_treatment_override: null,
    delivery_country: null,
    ...overrides,
    items,
  } as unknown as Invoice & { items: InvoiceItem[] }
}

function customer(id: string, overrides: Partial<Customer> = {}): Customer {
  return {
    id,
    name: `Member ${id.slice(-1)}`,
    customer_type: 'individual',
    country: 'SE',
    vat_number: null,
    vat_number_validated: false,
    services_supplied_abroad: false,
    invoice_reference: null,
    invoice_marking: null,
    ...overrides,
  } as Customer
}

// The source draft's Er referens and Märkning are what the editor filled in from this card.
const FIRST_MEMBER = customer('first-member', {
  name: 'First member',
  invoice_reference: 'The first member only',
  invoice_marking: 'First member marking',
})
const VALIDATED_EU = { customer_type: 'eu_business', country: 'DE', vat_number: 'DE123456789', vat_number_validated: true } as const

describe('canCopyInvoiceToCustomers', () => {
  it('offers an invoice draft', () => {
    expect(canCopyInvoiceToCustomers(source())).toBe(true)
  })

  it.each([
    ['a sent invoice', { status: 'sent' }],
    ['a quote', { document_type: 'quote', quote_status: 'open' }],
    ['a proforma', { document_type: 'proforma' }],
    ['a credit note draft', { credited_invoice_id: 'original', total: -400 }],
    ['a self-billed sale', { is_self_billed: true }],
    ['a räntefaktura', { is_late_interest_invoice: true }],
    ['a draft with a verifikat', { journal_entry_id: 'je-1' }],
  ] as const)('does not offer %s', (_label, overrides) => {
    expect(canCopyInvoiceToCustomers(source(overrides as Partial<Invoice>))).toBe(false)
  })

  it('does not offer a draft with a ROT row', () => {
    expect(canCopyInvoiceToCustomers(source({}, [item({ deduction_type: 'rot' })]))).toBe(false)
  })

  it.each([
    ['an export to a country outside the EU', { vat_treatment_override: 'export', delivery_country: 'NO' }],
    ['a delivery country alone', { delivery_country: 'DE' }],
    ['omvänd byggmoms', { vat_treatment_override: 'reverse_charge_domestic' }],
  ] as const)('does not offer a draft that states %s', (_label, overrides) => {
    expect(canCopyInvoiceToCustomers(source(overrides as Partial<Invoice>))).toBe(false)
  })
})

describe('sameVatDefaults', () => {
  const rows = [{ line_type: 'product' as const }, { line_type: 'text' as const }]

  it('holds between a private person and a Swedish business: 25 % to both', () => {
    expect(sameVatDefaults(FIRST_MEMBER, customer('b', { customer_type: 'swedish_business' }), rows)).toBe(true)
  })

  it('holds for an EU business whose VAT number is not validated: Swedish VAT applies to it too', () => {
    expect(sameVatDefaults(FIRST_MEMBER, customer('b', { ...VALIDATED_EU, vat_number_validated: false }), rows)).toBe(true)
  })

  it('fails for an EU business with a validated VAT number: reverse charge, 0 %', () => {
    expect(sameVatDefaults(FIRST_MEMBER, customer('b', VALIDATED_EU), rows)).toBe(false)
  })

  it('fails the other way: rows made out to a validated EU business, copied to a Swedish customer', () => {
    expect(sameVatDefaults(customer('a', VALIDATED_EU), FIRST_MEMBER, rows)).toBe(false)
  })

  it('judges a goods row on its own default to a customer whose services are supplied abroad', () => {
    // A private person outside the EU: services there are outside Swedish VAT (0 %), goods keep 25 %.
    const abroad = customer('b', { customer_type: 'individual', country: 'NO', services_supplied_abroad: true })
    expect(sameVatDefaults(FIRST_MEMBER, abroad, [{ line_type: 'product', article_type: 'vara' }])).toBe(true)
    expect(sameVatDefaults(FIRST_MEMBER, abroad, [{ line_type: 'product', article_type: 'tjanst' }])).toBe(false)
    // Text rows carry no rate and never decide.
    expect(sameVatDefaults(FIRST_MEMBER, customer('d', VALIDATED_EU), [{ line_type: 'text' }])).toBe(true)
  })
})

describe('rowRatesFitTarget', () => {
  it('takes any rate a Swedish customer may pick: a VAT-exempt membership fee at 0 % among 25 % rows', () => {
    const rows = [
      { line_type: 'product' as const, vat_rate: 0 },
      { line_type: 'product' as const, vat_rate: 25 },
    ]
    expect(rowRatesFitTarget(customer('b', { customer_type: 'swedish_business' }), rows)).toBe(true)
  })

  it('refuses a 25 % row for an EU business with a validated VAT number, even when both cards agree today', () => {
    // A draft priced at 25 % before its own customer's VAT number was validated.
    const validated = customer('c', VALIDATED_EU)
    expect(sameVatDefaults(customer('a', VALIDATED_EU), validated, [{ line_type: 'product' }])).toBe(true)
    expect(rowRatesFitTarget(validated, [{ line_type: 'product', vat_rate: 25 }])).toBe(false)
    expect(rowRatesFitTarget(validated, [{ line_type: 'product', vat_rate: 0 }])).toBe(true)
  })

  it('never judges a text row or a row without a rate', () => {
    const validated = customer('c', VALIDATED_EU)
    expect(rowRatesFitTarget(validated, [{ line_type: 'text', vat_rate: 25 }, { line_type: 'product', vat_rate: null }])).toBe(true)
  })
})

describe('copyInputForCustomer', () => {
  it('copies the rows, dates and currency, and swaps the references from the source card for the customer’s', () => {
    const input = copyInputForCustomer(
      source({}, [
        item({ sort_order: 1, description: 'Second', article_id: 'art-1', revenue_account: '3041', sales_order_item_id: 'order-line' }),
        item({
          sort_order: 0,
          description: 'First',
          accrual_period_start: '2027-01-01',
          accrual_period_end: '2027-12-31',
          accrual_balance_account: '2990',
        }),
      ]),
      FIRST_MEMBER,
      customer(MEMBER_A, { invoice_reference: 'Member A contact', invoice_marking: 'A-42' }),
    )
    expect(input).toMatchObject({
      customer_id: MEMBER_A,
      invoice_date: '2027-01-02',
      due_date: '2027-01-31',
      currency: 'SEK',
      our_reference: 'Kassören',
      notes: 'Avgiften för 2027.',
      your_reference: 'Member A contact',
      invoice_marking: 'A-42',
    })
    expect(input.items.map((row) => row.description)).toEqual(['First', 'Second'])
    expect(input.items[0]).toMatchObject({
      accrual_period_start: '2027-01-01',
      accrual_period_end: '2027-12-31',
      accrual_balance_account: '2990',
    })
    expect(input.items[1]).toMatchObject({ article_id: 'art-1', revenue_account: '3041' })
    // One customer's kundorder line and the pasted payment link stay on the source.
    expect(input.items[1]).not.toHaveProperty('sales_order_item_id')
    expect(input).not.toHaveProperty('payment_link_url')
    // No override on the source: the customer decides the VAT treatment.
    expect(input).not.toHaveProperty('vat_treatment')
    expect(input).not.toHaveProperty('delivery_country')
  })

  it('leaves Er referens and Märkning empty for a customer card without them', () => {
    const input = copyInputForCustomer(source(), FIRST_MEMBER, customer(MEMBER_B))
    expect(input.your_reference).toBeUndefined()
    expect(input.invoice_marking).toBeUndefined()
  })

  it('falls back to the contact person, as the editor does', () => {
    const input = copyInputForCustomer(source(), FIRST_MEMBER, customer(MEMBER_B, { contact_person: 'Kim' } as Partial<Customer>))
    expect(input.your_reference).toBe('Kim')
  })

  it('keeps what the person typed on the source draft for every customer', () => {
    const input = copyInputForCustomer(
      source({ your_reference: 'Styrelsen', invoice_marking: 'Medlemsavgift 2027' }),
      FIRST_MEMBER,
      customer(MEMBER_A, { invoice_reference: 'Member A contact', invoice_marking: 'A-42' }),
    )
    expect(input).toMatchObject({ your_reference: 'Styrelsen', invoice_marking: 'Medlemsavgift 2027' })
  })

  it('fills empty source fields from the customer card', () => {
    const input = copyInputForCustomer(
      source({ your_reference: null, invoice_marking: null }),
      FIRST_MEMBER,
      customer(MEMBER_A, { invoice_reference: 'Member A contact', invoice_marking: 'A-42' }),
    )
    expect(input).toMatchObject({ your_reference: 'Member A contact', invoice_marking: 'A-42' })
  })

})

describe('copyInvoiceToCustomers', () => {
  const params = { companyId: 'company-1', userId: 'user-1', invoiceId: SOURCE_ID }
  const built = async ({ input }: { input: { customer_id: string } }) => ({
    ok: true,
    invoiceFields: { customer_id: input.customer_id, total: 400 },
    items: [{ sort_order: 0, description: 'Medlemsavgift 2027' }],
    warnings: [],
    personnummerFromCustomerCard: false,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockPayee.mockResolvedValue({ ok: true, fields: { payment_cash_account_id: null, payment_details: null } })
    mockBuild.mockImplementation(built)
  })

  it('answers INVOICE_NOT_FOUND for an invoice outside the company, reading it through the company', async () => {
    enqueue({ data: null })
    const result = await copyInvoiceToCustomers(supabase as never, { ...params, customerIds: [MEMBER_A] })
    expect(result).toEqual({ ok: false, code: 'INVOICE_NOT_FOUND' })
    expect(findCalls('invoices', 'eq')).toEqual(expect.arrayContaining([['id', SOURCE_ID], ['company_id', 'company-1']]))
  })

  it('refuses an invoice that is no longer a draft, before anything is created', async () => {
    enqueue({ data: source({ status: 'sent', invoice_number: '1042' }) })
    const result = await copyInvoiceToCustomers(supabase as never, { ...params, customerIds: [MEMBER_A] })
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_COPY_TO_CUSTOMERS_NOT_A_DRAFT' })
    expect(mockBuild).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'insert')).toHaveLength(0)
  })

  it('refuses a draft that states its own VAT treatment, before any customer is read', async () => {
    // An export draft's 0 % rows to a customer whose goods stay in Sweden
    // would carry no VAT: the delivery is the source's, not the copy's.
    enqueue({ data: source({ vat_treatment_override: 'export', delivery_country: 'NO' }) })
    const result = await copyInvoiceToCustomers(supabase as never, { ...params, customerIds: [MEMBER_A] })
    expect(result).toEqual({ ok: false, code: 'INVOICE_COPY_TO_CUSTOMERS_STATED_VAT' })
    expect(mockBuild).not.toHaveBeenCalled()
    expect(findCalls('customers', 'select')).toHaveLength(0)
    expect(findCalls('invoices', 'insert')).toHaveLength(0)
  })

  it('refuses a draft made under a VAT registration in another country: its kind of sale is about one buyer', async () => {
    enqueue({ data: source({ vat_registration_id: 'nl', vat_treatment: 'foreign_registration' }) })
    const result = await copyInvoiceToCustomers(supabase as never, { ...params, customerIds: [MEMBER_A] })
    expect(result).toEqual({ ok: false, code: 'INVOICE_COPY_TO_CUSTOMERS_STATED_VAT' })
    expect(mockBuild).not.toHaveBeenCalled()
  })

  it('refuses a draft with ROT/RUT rows, which belong to one buyer', async () => {
    enqueue({ data: source({}, [item({ deduction_type: 'rot', labor_hours: 4 })]) })
    const result = await copyInvoiceToCustomers(supabase as never, { ...params, customerIds: [MEMBER_A] })
    expect(result).toEqual({ ok: false, code: 'INVOICE_COPY_TO_CUSTOMERS_HAS_DEDUCTION' })
    expect(findCalls('invoices', 'insert')).toHaveLength(0)
  })

  it('makes one unnumbered draft per customer and tells each refused customer beside them, with its reason', async () => {
    const missing = '0b6a1c2d-0000-4000-8000-0000000000ff'
    const member3 = '0b6a1c2d-0000-4000-8000-00000000000c'
    enqueue({ data: source() })
    enqueue({
      data: [
        FIRST_MEMBER,
        customer(MEMBER_A, { customer_type: 'swedish_business' }),
        customer(MEMBER_B, { name: 'EU Member', ...VALIDATED_EU }),
        customer(member3, { name: 'Member 3' }),
      ],
    })
    enqueue({ data: { vat_registered: true } })
    enqueue({ data: { id: 'draft-a', total: 400 } }) // invoices insert for A
    enqueue({ data: null }) // invoice_items insert for A
    mockBuild.mockImplementationOnce(async (args: { input: { customer_id: string } }) => ({
      ...(await built(args)),
      warnings: [{ code: 'EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED' }],
    }))
    // The builder's own refusal of the third (the consumer credit rule, say).
    mockBuild.mockImplementationOnce(async () => ({ ok: false, code: 'INVOICE_CONSUMER_CREDIT_TERMS_TOO_LONG', details: { max_days: 50 } }))

    const result = await copyInvoiceToCustomers(supabase as never, {
      ...params,
      customerIds: [MEMBER_A, MEMBER_B, missing, member3, MEMBER_A],
    })

    expect(result).toEqual({
      ok: true,
      created: [
        {
          invoice_id: 'draft-a',
          customer_id: MEMBER_A,
          customer_name: 'Member a',
          total: 400,
          warnings: [{ code: 'EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED' }],
        },
      ],
      failed: [
        expect.objectContaining({
          customer_id: MEMBER_B,
          customer_name: 'EU Member',
          code: 'INVOICE_COPY_TO_CUSTOMERS_OTHER_VAT',
          message: expect.stringContaining('annan moms'),
        }),
        expect.objectContaining({ customer_id: missing, customer_name: null, code: 'INVOICE_CUSTOMER_NOT_FOUND' }),
        expect.objectContaining({ customer_id: member3, code: 'INVOICE_CONSUMER_CREDIT_TERMS_TOO_LONG', details: { max_days: 50 } }),
      ],
    })
    // The EU business never reached the builder; asked twice, A was made once.
    expect(mockBuild).toHaveBeenCalledTimes(2)
    const [insert] = findCalls('invoices', 'insert')
    expect(insert[0]).toMatchObject({
      company_id: 'company-1',
      user_id: 'user-1',
      invoice_number: null,
      status: 'draft',
      customer_id: MEMBER_A,
    })
    expect(findCalls('invoice_items', 'insert')[0][0]).toEqual([
      { sort_order: 0, description: 'Medlemsavgift 2027', invoice_id: 'draft-a' },
    ])
    // The customers are read through the company, the source's own among them.
    expect(findCall('customers', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCall('customers', 'in')?.[1]).toEqual(expect.arrayContaining([MEMBER_A, MEMBER_B, 'first-member']))
  })

  it('copies to anyone when the company is not VAT-registered: every row is 0 % whoever the customer is', async () => {
    enqueue({ data: source() })
    enqueue({ data: [FIRST_MEMBER, customer(MEMBER_B, VALIDATED_EU)] })
    enqueue({ data: { vat_registered: false } })
    enqueue({ data: { id: 'draft-b', total: 400 } })
    enqueue({ data: null })
    const result = await copyInvoiceToCustomers(supabase as never, { ...params, customerIds: [MEMBER_B] })
    expect(result).toMatchObject({ ok: true, created: [{ invoice_id: 'draft-b' }], failed: [] })
  })

  it("reads a row's article type to judge it", async () => {
    enqueue({ data: source({}, [item({ article_id: 'art-1' })]) })
    enqueue({ data: [FIRST_MEMBER, customer(MEMBER_A)] })
    enqueue({ data: { vat_registered: true } })
    enqueue({ data: [{ id: 'art-1', type: 'tjanst' }] })
    enqueue({ data: { id: 'draft-a', total: 400 } })
    enqueue({ data: null })
    const result = await copyInvoiceToCustomers(supabase as never, { ...params, customerIds: [MEMBER_A] })
    expect(result).toMatchObject({ ok: true, created: [{ invoice_id: 'draft-a' }] })
    expect(findCall('articles', 'eq')).toEqual(['company_id', 'company-1'])
  })

  it('removes a draft whose rows could not be saved and goes on with the next customer', async () => {
    enqueue({ data: source() })
    enqueue({ data: [FIRST_MEMBER, customer(MEMBER_A), customer(MEMBER_B)] })
    enqueue({ data: { vat_registered: true } })
    enqueue({ data: { id: 'draft-a', total: 400 } })
    enqueue({ error: { code: '23514', message: 'check violation' } }) // rows for A fail
    enqueue({ data: null }) // delete of A's header
    enqueue({ data: { id: 'draft-b', total: 400 } })
    enqueue({ data: null })

    const result = await copyInvoiceToCustomers(supabase as never, { ...params, customerIds: [MEMBER_A, MEMBER_B] })

    expect(result).toMatchObject({
      ok: true,
      created: [{ invoice_id: 'draft-b', customer_id: MEMBER_B }],
      failed: [{ customer_id: MEMBER_A, code: 'INVOICE_CREATE_ITEMS_FAILED' }],
    })
    expect(findCalls('invoices', 'eq')).toEqual(expect.arrayContaining([['id', 'draft-a'], ['status', 'draft']]))
    expect(findCalls('invoices', 'is')).toEqual(expect.arrayContaining([['invoice_number', null]]))
  })

  it('stops before any draft when the payee account cannot take the currency', async () => {
    enqueue({ data: source({ currency: 'EUR', payment_cash_account_id: 'acct-1' } as Partial<Invoice>) })
    mockPayee.mockResolvedValue({ ok: false, code: 'INVOICE_PAYEE_ACCOUNT_INVALID', details: { cashAccountId: 'acct-1' } })
    const result = await copyInvoiceToCustomers(supabase as never, { ...params, customerIds: [MEMBER_A] })
    expect(result).toEqual({ ok: false, code: 'INVOICE_PAYEE_ACCOUNT_INVALID', details: { cashAccountId: 'acct-1' } })
    expect(mockBuild).not.toHaveBeenCalled()
  })
})
