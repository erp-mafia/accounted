import { describe, it, expect } from 'vitest'
import { roundOre } from '@/lib/money'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import {
  buildSupplierInvoicePayload,
  supplierInvoiceCreateUrl,
  inferVatTreatment,
  vatRateFromAi,
  rateToPctString,
  statedVatFromInvoiceField,
  reverseChargeKindMissing,
  type SupplierInvoiceFormData,
  type SupplierInvoiceLineItem,
  type BuildSupplierInvoicePayloadOptions,
} from '../form-payload'

function makeItem(overrides: Partial<SupplierInvoiceLineItem> = {}): SupplierInvoiceLineItem {
  return {
    description: 'Lokalhyra augusti',
    amount: 1000,
    account_number: '5010',
    vat_rate: 0.25,
    reverse_charge_rate: 0.25,
    ...overrides,
  }
}

function makeFormData(overrides: Partial<SupplierInvoiceFormData> = {}): SupplierInvoiceFormData {
  return {
    supplier_id: 'supplier-1',
    supplier_invoice_number: 'F-2026-881',
    invoice_date: '2026-08-01',
    due_date: '2026-08-31',
    delivery_date: '',
    currency: 'SEK',
    exchange_rate: '',
    reverse_charge: false,
    reverse_charge_kind: 'eu_services',
    payment_reference: '',
    notes: '',
    payer: 'unpaid',
    claimant_name: '',
    employee_id: '',
    items: [makeItem()],
    ...overrides,
  }
}

function makeOpts(
  overrides: Partial<BuildSupplierInvoicePayloadOptions> = {},
): BuildSupplierInvoicePayloadOptions {
  return {
    inboxItemId: null,
    uploadedDocumentId: undefined,
    oreRounding: true,
    defaultDims: {},
    canUseAccrual: true,
    euSupplier: false,
    ...overrides,
  }
}

describe('inferVatTreatment', () => {
  it('maps a uniform rate to the matching treatment', () => {
    expect(inferVatTreatment([makeItem({ vat_rate: 0.25 })], false)).toBe('standard_25')
    expect(inferVatTreatment([makeItem({ vat_rate: 0.12 })], false)).toBe('reduced_12')
    expect(inferVatTreatment([makeItem({ vat_rate: 0.06 })], false)).toBe('reduced_6')
    expect(inferVatTreatment([makeItem({ vat_rate: 0 })], false)).toBe('exempt')
  })

  it('falls back to standard_25 on mixed rates', () => {
    expect(
      inferVatTreatment([makeItem({ vat_rate: 0.25 }), makeItem({ vat_rate: 0.12 })], false),
    ).toBe('standard_25')
  })

  it('reverse charge wins over everything', () => {
    expect(inferVatTreatment([makeItem({ vat_rate: 0.12 })], true)).toBe('reverse_charge')
  })
})

describe('vatRateFromAi', () => {
  it('maps integer percent to decimals, null to the 25 % default', () => {
    expect(vatRateFromAi(25)).toBe(0.25)
    expect(vatRateFromAi(12)).toBe(0.12)
    expect(vatRateFromAi(6)).toBe(0.06)
    expect(vatRateFromAi(0)).toBe(0)
    expect(vatRateFromAi(null)).toBe(0.25)
    expect(vatRateFromAi(undefined)).toBe(0.25)
    // Anything unrecognized collapses to 0, never an illegal rate.
    expect(vatRateFromAi(19)).toBe(0)
  })
})

describe('rateToPctString', () => {
  it('renders decimals as percent strings', () => {
    expect(rateToPctString(0.25)).toBe('25')
    expect(rateToPctString(0.12)).toBe('12')
    expect(rateToPctString(0.06)).toBe('6')
    expect(rateToPctString(0)).toBe('0')
    expect(rateToPctString(0.1234)).toBe('12.34')
  })
})

