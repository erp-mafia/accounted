/**
 * The shared invoice builder applies the per-invoice VAT treatment (#2906)
 * through resolveInvoiceVatRules: rate gate, header (treatment, ruta,
 * statutory notice), the stored statement, warnings, and refusals. Only the
 * supabase lookups are mocked.
 */
import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, makeCustomer } from '@/tests/helpers'
import {
  buildInvoiceWriteData,
  type InvoiceWriteInput,
} from '@/lib/invoices/build-invoice-write'
import {
  DOMESTIC_REVERSE_CHARGE_NOTICE,
  EU_GOODS_SUPPLY_NOTICE,
  EXPORT_GOODS_NOTICE_SV,
  OUTSIDE_SCOPE_NOTICE_SV,
  type InvoiceVatOverride,
} from '@/lib/invoices/vat-rules'
import type { Customer, InvoiceDocumentType } from '@/types'

const header = {
  customer_id: 'customer-1',
  invoice_date: '2026-09-27',
  due_date: '2026-10-27',
  currency: 'SEK' as const,
}
const goodsLine = { description: 'Pallställ', quantity: 2, unit: 'st', unit_price: 5000 }

async function build(
  customer: Customer,
  input: Omit<InvoiceWriteInput, keyof typeof header> & Partial<typeof header>,
  options: { vatRegistered?: boolean; existingVatOverride?: InvoiceVatOverride | null; documentType?: InvoiceDocumentType } = {},
) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: { vat_registered: options.vatRegistered ?? true }, error: null })
  return buildInvoiceWriteData({
    supabase: supabase as unknown as SupabaseClient,
    companyId: 'company-1',
    customer,
    documentType: options.documentType ?? 'invoice',
    input: { ...header, ...input } as InvoiceWriteInput,
    existingVatOverride: options.existingVatOverride,
  })
}

const swedishBuyer = makeCustomer({ customer_type: 'swedish_business', country: 'SE', vat_number: 'SE556677889901' })
const germanBuyer = makeCustomer({
  customer_type: 'eu_business',
  country: 'DE',
  vat_number: 'DE811234567',
  vat_number_validated: true,
})

