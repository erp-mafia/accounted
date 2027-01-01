import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMockRequest,
  createMockRouteParams,
  parseJsonResponse,
  createQueuedMockSupabase,
  makeInvoice,
  makeCustomer,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const { supabase: mockSupabase, enqueue, reset, findCall } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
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

const mockGetVatRules = vi.fn()
const mockGetAvailableVatRates = vi.fn()
vi.mock('@/lib/invoices/vat-rules', async () => {
  const actual = await vi.importActual<typeof import('@/lib/invoices/vat-rules')>('@/lib/invoices/vat-rules')
  return {
    getVatRules: (...args: unknown[]) => mockGetVatRules(...args),
    deriveInvoiceVatHeader: actual.deriveInvoiceVatHeader,
    getAvailableVatRates: (...args: unknown[]) => mockGetAvailableVatRates(...args),
    // The builder gates on the permitted set (taxed-where-performed exceptions);
    // these route tests only care that the gate reads the stubbed rates.
    getPermittedVatRates: (...args: unknown[]) => mockGetAvailableVatRates(...args),
    // The builder's one rule entry (#2906): the customer path reads the
    // stubs above; an invoice that states its own treatment uses the real one.
    resolveInvoiceVatRules: (
      customer: { customer_type: string; vat_number_validated?: boolean | null; country?: string | null },
      override?: { vat_treatment: string | null; delivery_country: string | null } | null,
    ) =>
      override?.vat_treatment || override?.delivery_country
        ? actual.resolveInvoiceVatRules(customer as Parameters<typeof actual.resolveInvoiceVatRules>[0], override as Parameters<typeof actual.resolveInvoiceVatRules>[1])
        : {
            ok: true,
            rules: mockGetVatRules(customer.customer_type, customer.vat_number_validated, customer.country),
            permittedRates: mockGetAvailableVatRates(customer.customer_type, customer.vat_number_validated, customer.country),
            explainFromCustomer: true,
          },
    // Real: the warnings channel is what the EU-customer test below pins.
    explainVatTreatment: actual.explainVatTreatment,
  }
})

vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: vi.fn().mockResolvedValue(null),
  convertToSEK: vi.fn(),
}))

import { buildInvoiceWritePayload } from '@/lib/invoices/editor-payload'
import { PATCH } from '../route'

const VALID_BODY = {
  customer_id: '11111111-1111-4111-8111-111111111111',
  invoice_date: '2026-06-15',
  due_date: '2026-07-15',
  currency: 'SEK',
  items: [{ description: 'Konsult', quantity: 10, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
}

/** What a save that sends this writes over a draft that holds the link `stored`. */
async function savedOver(stored: string | null, sent: object) {
  enqueue({ data: { id: 'inv-1', status: 'draft', journal_entry_id: null, is_self_billed: false, payment_link_url: stored, stripe_payment_link_id: 'plink_1250' }, error: null })
  enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'swedish_business' }), error: null })
  enqueue({ data: { vat_registered: true }, error: null })
  enqueue({ data: [{ id: 'inv-1' }], error: null }) // update
  enqueue({ data: [], error: null }) // snapshot, delete and insert of the lines
  enqueue({ data: [], error: null })
  enqueue({ data: null, error: null })
  enqueue({ data: makeInvoice({ id: 'inv-1', status: 'draft' }), error: null })
  const { status } = await parseJsonResponse(await patch('inv-1', { ...VALID_BODY, ...sent }))
  expect(status).toBe(200)
  return findCall('invoices', 'update')![0] as Record<string, unknown>
}

function patch(id: string, body: unknown = VALID_BODY) {
  return PATCH(
    createMockRequest(`/api/invoices/${id}`, { method: 'PATCH', body }),
    createMockRouteParams({ id }),
  )
}