describe('buildSupplierInvoicePayload', () => {
  it.each([
    [45, -0.25, 20056],
    [45.4, 0.25, 20057],
  ])('includes the selected invoice rounding in the saved items (fee %s)', (fee, delta, total) => {
    const data = makeFormData({ items: [makeItem({ amount: 16000 }), makeItem({ amount: fee })] })
    const payload = buildSupplierInvoicePayload(data, makeOpts())
    expect(payload.items.at(-1)).toMatchObject({ account_number: '3740', amount: delta, vat_rate: 0 })
    const savedTotal = payload.items.reduce((sum, item) => sum + item.amount + roundOre(item.amount * item.vat_rate), 0)
    expect(savedTotal).toBe(total)
    expect(data.items).toHaveLength(2)
  })

  it('builds the plain create payload (SEK, no extras)', () => {
    const payload = buildSupplierInvoicePayload(makeFormData(), makeOpts())
    expect(payload).toEqual({
      supplier_id: 'supplier-1',
      supplier_invoice_number: 'F-2026-881',
      invoice_date: '2026-08-01',
      due_date: '2026-08-31',
      delivery_date: undefined,
      currency: 'SEK',
      exchange_rate: undefined,
      vat_treatment: 'standard_25',
      reverse_charge: false,
      payment_reference: undefined,
      notes: undefined,
      paid_with_private_funds: false,
      ore_rounding: true,
      default_dimensions: {},
      items: [
        {
          description: 'Lokalhyra augusti',
          amount: 1000,
          account_number: '5010',
          vat_rate: 0.25,
          reverse_charge_rate: undefined,
        },
      ],
    })
    // Conditional keys must be absent, not undefined-valued.
    expect(payload).not.toHaveProperty('document_id')
    expect(payload.items[0]).not.toHaveProperty('accrual_period_start')
    expect(payload.items[0]).not.toHaveProperty('dimensions')
    expect(payload.items[0]).not.toHaveProperty('apply_slp')
  })

  it('attaches document_id only on non-inbox submits', () => {
    const withDoc = buildSupplierInvoicePayload(
      makeFormData(),
      makeOpts({ uploadedDocumentId: 'doc-1' }),
    )
    expect(withDoc).toHaveProperty('document_id', 'doc-1')

    const inbox = buildSupplierInvoicePayload(
      makeFormData(),
      makeOpts({ inboxItemId: 'item-1', uploadedDocumentId: 'doc-1' }),
    )
    expect(inbox).not.toHaveProperty('document_id')
  })

  it('privately paid: empty due_date defaults to invoice_date', () => {
    const payload = buildSupplierInvoicePayload(
      makeFormData({ payer: 'owner', due_date: '' }),
      makeOpts({ canUseAccrual: false }),
    )
    expect(payload.due_date).toBe('2026-08-01')
    expect(payload.paid_with_private_funds).toBe(true)
  })

  it('privately paid: an explicit due_date is kept', () => {
    const payload = buildSupplierInvoicePayload(
      makeFormData({ payer: 'owner', due_date: '2026-09-15' }),
      makeOpts({ canUseAccrual: false }),
    )
    expect(payload.due_date).toBe('2026-09-15')
  })

  it('owner: the typed name travels trimmed, a blank name is omitted (route applies the fallback)', () => {
    const named = buildSupplierInvoicePayload(
      makeFormData({ payer: 'owner', claimant_name: '  Anna Ek  ' }),
      makeOpts({ canUseAccrual: false }),
    )
    expect(named).toMatchObject({ paid_with_private_funds: true, claimant_name: 'Anna Ek' })
    expect(named).not.toHaveProperty('employee_id')

    const blank = buildSupplierInvoicePayload(
      makeFormData({ payer: 'owner', claimant_name: '   ' }),
      makeOpts({ canUseAccrual: false }),
    )
    expect(blank).not.toHaveProperty('claimant_name')
  })

  it('employee: employee_id travels and the owner name never does', () => {
    const payload = buildSupplierInvoicePayload(
      makeFormData({ payer: 'employee', employee_id: 'emp-1', claimant_name: 'stale' }),
      makeOpts({ canUseAccrual: false }),
    )
    expect(payload).toMatchObject({ paid_with_private_funds: true, employee_id: 'emp-1' })
    expect(payload).not.toHaveProperty('claimant_name')
  })

  it('company / unpaid: no payer fields, paid_with_private_funds false', () => {
    for (const payer of ['company', 'unpaid'] as const) {
      const payload = buildSupplierInvoicePayload(
        makeFormData({ payer, employee_id: 'emp-1', claimant_name: 'Anna' }),
        makeOpts(),
      )
      expect(payload.paid_with_private_funds).toBe(false)
      expect(payload).not.toHaveProperty('employee_id')
      expect(payload).not.toHaveProperty('claimant_name')
      expect(payload).not.toHaveProperty('inbox_item_id')
    }
  })

  it('privately paid inbox document: inbox_item_id travels, document_id does not', () => {
    const payload = buildSupplierInvoicePayload(
      makeFormData({ payer: 'employee', employee_id: 'emp-1' }),
      makeOpts({ inboxItemId: 'item-1', uploadedDocumentId: 'doc-1', canUseAccrual: false }),
    )
    expect(payload).toHaveProperty('inbox_item_id', 'item-1')
    expect(payload).not.toHaveProperty('document_id')

    const company = buildSupplierInvoicePayload(
      makeFormData({ payer: 'company' }),
      makeOpts({ inboxItemId: 'item-1' }),
    )
    expect(company).not.toHaveProperty('inbox_item_id')
  })

  it('reverse charge: vat_rate forced to 0, reverse_charge_rate travels with 0.25 default', () => {
    const payload = buildSupplierInvoicePayload(
      makeFormData({
        reverse_charge: true,
        items: [
          makeItem({ vat_rate: 0.25, reverse_charge_rate: 0.12 }),
          makeItem({ vat_rate: 0.25, reverse_charge_rate: undefined }),
        ],
      }),
      makeOpts({ canUseAccrual: false }),
    )
    expect(payload.vat_treatment).toBe('reverse_charge')
    expect(payload.items[0].vat_rate).toBe(0)
    expect(payload.items[0].reverse_charge_rate).toBe(0.12)
    expect(payload.items[1].vat_rate).toBe(0)
    expect(payload.items[1].reverse_charge_rate).toBe(0.25)
  })

  it('sends goods or services only for an EU supplier under reverse charge (crm#1323)', () => {
    const goods = makeFormData({ reverse_charge: true, reverse_charge_kind: 'eu_goods' })
    expect(buildSupplierInvoicePayload(goods, makeOpts({ euSupplier: true })).reverse_charge_kind).toBe('eu_goods')
    expect(
      buildSupplierInvoicePayload({ ...goods, reverse_charge_kind: 'eu_services' }, makeOpts({ euSupplier: true })).reverse_charge_kind,
    ).toBe('eu_services')
    // A Swedish or non-EU supplier, or no reverse charge: the API refuses the field there.
    expect(buildSupplierInvoicePayload(goods, makeOpts({ euSupplier: false }))).not.toHaveProperty('reverse_charge_kind')
    expect(
      buildSupplierInvoicePayload({ ...goods, reverse_charge: false }, makeOpts({ euSupplier: true })),
    ).not.toHaveProperty('reverse_charge_kind')
    // Unanswered is never sent as an answer.
    expect(
      buildSupplierInvoicePayload({ ...goods, reverse_charge_kind: '' }, makeOpts({ euSupplier: true })),
    ).not.toHaveProperty('reverse_charge_kind')
  })

  it('an EU supplier under reverse charge waits for goods or services; nothing else does (crm#1323)', () => {
    expect(reverseChargeKindMissing({ reverse_charge: true, reverse_charge_kind: '' }, true)).toBe(true)
    expect(reverseChargeKindMissing({ reverse_charge: true, reverse_charge_kind: 'eu_goods' }, true)).toBe(false)
    expect(reverseChargeKindMissing({ reverse_charge: true, reverse_charge_kind: 'eu_services' }, true)).toBe(false)
    expect(reverseChargeKindMissing({ reverse_charge: true, reverse_charge_kind: '' }, false)).toBe(false)
    expect(reverseChargeKindMissing({ reverse_charge: false, reverse_charge_kind: '' }, true)).toBe(false)
  })

  it('non-RC: reverse_charge_rate is stripped to undefined', () => {
    const payload = buildSupplierInvoicePayload(makeFormData(), makeOpts())
    expect(payload.items[0].reverse_charge_rate).toBeUndefined()
  })

  it('accrual fields travel only when canUseAccrual and the period is complete', () => {
    const item = makeItem({
      accrual_period_start: '2026-08-01',
      accrual_period_end: '2026-12-31',
      accrual_balance_account: '1790',
    })

    const withAccrual = buildSupplierInvoicePayload(
      makeFormData({ items: [item] }),
      makeOpts({ canUseAccrual: true }),
    )
    expect(withAccrual.items[0]).toMatchObject({
      accrual_period_start: '2026-08-01',
      accrual_period_end: '2026-12-31',
      accrual_balance_account: '1790',
    })

    // Kontantmetod / eget utlägg / RC: canUseAccrual false drops the fields.
    const withoutAccrual = buildSupplierInvoicePayload(
      makeFormData({ items: [item] }),
      makeOpts({ canUseAccrual: false }),
    )
    expect(withoutAccrual.items[0]).not.toHaveProperty('accrual_period_start')

    // Incomplete period (end missing) also drops the fields.
    const incomplete = buildSupplierInvoicePayload(
      makeFormData({ items: [makeItem({ accrual_period_start: '2026-08-01' })] }),
      makeOpts({ canUseAccrual: true }),
    )
    expect(incomplete.items[0]).not.toHaveProperty('accrual_period_start')
  })

  it('empty accrual balance account is sent as undefined, not empty string', () => {
    const payload = buildSupplierInvoicePayload(
      makeFormData({
        items: [
          makeItem({
            accrual_period_start: '2026-08-01',
            accrual_period_end: '2026-12-31',
            accrual_balance_account: '',
          }),
        ],
      }),
      makeOpts({ canUseAccrual: true }),
    )
    expect(payload.items[0]).toHaveProperty('accrual_period_start')
    expect(payload.items[0].accrual_balance_account).toBeUndefined()
  })

  it('default_dimensions always as shown, {} included; item bags only when carrying values', () => {
    const bare = buildSupplierInvoicePayload(
      makeFormData({ items: [makeItem({ dimensions: {} })] }),
      makeOpts(),
    )
    // The editor starts from the supplier's default (accounted#144): {} is
    // the user clearing it, so it must reach the server, which would
    // otherwise fill the supplier's default back in.
    expect(bare).toHaveProperty('default_dimensions', {})
    // Open-but-empty per-row panel means inherit: the bag is dropped.
    expect(bare.items[0]).not.toHaveProperty('dimensions')

    const dims = buildSupplierInvoicePayload(
      makeFormData({ items: [makeItem({ dimensions: { '1': 'KS01' } })] }),
      makeOpts({ defaultDims: { '6': 'P001' } }),
    )
    expect(dims).toHaveProperty('default_dimensions', { '6': 'P001' })
    expect(dims.items[0]).toHaveProperty('dimensions', { '1': 'KS01' })
  })

  it('apply_slp travels only on 741x rows without an accrual period', () => {
    const valid = buildSupplierInvoicePayload(
      makeFormData({ items: [makeItem({ account_number: '7412', apply_slp: true })] }),
      makeOpts(),
    )
    expect(valid.items[0]).toHaveProperty('apply_slp', true)

    // Stale flag on a non-pension account is stripped.
    const wrongAccount = buildSupplierInvoicePayload(
      makeFormData({ items: [makeItem({ account_number: '5010', apply_slp: true })] }),
      makeOpts(),
    )
    expect(wrongAccount.items[0]).not.toHaveProperty('apply_slp')

    // SLP + periodisering on the same row: accrual wins, flag stripped.
    const withAccrual = buildSupplierInvoicePayload(
      makeFormData({
        items: [
          makeItem({
            account_number: '7412',
            apply_slp: true,
            accrual_period_start: '2026-08-01',
            accrual_period_end: '2026-12-31',
            accrual_balance_account: '1790',
          }),
        ],
      }),
      makeOpts({ canUseAccrual: true }),
    )
    expect(withAccrual.items[0]).not.toHaveProperty('apply_slp')

    // But when the flow cannot accrue, the period is dropped and SLP survives.
    const accrualBlocked = buildSupplierInvoicePayload(
      makeFormData({
        items: [
          makeItem({
            account_number: '7412',
            apply_slp: true,
            accrual_period_start: '2026-08-01',
            accrual_period_end: '2026-12-31',
            accrual_balance_account: '1790',
          }),
        ],
      }),
      makeOpts({ canUseAccrual: false }),
    )
    expect(accrualBlocked.items[0]).not.toHaveProperty('accrual_period_start')
    expect(accrualBlocked.items[0]).toHaveProperty('apply_slp', true)
  })

  it('FX: exchange_rate string parses to a number, empty stays undefined', () => {
    const fx = buildSupplierInvoicePayload(
      makeFormData({ currency: 'EUR', exchange_rate: '11.2345' }),
      makeOpts(),
    )
    expect(fx.currency).toBe('EUR')
    expect(fx.exchange_rate).toBe(11.2345)

    const noFx = buildSupplierInvoicePayload(makeFormData(), makeOpts())
    expect(noFx.exchange_rate).toBeUndefined()
  })

  it('empty-string optionals collapse to undefined', () => {
    const payload = buildSupplierInvoicePayload(
      makeFormData({ delivery_date: '', payment_reference: '', notes: '' }),
      makeOpts(),
    )
    expect(payload.delivery_date).toBeUndefined()
    expect(payload.payment_reference).toBeUndefined()
    expect(payload.notes).toBeUndefined()

    const filled = buildSupplierInvoicePayload(
      makeFormData({
        delivery_date: '2026-08-05',
        payment_reference: '78912345678',
        notes: 'intern anteckning',
      }),
      makeOpts(),
    )
    expect(filled.delivery_date).toBe('2026-08-05')
    expect(filled.payment_reference).toBe('78912345678')
    expect(filled.notes).toBe('intern anteckning')
  })

  it('ore_rounding passes through both ways', () => {
    expect(buildSupplierInvoicePayload(makeFormData(), makeOpts({ oreRounding: true })).ore_rounding).toBe(true)
    expect(buildSupplierInvoicePayload(makeFormData(), makeOpts({ oreRounding: false })).ore_rounding).toBe(false)
  })

  it('preserves a rounding row from the source invoice when the switch is off', () => {
    const payload = buildSupplierInvoicePayload(makeFormData({ items: [
      makeItem({ amount: 100.2 }),
      makeItem({ description: 'Öresavrundning', amount: -0.25, account_number: '3740', vat_rate: 0 }),
    ] }), makeOpts({ oreRounding: false }))
    expect(payload.items).toHaveLength(2)
    expect(payload.items[1]).toMatchObject({ amount: -0.25, account_number: '3740', vat_rate: 0 })
    expect(roundOre(payload.items.reduce((sum, item) => sum + item.amount * (1 + item.vat_rate), 0))).toBe(125)
  })
})

