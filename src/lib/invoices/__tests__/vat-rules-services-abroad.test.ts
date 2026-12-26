/**
 * Services supplied abroad to a private customer outside the EU (ML 2023:200
 * 6 kap. 58-59 §§). The customer card states it (services_supplied_abroad);
 * the invoice then defaults to 0 % without Swedish VAT, books on 3305 and
 * lands in ruta 40 (Skatteverket: "Om du har sålt tjänster som ska beskattas
 * utomlands ska du inte ta ut någon svensk moms. Du redovisar försäljningen i
 * svenska kronor i fält 40"), with the fixed 58-59 §§ notice. Every other
 * service to a private person stays Swedish (6 kap. 35 §), and goods keep
 * their own rule (an export states its delivery country, 10 kap. 64 §).
 */
import { describe, expect, it } from 'vitest'
import {
  EXPORT_GOODS_NOTICE_SV,
  PRIVATE_SERVICES_ABROAD_NOTICE_SV,
  deriveInvoiceVatHeader,
  explainVatTreatment,
  getArticleVatRateAdoptionSet,
  getAvailableVatRates,
  getPermittedVatRates,
  getVatRules,
  lineLeavesServicesAbroad,
  lineVatDefaults,
  resolveInvoiceVatRules,
  type VatTreatmentCustomer,
} from '../vat-rules'
import { PDF_LABELS, localizeVatNotice } from '../pdf/labels'
import { buildInvoiceRegistrationLines, type InvoiceRegistrationLinesSource } from '@/lib/bookkeeping/invoice-lines'
import { getBoxForAccount } from '@/lib/vat/moms-box-mapping'
import { parseLawRefs } from '@/scripts/lib/lagrum.mjs'
import { resolveLineVatRates } from '@/components/invoices/line-vat-rates'
import { roundOre } from '@/lib/money'
import type { CreateJournalEntryLineInput, InvoiceItem } from '@/types'

const abroad: VatTreatmentCustomer = {
  id: 'cust-1',
  customer_type: 'individual',
  country: 'US',
  vat_number: null,
  vat_number_validated: false,
  services_supplied_abroad: true,
}

describe('getVatRules for a private customer', () => {
  it('gives 0 %, export, ruta 40 and the 58-59 §§ notice when the card states services supplied abroad', () => {
    expect(getVatRules('individual', false, 'US', true)).toEqual({
      treatment: 'export',
      rate: 0,
      momsRuta: '40',
      reverseChargeText: PRIVATE_SERVICES_ABROAD_NOTICE_SV,
    })
  })

  it('stays Swedish (6 kap. 35 §) without the statement, or inside the EU', () => {
    const swedish = { treatment: 'standard_25', rate: 25, momsRuta: '05' }
    expect(getVatRules('individual', false, 'US')).toEqual(swedish)
    expect(getVatRules('individual', false, 'US', false)).toEqual(swedish)
    expect(getVatRules('individual', false, 'SE', true)).toEqual(swedish)
    expect(getVatRules('individual', false, 'DE', true)).toEqual(swedish)
    // Monaco is treated as France (ML 2 kap. 23 § 1 p.).
    expect(getVatRules('individual', false, 'MC', true)).toEqual(swedish)
    expect(getVatRules('individual', false, null, true)).toEqual(swedish)
  })

  it('leaves every business type as it was, whatever the flag says', () => {
    expect(getVatRules('swedish_business', false, 'SE', true)).toMatchObject({ treatment: 'standard_25', momsRuta: '05' })
    expect(getVatRules('non_eu_business', false, 'US', true)).toMatchObject({
      treatment: 'export',
      momsRuta: '40',
      reverseChargeText: 'Tjänst tillhandahållen utomlands, ej svensk moms, ML 6 kap. 33 §',
    })
    expect(getVatRules('eu_business', true, 'DE', true)).toMatchObject({ treatment: 'reverse_charge', momsRuta: '39' })
  })
})