describe('PATCH /api/invoices/[id]', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    mockGetVatRules.mockReturnValue({
      treatment: 'standard_25',
      rate: 25,
      momsRuta: '05',
      reverseChargeText: undefined,
    })
    mockGetAvailableVatRates.mockReturnValue([
      { rate: 25, label: '25%', treatment: 'standard_25' },
      { rate: 0, label: '0%', treatment: 'exempt' },
    ])
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const { status } = await parseJsonResponse(await patch('inv-1'))
    expect(status).toBe(401)
  })

  it('returns 400 on an invalid body', async () => {
    const { status } = await parseJsonResponse(await patch('inv-1', { currency: 'SEK' }))
    expect(status).toBe(400)
  })

  it('returns 404 INVOICE_NOT_FOUND when the invoice does not exist', async () => {
    enqueue({ data: null, error: { message: 'not found' } })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch('inv-1'))
    expect(status).toBe(404)
    expect(body.error.code).toBe('INVOICE_NOT_FOUND')
  })

  it('returns 409 INVOICE_UPDATE_NOT_DRAFT for a sent invoice', async () => {
    enqueue({
      data: { id: 'inv-1', status: 'sent', invoice_number: 'F-1', journal_entry_id: null, is_self_billed: false },
      error: null,
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch('inv-1'))
    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
  })

  it('refuses to turn a numbered faktura draft into a proforma: its number belongs to the F series', async () => {
    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: 'F-042', journal_entry_id: null, is_self_billed: false, document_type: 'invoice' },
      error: null,
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(
      await patch('inv-1', { ...VALID_BODY, document_type: 'proforma' }),
    )
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED')
    expect(body.error.details).toEqual({ from: 'invoice', to: 'proforma' })
  })

  it('refuses it too when the number was taken after the draft was read', async () => {
    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: null, journal_entry_id: null, is_self_billed: false, document_type: 'invoice' },
      error: null,
    })
    enqueue({ data: [], error: null }) // no one-off line from a schedule
    enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'swedish_business' }), error: null }) // customer
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings.vat_registered
    enqueue({ data: null, error: { code: 'PT409', message: 'INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED' } }) // update

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(
      await patch('inv-1', { ...VALID_BODY, document_type: 'proforma' }),
    )
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED')
    expect(body.error.details).toEqual({ from: 'invoice', to: 'proforma' })
  })

  it("refuses a proforma of a recurring invoice's draft with a one-off line: the next invoice would bill the line again", async () => {
    const draft = { id: 'inv-1', status: 'draft', invoice_number: null, journal_entry_id: null, is_self_billed: false, document_type: 'invoice' }
    enqueue({ data: draft, error: null })
    enqueue({ data: [{ id: 'line-1' }], error: null })
    const refused = await parseJsonResponse(await patch('inv-1', { ...VALID_BODY, document_type: 'proforma' }))
    expect(refused.status).toBe(409)
    expect(findCall('recurring_invoice_schedule_items', 'eq')).toEqual(['one_off_invoice_id', 'inv-1'])
    expect(getErrorMessage(refused.body)).toContain('komma med igen på nästa faktura')
    expect(getErrorMessage(refused.body, { locale: 'en' })).toContain('on the next invoice again')

    enqueue({ data: draft, error: null })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    expect((await patch('inv-1', { ...VALID_BODY, document_type: 'proforma' })).status).toBeGreaterThanOrEqual(500)
  })

  it('refuses to edit a draft that already carries a journal entry', async () => {
    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: 'F-1', journal_entry_id: 'je-1', is_self_billed: false },
      error: null,
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch('inv-1'))
    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
  })

  it('refuses to edit a received self-billing invoice', async () => {
    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: null, journal_entry_id: null, is_self_billed: true },
      error: null,
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch('inv-1'))
    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
  })

  it('returns 404 INVOICE_CUSTOMER_NOT_FOUND when the customer is missing', async () => {
    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: null, journal_entry_id: null, is_self_billed: false },
      error: null,
    })
    enqueue({ data: null, error: { message: 'no customer' } }) // customer lookup

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch('inv-1'))
    expect(status).toBe(404)
    expect(body.error.code).toBe('INVOICE_CUSTOMER_NOT_FOUND')
  })

  it('updates a draft (header + items) and returns the refreshed invoice without emitting invoice.created', async () => {
    const emitSpy = vi.spyOn(eventBus, 'emit')

    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: 'F-1', journal_entry_id: null, is_self_billed: false },
      error: null,
    }) // existing
    enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'swedish_business' }), error: null }) // customer
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings.vat_registered
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // update ... select('id')
    enqueue({ data: [], error: null }) // snapshot existing invoice_items
    enqueue({ data: [], error: null }) // delete invoice_items
    enqueue({ data: null, error: null }) // insert invoice_items
    enqueue({
      data: makeInvoice({ id: 'inv-1', status: 'draft', invoice_number: 'F-1', total: 12500 }),
      error: null,
    }) // re-select complete invoice

    const { status, body } = await parseJsonResponse<{ data: { id: string; status: string; invoice_number: string } }>(
      await patch('inv-1'),
    )

    expect(status).toBe(200)
    expect(body.data.id).toBe('inv-1')
    // Editing a draft never re-issues it: status + number are unchanged and no
    // invoice.created event is emitted.
    expect(body.data.status).toBe('draft')
    expect(body.data.invoice_number).toBe('F-1')
    expect(emitSpy).not.toHaveBeenCalled()
    // A domestic customer has nothing to explain: no warnings key at all.
    expect(body).not.toHaveProperty('warnings')
  })

  it.each([
    ['another link than the one stored is the person\'s own: the id of ours goes', 'https://pay.example/own', { payment_link_url: 'https://pay.example/own', stripe_payment_link_id: null }],
    ['a cleared link takes the id with it', '', { payment_link_url: null, stripe_payment_link_id: null }],
  ])('%s', async (_label, link, written) => {
    expect(await savedOver('https://buy.stripe.com/for_1250', { payment_link_url: link })).toMatchObject(written)
  })

  it.each([
    ['the link we made', 'https://buy.stripe.com/for_1250', 'https://buy.stripe.com/for_1250'],
    ['no link', null, ''],
  ])('a save that keeps %s does not write it: a send can have given the draft another one meanwhile', async (_label, stored, link) => {
    // Written back, the id of the link a send had just mailed was lost, and
    // the link stayed payable after the invoice was paid.
    const written = await savedOver(stored, { payment_link_url: link })
    expect(written.payment_link_url).toBeUndefined()
    expect(written.stripe_payment_link_id).toBeUndefined()
  })

  it.each([
    ['the link of an earlier amount', 'https://buy.stripe.com/for_1250'],
    ['no link', ''],
  ])('an editor that was opened with %s does not write it over the one a send gave the draft since', async (_label, opened) => {
    // Written back it looked like a link the person had pasted, which no send
    // renews: the customer was asked to pay the earlier amount.
    const form = { ...VALID_BODY, items: [{ ...VALID_BODY.items[0], deduction_type: null }], payment_link_url: opened }
    const sent = buildInvoiceWritePayload(form, { oreRounding: true, defaultDims: {}, openedWithPaymentLink: opened })
    const written = await savedOver('https://buy.stripe.com/for_2500', sent)
    expect(written.payment_link_url).toBeUndefined()
    expect(written.stripe_payment_link_id).toBeUndefined()
  })

  it('saves the email text written for the draft, and clears it when it is reset', async () => {
    const text = { subject: 'Faktura {fakturanummer} för maj', body: 'Hej!\nHär är majfakturan.\n' }
    const form = { ...VALID_BODY, items: [{ ...VALID_BODY.items[0], deduction_type: null }] }
    const payload = (emailText?: typeof text | null) =>
      buildInvoiceWritePayload(form, { oreRounding: true, defaultDims: {}, emailText })

    expect(await savedOver(null, payload(text))).toMatchObject({
      email_subject: 'Faktura {fakturanummer} för maj',
      email_body: 'Hej!\nHär är majfakturan.',
    })
    reset()
    expect(await savedOver(null, payload(null))).toMatchObject({ email_subject: null, email_body: null })
    // A save that leaves the text alone writes neither column.
    reset()
    const untouched = await savedOver(null, payload())
    expect(untouched).not.toHaveProperty('email_subject')
    expect(untouched).not.toHaveProperty('email_body')
  })

  it('saves an email text pasted with a character the database refuses, without it', async () => {
    expect(await savedOver(null, { ...VALID_BODY, email_subject: 'Maj\u0000', email_body: 'Hej!\u0000\nTack.' })).toMatchObject({
      email_subject: 'Maj',
      email_body: 'Hej!\nTack.',
    })
  })

  it('refuses an email text longer than an email may carry', async () => {
    expect((await patch('inv-1', { ...VALID_BODY, email_subject: 'x'.repeat(201) })).status).toBe(400)
  })

  it('returns the VAT-treatment warning when the draft belongs to an EU business without a validated number (#2749)', async () => {
    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: null, journal_entry_id: null, is_self_billed: false },
      error: null,
    }) // existing
    enqueue({
      data: makeCustomer({
        id: 'customer-1',
        customer_type: 'eu_business',
        vat_number: 'DE123456789',
        vat_number_validated: false,
        country: 'DE',
      }),
      error: null,
    }) // customer
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings.vat_registered
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // update ... select('id')
    enqueue({ data: [], error: null }) // snapshot existing invoice_items
    enqueue({ data: [], error: null }) // delete invoice_items
    enqueue({ data: null, error: null }) // insert invoice_items
    enqueue({ data: makeInvoice({ id: 'inv-1', status: 'draft', invoice_number: null }), error: null })

    const { status, body } = await parseJsonResponse<{
      data: { id: string }
      warnings: Array<{ code: string }>
    }>(await patch('inv-1'))

    expect(status).toBe(200)
    expect(body.data.id).toBe('inv-1')
    expect(body.warnings.map((w) => w.code)).toEqual(['EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED'])
  })

  it('returns 409 INVOICE_UPDATE_DROPS_ORDER_LINK when the new lines drop a kundorder link', async () => {
    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: null, journal_entry_id: null, is_self_billed: false },
      error: null,
    }) // existing
    enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'swedish_business' }), error: null }) // customer
    enqueue({ data: { vat_registered: true }, error: null }) // settings
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // header update matched
    enqueue({
      // snapshot: the stored line is linked to an order line; VALID_BODY carries no sales_order_item_id
      data: [{ id: 'item-old-1', invoice_id: 'inv-1', sales_order_item_id: 'd1000000-0000-4000-8000-000000000001' }],
      error: null,
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch('inv-1'))

    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_UPDATE_DROPS_ORDER_LINK')
    // The guard fires before the delete: from() was called for existing,
    // customer, settings, update and snapshot only, never for delete/insert.
    expect(mockSupabase.from).toHaveBeenCalledTimes(5)
  })

  it('keeps a VAT treatment the draft stated over the API: the editor never sends it (#2906)', async () => {
    enqueue({
      data: {
        id: 'inv-1',
        status: 'draft',
        invoice_number: null,
        journal_entry_id: null,
        is_self_billed: false,
        vat_treatment_override: 'export',
        delivery_country: 'NO',
      },
      error: null,
    }) // existing
    enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'swedish_business' }), error: null }) // customer
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings.vat_registered
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // update ... select('id')
    enqueue({ data: [], error: null }) // snapshot existing invoice_items
    enqueue({ data: [], error: null }) // delete invoice_items
    enqueue({ data: null, error: null }) // insert invoice_items
    enqueue({ data: makeInvoice({ id: 'inv-1', status: 'draft' }), error: null }) // re-select

    const body = {
      ...VALID_BODY,
      items: [{ description: 'Pallställ', quantity: 2, unit: 'st', unit_price: 5000, vat_rate: 0 }],
    }
    const { status } = await parseJsonResponse(await patch('inv-1', body))

    expect(status).toBe(200)
    expect(findCall('invoices', 'update')?.[0]).toMatchObject({
      vat_treatment: 'export',
      moms_ruta: '36',
      vat_treatment_override: 'export',
      delivery_country: 'NO',
    })
  })

  it('refuses the edit when the kept statement no longer holds (400, nothing written)', async () => {
    enqueue({
      data: {
        id: 'inv-1',
        status: 'draft',
        invoice_number: null,
        journal_entry_id: null,
        is_self_billed: false,
        vat_treatment_override: 'reverse_charge',
        delivery_country: 'DE',
      },
      error: null,
    }) // existing
    // A Swedish number cannot carry an intra-EU supply.
    enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'swedish_business' }), error: null })
    enqueue({ data: { vat_registered: true }, error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await patch('inv-1', {
        ...VALID_BODY,
        items: [{ description: 'Pallställ', quantity: 2, unit: 'st', unit_price: 5000, vat_rate: 0 }],
      }),
    )

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_VAT_TREATMENT_BUYER_VAT_NUMBER_REQUIRED')
    expect(findCall('invoices', 'update')).toBeUndefined()
  })

  describe('the delivery address from the editor (crm#1547)', () => {
    // The editor sends every part as a string, '' for one left empty. Made-up address.
    const FIELDS = {
      name: 'Exempelbutiken Centrum',
      address_line1: 'Provgatan 12',
      address_line2: 'Lastkaj 3',
      postal_code: '111 22',
      city: 'Exempelstad',
      country: '',
    }

    function enqueueDraftEdit() {
      enqueue({
        data: { id: 'inv-1', status: 'draft', invoice_number: null, journal_entry_id: null, is_self_billed: false },
        error: null,
      }) // existing
      enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'swedish_business' }), error: null }) // customer
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings.vat_registered
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // update ... select('id')
      enqueue({ data: [], error: null }) // snapshot existing invoice_items
      enqueue({ data: [], error: null }) // delete invoice_items
      enqueue({ data: null, error: null }) // insert invoice_items
      enqueue({ data: makeInvoice({ id: 'inv-1', status: 'draft' }), error: null }) // re-select
    }

    it('saves the address on the draft, "Kundens land" as no country', async () => {
      enqueueDraftEdit()

      const { status } = await parseJsonResponse(await patch('inv-1', { ...VALID_BODY, delivery_address: FIELDS }))

      expect(status).toBe(200)
      expect(findCall('invoices', 'update')?.[0]).toMatchObject({
        delivery_address: { ...FIELDS, country: null },
      })
    })

    it('clears the address when the fields are emptied', async () => {
      enqueueDraftEdit()
      const empty = Object.fromEntries(Object.keys(FIELDS).map((key) => [key, '']))

      const { status } = await parseJsonResponse(await patch('inv-1', { ...VALID_BODY, delivery_address: empty }))

      expect(status).toBe(200)
      expect(findCall('invoices', 'update')?.[0]).toMatchObject({ delivery_address: null })
    })

    it('leaves the address alone when the body does not carry it', async () => {
      enqueueDraftEdit()

      const { status } = await parseJsonResponse(await patch('inv-1'))

      expect(status).toBe(200)
      expect(findCall('invoices', 'update')?.[0]).not.toHaveProperty('delivery_address')
    })

    it('returns 400 for a country that is not an ISO code, before reading the draft', async () => {
      const { status } = await parseJsonResponse(
        await patch('inv-1', { ...VALID_BODY, delivery_address: { ...FIELDS, country: 'Norge' } }),
      )

      expect(status).toBe(400)
      expect(mockSupabase.from).not.toHaveBeenCalled()
    })
  })

  describe('a lower ROT than the lines give', () => {
    const ROT_ITEM = { description: 'Takarbete', quantity: 10, unit: 'tim', unit_price: 1000, vat_rate: 25, deduction_type: 'rot', labor_hours: 10, work_type: 'BYGG' }
    const BODY = { ...VALID_BODY, items: [ROT_ITEM], deduction_personnummer: '199001012385', deduction_housing_designation: 'Exempelby 1:1' }

    /** Saves over a draft whose one ROT line of 10 000 kr carries 1 200 kr. */
    async function save(sent: object, stated: number | null = 1200) {
      enqueue({
        data: { id: 'inv-1', status: 'draft', customer_id: VALID_BODY.customer_id, invoice_number: null, journal_entry_id: null, is_self_billed: false, deduction_total: 1200 },
        error: null,
      })
      enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'individual' }), error: null })
      enqueue({ data: { deduction_buyers: null }, error: null }) // withDeductionBuyers
      enqueue({ data: { deduction_own_amount: stated }, error: null }) // fetchOwnDeduction
      enqueue({ data: { vat_registered: true }, error: null })
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // update
      enqueue({ data: [], error: null }) // snapshot, delete and insert of the lines
      enqueue({ data: [], error: null })
      enqueue({ data: null, error: null })
      enqueue({ data: makeInvoice({ id: 'inv-1', status: 'draft' }), error: null })
      const { status, body } = await parseJsonResponse(await patch('inv-1', { ...BODY, ...sent }))
      return { status, body, stored: findCall('invoices', 'update')?.[0] as Record<string, unknown> | undefined }
    }

    it('is kept by a save that does not mention it', async () => {
      const { status, stored } = await save({})
      expect(status).toBe(200)
      expect(stored).toMatchObject({ deduction_total: 1200, deduction_own_amount: 1200, total: 12500, remaining_amount: 11300 })
    })

    // Saved under an older rule: less than today's lines give, and nobody chose it.
    it('is not read into a draft that only stores less than its lines give', async () => {
      const { stored } = await save({}, null)
      expect(stored).toMatchObject({ deduction_total: 3750 })
      expect(stored).not.toHaveProperty('deduction_own_amount')
    })

    it('is replaced by the one sent, and null is the full deduction', async () => {
      expect((await save({ deduction_amount: 900 })).stored).toMatchObject({ deduction_total: 900, deduction_own_amount: 900 })
      reset()
      expect((await save({ deduction_amount: null })).stored).toMatchObject({ deduction_total: 3750, deduction_own_amount: null })
    })

    it('returns 400 above what the lines give, and for öre, with nothing written', async () => {
      const high = await save({ deduction_amount: 3751 })
      expect(high.status).toBe(400)
      expect(JSON.stringify(high.body)).toContain('INVOICE_CREATE_ROT_RUT_VALIDATION')
      expect(high.stored).toBeUndefined()
      const { status } = await parseJsonResponse(await patch('inv-1', { ...BODY, deduction_amount: 100.5 }))
      expect(status).toBe(400)
    })
  })

  it('returns 409 when the draft is sent/finalized concurrently (0-row update)', async () => {
    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: null, journal_entry_id: null, is_self_billed: false },
      error: null,
    }) // existing
    enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'swedish_business' }), error: null }) // customer
    enqueue({ data: { vat_registered: true }, error: null }) // settings
    enqueue({ data: [], error: null }) // update matched 0 rows (status flipped)

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await patch('inv-1'))
    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
  })

  it('passes through a VAT-rule violation from the shared builder', async () => {
    mockGetAvailableVatRates.mockReturnValue([{ rate: 0, label: '0%', treatment: 'reverse_charge' }])

    enqueue({
      data: { id: 'inv-1', status: 'draft', invoice_number: null, journal_entry_id: null, is_self_billed: false },
      error: null,
    }) // existing
    enqueue({ data: makeCustomer({ id: 'customer-1', customer_type: 'eu_business', vat_number_validated: true }), error: null }) // customer
    enqueue({ data: { vat_registered: true }, error: null }) // settings

    const { body } = await parseJsonResponse<{ error: { code: string } }>(await patch('inv-1'))
    expect(body.error.code).toBe('INVOICE_CREATE_VAT_RULE_VIOLATION')
  })
})