describe('supplierInvoiceCreateUrl', () => {
  it('converts through the inbox when the company pays or has paid', () => {
    expect(supplierInvoiceCreateUrl('unpaid', 'item-1')).toBe(
      '/api/extensions/ext/invoice-inbox/items/item-1/convert',
    )
    expect(supplierInvoiceCreateUrl('company', 'item-1')).toBe(
      '/api/extensions/ext/invoice-inbox/items/item-1/convert',
    )
  })

  it('books an utlägg through the core route even for an inbox item', () => {
    expect(supplierInvoiceCreateUrl('owner', 'item-1')).toBe('/api/supplier-invoices')
    expect(supplierInvoiceCreateUrl('employee', 'item-1')).toBe('/api/supplier-invoices')
    expect(supplierInvoiceCreateUrl('unpaid', null)).toBe('/api/supplier-invoices')
  })
})

// crm#1367: the Moms field is the invoice's own VAT. On a single-rate invoice
// it travels as vat_breakdown when the lines take it, so the registration
// books the moms the invoice states.
describe('the invoice moms as vat_breakdown', () => {
  const lines = [makeItem({ amount: 17564.15 }), makeItem({ amount: -2107.7 })]

  it('statedVatFromInvoiceField names the one rate the charging lines carry', () => {
    expect(statedVatFromInvoiceField(lines, 3864.11, false)).toEqual([{ rate: 0.25, vatAmount: 3864.11 }])
    expect(statedVatFromInvoiceField([makeItem(), makeItem({ vat_rate: 0.12 })], 137, false)).toBeNull()
    expect(statedVatFromInvoiceField([makeItem(), makeItem({ vat_rate: 0, amount: 50 })], 250, false))
      .toEqual([{ rate: 0.25, vatAmount: 250 }])
    expect(statedVatFromInvoiceField(lines, null, false)).toBeNull()
    expect(statedVatFromInvoiceField(lines, 3864.11, true)).toBeNull()
  })

  it('sends vat_breakdown when the lines take the stated moms', () => {
    const statedVat = statedVatFromInvoiceField(lines, 3864.12, false)
    const payload = buildSupplierInvoicePayload(
      makeFormData({ supplier_id: '550e8400-e29b-41d4-a716-446655440000', items: lines }),
      makeOpts({ oreRounding: false, statedVat }),
    )
    expect(payload.vat_breakdown).toEqual([{ vat_rate: 0.25, vat_amount: 3864.12 }])
    expect(CreateSupplierInvoiceSchema.safeParse(payload).success).toBe(true)
  })

  it('leaves vat_breakdown out when the stated moms does not fit, so the server books the summed base', () => {
    const statedVat = statedVatFromInvoiceField(lines, 3900, false)
    const payload = buildSupplierInvoicePayload(makeFormData({ items: lines }), makeOpts({ oreRounding: false, statedVat }))
    expect(payload.vat_breakdown).toBeUndefined()
  })

  it('rounds the payable to whole kronor from the moms the invoice states', () => {
    const statedVat = statedVatFromInvoiceField(lines, 3864.12, false)
    const payload = buildSupplierInvoicePayload(makeFormData({ items: lines }), makeOpts({ oreRounding: true, statedVat }))
    // 15 456,45 + 3 864,12 = 19 320,57, billed as 19 321: the rounding line takes +0,43.
    expect(payload.items.at(-1)).toMatchObject({ account_number: '3740', amount: 0.43 })
  })
})