describe('the rates a private customer abroad may carry', () => {
  it('defaults to 0 % alone, like a business outside the EU', () => {
    expect(getAvailableVatRates('individual', false, 'US', true)).toEqual([
      { rate: 0, label: '0% (tjänst utomlands)', treatment: 'export' },
    ])
    // An article's domestic rate is not adopted on a line: 0 % stays.
    expect(getArticleVatRateAdoptionSet('individual', false, 'US', true).size).toBe(0)
  })

  it('still permits a Swedish rate on a line, 0 % first', () => {
    expect(getPermittedVatRates('individual', false, 'US', true).map((r) => [r.rate, r.treatment])).toEqual([
      [0, 'export'],
      [25, 'standard_25'],
      [12, 'reduced_12'],
      [6, 'reduced_6'],
    ])
  })

  it('keeps the domestic set without the statement', () => {
    expect(getAvailableVatRates('individual', false, 'US').map((r) => r.treatment)).toEqual([
      'standard_25',
      'reduced_12',
      'reduced_6',
      'exempt',
    ])
  })

  it('is what the invoice editor offers', () => {
    const plan = resolveLineVatRates(abroad)
    expect(plan.defaultRate).toBe(0)
    expect(plan.hasSingleDefault).toBe(true)
    expect(plan.options.map((o) => o.rate)).toEqual([0, 25, 12, 6])
    expect(resolveLineVatRates({ ...abroad, services_supplied_abroad: false }).defaultRate).toBe(25)
  })
})

describe('resolveInvoiceVatRules and the invoice header', () => {
  it('decides the customer\'s treatment from the card', () => {
    const resolved = resolveInvoiceVatRules(abroad)
    expect(resolved.ok && resolved.rules).toMatchObject({ treatment: 'export', momsRuta: '40' })
    expect(resolved.ok && resolved.explainFromCustomer).toBe(true)
  })

  it('accepts export stated without a delivery country, as the customer already gets it', () => {
    const resolved = resolveInvoiceVatRules(abroad, { vat_treatment: 'export', delivery_country: null, vat_registration_id: null })
    expect(resolved.ok && resolved.rules.reverseChargeText).toBe(PRIVATE_SERVICES_ABROAD_NOTICE_SV)
  })

  it('keeps goods apart: a stated delivery outside the EU is an export of goods (10 kap. 64 §, ruta 36)', () => {
    const resolved = resolveInvoiceVatRules(abroad, { vat_treatment: 'export', delivery_country: 'US', vat_registration_id: null })
    expect(resolved.ok && resolved.rules).toMatchObject({
      treatment: 'export',
      momsRuta: '36',
      reverseChargeText: EXPORT_GOODS_NOTICE_SV,
    })
  })

  it('lets the invoice state Swedish VAT instead', () => {
    const resolved = resolveInvoiceVatRules(abroad, { vat_treatment: 'standard', delivery_country: null, vat_registration_id: null })
    expect(resolved.ok && resolved.rules).toMatchObject({ treatment: 'standard_25', momsRuta: '05' })
  })

  it('heads a 0 % invoice with the notice, and a Swedish-only invoice without it', () => {
    const rules = getVatRules('individual', false, 'US', true)
    expect(deriveInvoiceVatHeader(rules, [0], { vatRegistered: true })).toEqual({
      vat_treatment: 'export',
      moms_ruta: '40',
      reverse_charge_text: PRIVATE_SERVICES_ABROAD_NOTICE_SV,
    })
    expect(deriveInvoiceVatHeader(rules, [25], { vatRegistered: true })).toEqual({
      vat_treatment: 'standard_25',
      moms_ruta: '05',
      reverse_charge_text: null,
    })
    // A seller outside the VAT register charges nothing either way.
    expect(deriveInvoiceVatHeader(rules, [0], { vatRegistered: false })).toMatchObject({ vat_treatment: 'exempt' })
  })

  it('explains nothing: a Swedish rate on a line is lawful for a service 59 § does not list', () => {
    expect(explainVatTreatment(abroad, [0])).toEqual([])
    expect(explainVatTreatment(abroad, [25])).toEqual([])
  })
})