describe('buildInvoiceWriteData: per-invoice VAT treatment', () => {
  it('leaves the customer-decided invoice unchanged and stores no statement', async () => {
    const result = await build(swedishBuyer, { items: [{ ...goodsLine }] })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields).toMatchObject({
      vat_treatment: 'standard_25',
      moms_ruta: '05',
      reverse_charge_text: null,
      vat_amount: 2500,
      vat_treatment_override: null,
      delivery_country: null,
    })
    expect(result.items[0].vat_rate).toBe(25)
  })

  it('export of goods to Norway for a Swedish buyer: 0 % lines, ruta 36, the export notice, stored statement', async () => {
    const result = await build(swedishBuyer, {
      vat_treatment: 'export',
      delivery_country: 'NO',
      items: [{ ...goodsLine }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields).toMatchObject({
      vat_treatment: 'export',
      vat_rate: 0,
      moms_ruta: '36',
      reverse_charge_text: EXPORT_GOODS_NOTICE_SV,
      subtotal: 10000,
      vat_amount: 0,
      total: 10000,
      vat_treatment_override: 'export',
      delivery_country: 'NO',
    })
    // A line without vat_rate takes the treatment's 0 %, never the customer's 25 %.
    expect(result.items[0]).toMatchObject({ vat_rate: 0, vat_amount: 0 })
    // The customer-based explanation does not describe a stated export.
    expect(result.warnings).toEqual([])
  })

  it('intra-EU supply of goods: ruta 35 and the Article 138 notice, not the services one', async () => {
    const result = await build(germanBuyer, {
      vat_treatment: 'reverse_charge',
      delivery_country: 'DE',
      items: [{ ...goodsLine, vat_rate: 0 }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields).toMatchObject({
      vat_treatment: 'reverse_charge',
      moms_ruta: '35',
      reverse_charge_text: EU_GOODS_SUPPLY_NOTICE,
      vat_amount: 0,
      delivery_country: 'DE',
    })
  })

  it('refuses a Swedish rate on a stated goods export (a Swedish-VAT supply is a separate invoice)', async () => {
    const result = await build(swedishBuyer, {
      vat_treatment: 'export',
      delivery_country: 'NO',
      items: [{ ...goodsLine, vat_rate: 25 }],
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREATE_VAT_RULE_VIOLATION',
      details: { attemptedRate: 25, allowedRates: [0] },
    })
  })

  it('refuses, and writes nothing, when the facts do not support 0 %', async () => {
    await expect(
      build(swedishBuyer, { vat_treatment: 'export', delivery_country: 'DE', items: [{ ...goodsLine }] }),
    ).resolves.toMatchObject({ ok: false, code: 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_MISMATCH' })
    await expect(
      build(swedishBuyer, { vat_treatment: 'reverse_charge', delivery_country: 'DE', items: [{ ...goodsLine }] }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'INVOICE_VAT_TREATMENT_BUYER_VAT_NUMBER_REQUIRED',
      details: { reason: 'not_another_member_state' },
    })
    await expect(
      build(swedishBuyer, { vat_treatment: 'export', items: [{ ...goodsLine }] }),
    ).resolves.toMatchObject({ ok: false, code: 'INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_REQUIRED' })
  })

  it('standard: Swedish VAT on a validated EU business, without the reverse-charge warning', async () => {
    const result = await build(germanBuyer, {
      vat_treatment: 'standard',
      items: [{ ...goodsLine }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields).toMatchObject({ vat_treatment: 'standard_25', moms_ruta: '05', vat_amount: 2500 })
    expect(result.warnings).toEqual([])
  })

  it('refuses a stated treatment for a seller outside the VAT register', async () => {
    const result = await build(
      swedishBuyer,
      { vat_treatment: 'export', delivery_country: 'NO', items: [{ ...goodsLine }] },
      { vatRegistered: false },
    )
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_VAT_TREATMENT_NOT_VAT_REGISTERED' })
  })

  it('refuses periodisering on a stated goods export (ruta 36 must carry the full sale)', async () => {
    const result = await build(swedishBuyer, {
      vat_treatment: 'export',
      delivery_country: 'NO',
      items: [{ ...goodsLine, accrual_period_start: '2026-10-01', accrual_period_end: '2027-03-31' }],
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREATE_ACCRUAL_INVALID',
      details: { reason: 'vat_treatment', vatTreatment: 'export' },
    })
  })

  describe('draft edits', () => {
    const storedExport: InvoiceVatOverride = { vat_treatment: 'export', delivery_country: 'NO', vat_registration_id: null }

    it('keeps the stored statement when the edit does not mention it', async () => {
      const result = await build(swedishBuyer, { items: [{ ...goodsLine, vat_rate: 0 }] }, { existingVatOverride: storedExport })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.invoiceFields).toMatchObject({
        vat_treatment: 'export',
        moms_ruta: '36',
        vat_treatment_override: 'export',
        delivery_country: 'NO',
      })
    })

    it('replaces the pair when the edit sends either field (the absent one reads as null)', async () => {
      const result = await build(
        swedishBuyer,
        { vat_treatment: 'standard', items: [{ ...goodsLine }] },
        { existingVatOverride: storedExport },
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.invoiceFields).toMatchObject({
        vat_treatment: 'standard_25',
        vat_treatment_override: 'standard',
        delivery_country: null,
      })
    })

    it('clears the statement on null and goes back to the customer', async () => {
      const result = await build(
        swedishBuyer,
        { vat_treatment: null, delivery_country: null, items: [{ ...goodsLine }] },
        { existingVatOverride: storedExport },
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.invoiceFields).toMatchObject({
        vat_treatment: 'standard_25',
        moms_ruta: '05',
        vat_treatment_override: null,
        delivery_country: null,
      })
    })

    it('re-validates a kept statement: lines at 25 % cannot stay on a goods export', async () => {
      const result = await build(swedishBuyer, { items: [{ ...goodsLine, vat_rate: 25 }] }, { existingVatOverride: storedExport })
      expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREATE_VAT_RULE_VIOLATION' })
    })
  })
})

describe('buildInvoiceWriteData: domestic reverse charge for construction services (crm#1007)', () => {
  const workLine = { description: 'Snickeriarbete, kök', quantity: 10, unit: 'tim', unit_price: 1000 }

  it('a Swedish buyer with a VAT number: 0 % lines, ruta 41, the notice, stored statement', async () => {
    const result = await build(swedishBuyer, {
      vat_treatment: 'reverse_charge_domestic',
      items: [{ ...workLine }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields).toMatchObject({
      vat_treatment: 'reverse_charge_domestic',
      vat_rate: 0,
      moms_ruta: '41',
      reverse_charge_text: DOMESTIC_REVERSE_CHARGE_NOTICE,
      subtotal: 10000,
      vat_amount: 0,
      total: 10000,
      vat_treatment_override: 'reverse_charge_domestic',
      delivery_country: null,
    })
    // A line without vat_rate takes the treatment's 0 %, never the customer's 25 %.
    expect(result.items[0]).toMatchObject({ vat_rate: 0, vat_amount: 0 })
    expect(result.warnings).toEqual([])
  })

  it('refuses a Swedish rate on the invoice: the buyer accounts for all of the VAT', async () => {
    const result = await build(swedishBuyer, {
      vat_treatment: 'reverse_charge_domestic',
      items: [{ ...workLine, vat_rate: 25 }],
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREATE_VAT_RULE_VIOLATION',
      details: { attemptedRate: 25, allowedRates: [0] },
    })
  })

  it('refuses a buyer without a Swedish VAT number, and a private person', async () => {
    const noVatNumber = makeCustomer({ customer_type: 'swedish_business', country: 'SE', vat_number: null })
    await expect(
      build(noVatNumber, { vat_treatment: 'reverse_charge_domestic', items: [{ ...workLine }] }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'INVOICE_VAT_TREATMENT_DOMESTIC_BUYER_REQUIRED',
      details: { reason: 'missing' },
    })
    const consumer = makeCustomer({ customer_type: 'individual', country: 'SE', vat_number: null })
    await expect(
      build(consumer, { vat_treatment: 'reverse_charge_domestic', items: [{ ...workLine }] }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'INVOICE_VAT_TREATMENT_DOMESTIC_BUYER_REQUIRED',
      details: { reason: 'private_person' },
    })
  })

  it('refuses it for a seller outside the VAT register', async () => {
    const result = await build(
      swedishBuyer,
      { vat_treatment: 'reverse_charge_domestic', items: [{ ...workLine }] },
      { vatRegistered: false },
    )
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_VAT_TREATMENT_NOT_VAT_REGISTERED' })
  })

  it('refuses periodisering (ruta 41 must carry the full sale in its period)', async () => {
    const result = await build(swedishBuyer, {
      vat_treatment: 'reverse_charge_domestic',
      items: [{ ...workLine, vat_rate: 0, accrual_period_start: '2026-10-01', accrual_period_end: '2027-03-31' }],
    })
    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREATE_ACCRUAL_INVALID',
      details: { reason: 'vat_treatment', vatTreatment: 'reverse_charge_domestic' },
    })
  })

  it('a draft edit that does not mention it keeps it; null clears it back to Swedish VAT', async () => {
    const stored: InvoiceVatOverride = { vat_treatment: 'reverse_charge_domestic', delivery_country: null, vat_registration_id: null }
    const kept = await build(swedishBuyer, { items: [{ ...workLine }] }, { existingVatOverride: stored })
    expect(kept).toMatchObject({
      ok: true,
      invoiceFields: { vat_treatment: 'reverse_charge_domestic', moms_ruta: '41', vat_treatment_override: 'reverse_charge_domestic' },
    })
    const cleared = await build(
      swedishBuyer,
      { vat_treatment: null, items: [{ ...workLine, vat_rate: 25 }] },
      { existingVatOverride: stored },
    )
    expect(cleared).toMatchObject({
      ok: true,
      invoiceFields: { vat_treatment: 'standard_25', moms_ruta: '05', reverse_charge_text: null, vat_treatment_override: null },
    })
  })
})

describe('buildInvoiceWriteData: outside the scope of Swedish VAT (a räntefaktura)', () => {
  const interestLine = { description: 'Dröjsmålsränta faktura 1042', quantity: 1, unit: 'st', unit_price: 68.49, revenue_account: '8313' }

  async function buildWithChart(customer: Customer, input: Omit<InvoiceWriteInput, keyof typeof header>, chart: string[]) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })
    enqueue({ data: chart.map((account_number) => ({ account_number })), error: null })
    return buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...header, ...input } as InvoiceWriteInput,
    })
  }

  it.each([
    ['a Swedish buyer', swedishBuyer],
    ['an EU buyer with a validated number', germanBuyer],
  ])('%s: 0 % lines on 8313, no ruta, the outside-scope notice, stored statement', async (_label, customer) => {
    const result = await buildWithChart(customer, { vat_treatment: 'outside_scope', items: [{ ...interestLine }] }, ['8313'])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields).toMatchObject({
      vat_treatment: 'outside_scope',
      vat_rate: 0,
      moms_ruta: null,
      reverse_charge_text: OUTSIDE_SCOPE_NOTICE_SV,
      subtotal: 68.49,
      vat_amount: 0,
      total: 68.49,
      vat_treatment_override: 'outside_scope',
      delivery_country: null,
    })
    expect(result.items[0]).toMatchObject({ vat_rate: 0, vat_amount: 0, revenue_account: '8313' })
    expect(result.warnings).toEqual([])
  })

  it('refuses a priced line that is not on an interest-income account', async () => {
    const result = await buildWithChart(
      swedishBuyer,
      {
        vat_treatment: 'outside_scope',
        items: [{ ...interestLine }, { ...interestLine, revenue_account: null }, { ...interestLine, revenue_account: '3001' }],
      },
      ['8313', '3001'],
    )
    expect(result).toEqual({ ok: false, code: 'INVOICE_VAT_TREATMENT_OUTSIDE_SCOPE_LINE', details: { rows: [2, 3] } })
  })

  it('refuses a Swedish rate: interest carries no VAT', async () => {
    const result = await buildWithChart(swedishBuyer, { vat_treatment: 'outside_scope', items: [{ ...interestLine, vat_rate: 25 }] }, ['8313'])
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREATE_VAT_RULE_VIOLATION', details: { attemptedRate: 25, allowedRates: [0] } })
  })

  it('refuses periodisering', async () => {
    const result = await buildWithChart(
      swedishBuyer,
      { vat_treatment: 'outside_scope', items: [{ ...interestLine, accrual_period_start: '2026-10-01', accrual_period_end: '2027-03-31' }] },
      ['8313'],
    )
    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREATE_ACCRUAL_INVALID',
      details: { reason: 'vat_treatment', vatTreatment: 'outside_scope' },
    })
  })
})