// Begränsat avdrag under omvänd skattskyldighet: the editor's deduction panel
// keeps the row's share; under reverse charge the row stays the supplier's net
// and the share travels as reverse_charge_deduction_share.
describe('buildSupplierInvoicePayload: a deduction share under reverse charge', () => {
  const rcData = (items: SupplierInvoiceLineItem[]) =>
    makeFormData({ supplier_id: '550e8400-e29b-41d4-a716-446655440000', reverse_charge: true, reverse_charge_kind: 'eu_services', items })

  it('sends the share beside the row\'s net, and nothing for a row that deducts all of it', () => {
    const payload = buildSupplierInvoicePayload(
      rcData([
        makeItem({ amount: 10000, account_number: '6540', vat_deduction_share: 0.4 }),
        makeItem({ amount: 2000, account_number: '6550' }),
        makeItem({ amount: 500, account_number: '6560', vat_deduction_share: 1 }),
      ]),
      makeOpts({ euSupplier: true, oreRounding: false }),
    )
    expect(payload.items[0]).toMatchObject({ amount: 10000, vat_rate: 0, reverse_charge_rate: 0.25, reverse_charge_deduction_share: 0.4 })
    expect(payload.items[0]).not.toHaveProperty('vat_amount')
    expect(payload.items[1]).not.toHaveProperty('reverse_charge_deduction_share')
    expect(payload.items[2]).not.toHaveProperty('reverse_charge_deduction_share')
    expect(CreateSupplierInvoiceSchema.safeParse(payload).success).toBe(true)
  })

  it('leaves the share out on a row whose account reports ruta 20-24 itself, given the momskoder', () => {
    const payload = buildSupplierInvoicePayload(
      rcData([makeItem({ amount: 1000, account_number: '4535', vat_deduction_share: 0.5 })]),
      makeOpts({ euSupplier: true, oreRounding: false, chartVatTreatments: new Map() }),
    )
    expect(payload.items[0]).not.toHaveProperty('reverse_charge_deduction_share')
  })

  it('without reverse charge the same panel books the domestic way and sends no share', () => {
    const payload = buildSupplierInvoicePayload(
      makeFormData({ items: [makeItem({ amount: 1000, account_number: '5615', vat_deduction_share: 0.5 })] }),
      makeOpts({ oreRounding: false }),
    )
    expect(payload.items[0]).not.toHaveProperty('reverse_charge_deduction_share')
    expect(payload.items[0]).toMatchObject({ amount: 1125, vat_amount: 125 })
  })
})