describe('the booking lands in ruta 40', () => {
  const item = {
    id: 'item-1',
    invoice_id: 'inv-1',
    sort_order: 0,
    description: 'Rådgivning',
    quantity: 4,
    unit: 'tim',
    unit_price: 1250,
    line_total: 5000,
    vat_rate: 0,
    vat_amount: 0,
  } as InvoiceItem
  const invoice: InvoiceRegistrationLinesSource = {
    id: 'inv-1',
    invoice_number: '1001',
    currency: 'SEK',
    exchange_rate: null,
    vat_treatment: 'export',
    subtotal: 5000,
    vat_amount: 0,
    total: 5000,
    items: [item],
    ore_rounding: null,
  }
  const net = (lines: CreateJournalEntryLineInput[], account: string) =>
    roundOre(lines.filter((l) => l.account_number === account).reduce((s, l) => s + l.debit_amount - l.credit_amount, 0))

  it('credits 3305 with no output VAT, balanced, and 3305 is ruta 40', () => {
    const lines = buildInvoiceRegistrationLines(invoice, 'aktiebolag')
    expect(net(lines, '1510')).toBe(5000)
    expect(net(lines, '3305')).toBe(-5000)
    expect(lines.some((l) => l.account_number.startsWith('26'))).toBe(false)
    expect(lines.some((l) => l.account_number === '3001')).toBe(false)
    const debit = roundOre(lines.reduce((s, l) => s + l.debit_amount, 0))
    const credit = roundOre(lines.reduce((s, l) => s + l.credit_amount, 0))
    expect(debit).toBe(credit)
    expect(getBoxForAccount('3305')).toBe('40')
  })
})

describe('the notice', () => {
  const keys = (text: string): string[] => parseLawRefs(text).map((r: { key: string }) => r.key)

  it('cites ML 6 kap. 58 and 59 §§ in both languages', () => {
    expect(keys(PRIVATE_SERVICES_ABROAD_NOTICE_SV)).toEqual(['sfs:2023:200#K6P58', 'sfs:2023:200#K6P59'])
    expect(keys(PDF_LABELS.en.privateServicesAbroadNotice)).toEqual(['sfs:2023:200#K6P58', 'sfs:2023:200#K6P59'])
  })

  it('prints in the document language', () => {
    expect(localizeVatNotice(PRIVATE_SERVICES_ABROAD_NOTICE_SV, 'sv')).toBe(PRIVATE_SERVICES_ABROAD_NOTICE_SV)
    expect(localizeVatNotice(PRIVATE_SERVICES_ABROAD_NOTICE_SV, 'en')).toBe(
      'Service supplied outside Sweden, not subject to Swedish VAT (ML 6 kap. 58-59 §§, Swedish VAT Act).',
    )
  })
})

describe('lineVatDefaults: only service lines are supplied abroad', () => {
  it('gives a service line 0 % and adopts no article rate', () => {
    for (const line of [{}, { article_type: 'tjanst' }]) {
      const defaults = lineVatDefaults(abroad, line)
      expect(defaults.defaultRate).toBe(0)
      expect(defaults.adoptableRates.size).toBe(0)
      expect(lineLeavesServicesAbroad(abroad, line)).toBe(false)
    }
  })

  it('gives a goods line or a ROT/RUT line the domestic defaults', () => {
    for (const line of [{ article_type: 'vara' }, { deduction_type: 'rot' }, { article_type: 'tjanst', deduction_type: 'rut' }]) {
      const defaults = lineVatDefaults(abroad, line)
      expect(defaults.defaultRate, JSON.stringify(line)).toBe(25)
      expect([...defaults.adoptableRates]).toEqual([25, 12, 6, 0])
      expect(lineLeavesServicesAbroad(abroad, line)).toBe(true)
    }
  })

  it('is the customer default on every line for anyone else', () => {
    const exportBusiness = { customer_type: 'non_eu_business' as const, country: 'US', vat_number_validated: false }
    expect(lineVatDefaults(exportBusiness, { article_type: 'vara' }).defaultRate).toBe(0)
    expect(lineLeavesServicesAbroad(exportBusiness, { article_type: 'vara' })).toBe(false)
    const plainPerson = { ...abroad, services_supplied_abroad: false }
    expect(lineVatDefaults(plainPerson, {}).defaultRate).toBe(25)
    expect(lineLeavesServicesAbroad(plainPerson, { article_type: 'vara' })).toBe(false)
  })
})
