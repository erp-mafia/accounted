/**
 * gnubok_create_supplier_invoice_from_inbox under a VAT registration in
 * another country: what it stages, what it shows, what it refuses, and when it
 * tells the agent that a document points to a registration. The rules are
 * tested in lib/supplier-invoices/__tests__, the approval in
 * lib/operations/__tests__/inbox-convert-vat-registration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { tools } from '../server'
import { toToolError } from '../tool-result'
import { stagedConversion } from '@/lib/operations/inbox-convert'
import { planRegistrationAccounts, registrationSlots } from '@/lib/vat/vat-registration-rules'
import { createTableMockSupabase, makeCompanySettings, makeInvoiceInboxItem, makeSupplier } from '@/tests/helpers'

vi.mock('@/lib/supplier-invoices/reference-reuse-notice', () => ({ referenceReuseNotice: vi.fn(async () => null) }))
vi.mock('@/lib/currency/supplier-invoice-rate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/supplier-invoice-rate')>()),
  resolveSupplierInvoiceExchangeRate: vi.fn(async () => ({ ok: true, rate: { exchangeRate: 11.4523, exchangeRateDate: '2026-03-02', source: 'riksbanken' } })),
}))

const tool = tools.find((candidate) => candidate.name === 'gnubok_create_supplier_invoice_from_inbox')!
const SUPPLIER = '00000000-0000-4000-8000-000000000001'
const NL = '7a0c9a52-0b0f-4b0e-8a3b-1d1a5a7d9f01'

const document = (overrides: Record<string, unknown> = {}) => ({
  supplier: { name: 'Bakkerij BV', vatNumber: 'NL987654321B01' },
  invoice: { invoiceNumber: 'NL-1', invoiceDate: '2026-03-02', dueDate: '2026-04-01', currency: 'EUR' },
  lineItems: [{ description: 'Pallets', quantity: 1, unitPrice: 1000, lineTotal: 1000, vatRate: 21 }],
  totals: { subtotal: 1000, vatAmount: 210, total: 1210 },
  ...overrides,
})
const WITHOUT_VAT = {
  lineItems: [{ description: 'Pallets', quantity: 1, unitPrice: 1000, lineTotal: 1000, vatRate: 0 }],
  totals: { subtotal: 1000, vatAmount: 0, total: 1000 },
}

let db: ReturnType<typeof createTableMockSupabase>
const reading = (extracted: Record<string, unknown>) =>
  db.setTable('invoice_inbox_items', {
    data: makeInvoiceInboxItem({ id: 'item-1', status: 'received', matched_supplier_id: SUPPLIER, extracted_data: extracted as never }),
  })
const registeredFrom = (valid_from: string | null) =>
  db.setTable('vat_registrations', {
    data: [{
      id: NL, country: 'NL', vat_number: 'NL123456789B01', currency: null, rates: [21, 9], valid_from, valid_to: null, archived_at: null,
      accounts: planRegistrationAccounts('NL', registrationSlots('NL', [21, 9]), () => false),
    }],
  })
const supplier = (overrides: Parameters<typeof makeSupplier>[0]) =>
  db.setTable('suppliers', { data: makeSupplier({ id: SUPPLIER, name: 'Bakkerij BV', default_expense_account: '4010', ...overrides }) })

beforeEach(() => {
  vi.clearAllMocks()
  db = createTableMockSupabase({
    company_settings: { data: makeCompanySettings({ accounting_method: 'accrual', vat_registered: true }) },
    supplier_invoices: { data: [] },
    chart_of_accounts: {
      data: ['2681', '2682'].map((account_number) => ({
        account_number, account_name: account_number, account_class: 2, is_active: true,
        default_vat_rate: null, default_vat_treatment: null, vat_box: null,
      })),
    },
    pending_operations: { data: { id: 'op-1' } },
  })
  registeredFrom(null)
  reading(document())
  supplier({ supplier_type: 'eu_business', country: 'NL' })
})

type Staged = Record<string, unknown> & { items_preview: Array<Record<string, unknown>> }
const run = async (args: Record<string, unknown>): Promise<Staged> => {
  const result = (await tool.execute(
    { inbox_item_id: 'item-1', dry_run: true, ...args }, 'company-1', 'user-1', db.supabase as unknown as SupabaseClient,
  )) as { preview: Staged }
  return result.preview
}
const refusal = async (args: Record<string, unknown>) => {
  try {
    await run(args)
  } catch (err) {
    return toToolError(err as Error, { toolName: tool.name }).error
  }
  throw new Error('nothing was refused')
}

describe('gnubok_create_supplier_invoice_from_inbox under a VAT registration abroad', () => {
  it('the VAT the supplier charged is deducted on the registration, at the rate the document states', async () => {
    const preview = await run({ vat_registration_id: NL })
    expect(preview).toMatchObject({
      vat_treatment: 'foreign_registration', vat_registration_id: NL, registration_purchase: 'local_vat',
      vat_registration_number: 'NL123456789B01',
      subtotal: 1000, vat_amount: 210, total: 1210,
    })
    // The supplier is Dutch, and the invoice is still no Swedish reverse charge.
    expect(preview).not.toHaveProperty('reverse_charge_kind')
    expect(preview.items_preview).toMatchObject([
      { account_number: '4010', line_total: 1000, vat_rate: 0.21, vat_amount: 210, vat_account: '2682' },
    ])
    expect(preview.items_preview[0]).not.toHaveProperty('self_assessed_vat_account')
    expect(preview).not.toHaveProperty('vat_registration_suggestion')
  })

  it('an acquisition is assessed at the highest rate, or the one the line names', async () => {
    reading(document(WITHOUT_VAT))
    supplier({ supplier_type: 'eu_business', country: 'DE' })
    const highest = await run({ vat_registration_id: NL, registration_purchase: 'eu_acquisition' })
    expect(highest).toMatchObject({ registration_purchase: 'eu_acquisition', vat_treatment: 'foreign_registration', vat_amount: 0, total: 1000 })
    expect(highest.items_preview).toMatchObject([
      { vat_rate: 0, vat_amount: 0, reverse_charge_rate: 0.21, vat_account: '2682', self_assessed_vat_account: '2681' },
    ])
    const reduced = await run({
      vat_registration_id: NL, registration_purchase: 'eu_acquisition', line_overrides: [{ line_number: 1, reverse_charge_rate: 0.09 }],
    })
    expect(reduced.items_preview).toMatchObject([{ vat_rate: 0, reverse_charge_rate: 0.09 }])
  })

  it('goods from another EU country are judged and staged by the day they were delivered', async () => {
    reading(document(WITHOUT_VAT))
    supplier({ supplier_type: 'eu_business', country: 'DE' })
    const goods = { vat_registration_id: NL, registration_purchase: 'eu_acquisition' }
    expect(await run({ ...goods, delivery_date: '2026-02-20' })).toMatchObject({ delivery_date: '2026-02-20' })
    expect(await run(goods)).not.toHaveProperty('delivery_date')
    await run({ ...goods, delivery_date: '2026-02-20', dry_run: false })
    const [operation] = db.payloads('pending_operations', 'insert') as Array<{ params: Record<string, unknown> }>
    expect(stagedConversion(JSON.parse(JSON.stringify(operation.params)))).toMatchObject({ ok: true, body: { delivery_date: '2026-02-20' } })
    for (const no_day of ['20 February', '2026-02-30']) {
      expect(await refusal({ ...goods, delivery_date: no_day })).toMatchObject({ code: 'VALIDATION_ERROR', message_en: expect.stringContaining('delivery_date must be an ISO date') })
    }

    // Invoiced in March and delivered in December: the VAT fell due on 15 January, before the registration began.
    registeredFrom('2026-02-01')
    expect(await run(goods)).toMatchObject({ vat_registration_id: NL })
    expect(await refusal({ ...goods, delivery_date: '2025-12-20' })).toMatchObject({ code: 'SI_VAT_REGISTRATION_NOT_ACTIVE' })
  })

  it('stages params the approval registers the same invoice from', async () => {
    await run({ vat_registration_id: NL, dry_run: false })
    const [operation] = db.payloads('pending_operations', 'insert') as Array<{ params: Record<string, unknown> }>
    expect(operation.params).toMatchObject({ vat_registration_id: NL, registration_purchase: 'local_vat', vat_treatment: 'foreign_registration' })
    const staged = stagedConversion(JSON.parse(JSON.stringify(operation.params)))
    if (!staged.ok) throw new Error(JSON.stringify(staged))
    expect(staged.body).toMatchObject({ vat_registration_id: NL, registration_purchase: 'local_vat', items: [{ vat_rate: 0.21 }] })
    expect(staged.body).not.toHaveProperty('vat_treatment')
    expect(staged.approvedTotal).toBe(1210)
  })

  it.each([
    ['a Swedish treatment beside the registration', { vat_treatment_override: 'reverse_charge' }, {}, 'SI_VAT_REGISTRATION_TREATMENT'],
    ['VAT on the document of a purchase we owe the VAT on', { registration_purchase: 'local_reverse_charge' }, {}, 'SI_VAT_REGISTRATION_ROW_VAT'],
    ['a rate the registration does not have', {}, { lineItems: [{ description: 'Pallets', lineTotal: 1000, vatRate: 20 }], totals: { subtotal: 1000, vatAmount: 200, total: 1200 } }, 'SI_VAT_REGISTRATION_RATE'],
    ['a registration the company does not have', { vat_registration_id: '7a0c9a52-0b0f-4b0e-8a3b-1d1a5a7d9f99' }, {}, 'VAT_REGISTRATION_NOT_FOUND'],
  ])('refuses %s', async (_label, args, extracted, code) => {
    reading(document(extracted))
    const refused = await refusal({ vat_registration_id: NL, ...args })
    expect(refused).toMatchObject({ code })
  })

  it('refuses a share of import VAT on a line of its own, and says how to split it', async () => {
    reading(document({
      lineItems: [{ description: 'Import VAT', quantity: 1, unitPrice: 0, lineTotal: 0, vatRate: 21, vatAmount: 210 }],
      totals: { subtotal: 0, vatAmount: 210, total: 210 },
    }))
    expect(await run({ vat_registration_id: NL })).toMatchObject({ subtotal: 0, vat_amount: 210, total: 210 })
    const refused = await refusal({ vat_registration_id: NL, line_overrides: [{ line_number: 1, vat_deduction_share: 0.5 }] })
    expect(refused).toMatchObject({ code: 'SI_CREATE_INVALID_INPUT', message_en: expect.stringContaining('on line 1: the line is VAT alone') })
  })

  it('refuses a company on kontantmetoden', async () => {
    db.setTable('company_settings', { data: makeCompanySettings({ accounting_method: 'cash', vat_registered: true }) })
    expect(await refusal({ vat_registration_id: NL })).toMatchObject({ code: 'SI_VAT_REGISTRATION_CASH_METHOD' })
  })

  it('refuses a rate we owe without a registration', async () => {
    expect(await refusal({ line_overrides: [{ line_number: 1, reverse_charge_rate: 0.09 }] }))
      .toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(db.findCall('vat_registrations', 'select')).toBeUndefined()
  })
})

describe('the suggestion of a VAT registration abroad', () => {
  it('names the registration and the kind when the document charges Dutch VAT, and changes nothing', async () => {
    const preview = await run({})
    expect(preview.vat_registration_suggestion).toMatchObject({
      vat_registration_id: NL, country: 'NL', registration_purchase: 'local_vat', note: expect.stringContaining('Netherlands'),
    })
    // The Swedish reading of the invoice stands: the agent decides.
    expect(preview).toMatchObject({ vat_treatment: 'reverse_charge' })
    expect(preview).not.toHaveProperty('vat_registration_id')
    // On the approval card too, where it also keeps every standing rule from approving it.
    expect(preview.compliance_warning).toContain('momsregistrering i Nederländerna (NL123456789B01), men förslaget är en svensk faktura')
  })

  it('says that the registrations could not be read, never that there are none', async () => {
    db.setTable('vat_registrations', { error: { message: 'connection lost' } })
    const preview = await run({})
    expect(preview.vat_registration_suggestion).toMatchObject({
      vat_registration_id: null, country: null, registration_purchase: null, note: expect.stringContaining('could not be read'),
    })
    expect(preview.compliance_warning).toContain('kunde inte läsas')
  })

  it('names the kind by where the seller is, off the document before the card, when it is addressed to our Dutch number', async () => {
    const toOurDutchNumber = { ...WITHOUT_VAT, buyer: { name: 'Exempel AB', vatNumber: 'NL123456789B01' } }
    // A card saved without a country says SE, the column's default.
    supplier({ supplier_type: 'eu_business', country: 'SE' })
    reading(document({ ...toOurDutchNumber, supplier: { name: 'Backwaren GmbH', vatNumber: 'DE123456789' } }))
    expect((await run({})).vat_registration_suggestion).toMatchObject({ registration_purchase: 'eu_acquisition' })
    reading(document(toOurDutchNumber))
    expect((await run({})).vat_registration_suggestion).toMatchObject({ registration_purchase: 'local_reverse_charge' })
  })

  it('knows a seller abroad by the document when the rate is a Swedish one too and the card says Swedish', async () => {
    db.setTable('vat_registrations', {
      data: [{
        id: NL, country: 'DK', vat_number: 'DK12345674', currency: null, rates: [25], valid_from: null, valid_to: null, archived_at: null,
        accounts: planRegistrationAccounts('DK', registrationSlots('DK', [25]), () => false),
      }],
    })
    supplier({ supplier_type: 'swedish_business', country: 'SE' })
    reading(document({
      supplier: { name: 'Lageret A/S', vatNumber: 'DK13585628' },
      lineItems: [{ description: 'Paller', lineTotal: 1000, vatRate: 25 }],
      totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
    }))
    expect((await run({})).vat_registration_suggestion).toMatchObject({ country: 'DK', registration_purchase: 'local_vat' })
  })

  it('takes services for services when only our number points abroad, never over VAT the seller charged', async () => {
    const buyer = { name: 'Exempel AB', vatNumber: 'NL123456789B01' }
    supplier({ supplier_type: 'eu_business', country: 'DE' })
    reading(document({ ...WITHOUT_VAT, buyer, supplier: { name: 'Beratung GmbH', vatNumber: 'DE123456789' } }))
    expect(await run({ reverse_charge_kind: 'eu_services' })).not.toHaveProperty('vat_registration_suggestion')
    expect(await run({ reverse_charge_kind: 'eu_goods' })).toHaveProperty('vat_registration_suggestion')
    // A hotel in Amsterdam is a service too, and its Dutch VAT is deducted there.
    supplier({ supplier_type: 'eu_business', country: 'NL' })
    reading(document({ buyer }))
    expect(await run({ reverse_charge_kind: 'eu_services' })).toHaveProperty('vat_registration_suggestion')
  })

  it('names the registration as the other way out when the lines do not come to the total', async () => {
    supplier({ supplier_type: 'swedish_business', country: 'SE' })
    reading(document({ lineItems: [{ description: 'Pallets', lineTotal: 400, vatRate: 21 }] }))
    const refused = (await tool.execute(
      { inbox_item_id: 'item-1', dry_run: true }, 'company-1', 'user-1', db.supabase as unknown as SupabaseClient,
    )) as { staged: boolean; preview: Staged; next: { description: string } }
    expect(refused).toMatchObject({ staged: false, preview: { error_code: 'SI_CREATE_TOTALS_MISMATCH' } })
    expect(refused.next.description).toContain('the VAT is deducted there instead')
    expect(refused.next.description).toContain('pass vat_registration_id')
  })

  it('never asks for the registrations over a Swedish document, or a foreign one that carries no VAT', async () => {
    supplier({ supplier_type: 'swedish_business', country: 'SE' })
    const withSwedishVat = {
      invoice: { invoiceNumber: 'SE-1', invoiceDate: '2026-03-02', dueDate: '2026-04-01', currency: 'SEK' },
      lineItems: [{ description: 'Pallar', lineTotal: 1000, vatRate: 25 }],
      totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
      buyer: { name: 'Exempel AB', vatNumber: 'SE556677889901' },
    }
    reading(document({ ...withSwedishVat, supplier: { name: 'Pallar AB', address: 'Storgatan 1, Malmö, Sverige' } }))
    const swedish = await run({})
    expect(swedish).not.toHaveProperty('vat_registration_suggestion')
    expect(swedish).not.toHaveProperty('vat_registration_id')
    expect(swedish).not.toHaveProperty('registration_purchase')

    supplier({ supplier_type: 'eu_business', country: 'IE' })
    reading(document(WITHOUT_VAT))
    expect(await run({})).not.toHaveProperty('vat_registration_suggestion')
    expect(db.findCall('vat_registrations', 'select')).toBeUndefined()

    // A Dutch seller registered in Sweden too: the 25 % is Sweden's.
    supplier({ supplier_type: 'swedish_business', country: 'SE' })
    reading(document(withSwedishVat))
    expect(await run({})).not.toHaveProperty('vat_registration_suggestion')
  })
})
