/**
 * A seller under the small-business exemption (momsbefriad, ML 18 kap.):
 * its invoices to a buyer in Sweden refer to 18 kap. 4 § (ML 17 kap. 24 §
 * p.13, 28 § p.6). Everything else keeps the generic line that the seller is
 * not VAT-registered.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { InvoicePDF, localizeVatNotice, type InvoicePdfInvoice } from '@/lib/invoices/pdf-template'
import { deriveInvoiceVatHeader, getVatRules, SMALL_BUSINESS_EXEMPTION_NOTICE_SV } from '@/lib/invoices/vat-rules'
import { readSmallBusinessExemption, smallBusinessExemptionApplies } from '@/lib/invoices/small-business-exemption'
import { createQueuedMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { treeText } from './pdf-tree'
import type { CompanySettings, InvoiceItem } from '@/types'

const product = [{ line_type: 'product' }]

describe('smallBusinessExemptionApplies', () => {
  it('applies to a sale to a buyer in Sweden', () => {
    expect(smallBusinessExemptionApplies(true, { customer_type: 'swedish_business', country: 'SE' }, product)).toBe(true)
    expect(smallBusinessExemptionApplies(true, { customer_type: 'individual', country: null }, product)).toBe(true)
    expect(smallBusinessExemptionApplies(true, { customer_type: 'swedish_business', country: '' }, product)).toBe(true)
    // An EU business established here is a buyer in Sweden.
    expect(smallBusinessExemptionApplies(true, { customer_type: 'eu_business', country: 'SE' }, product)).toBe(true)
  })

  it('does not apply to a buyer abroad: the supply may be made there', () => {
    expect(smallBusinessExemptionApplies(true, { customer_type: 'eu_business', country: 'DE' }, product)).toBe(false)
    expect(smallBusinessExemptionApplies(true, { customer_type: 'eu_business', country: null }, product)).toBe(false)
    expect(smallBusinessExemptionApplies(true, { customer_type: 'non_eu_business', country: 'US' }, product)).toBe(false)
    expect(smallBusinessExemptionApplies(true, { customer_type: 'individual', country: 'NO' }, product)).toBe(false)
    // A country stated but not recognised is not read as Sweden.
    expect(smallBusinessExemptionApplies(true, { customer_type: 'individual', country: 'Atlantis' }, product)).toBe(false)
    expect(smallBusinessExemptionApplies(true, { customer_type: 'individual', country: 'Sverige' }, product)).toBe(true)
  })

  it('does not apply to a delivery note', () => {
    const swedish = { customer_type: 'swedish_business', country: 'SE' } as const
    expect(smallBusinessExemptionApplies(true, swedish, product, { documentType: 'delivery_note' })).toBe(false)
    expect(smallBusinessExemptionApplies(true, swedish, product, { documentType: 'invoice' })).toBe(true)
  })

  it('does not apply to a räntefaktura: dröjsmålsränta is no supply, a sales line on it is', () => {
    const swedish = { customer_type: 'swedish_business', country: 'SE' } as const
    const interest = { line_type: 'product', revenue_account: '8313' }
    expect(smallBusinessExemptionApplies(true, swedish, [interest])).toBe(false)
    expect(smallBusinessExemptionApplies(true, swedish, [interest, { line_type: 'text' }])).toBe(false)
    expect(smallBusinessExemptionApplies(true, swedish, [interest, { line_type: 'product' }])).toBe(true)
    expect(smallBusinessExemptionApplies(true, swedish, [interest, { line_type: 'product', revenue_account: '3001' }])).toBe(true)
  })

  it('does not apply without the exemption', () => {
    expect(smallBusinessExemptionApplies(false, { customer_type: 'swedish_business', country: 'SE' }, product)).toBe(false)
  })
})

describe('deriveInvoiceVatHeader for a seller outside the VAT register', () => {
  it('books momsfri either way and stamps the notice only with the exemption', () => {
    const rules = getVatRules('swedish_business')
    expect(deriveInvoiceVatHeader(rules, [0], { vatRegistered: false, smallBusinessExemption: true })).toEqual({
      vat_treatment: 'exempt',
      moms_ruta: null,
      reverse_charge_text: SMALL_BUSINESS_EXEMPTION_NOTICE_SV,
    })
    expect(deriveInvoiceVatHeader(rules, [0], { vatRegistered: false })).toEqual({
      vat_treatment: 'exempt',
      moms_ruta: null,
      reverse_charge_text: null,
    })
  })

  it('ignores the exemption for a registered seller', () => {
    expect(deriveInvoiceVatHeader(getVatRules('swedish_business'), [25], { vatRegistered: true, smallBusinessExemption: true })).toEqual({
      vat_treatment: 'standard_25',
      moms_ruta: '05',
      reverse_charge_text: null,
    })
  })
})

describe('readSmallBusinessExemption', () => {
  async function read(response: { data: unknown; error: unknown }) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue(response)
    return readSmallBusinessExemption(supabase as unknown as SupabaseClient, 'company-1')
  }

  it('reads the stored setting', async () => {
    expect(await read({ data: { vat_small_business_exemption: true }, error: null })).toEqual({ ok: true, exemption: true })
    expect(await read({ data: { vat_small_business_exemption: false }, error: null })).toEqual({ ok: true, exemption: false })
    expect(await read({ data: null, error: null })).toEqual({ ok: true, exemption: false })
  })

  it('reads off while the column is not in the database yet', async () => {
    expect(await read({ data: null, error: { code: '42703', message: 'column does not exist' } })).toEqual({ ok: true, exemption: false })
  })

  it('returns any other failed read, so the caller fails closed', async () => {
    expect(await read({ data: null, error: { code: '08006', message: 'connection failure' } })).toMatchObject({ ok: false })
  })
})

describe('the invoice PDF of a seller under the small-business exemption', () => {
  const items: InvoiceItem[] = [
    {
      id: 'item-1',
      invoice_id: 'inv-1',
      sort_order: 0,
      line_type: 'product',
      description: 'Konsulttimmar',
      quantity: 1,
      unit: 'st',
      unit_price: 1000,
      line_total: 1000,
      vat_rate: 0,
      vat_amount: 0,
      created_at: '2026-12-01T00:00:00Z',
    },
  ]
  const momsbefriad = makeCompanySettings({ vat_registered: false, vat_number: null, vat_small_business_exemption: true })

  function renderText(
    reverseChargeText: string | null,
    language: 'sv' | 'en',
    company: CompanySettings = momsbefriad,
    vatAmount = 0,
  ): string {
    const invoice: InvoicePdfInvoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      subtotal: 1000,
      vat_rate: 0,
      vat_amount: vatAmount,
      total: 1000 + vatAmount,
      vat_treatment: 'exempt',
      moms_ruta: null,
      reverse_charge_text: reverseChargeText,
    })
    const customer = makeCustomer({ customer_type: 'swedish_business', language })
    const tree = InvoicePDF({ invoice, customer, items, company, paymentQr: null })
    return treeText(tree).replaceAll('\u00a0', ' ')
  }

  it('prints the 18 kap. 4 § reference in place of the generic line', () => {
    const text = renderText(SMALL_BUSINESS_EXEMPTION_NOTICE_SV, 'sv')
    expect(text).toContain(SMALL_BUSINESS_EXEMPTION_NOTICE_SV)
    expect(text).not.toContain('Företaget är inte momsregistrerat')
  })

  it('prints it in English on an English invoice', () => {
    const text = renderText(SMALL_BUSINESS_EXEMPTION_NOTICE_SV, 'en')
    expect(text).toContain('Exempt from VAT under the small business exemption (ML 18 kap. 4 §, Swedish VAT Act).')
    expect(text).not.toContain(SMALL_BUSINESS_EXEMPTION_NOTICE_SV)
    expect(localizeVatNotice(SMALL_BUSINESS_EXEMPTION_NOTICE_SV, 'en')).toBe(
      'Exempt from VAT under the small business exemption (ML 18 kap. 4 §, Swedish VAT Act).',
    )
  })

  it('keeps the generic line on an invoice with no notice stamped', () => {
    expect(renderText(null, 'sv')).toContain('Företaget är inte momsregistrerat. Mervärdesskatt redovisas ej.')
  })

  it('keeps the generic line once the company has turned the exemption off', () => {
    const off = makeCompanySettings({ vat_registered: false, vat_number: null, vat_small_business_exemption: false })
    const text = renderText(SMALL_BUSINESS_EXEMPTION_NOTICE_SV, 'sv', off)
    expect(text).toContain('Företaget är inte momsregistrerat. Mervärdesskatt redovisas ej.')
    expect(text).not.toContain(SMALL_BUSINESS_EXEMPTION_NOTICE_SV)
  })

  it('never prints it for a company that has registered since the draft was stamped', () => {
    const registered = makeCompanySettings({ vat_registered: true, vat_small_business_exemption: false })
    const text = renderText(SMALL_BUSINESS_EXEMPTION_NOTICE_SV, 'sv', registered)
    expect(text).not.toContain(SMALL_BUSINESS_EXEMPTION_NOTICE_SV)
    // What such a draft printed before the change.
    expect(text).toContain('Undantag från skatteplikt, ML 10 kap.')
  })
})
