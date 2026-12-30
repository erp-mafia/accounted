import { describe, expect, it } from 'vitest'
import type { InvoiceExtractionResult } from '@/types'
import { SE_PURCHASE_CATEGORY_PACK } from '@/lib/bookkeeping/bas-data/purchase-category-accounts'
import { purchaseVatNature } from '@/lib/vat/purchase-category-vat-nature'
import {
  costAccountFor,
  planOneClick,
  purchaseEntryDate,
  repeatsLastCategory,
  type OneClickInput,
  type OneClickLine,
  type OneClickPlan,
} from '../inkorg-one-click'

type Extraction = InvoiceExtractionResult

function doc(overrides: {
  supplier?: Partial<Extraction['supplier']>
  invoice?: Partial<Extraction['invoice']>
  totals?: Partial<Extraction['totals']>
  lineItems?: Extraction['lineItems']
  vatBreakdown?: Extraction['vatBreakdown']
  documentKind?: Extraction['documentKind']
} = {}): Extraction {
  return {
    supplier: { name: null, orgNumber: null, vatNumber: null, address: null, bankgiro: null, plusgiro: null, iban: null, bic: null, ...overrides.supplier },
    invoice: { invoiceNumber: null, invoiceDate: null, dueDate: null, paymentReference: null, currency: 'SEK', ...overrides.invoice },
    lineItems: overrides.lineItems ?? [],
    totals: { subtotal: null, vatAmount: null, total: null, ...overrides.totals },
    vatBreakdown: overrides.vatBreakdown ?? [],
    confidence: 0.9,
    documentKind: overrides.documentKind ?? null,
  } as Extraction
}

const BANK = { transactionId: 'tx-1', date: '2026-10-14', amountSek: -150, settlementAccount: '1930', source: 'proposal' as const }

function input(overrides: Partial<OneClickInput> = {}): OneClickInput {
  return {
    kind: 'receipt',
    reading: doc(),
    paidByReceipt: false,
    receiptDate: null,
    bank: BANK,
    company: { vatRegistered: true, cashMethod: false, supplierInvoices: true },
    category: 'expense.software.saas',
    supplier: null,
    counterpartyAccount: null,
    sellerRegionAnswer: null,
    invoiceRate: null,
    ...overrides,
  }
}

function balanced(lines: OneClickLine[]): boolean {
  const debit = lines.reduce((sum, l) => sum + l.debit_amount, 0)
  const credit = lines.reduce((sum, l) => sum + l.credit_amount, 0)
  return Math.abs(debit - credit) < 0.005 && debit > 0
}

function pairs(plan: OneClickPlan): Array<[string, number, number]> {
  return plan.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
}

/** Wispr Flow, 2026-10-20: a US SaaS invoice and its receipt in one mail, paid by card ••3667, 150 kr, no VAT. */
const WISPR = doc({
  documentKind: 'supplier_invoice',
  supplier: { name: 'Wispr Flow', address: '2261 Market Street #4512, San Francisco, CA 94114' },
  invoice: { invoiceNumber: 'WF-1043', invoiceDate: '2026-10-13', currency: 'SEK' },
  totals: { subtotal: 150, vatAmount: 0, total: 150 },
})

describe('planOneClick: the Wispr case', () => {
  const plan = planOneClick(input({ kind: 'supplier_invoice', reading: WISPR, paidByReceipt: true, receiptDate: '2026-10-13' }))

  it('is one verifikat against the bank row, with nothing to ask', () => {
    expect(plan.form).toBe('direct')
    expect(plan.ask).toBeNull()
    expect(plan.reason).toBe('paid_by_receipt')
    expect(plan.transactionId).toBe('tx-1')
  })

  it('books the SaaS on 5420 with reverse charge from outside the EU at 25 %', () => {
    expect(plan.vat).toEqual({ kind: 'reverse_charge', rcKind: 'non_eu_services', rate: 0.25 })
    expect(plan.seller).toEqual({ country: 'US', region: 'non_eu' })
    expect(pairs(plan)).toEqual([
      ['5420', 150, 0],
      ['1930', 0, 150],
      ['2645', 37.5, 0],
      ['2614', 0, 37.5],
      ['4531', 150, 0],
      ['4598', 0, 150],
    ])
    expect(balanced(plan.lines)).toBe(true)
  })

  it('is dated the purchase date, the invoice date the day before the bank', () => {
    expect(plan.entryDate).toBe('2026-10-13')
  })

  it('books against the card account when the card settles there', () => {
    const card = planOneClick(input({ kind: 'supplier_invoice', reading: WISPR, paidByReceipt: true, bank: { ...BANK, settlementAccount: '2890' } }))
    expect(card.lines.find((l) => l.credit_amount === 150 && l.account_number !== '4598')?.account_number).toBe('2890')
    expect(card.lines.some((l) => l.account_number === '1930')).toBe(false)
  })

  it('names no supplier to create on a direct booking, and the matched one when there is one', () => {
    expect(plan.supplier).toBeNull()
    const matched = planOneClick(input({
      kind: 'supplier_invoice',
      reading: WISPR,
      paidByReceipt: true,
      supplier: { id: 'sup-1', supplierType: 'non_eu_business', defaultExpenseAccount: null, paymentTermsDays: 30 },
    }))
    expect(matched.supplier).toEqual({ id: 'sup-1' })
  })
})

/** A ChatGPT invoice in kronor from a seller in Ireland: 0 % tax, "Tax to be paid on reverse charge basis". */
const CHATGPT = doc({
  documentKind: 'supplier_invoice',
  supplier: { name: 'OpenAI Ireland Limited', address: '117-126 Sheriff Street Upper, Dublin 1, D01 YC43, Ireland' },
  invoice: { invoiceNumber: 'A1B2C3-0004', invoiceDate: '2026-10-29', dueDate: '2026-10-29', currency: 'SEK' },
  totals: { subtotal: 133.08, vatAmount: 0, total: 133.08 },
})

describe('planOneClick: the omvänd moms for an editor a person books the purchase in', () => {
  const EU_SERVICE = { rcKind: 'eu_services', rate: 0.25 }
  const CASH = { vatRegistered: true, cashMethod: true, supplierInvoices: true }
  const planned = (overrides: Partial<OneClickInput>) =>
    planOneClick(input({ kind: 'supplier_invoice', reading: CHATGPT, bank: null, ...overrides }))
  const byHand = (overrides: Partial<OneClickInput>) => planned({ company: CASH, ...overrides }).byHand

  it('an unpaid invoice under kontantmetoden, with the package off, and a receipt with no bank row', () => {
    const cash = planned({ company: CASH })
    expect([cash.form, cash.reason, cash.vat]).toEqual([null, 'cash_method_unpaid', { kind: 'none' }])
    expect(cash.byHand).toMatchObject(EU_SERVICE)
    const off = planned({ company: { vatRegistered: true, cashMethod: false, supplierInvoices: false } })
    expect([off.form, off.reason]).toEqual([null, 'package_off_unpaid'])
    expect(off.byHand).toMatchObject(EU_SERVICE)
    const receipt = planned({ kind: 'receipt' })
    expect([receipt.form, receipt.reason]).toEqual([null, 'no_bank_row'])
    expect(receipt.byHand).toMatchObject(EU_SERVICE)
  })

  it('is the omvänd moms the one click books once the bank row is there', () => {
    const paid = planned({ company: CASH, bank: { ...BANK, date: '2026-10-30', amountSek: -133.08 } })
    expect(paid.vat).toEqual({ kind: 'reverse_charge', ...EU_SERVICE })
    expect(paid.byHand).toMatchObject(EU_SERVICE)
  })

  it('says none where one click would ask or book none: no category, goods, VAT charged, a Swedish or unknown seller, no VAT registration', () => {
    expect(byHand({ category: null })).toBeNull()
    expect(byHand({ category: 'expense.equipment.hardware' })).toBeNull()
    expect(byHand({ category: 'expense.travel.hotel' })).toBeNull()
    expect(byHand({ reading: doc({ ...CHATGPT, totals: { total: 133.08, vatAmount: 24.88 } }) })).toBeNull()
    expect(byHand({ reading: doc({ ...CHATGPT, supplier: { name: 'Svensk Drift AB', orgNumber: '556677-8899' } }) })).toBeNull()
    expect(byHand({ reading: doc({ ...CHATGPT, supplier: { name: 'OpenAI' } }) })).toBeNull()
    expect(byHand({ company: { ...CASH, vatRegistered: false } })).toBeNull()
  })

  it.each([
    ['one click leaves it to a person (kontantmetoden)', CASH],
    ['one click registers it (faktureringsmetoden)', { vatRegistered: true, cashMethod: false, supplierInvoices: true }],
  ])('an account abroad does not make a seller foreign for the editor: %s', (_when, company) => {
    const paidAbroad = (supplier: Partial<Extraction['supplier']>) =>
      byHand({ company, reading: doc({ ...CHATGPT, supplier: { name: 'Konsult Svensson', iban: 'BE00 0000 0000 0000', ...supplier } }) })
    expect(paidAbroad({ orgNumber: '556677-8899', address: 'Storgatan 1, 111 22 Stockholm, Sverige' })).toBeNull()
    expect(paidAbroad({ address: 'Storgatan 1, 111 22 Stockholm' })).toBeNull()
    // The address says Ireland: the account changes nothing.
    expect(paidAbroad({ address: CHATGPT.supplier?.address })).toMatchObject(EU_SERVICE)
  })

  it('names the cost accounts that hold no service, sub-accounts included, by the categories of each account', () => {
    const prefixes = byHand({})!.notOnAccounts
    const holdsNoService = (account: string) => prefixes.some((prefix) => account.startsWith(prefix))
    for (const account of ['5831', '5810', '5410', '5411', '4010', '6310', '6570', '6250']) expect([account, holdsNoService(account)]).toEqual([account, true])
    for (const account of ['5420', '5421', '6540', '6991', '6230', '4531', '4535', '7691', '']) expect([account, holdsNoService(account)]).toEqual([account, false])
    for (let n = 4000; n < 7000; n++) {
      const categories = SE_PURCHASE_CATEGORY_PACK.categoriesFor(String(n))
      const none = categories.length > 0 && !categories.some((code) => purchaseVatNature(code) === 'service')
      if (holdsNoService(String(n)) !== none) throw new Error(`${n}: ${none}`)
    }
  })

  it('says none for a credit note and for the company\'s own invoice', () => {
    expect(byHand({ kind: 'credit_note' })).toBeNull()
    const own = planned({ company: CASH, reading: { ...CHATGPT, sellerIsOwnCompany: true, documentKind: 'other', supplier: { ...CHATGPT.supplier, name: null } } as Extraction })
    expect([own.reason, own.byHand]).toEqual(['own_invoice', null])
  })
})

describe('planOneClick: VAT by where the seller is', () => {
  it('an EU SaaS with an Irish VAT number is reverse charge in ruta 21 (4535)', () => {
    const plan = planOneClick(input({
      reading: doc({ supplier: { name: 'Notion Labs', vatNumber: 'IE3668997OH' }, invoice: { currency: 'EUR' }, totals: { total: 10, vatAmount: 0 } }),
      bank: { ...BANK, amountSek: -115.4 },
    }))
    expect(plan.form).toBe('direct')
    expect(plan.vat).toEqual({ kind: 'reverse_charge', rcKind: 'eu_services', rate: 0.25 })
    expect(pairs(plan)).toEqual([
      ['5420', 115.4, 0],
      ['1930', 0, 115.4],
      ['2645', 28.85, 0],
      ['2614', 0, 28.85],
      ['4535', 115.4, 0],
      ['4598', 0, 115.4],
    ])
  })

  it('a Swedish receipt at 25 % books the document\'s input VAT', () => {
    const plan = planOneClick(input({
      category: 'expense.office.supplies',
      reading: doc({ supplier: { name: 'Clas Ohlson', orgNumber: '556035-8672' }, totals: { subtotal: 100, vatAmount: 25, total: 125 } }),
      bank: { ...BANK, amountSek: -125 },
    }))
    expect(plan.ask).toBeNull()
    expect(plan.vat).toEqual({ kind: 'input', amount: 25, rates: [0.25] })
    expect(pairs(plan)).toEqual([
      ['6110', 100, 0],
      ['2641', 25, 0],
      ['1930', 0, 125],
    ])
  })

  it('a Swedish receipt at 12 % books 12 % input VAT', () => {
    const plan = planOneClick(input({
      category: 'expense.personnel.refreshments',
      reading: doc({
        supplier: { name: 'ICA Nära', address: 'Storgatan 1, 123 45 Stockholm' },
        totals: { subtotal: 100, vatAmount: 12, total: 112 },
        lineItems: [{ description: 'Kaffe', quantity: 1, unitPrice: 100, lineTotal: 100, vatRate: 12, accountSuggestion: null }],
      }),
      bank: { ...BANK, amountSek: -112 },
    }))
    expect(plan.vat).toEqual({ kind: 'input', amount: 12, rates: [0.12] })
    expect(pairs(plan)).toEqual([
      ['7690', 100, 0],
      ['2641', 12, 0],
      ['1930', 0, 112],
    ])
  })

  it('a breakdown at two rates books the sum of both on input VAT', () => {
    const plan = planOneClick(input({
      category: 'expense.personnel.refreshments',
      reading: doc({
        supplier: { name: 'ICA', orgNumber: '5560219090' },
        totals: { subtotal: 200, vatAmount: 37, total: 237 },
        vatBreakdown: [{ rate: 25, base: 100, amount: 25 }, { rate: 12, base: 100, amount: 12 }],
      }),
      bank: { ...BANK, amountSek: -237 },
    }))
    expect(plan.vat).toEqual({ kind: 'input', amount: 37, rates: [0.25, 0.12] })
    expect(balanced(plan.lines)).toBe(true)
  })

  it('a Swedish document with no VAT books no VAT line', () => {
    const plan = planOneClick(input({ category: 'expense.bank_fees.fees', reading: doc({ supplier: { name: 'Banken' }, totals: { total: 150 } }) }))
    expect(plan.vat).toEqual({ kind: 'none' })
    expect(pairs(plan)).toEqual([['6570', 150, 0], ['1930', 0, 150]])
  })

  it('opens the editor for VAT above 25 % of the net, and for mixed rates without a breakdown', () => {
    const tooMuch = planOneClick(input({ reading: doc({ supplier: { orgNumber: '5560358672' }, totals: { subtotal: 100, vatAmount: 40, total: 140 } }), bank: { ...BANK, amountSek: -140 } }))
    expect([tooMuch.ask, tooMuch.reason]).toEqual(['editor', 'vat_exceeds_rate'])
    const mixed = planOneClick(input({
      reading: doc({
        supplier: { orgNumber: '5560358672' },
        totals: { subtotal: 200, vatAmount: 37, total: 237 },
        lineItems: [
          { description: 'a', quantity: 1, unitPrice: 100, lineTotal: 100, vatRate: 25, accountSuggestion: null },
          { description: 'b', quantity: 1, unitPrice: 100, lineTotal: 100, vatRate: 12, accountSuggestion: null },
        ],
      }),
      bank: { ...BANK, amountSek: -237 },
    }))
    expect([mixed.ask, mixed.reason]).toEqual(['editor', 'mixed_rates'])
  })

  it('opens the editor, prefilled with the cost and the bank, for a hotel abroad', () => {
    const plan = planOneClick(input({
      category: 'expense.travel.hotel',
      reading: doc({ supplier: { name: 'Hotel Adlon', vatNumber: 'DE123456789' }, invoice: { currency: 'EUR' }, totals: { total: 200 } }),
      bank: { ...BANK, amountSek: -2300 },
    }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'exception_abroad'])
    expect(pairs(plan)).toEqual([['5831', 2300, 0], ['1930', 0, 2300]])
  })

  it('opens the editor for goods bought abroad', () => {
    const plan = planOneClick(input({
      category: 'expense.equipment.hardware',
      reading: doc({ supplier: { name: 'Apple', address: 'One Apple Park Way, Cupertino, CA 95014, United States' }, invoice: { currency: 'USD' }, totals: { total: 999 } }),
      bank: { ...BANK, amountSek: -10500 },
    }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'goods_abroad'])
  })

  it('opens the editor when a foreign seller charged VAT', () => {
    const plan = planOneClick(input({
      reading: doc({ supplier: { vatNumber: 'DE123456789' }, invoice: { currency: 'EUR' }, totals: { subtotal: 10, vatAmount: 1.9, total: 11.9 } }),
      bank: { ...BANK, amountSek: -137 },
    }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'foreign_vat'])
  })

  it('opens the editor for a company that is not VAT-registered buying a service abroad', () => {
    const plan = planOneClick(input({
      kind: 'supplier_invoice',
      reading: WISPR,
      paidByReceipt: true,
      company: { vatRegistered: false, cashMethod: false, supplierInvoices: true },
    }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'not_vat_registered_abroad'])
  })

  it('books a Swedish seller\'s VAT on the cost for a company that is not VAT-registered', () => {
    const plan = planOneClick(input({
      category: 'expense.office.supplies',
      company: { vatRegistered: false, cashMethod: false, supplierInvoices: true },
      reading: doc({ supplier: { orgNumber: '556035-8672' }, totals: { subtotal: 100, vatAmount: 25, total: 125 } }),
      bank: { ...BANK, amountSek: -125 },
    }))
    expect(plan.vat).toEqual({ kind: 'cost', amount: 25 })
    expect(pairs(plan)).toEqual([['6110', 125, 0], ['1930', 0, 125]])
  })
})

// A document addressed to the company's own VAT number in another country: the
// VAT may be owed there (local reverse charge, an acquisition), not here.
describe('planOneClick: bought under the company\'s VAT number in another country', () => {
  it('opens the editor for a purchase with no VAT on it, with no Swedish reverse charge proposed', () => {
    const service = { kind: 'supplier_invoice', reading: WISPR, paidByReceipt: true } as const
    expect(planOneClick(input(service)).vat.kind).toBe('reverse_charge')
    const abroad = planOneClick(input({ ...service, boughtUnderNumberAbroad: true }))
    expect([abroad.ask, abroad.reason]).toEqual(['editor', 'vat_registration_abroad'])
    expect(abroad.byHand).toBeNull()
    expect(pairs(abroad)).toEqual([['5420', 150, 0], ['1930', 0, 150]])
  })

  it('asks for a Swedish seller\'s sale without VAT too, and books the Swedish VAT it charged', () => {
    const swedish = (totals: { subtotal: number; vatAmount: number; total: number }) =>
      planOneClick(input({
        category: 'expense.office.supplies', boughtUnderNumberAbroad: true,
        reading: doc({ supplier: { orgNumber: '556035-8672' }, totals }), bank: { ...BANK, amountSek: -totals.total },
      }))
    expect(swedish({ subtotal: 125, vatAmount: 0, total: 125 }).reason).toBe('vat_registration_abroad')
    const charged = swedish({ subtotal: 100, vatAmount: 25, total: 125 })
    expect([charged.ask, charged.vat]).toEqual([null, { kind: 'input', amount: 25, rates: [0.25] }])
  })
})

describe('planOneClick: where the seller is, when nothing says', () => {
  const unknown = doc({ supplier: { name: 'Acme', address: '12 Harbour Road, Unit 4' }, totals: { total: 150 } })

  it('asks, for a document with no VAT that looks foreign', () => {
    const plan = planOneClick(input({ reading: unknown }))
    expect([plan.ask, plan.reason]).toEqual(['seller_country', 'seller_country_unknown'])
  })

  it('books with the person\'s answer', () => {
    const plan = planOneClick(input({ reading: unknown, sellerRegionAnswer: 'eu' }))
    expect(plan.ask).toBeNull()
    expect(plan.vat).toEqual({ kind: 'reverse_charge', rcKind: 'eu_services', rate: 0.25 })
    expect(plan.seller).toEqual({ country: null, region: 'eu' })
  })

  it('asks for a foreign currency too', () => {
    const plan = planOneClick(input({ reading: doc({ supplier: { name: 'Acme' }, invoice: { currency: 'USD' }, totals: { total: 15 } }) }))
    expect(plan.ask).toBe('seller_country')
  })

  it('takes a Swedish-looking document without a country as Swedish', () => {
    const plan = planOneClick(input({ category: 'expense.office.supplies', reading: doc({ supplier: { name: 'Kontorsvaruhuset' }, totals: { subtotal: 120, vatAmount: 30, total: 150 } }) }))
    expect(plan.ask).toBeNull()
    expect(plan.seller.region).toBe('se')
    expect(plan.vat).toEqual({ kind: 'input', amount: 30, rates: [0.25] })
  })
})

// A Swedish VAT number beside an address abroad: whether the seller is
// established here for the sale decides who owes the VAT (ML 2023:200
// 16 kap. 4 och 9 §§), and the document cannot tell. One click asks.
describe('planOneClick: a Swedish VAT number beside an address abroad', () => {
  const supplier = { name: 'Example Cloud Pte. Ltd.', vatNumber: 'SE502012345601', address: '1 Example Road\nSingapore 123456\nSingapore' }

  it('opens the editor for a charge, never deducting it as Swedish input VAT', () => {
    const reading = doc({ supplier, totals: { subtotal: 120, vatAmount: 30, total: 150 } })
    const plan = planOneClick(input({ reading }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'swedish_vat_number_abroad'])
    expect(plan.vat).toEqual({ kind: 'none' })
    expect(pairs(plan).map(([account]) => account)).not.toContain('2641')
  })

  it('says why in a foreign currency too', () => {
    const reading = doc({ supplier, invoice: { currency: 'USD' }, totals: { subtotal: 52.24, vatAmount: 13.06, total: 65.3 } })
    const plan = planOneClick(input({ reading, bank: { ...BANK, amountSek: -620 } }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'swedish_vat_number_abroad'])
  })

  it('reads a Peppol delivery\'s address, which ends with the country code', () => {
    const reading = doc({ supplier: { ...supplier, address: 'Hauptstr. 1, 10117 Berlin, DE' }, totals: { subtotal: 120, vatAmount: 30, total: 150 } })
    const plan = planOneClick(input({ reading }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'swedish_vat_number_abroad'])
  })

  it('reads an address that ends with UK and a phone number', () => {
    const reading = doc({
      supplier: { ...supplier, address: '10 Example Street, London EC1A 1BB, UK\nTel +44 20 7946 0000' },
      totals: { subtotal: 120, vatAmount: 30, total: 150 },
    })
    const plan = planOneClick(input({ reading }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'swedish_vat_number_abroad'])
    expect(pairs(plan).map(([account]) => account)).not.toContain('2641')
  })

  it('asks where the seller is for a document without a charge', () => {
    const plan = planOneClick(input({ reading: doc({ supplier, totals: { vatAmount: 0, total: 150 } }) }))
    expect([plan.ask, plan.reason]).toEqual(['seller_country', 'seller_country_unknown'])
  })

  it('books with the person\'s answer', () => {
    const plan = planOneClick(input({ reading: doc({ supplier, totals: { vatAmount: 0, total: 150 } }), sellerRegionAnswer: 'non_eu' }))
    expect(plan.ask).toBeNull()
    expect(plan.vat).toMatchObject({ kind: 'reverse_charge', rcKind: 'non_eu_services' })
  })
})

describe('planOneClick: the category and the account', () => {
  it('asks for a category when there is none, with nothing proposed', () => {
    const plan = planOneClick(input({ category: null }))
    expect([plan.ask, plan.reason]).toEqual(['category', 'no_category'])
    expect(plan.lines).toEqual([])
    expect(plan.form).toBe('direct')
  })

  it('takes the counterparty\'s booked account when it belongs to the category', () => {
    expect(costAccountFor('expense.software.saas', '6540', '5420')).toBe('6540')
  })

  it('then the supplier\'s default account when it does', () => {
    expect(costAccountFor('expense.software.saas', '6990', '6540')).toBe('6540')
  })

  it('then the category\'s usual account', () => {
    expect(costAccountFor('expense.software.saas', '6990', '4010')).toBe('5420')
    expect(costAccountFor('expense.software.saas', null, null)).toBe('5420')
  })

  it('reads a company sub-account as its main account', () => {
    expect(costAccountFor('expense.software.saas', '5421', null)).toBe('5421')
  })

  // accounted#86: a customer meal is not income-tax deductible since 2017
  // (IL 16 kap. 2 §), so the category's usual account is 6072. A company
  // that books the counterparty on 6071 keeps it: its own history wins.
  it('takes 6072 for a customer meal, unless the counterparty is booked on 6071', () => {
    expect(costAccountFor('expense.representation.client', null, null)).toBe('6072')
    expect(costAccountFor('expense.representation.client', '6071', null)).toBe('6071')
  })
})

describe('planOneClick: the form', () => {
  const invoice = doc({
    documentKind: 'supplier_invoice',
    supplier: { name: 'Konsult AB', orgNumber: '556677-8899', address: 'Kungsgatan 1, 111 22 Stockholm', bankgiro: '5050-1055' },
    invoice: { invoiceNumber: 'F-1001', invoiceDate: '2026-09-01', dueDate: '2026-09-30', paymentReference: '1234567897' },
    totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
  })
  const consulting = { category: 'expense.professional_services.consulting' as const, kind: 'supplier_invoice' as const, reading: invoice }

  it('registers and settles an invoice paid later than a week after its date, the package on', () => {
    const plan = planOneClick(input({ ...consulting, bank: { ...BANK, date: '2026-09-28', amountSek: -1250 } }))
    expect(plan.form).toBe('register_and_settle')
    expect(plan.reason).toBe('paid_later')
    expect(plan.entryDate).toBe('2026-09-01')
    expect(plan.paymentDate).toBe('2026-09-28')
    expect(plan.transactionId).toBe('tx-1')
    expect(plan.invoice).toEqual({
      supplier_invoice_number: 'F-1001',
      invoice_date: '2026-09-01',
      due_date: '2026-09-30',
      currency: 'SEK',
      reverse_charge: false,
      payment_reference: '1234567897',
      // The document's VAT for the rate, booked as stated (crm#1367).
      vat_breakdown: [{ vat_rate: 0.25, vat_amount: 250 }],
      items: [{ description: 'Konsult AB', amount: 1000, account_number: '6550', vat_rate: 0.25 }],
    })
    expect(pairs(plan)).toEqual([['6550', 1000, 0], ['2641', 250, 0], ['2440', 0, 1250]])
    expect(plan.supplier).toEqual({
      create: {
        name: 'Konsult AB',
        supplier_type: 'swedish_business',
        org_number: '556677-8899',
        address_line1: 'Kungsgatan 1, 111 22 Stockholm',
        country: 'SE',
        bankgiro: '5050-1055',
      },
    })
  })

  it('registers the VAT the invoice states when it is the net x rate within an öre (crm#1367)', () => {
    // 1 000,03 x 25 % = 250,0075, which rounds to 250,01; the invoice says 250,00.
    const reading = { ...invoice, totals: { subtotal: 1000.03, vatAmount: 250, total: 1250.03 }, vatBreakdown: [{ rate: 25, base: 1000.03, amount: 250 }] }
    const plan = planOneClick(input({ ...consulting, reading, bank: { ...BANK, date: '2026-09-28', amountSek: -1250.03 } }))
    expect(plan.form).toBe('register_and_settle')
    expect(plan.invoice?.vat_breakdown).toEqual([{ vat_rate: 0.25, vat_amount: 250 }])
    expect(pairs(plan)).toEqual([['6550', 1000.03, 0], ['2641', 250, 0], ['2440', 0, 1250.03]])
  })

  it('reads the stated VAT against the exact VAT on the net: 9,25 kr at 6 % is 0,56 kr', () => {
    // A seller's 0,57 kr is within the öre rounding allows of 0,56 kr; against
    // the float product's 0,55 kr it read as a mismatch and opened the editor.
    const reading = { ...invoice, totals: { subtotal: 9.25, vatAmount: 0.57, total: 9.82 }, vatBreakdown: [{ rate: 6, base: 9.25, amount: 0.57 }] }
    const plan = planOneClick(input({ ...consulting, reading, bank: { ...BANK, date: '2026-09-28', amountSek: -9.82 } }))
    expect(plan.reason).toBe('paid_later')
    expect(pairs(plan)).toEqual([['6550', 9.25, 0], ['2641', 0.57, 0], ['2440', 0, 9.82]])
  })

  it('books it like a receipt when Leverantörsfakturor is off', () => {
    const plan = planOneClick(input({ ...consulting, bank: { ...BANK, date: '2026-09-28', amountSek: -1250 }, company: { vatRegistered: true, cashMethod: false, supplierInvoices: false } }))
    expect(plan.form).toBe('direct')
    expect(plan.reason).toBe('paid_package_off')
    expect(pairs(plan)).toEqual([['6550', 1000, 0], ['2641', 250, 0], ['1930', 0, 1250]])
    // Within 31 days before the bank date: the invoice's own date.
    expect(plan.entryDate).toBe('2026-09-01')
  })

  it('books an invoice paid within a week of its date directly', () => {
    const plan = planOneClick(input({ ...consulting, bank: { ...BANK, date: '2026-09-06', amountSek: -1250 } }))
    expect([plan.form, plan.reason]).toEqual(['direct', 'paid_at_purchase'])
  })

  it('registers an unpaid invoice, with its due date and number from the reading', () => {
    const plan = planOneClick(input({ ...consulting, bank: null }))
    expect(plan.form).toBe('register')
    expect(plan.ask).toBeNull()
    expect(plan.transactionId).toBeNull()
    expect(plan.entryDate).toBe('2026-09-01')
    expect(plan.invoice?.due_date).toBe('2026-09-30')
    expect(balanced(plan.lines)).toBe(true)
  })

  it('opens the editor for an invoice whose Att betala is öresavrundad, even by one öre', () => {
    // 132,81 + 25 % moms 33,20 = 166,01; the supplier bills 166. Registering
    // the rows left the reskontra an öre above what the invoice asks for.
    const oneOre = { ...invoice, totals: { subtotal: 132.81, vatAmount: 33.2, total: 166 }, vatBreakdown: [{ rate: 25, base: 132.81, amount: 33.2 }] }
    const plan = planOneClick(input({ ...consulting, bank: null, reading: oneOre }))
    expect([plan.form, plan.ask, plan.reason]).toEqual(['register', 'editor', 'amount_mismatch'])
    const fortyOre = { ...invoice, totals: { subtotal: 4990, vatAmount: 299.4, total: 5289 }, vatBreakdown: [{ rate: 6, base: 4990, amount: 299.4 }] }
    expect(planOneClick(input({ ...consulting, bank: null, reading: fortyOre })).reason).toBe('amount_mismatch')
  })

  it('opens the editor for an invoice that deducts what was settled before, on the whole plan', () => {
    const partly = { ...invoice, totals: { ...invoice.totals, prepaidAmount: 250 } }
    // Unpaid: registered in one click, 1 250 would stand as owed when 1 000 is due.
    const unpaid = planOneClick(input({ ...consulting, bank: null, reading: partly }))
    expect([unpaid.form, unpaid.ask, unpaid.reason]).toEqual(['register', 'editor', 'amount_mismatch'])
    expect(unpaid.invoice?.items).toEqual([{ description: 'Konsult AB', amount: 1000, account_number: '6550', vat_rate: 0.25 }])
    // Paid with the 1 000: the cost is not 750.
    const paid = planOneClick(input({ ...consulting, bank: { ...BANK, date: '2026-09-03', amountSek: -1000 }, reading: partly }))
    expect([paid.form, paid.ask, paid.reason]).toEqual(['direct', 'editor', 'amount_mismatch'])
  })

  it('names the matched supplier on a register path', () => {
    const plan = planOneClick(input({ ...consulting, bank: null, supplier: { id: 'sup-9', supplierType: 'swedish_business', defaultExpenseAccount: '6550', paymentTermsDays: 30 } }))
    expect(plan.supplier).toEqual({ id: 'sup-9' })
  })

  it('opens the form when the matched supplier card is typed for another country than the document', () => {
    const plan = planOneClick(input({ ...consulting, bank: null, supplier: { id: 'sup-9', supplierType: 'eu_business', defaultExpenseAccount: null, paymentTermsDays: 30 } }))
    expect([plan.form, plan.ask, plan.reason]).toEqual(['register', 'editor', 'supplier_type_mismatch'])
  })

  it('opens the form for an unpaid invoice without its due date or its number', () => {
    const noDue = planOneClick(input({ ...consulting, bank: null, reading: { ...invoice, invoice: { ...invoice.invoice, dueDate: null } } }))
    expect([noDue.form, noDue.ask, noDue.reason]).toEqual(['register', 'editor', 'missing_due_date'])
    const noNumber = planOneClick(input({ ...consulting, bank: null, reading: { ...invoice, invoice: { ...invoice.invoice, invoiceNumber: null } } }))
    expect([noNumber.ask, noNumber.reason]).toEqual(['editor', 'missing_invoice_number'])
    // Its account still reaches the form.
    expect(noNumber.costAccount).toBe('6550')
  })

  it('defaults a paid invoice\'s missing due date from the supplier\'s terms', () => {
    const plan = planOneClick(input({ ...consulting, reading: { ...invoice, invoice: { ...invoice.invoice, dueDate: null } }, bank: { ...BANK, date: '2026-09-28', amountSek: -1250 } }))
    expect(plan.invoice?.due_date).toBe('2026-10-01')
  })

  it('leaves an unpaid invoice under kontantmetoden or with the package off to its own answers', () => {
    expect(planOneClick(input({ ...consulting, bank: null, company: { vatRegistered: true, cashMethod: true, supplierInvoices: true } })).reason).toBe('cash_method_unpaid')
    expect(planOneClick(input({ ...consulting, bank: null, company: { vatRegistered: true, cashMethod: false, supplierInvoices: false } })).reason).toBe('package_off_unpaid')
  })

  it('has no one-click answer for a receipt without a bank row, or a credit note', () => {
    expect(planOneClick(input({ bank: null })).form).toBeNull()
    expect(planOneClick(input({ kind: 'credit_note' })).reason).toBe('credit_note')
  })

  it('books an item already linked to its bank row directly', () => {
    const plan = planOneClick(input({ ...consulting, bank: { ...BANK, date: '2026-09-28', amountSek: -1250, source: 'matched' } }))
    expect([plan.form, plan.reason]).toEqual(['direct', 'linked'])
  })

  it('refuses money in, and a bank row without kronor', () => {
    expect(planOneClick(input({ bank: { ...BANK, amountSek: 150 } })).reason).toBe('not_money_out')
    expect(planOneClick(input({ bank: { ...BANK, amountSek: null } })).reason).toBe('no_kronor_amount')
  })

  it('opens the editor when the document\'s total is not what the bank paid', () => {
    const plan = planOneClick(input({ category: 'expense.office.supplies', reading: doc({ supplier: { orgNumber: '5560358672' }, totals: { subtotal: 100, vatAmount: 25, total: 125 } }), bank: { ...BANK, amountSek: -200 } }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'amount_mismatch'])
  })

  it('registers a foreign invoice at the invoice date\'s rate', () => {
    const plan = planOneClick(input({
      kind: 'supplier_invoice',
      category: 'expense.software.saas',
      bank: null,
      invoiceRate: 11.5,
      reading: doc({
        documentKind: 'supplier_invoice',
        supplier: { name: 'Atlassian', vatNumber: 'IE9822351I' },
        invoice: { invoiceNumber: 'AT-1', invoiceDate: '2026-10-01', dueDate: '2026-10-31', currency: 'EUR' },
        totals: { total: 100, vatAmount: 0 },
      }),
    }))
    expect(plan.form).toBe('register')
    expect(plan.invoice).toMatchObject({ currency: 'EUR', exchange_rate: 11.5, reverse_charge: true, vat_treatment: 'reverse_charge', reverse_charge_kind: 'eu_services' })
    expect(plan.invoice?.items).toEqual([{ description: 'Atlassian', amount: 100, account_number: '5420', vat_rate: 0, reverse_charge_rate: 0.25 }])
    expect(pairs(plan)).toEqual([
      ['5420', 1150, 0],
      ['2440', 0, 1150],
      ['2645', 287.5, 0],
      ['2614', 0, 287.5],
      ['4535', 1150, 0],
      ['4598', 0, 1150],
    ])
    expect((plan.supplier as { create: { supplier_type: string } }).create.supplier_type).toBe('eu_business')
  })

  it('opens the form for a foreign invoice whose rate could not be read', () => {
    const plan = planOneClick(input({
      kind: 'supplier_invoice',
      bank: null,
      reading: doc({ documentKind: 'supplier_invoice', supplier: { name: 'Atlassian', vatNumber: 'IE9822351I' }, invoice: { invoiceNumber: 'AT-1', invoiceDate: '2026-10-01', dueDate: '2026-10-31', currency: 'EUR' }, totals: { total: 100 } }),
    }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'fx_rate_missing'])
  })
})

describe('purchaseEntryDate (R4)', () => {
  it('takes the document\'s date within 31 days before and 3 days after the bank date', () => {
    expect(purchaseEntryDate('2026-09-14', '2026-10-14', false)).toBe('2026-09-14')
    expect(purchaseEntryDate('2026-10-17', '2026-10-14', false)).toBe('2026-10-17')
  })

  it('takes the bank date outside that window', () => {
    expect(purchaseEntryDate('2026-09-12', '2026-10-14', false)).toBe('2026-10-14')
    expect(purchaseEntryDate('2026-10-18', '2026-10-14', false)).toBe('2026-10-14')
    expect(purchaseEntryDate(null, '2026-10-14', false)).toBe('2026-10-14')
  })

  it('always takes the bank date under kontantmetoden', () => {
    expect(purchaseEntryDate('2026-10-13', '2026-10-14', true)).toBe('2026-10-14')
    const plan = planOneClick(input({ kind: 'supplier_invoice', reading: WISPR, paidByReceipt: true, company: { vatRegistered: true, cashMethod: true, supplierInvoices: true } }))
    expect(plan.entryDate).toBe('2026-10-14')
  })

  it('books a kontantmetoden register-and-settle on the bank date, against the bank', () => {
    const plan = planOneClick(input({
      kind: 'supplier_invoice',
      category: 'expense.professional_services.consulting',
      company: { vatRegistered: true, cashMethod: true, supplierInvoices: true },
      bank: { ...BANK, date: '2026-09-28', amountSek: -1250 },
      reading: doc({
        documentKind: 'supplier_invoice',
        supplier: { name: 'Konsult AB', orgNumber: '5566778899' },
        invoice: { invoiceNumber: 'F-1', invoiceDate: '2026-09-01', dueDate: '2026-09-30' },
        totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
      }),
    }))
    expect(plan.form).toBe('register_and_settle')
    expect(plan.entryDate).toBe('2026-09-28')
    expect(pairs(plan)).toEqual([['6550', 1000, 0], ['2641', 250, 0], ['1930', 0, 1250]])
  })
})

describe('planOneClick: deductions a click cannot settle', () => {
  /** A restaurant receipt like Arcim's A407, 2026-10-20: 370 kr, 12 %. */
  const LUNCH = doc({
    supplier: { name: 'Restaurang Exempel AB', orgNumber: '5560000001', address: 'Storgatan 1, 111 22 Stockholm' },
    invoice: { invoiceDate: '2026-10-13' },
    totals: { subtotal: 330.35, vatAmount: 39.65, total: 370 },
    vatBreakdown: [{ rate: 12, base: 330.35, amount: 39.65 }],
  })

  it('opens the editor for representation, prefilled with the receipt\'s VAT (ML 13 kap 25 §: 300 kr per person)', () => {
    const plan = planOneClick(input({ category: 'expense.representation.staff', reading: LUNCH, bank: { ...BANK, amountSek: -370 } }))
    expect(plan.ask).toBe('editor')
    expect(plan.reason).toBe('limited_deduction')
    expect(plan.vat).toEqual({ kind: 'input', amount: 39.65, rates: [0.12] })
    expect(pairs(plan)).toEqual([
      ['7632', 330.35, 0],
      ['2641', 39.65, 0],
      ['1930', 0, 370],
    ])
    expect(balanced(plan.lines)).toBe(true)
  })

  it.each([
    'expense.representation.client',
    'expense.travel.meals',
    'expense.travel.car_rental',
    'expense.vehicle.leasing',
    'expense.marketing.gifts',
    'expense.personnel.gifts',
    'expense.personnel.wellness',
  ] as const)('opens the editor for %s from a Swedish seller', (category) => {
    const plan = planOneClick(input({ category, reading: LUNCH, bank: { ...BANK, amountSek: -370 } }))
    expect(plan.ask).toBe('editor')
    expect(plan.reason).toBe('limited_deduction')
  })

  it('refuses the one click on the book door too: a registration of a representation invoice opens the form', () => {
    const plan = planOneClick(input({
      kind: 'supplier_invoice',
      bank: null,
      category: 'expense.representation.client',
      reading: doc({
        documentKind: 'supplier_invoice',
        supplier: { name: 'Restaurang Exempel AB', orgNumber: '5560000001' },
        invoice: { invoiceNumber: 'R-1', invoiceDate: '2026-10-13', dueDate: '2026-11-12' },
        totals: { subtotal: 1000, vatAmount: 120, total: 1120 },
      }),
    }))
    expect(plan.form).toBe('register')
    expect(plan.ask).toBe('editor')
    expect(plan.reason).toBe('limited_deduction')
  })

  it('still books fuel, a running cost of the car, in one click (ML 13 kap 23 §)', () => {
    const plan = planOneClick(input({
      category: 'expense.vehicle.fuel',
      reading: doc({ supplier: { name: 'Bensinstation AB', orgNumber: '5560000002' }, totals: { subtotal: 400, vatAmount: 100, total: 500 } }),
      bank: { ...BANK, amountSek: -500 },
    }))
    expect(plan.ask).toBeNull()
    expect(plan.vat).toEqual({ kind: 'input', amount: 100, rates: [0.25] })
  })

  const LAPTOP = (total: number, vatAmount = total * 0.2) =>
    doc({ supplier: { name: 'Datorbutiken AB', orgNumber: '5560000003' }, totals: { subtotal: total - vatAmount, vatAmount, total } })

  it('opens the editor for equipment above half a prisbasbelopp, an inventarie to capitalise (IL 18 kap 4 §)', () => {
    const plan = planOneClick(input({ category: 'expense.equipment.hardware', reading: LAPTOP(37_500), bank: { ...BANK, amountSek: -37_500 } }))
    expect(plan.ask).toBe('editor')
    expect(plan.reason).toBe('possible_asset')
    // On the whole plan: the person changes the account, and the VAT is there already.
    expect(pairs(plan)).toEqual([
      ['5410', 30_000, 0],
      ['2641', 7_500, 0],
      ['1930', 0, 37_500],
    ])
  })

  it('books equipment below the limit as a cost in one click', () => {
    const plan = planOneClick(input({ category: 'expense.equipment.hardware', reading: LAPTOP(12_500), bank: { ...BANK, amountSek: -12_500 } }))
    expect(plan.ask).toBeNull()
    expect(plan.form).toBe('direct')
  })

  // "Anskaffningsvärdet exklusive mervärdesskatt understiger ett halvt prisbasbelopp" (IL 18 kap. 4 §).
  it.each([
    // Half the prisbasbelopp for 2022 was 24 150 kr (SFS 2021:866).
    ['2022-10-14', 24_149, 0, null],
    ['2022-10-14', 24_150, 0, 'possible_asset'],
    ['2022-10-14', 25_000, 5_000, null],
    ['2022-10-14', 30_187.5, 6_037.5, 'possible_asset'],
    // For 2023 it was 26 250 kr (SFS 2022:1398).
    ['2023-10-14', 26_249, 0, null],
    ['2023-10-14', 27_000, 0, 'possible_asset'],
    ['2023-10-14', 32_000, 6_400, null],
    // For 2026 it is 29 600 kr (SFS 2025:872). At 12 % the VAT is a smaller part of the price.
    ['2026-10-14', 33_600, 3_600, 'possible_asset'],
    ['2026-10-14', 33_040, 3_540, null],
    // No amount for the year: a person judges it, no other year's limit does.
    ['2008-10-14', 12_500, 2_500, 'possible_asset'],
  ])('judges equipment bought %s for %d kr, %d kr of it VAT, without it', (date, total, vatAmount, asked) => {
    const plan = planOneClick(input({ category: 'expense.equipment.hardware', reading: LAPTOP(total, vatAmount), bank: { ...BANK, date, amountSek: -total } }))
    expect([plan.ask, plan.reason]).toEqual(asked ? ['editor', asked] : [null, 'receipt'])
  })

  const calendar = (year: number) => ({ period_start: `${year}-01-01`, period_end: `${year}-12-31` })
  const YEARS = [2022, 2023, 2024, 2025, 2026, 2027].map(calendar)

  // Bought in December and paid in January, between the two years' limits: 24 150 kr for 2022,
  // 26 250 kr for 2023, 28 650 kr for 2024, 29 600 kr for 2026 and 29 800 kr for 2027.
  it.each([
    { cost: 29_700, bought: '2026-12-30', paid: '2027-01-04', cashMethod: true, kind: 'receipt' as const },
    { cost: 25_000, bought: '2022-12-28', paid: '2023-01-02', cashMethod: true, kind: 'receipt' as const },
    { cost: 27_000, bought: '2023-12-20', paid: '2024-01-19', cashMethod: true, kind: 'supplier_invoice' as const },
    { cost: 27_000, bought: '2023-11-28', paid: '2024-01-02', cashMethod: false, kind: 'receipt' as const },
  ])('asks about a $kind for equipment of $cost kr bought $bought and booked $paid', ({ cost, bought, paid, cashMethod, kind }) => {
    const plan = (net: number, at = { bought, paid }) => {
      const total = net * 1.25
      const reading = { ...LAPTOP(total), documentKind: kind, invoice: { invoiceNumber: 'D-1', invoiceDate: at.bought, dueDate: null, paymentReference: null, currency: 'SEK' } }
      return planOneClick(input({
        kind,
        category: 'expense.equipment.hardware',
        reading,
        bank: { ...BANK, date: at.paid, amountSek: -total, source: 'matched' },
        company: { vatRegistered: true, cashMethod, supplierInvoices: true },
        fiscalYears: YEARS,
      }))
    }
    expect([plan(cost).entryDate, plan(cost).ask, plan(cost).reason]).toEqual([paid, 'editor', 'possible_asset'])
    // Below both limits, and bought in the year it was paid: a cost in one click.
    expect(plan(24_000).ask).toBeNull()
    expect(plan(cost, { bought: paid, paid }).ask).toBeNull()
  })

  // 25 000 kr lies between the limits of 2022 and 2023: one date in 2022 is enough, whichever it is.
  it.each([
    ['the invoice', { invoiceDate: '2022-12-30', receiptDate: '2023-01-02', paid: '2023-01-02' }, 'editor'],
    ['the receipt of an undated invoice', { invoiceDate: null, receiptDate: '2022-12-30', paid: '2023-01-02' }, 'editor'],
    ['the payment, in advance', { invoiceDate: '2023-01-02', receiptDate: null, paid: '2022-12-30' }, 'editor'],
    ['none of them', { invoiceDate: '2023-01-02', receiptDate: '2023-01-02', paid: '2023-01-04' }, null],
  ])('goes by the lower limit when %s is dated in 2022', (_, { invoiceDate, receiptDate, paid }, asked) => {
    const reading = { ...LAPTOP(31_250), documentKind: 'supplier_invoice' as const, invoice: { invoiceNumber: 'D-1', invoiceDate, dueDate: null, paymentReference: null, currency: 'SEK' } }
    const plan = planOneClick(input({
      kind: 'supplier_invoice',
      paidByReceipt: receiptDate !== null,
      receiptDate,
      category: 'expense.equipment.hardware',
      reading,
      bank: { ...BANK, date: paid, amountSek: -31_250, source: 'matched' },
      fiscalYears: YEARS,
    }))
    expect([plan.form, plan.ask]).toEqual(['direct', asked])
  })

  /** An equipment receipt for `total` kr: its net, its VAT per rate ([rate, base, amount]) and its lines' amounts. */
  const equipment = (total: number, subtotal: number | null, vat: Array<[number, number, number]>, lines: number[] = []) =>
    doc({
      supplier: { name: 'Datorbutiken AB', orgNumber: '5560000003' },
      totals: { subtotal, vatAmount: vat.reduce((sum, [, , amount]) => sum + amount, 0), total },
      vatBreakdown: vat.map(([rate, base, amount]) => ({ rate, base, amount })),
      lineItems: lines.map((lineTotal) => ({ description: 'Dator', quantity: 1, unitPrice: lineTotal, lineTotal, vatRate: 25, accountSuggestion: null })),
    })
  const planned = (reading: Extraction, vatRegistered: boolean, paid = reading.totals.total!) => {
    const plan = planOneClick(input({
      category: 'expense.equipment.hardware',
      reading,
      bank: { ...BANK, amountSek: -paid },
      company: { vatRegistered, cashMethod: false, supplierInvoices: true },
    }))
    return [plan.ask, plan.reason]
  }

  // The payment or the document says 29 600 kr or more without VAT; the last one states no net. Where a
  // part was paid before, the total is corrected to what was left, or the document takes it off itself.
  it.each([
    ['a part of 48 000 kr at 25 % VAT', equipment(40_000, 48_000, [[25, 48_000, 12_000]])],
    ['a smaller part of it', equipment(20_000, 48_000, [[25, 48_000, 12_000]])],
    ['a part of 48 000 kr, half of it at 25 % VAT', equipment(34_000, 48_000, [[25, 24_000, 6_000], [0, 24_000, 0]])],
    ['a part of 48 000 kr without VAT', equipment(20_000, 48_000, [])],
    ['the same with one line read and an öresavrundning', equipment(20_000, 48_000, [], [10_000.4, -0.4])],
    ['80 000 kr less an advance', equipment(36_000, 28_800, [[25, 28_800, 7_200]], [80_000, -51_200])],
    ['36 000 kr less an advance of 20 %, the total again the price', equipment(36_000, 28_800, [[25, 28_800, 7_200]], [36_000, -7_200])],
    ['34 000 kr on two lines less an advance', equipment(36_250, 29_000, [[25, 29_000, 7_250]], [17_000, 17_000, -5_000])],
    ['34 000 kr less an advance on no line', equipment(36_250, 29_000, [[25, 29_000, 7_250]], [34_000])],
    ['80 000 kr less an advance on no line', equipment(36_000, 28_800, [[25, 28_800, 7_200]], [80_000])],
    ['30 500 kr, the net read without its part with no VAT', equipment(37_500, 28_000, [[25, 28_000, 7_000]])],
    ['36 000 kr with its VAT, and no net read', equipment(36_000, null, [[25, 28_800, 7_200]])],
  ])('asks about equipment when what is paid is %s', (_, reading) => {
    for (const vatRegistered of [true, false]) expect(planned(reading, vatRegistered)).toEqual(['editor', 'possible_asset'])
  })

  // Below 29 600 kr without VAT.
  it.each([
    ['the sum was rounded down to whole kronor', equipment(31_251, 25_001, [[25, 25_001, 6_250.25]])],
    ['its lines were read with their VAT', equipment(36_000, 28_800.32, [[25, 28_800.32, 7_200.08]], [30_000.4, 6_000])],
    ['a discount was taken off', equipment(25_000, 20_000, [[25, 20_000, 5_000]], [25_000, -5_000])],
  ])('books equipment in one click also when %s', (_, reading) => {
    for (const vatRegistered of [true, false]) expect(planned(reading, vatRegistered)).toEqual([null, 'receipt'])
  })

  it('holds the lines against the payment when no total was read', () => {
    const read = (line: number) => {
      const reading = equipment(36_000, 28_800, [[25, 28_800, 7_200]], [line])
      return planned({ ...reading, totals: { ...reading.totals, total: null } }, true, 36_000)
    }
    expect(read(80_000)).toEqual(['editor', 'possible_asset'])
    expect(read(36_000)).toEqual([null, 'receipt'])
  })

  it('judges a document in another currency by the kronor paid, never by its own amounts', () => {
    const paid = (kronor: number, total: number, currency: string) => {
      const reading = { ...equipment(total, total, []), invoice: { invoiceNumber: 'D-1', invoiceDate: '2026-10-14', dueDate: null, paymentReference: null, currency } }
      return planOneClick(input({ category: 'expense.equipment.hardware', reading, bank: { ...BANK, amountSek: -kronor } })).reason
    }
    expect(paid(2_450, 35_000, 'JPY')).toBe('receipt')
    expect(paid(29_600, 2_600, 'EUR')).toBe('possible_asset')
  })

  // IL 2 kap. 27 §: the prisbasbelopp "som gällde för det kalenderår då beskattningsåret gick ut".
  it('takes the limit of the year the räkenskapsår ends in, and the lower one while no räkenskapsår is known', () => {
    const plan = (net: number, fiscalYears?: OneClickInput['fiscalYears']) =>
      planOneClick(input({
        category: 'expense.equipment.hardware',
        reading: LAPTOP(net * 1.25),
        bank: { ...BANK, date: '2022-10-14', amountSek: -net * 1.25 },
        ...(fiscalYears ? { fiscalYears } : {}),
      })).ask
    const broken = [{ period_start: '2022-07-01', period_end: '2023-06-30' }]
    expect([plan(25_000, broken), plan(26_250, broken)]).toEqual([null, 'editor'])
    expect([plan(24_000, YEARS), plan(25_000, YEARS)]).toEqual([null, 'editor'])
    expect([plan(24_000), plan(25_000), plan(25_000, [])]).toEqual([null, 'editor', 'editor'])
  })

  it.each([
    [36_000, 7_200, null],
    [37_000, 7_400, 'editor'],
  ])('leaves the VAT out for a company that cannot deduct it too: %d kr, %d kr of it VAT', (total, vatAmount, asked) => {
    const company = { vatRegistered: false, cashMethod: false, supplierInvoices: true }
    const plan = planOneClick(input({ category: 'expense.equipment.hardware', reading: LAPTOP(total, vatAmount), bank: { ...BANK, amountSek: -total }, company }))
    expect(plan.vat).toEqual({ kind: 'cost', amount: vatAmount })
    expect(plan.ask).toBe(asked)
  })

  it.each([
    [36_000, 7_200, null],
    [37_000, 7_400, 'editor'],
  ])('judges an equipment invoice to register the same way: %d kr, %d kr of it VAT', (total, vatAmount, asked) => {
    const reading = {
      ...LAPTOP(total, vatAmount),
      invoice: { invoiceNumber: 'D-1', invoiceDate: '2026-10-13', dueDate: '2026-11-12', paymentReference: null, currency: 'SEK' },
    }
    const plan = planOneClick(input({ kind: 'supplier_invoice', category: 'expense.equipment.hardware', reading, bank: null }))
    expect([plan.form, plan.ask]).toEqual(['register', asked])
    expect(pairs(plan)).toEqual([
      ['5410', total - vatAmount, 0],
      ['2641', vatAmount, 0],
      ['2440', 0, total],
    ])
  })

  it('asks for the date of an equipment invoice that states none, before its limit', () => {
    const reading = doc({
      documentKind: 'supplier_invoice',
      supplier: { name: 'Datorbutiken AB', orgNumber: '5560000003' },
      invoice: { invoiceNumber: 'D-1', invoiceDate: null, dueDate: null },
      totals: { subtotal: 10_000, vatAmount: 2_500, total: 12_500 },
    })
    const plan = planOneClick(input({ kind: 'supplier_invoice', category: 'expense.equipment.hardware', reading, bank: null }))
    expect([plan.form, plan.ask, plan.reason]).toEqual(['register', 'editor', 'missing_invoice_date'])
  })
})

describe('planOneClick: construction work with no VAT on it', () => {
  const SUBCONTRACTOR = doc({
    supplier: { name: 'Snickeri Exempel AB', orgNumber: '5560000004' },
    totals: { subtotal: 8000, vatAmount: 0, total: 8000 },
  })

  it('opens the editor: the buyer may be the one to pay the VAT (ML 16 kap 13 §)', () => {
    const plan = planOneClick(input({ category: 'expense.goods.subcontracting', reading: SUBCONTRACTOR, bank: { ...BANK, amountSek: -8000 } }))
    expect(plan.ask).toBe('editor')
    expect(plan.reason).toBe('possible_domestic_reverse_charge')
  })

  it('books the same work with Swedish VAT on it in one click', () => {
    const plan = planOneClick(input({
      category: 'expense.premises.repairs',
      reading: doc({ supplier: { name: 'Snickeri Exempel AB', orgNumber: '5560000004' }, totals: { subtotal: 8000, vatAmount: 2000, total: 10_000 } }),
      bank: { ...BANK, amountSek: -10_000 },
    }))
    expect(plan.ask).toBeNull()
    expect(plan.vat).toEqual({ kind: 'input', amount: 2000, rates: [0.25] })
  })
})

describe('repeatsLastCategory: when last time\'s category may stand with nobody asked', () => {
  const receipt = (overrides: Parameters<typeof doc>[0] & { merchantCategory?: Extraction['merchantCategory'] } = {}): Extraction => ({
    ...doc({
      documentKind: 'receipt',
      supplier: { name: 'Exempeltrafiken AB' },
      invoice: { invoiceDate: '2026-05-20' },
      totals: { total: 40, vatAmount: 2.26 },
      ...overrides,
    }),
    merchantCategory: overrides.merchantCategory === undefined ? 'other' : overrides.merchantCategory,
  })
  const train = 'expense.travel.train'

  it('a Swedish receipt in kronor with its VAT on it', () => {
    expect(repeatsLastCategory(receipt(), train)).toBe(true)
  })

  it('never with no VAT on it: a builder\'s work may be the buyer\'s to self-assess', () => {
    const work = receipt({ supplier: { name: 'Exempelbygg AB' }, totals: { total: 18000, vatAmount: 0 } })
    expect(repeatsLastCategory(work, 'expense.equipment.rental')).toBe(false)
    // The plan itself would book it without a question.
    const plan = planOneClick(input({ reading: work, category: 'expense.equipment.rental', bank: { ...BANK, amountSek: -18000 } }))
    expect([plan.ask, plan.vat]).toEqual([null, { kind: 'none' }])
  })

  it('never an invoice, nor a receipt whose merchant kind was not read: a caterer\'s dinner looks like any other', () => {
    expect(repeatsLastCategory(receipt({ documentKind: 'supplier_invoice', merchantCategory: null }), train)).toBe(false)
    expect(repeatsLastCategory(receipt({ documentKind: 'supplier_invoice' }), train)).toBe(false)
    expect(repeatsLastCategory(receipt({ merchantCategory: null }), train)).toBe(false)
    expect(repeatsLastCategory(null, train)).toBe(false)
  })

  it('never a category with a limited deduction, or one that shares an account with it', () => {
    for (const code of [
      'expense.representation.staff',
      'expense.travel.car_rental',
      'expense.marketing.gifts',
      // 7690 holds gifts too, 5831 a meal on the trip.
      'expense.personnel.refreshments',
      'expense.travel.hotel',
    ] as const) {
      expect(repeatsLastCategory(receipt(), code)).toBe(false)
    }
  })

  it('never from a seller abroad, in another currency, above the asset limit or where none is known, or without a total', () => {
    expect(repeatsLastCategory(receipt({ supplier: { name: 'Example GmbH', vatNumber: 'DE123456789' } }), train)).toBe(false)
    expect(repeatsLastCategory(receipt({ supplier: { name: 'Example Ltd', address: '1 Example Street, Dublin, Ireland' } }), train)).toBe(false)
    expect(repeatsLastCategory(receipt({ invoice: { invoiceDate: '2026-05-20', currency: 'EUR' } }), train)).toBe(false)
    expect(repeatsLastCategory(receipt({ totals: { total: 64000, vatAmount: 12800 } }), 'expense.equipment.tools')).toBe(false)
    expect(repeatsLastCategory(receipt({ invoice: { invoiceDate: '2008-05-20' } }), train)).toBe(false)
    expect(repeatsLastCategory(receipt({ totals: { total: null, vatAmount: 2.26 } }), train)).toBe(false)
  })
})

describe('planOneClick: the company and the rule ask for a review (accounted#130)', () => {
  const wispr = { kind: 'supplier_invoice' as const, reading: WISPR, paidByReceipt: true, receiptDate: '2026-10-13' }

  it('books in one click while the switch is on and the rule does not ask', () => {
    expect(planOneClick(input({ ...wispr, directBooking: { enabled: true }, counterpartyAlwaysReview: false })).ask).toBeNull()
  })

  it('opens the editor on the whole plan when the company switched one click off', () => {
    const plan = planOneClick(input({ ...wispr, directBooking: { enabled: false } }))
    expect(plan).toMatchObject({ form: 'direct', ask: 'editor', reason: 'review_required', transactionId: 'tx-1' })
    // Prefilled with what one click would have booked: nothing is lost by asking.
    expect(plan.vat).toEqual({ kind: 'reverse_charge', rcKind: 'non_eu_services', rate: 0.25 })
    expect(balanced(plan.lines)).toBe(true)
  })

  it("opens the editor when the counterpart's rule always asks", () => {
    expect(planOneClick(input({ ...wispr, counterpartyAlwaysReview: true }))).toMatchObject({ ask: 'editor', reason: 'review_required' })
  })

  it('keeps a more specific question: the category is asked before the review', () => {
    expect(planOneClick(input({ ...wispr, category: null, directBooking: { enabled: false } }))).toMatchObject({ ask: 'category', reason: 'no_category' })
  })

  // Step 2: a booking review rule that matches the plan's lines and its bank
  // row (or the supplier) opens the editor; one that does not leaves it.
  const blockRule = (overrides: Record<string, unknown>) => ({
    id: 'r-1', rule_id: 'r-1', version: 1, accounts: null, counterparty_key: null, counterparty_label: null,
    amount_from_sek: null, vat_treatment: null, note: null, valid_from: '2026-10-29T00:00:00Z', created_by: 'u-1',
    created_at: '2026-10-29T00:00:00Z', revoked_at: null, revoked_by: null, revoked_reason: null,
    ...overrides,
  })

  it('opens the editor when a booking review rule matches the plan', () => {
    const review = (rules: ReturnType<typeof blockRule>[]) => ({ rules, counterpartyKey: 'wispr', amountSek: -150 }) as never
    expect(planOneClick(input({ ...wispr, bookingReview: review([blockRule({ vat_treatment: 'reverse_charge' })]) }))).toMatchObject({
      ask: 'editor',
      reason: 'review_required',
    })
    expect(planOneClick(input({ ...wispr, bookingReview: review([blockRule({ counterparty_key: 'wispr', amount_from_sek: 100 })]) })).ask).toBe('editor')
    expect(planOneClick(input({ ...wispr, bookingReview: review([blockRule({ counterparty_key: 'wispr', amount_from_sek: 1000 })]) })).ask).toBeNull()
    expect(planOneClick(input({ ...wispr, bookingReview: review([blockRule({ vat_treatment: 'reduced_6' })]) })).ask).toBeNull()
  })

  it('reads an unknown bank amount as meeting an amount criterion', () => {
    const review = { rules: [blockRule({ amount_from_sek: 1_000_000 })], counterpartyKey: 'wispr', amountSek: null } as never
    expect(planOneClick(input({ ...wispr, bookingReview: review })).ask).toBe('editor')
  })

  it('judges the matched supplier card too, by whose name the database keys a registered invoice', () => {
    const review = (supplierKey: string) =>
      ({ rules: [blockRule({ counterparty_key: 'wispr flow' })], counterpartyKey: 'wispr', supplierKey, amountSek: -150 }) as never
    expect(planOneClick(input({ ...wispr, bookingReview: review('wispr flow') })).ask).toBe('editor')
    expect(planOneClick(input({ ...wispr, bookingReview: review('') })).ask).toBeNull()
  })
})

describe('planOneClick: a payment reference another invoice of the supplier already carries', () => {
  // The same OCR on one other live invoice may be the same invoice under
  // another number: a person acknowledges it in the editor's review step
  // ("Registrera ändå"), so one click never registers past it.
  const invoice = doc({
    documentKind: 'supplier_invoice',
    supplier: { name: 'Konsult AB', orgNumber: '556677-8899', address: 'Kungsgatan 1, 111 22 Stockholm' },
    invoice: { invoiceNumber: 'F-1002', invoiceDate: '2026-09-01', dueDate: '2026-09-30', paymentReference: '1234567897' },
    totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
  })
  const card = { id: 'sup-9', supplierType: 'swedish_business', defaultExpenseAccount: '6550', paymentTermsDays: 30 }
  const unpaid = {
    category: 'expense.professional_services.consulting' as const,
    kind: 'supplier_invoice' as const,
    reading: invoice,
    supplier: card,
    bank: null,
  }
  const paidLater = { ...BANK, date: '2026-09-28', amountSek: -1250 }

  it('registers in one click while the reference is new to the supplier, or its normal', () => {
    expect(planOneClick(input(unpaid))).toMatchObject({ form: 'register', ask: null, reason: 'unpaid' })
    expect(planOneClick(input({ ...unpaid, referenceToAcknowledge: false }))).toMatchObject({ form: 'register', ask: null })
  })

  it('opens the editor, on the whole plan, when the reference is on one other invoice', () => {
    const plan = planOneClick(input({ ...unpaid, referenceToAcknowledge: true }))
    expect([plan.form, plan.ask, plan.reason]).toEqual(['register', 'editor', 'payment_reference_reused'])
    expect(plan.invoice?.payment_reference).toBe('1234567897')
    expect(plan.costAccount).toBe('6550')
    expect(plan.supplier).toEqual({ id: 'sup-9' })
    expect(balanced(plan.lines)).toBe(true)
  })

  it('opens it for an invoice paid later too, which one click would register and settle', () => {
    expect(planOneClick(input({ ...unpaid, bank: paidLater }))).toMatchObject({ form: 'register_and_settle', ask: null })
    const plan = planOneClick(input({ ...unpaid, bank: paidLater, referenceToAcknowledge: true }))
    expect([plan.form, plan.ask, plan.reason]).toEqual(['register_and_settle', 'editor', 'payment_reference_reused'])
  })

  it('still books a purchase paid at once as one verifikat: no supplier invoice, so no reference is stored', () => {
    const plan = planOneClick(input({ ...unpaid, referenceToAcknowledge: true, bank: { ...BANK, date: '2026-09-03', amountSek: -1250 } }))
    expect([plan.form, plan.ask, plan.reason]).toEqual(['direct', null, 'paid_at_purchase'])
  })

  it('asks nothing for a reading without a reference: none is stored', () => {
    const noReference = { ...invoice, invoice: { ...invoice.invoice, paymentReference: null } }
    expect(planOneClick(input({ ...unpaid, reading: noReference, referenceToAcknowledge: true }))).toMatchObject({ form: 'register', ask: null })
  })

  it('keeps a more specific question, and names the reference before the general review switch', () => {
    const noDueDate = { ...invoice, invoice: { ...invoice.invoice, dueDate: null } }
    expect(planOneClick(input({ ...unpaid, reading: noDueDate, referenceToAcknowledge: true })).reason).toBe('missing_due_date')
    expect(planOneClick(input({ ...unpaid, referenceToAcknowledge: true, directBooking: { enabled: false } })).reason).toBe('payment_reference_reused')
  })
})

describe('planOneClick: an invoice that states the months it covers', () => {
  // The editor's rule (lib/bookkeeping/accruals/stated-period.ts): two months
  // or more, an invoice at or above the accrual limit, no reverse charge, under
  // faktureringsmetoden. A registration is then the editor's, which opens
  // with the periodisering; one click never books it in one month.
  const licence = doc({
    documentKind: 'supplier_invoice',
    supplier: { name: 'Licens AB', orgNumber: '556677-8899', address: 'Kungsgatan 1, 111 22 Stockholm' },
    invoice: { invoiceNumber: 'F-2001', invoiceDate: '2026-03-02', dueDate: '2026-04-01', servicePeriodStart: '2026-03-01', servicePeriodEnd: '2026-06-30' },
    totals: { subtotal: 10000.03, vatAmount: 2500.01, total: 12500.04 },
  })
  const card = { id: 'sup-7', supplierType: 'swedish_business', defaultExpenseAccount: '5420', paymentTermsDays: 30 }
  const unpaid = {
    category: 'expense.software.saas' as const,
    kind: 'supplier_invoice' as const,
    reading: licence,
    supplier: card,
    bank: null,
    accrualLimitSek: 7000,
  }
  const reading = (invoice: Partial<Extraction['invoice']>, totals?: Partial<Extraction['totals']>) =>
    ({ ...licence, invoice: { ...licence.invoice, ...invoice }, totals: { ...licence.totals, ...totals } }) as Extraction

  it('asks the editor for an unpaid one, naming the months and the kronor of each', () => {
    const plan = planOneClick(input(unpaid))
    expect([plan.form, plan.ask, plan.reason]).toEqual(['register', 'editor', 'accrual_period'])
    expect(plan.accrual).toEqual({
      start: '2026-03-01',
      end: '2026-06-30',
      months: 4,
      split: [
        { period_month: '2026-03-01', amount: 2500.01 },
        { period_month: '2026-04-01', amount: 2500.01 },
        { period_month: '2026-05-01', amount: 2500.01 },
        { period_month: '2026-06-01', amount: 2500 },
      ],
    })
    expect(plan.invoice?.items[0]).toMatchObject({ account_number: '5420', amount: 10000.03 })
  })

  it('spreads the cost as it books when the company has no avdragsrätt: the seller\'s VAT in it', () => {
    const plan = planOneClick(input({ ...unpaid, company: { vatRegistered: false, cashMethod: false, supplierInvoices: true } }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'accrual_period'])
    expect(plan.accrual?.split?.map((month) => month.amount)).toEqual([3125.01, 3125.01, 3125.01, 3125.01])
    // 6 000 kr net is under the 7 000 kr limit, its 7 500 kr cost is not.
    const near = reading({}, { subtotal: 6000, vatAmount: 1500, total: 7500 })
    expect(planOneClick(input({ ...unpaid, reading: near, company: { vatRegistered: false, cashMethod: false, supplierInvoices: true } })).reason).toBe('accrual_period')
    expect(planOneClick(input({ ...unpaid, reading: near })).reason).not.toBe('accrual_period')
  })

  it('adds each row its own rate\'s VAT on a two-rate invoice: the plan has one row per rate, its breakdown in step', () => {
    const twoRates = {
      ...reading({}, { subtotal: 15600, vatAmount: 2000, total: 17600 }),
      vatBreakdown: [{ rate: 25, base: 5600, amount: 1400 }, { rate: 6, base: 10000, amount: 600 }],
    } as Extraction
    const plan = planOneClick(input({ ...unpaid, reading: twoRates, company: { vatRegistered: false, cashMethod: false, supplierInvoices: true } }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'accrual_period'])
    expect(plan.invoice?.items.map((item) => [item.amount, item.vat_rate])).toEqual([[5600, 0.25], [10000, 0.06]])
    expect(plan.invoice?.vat_breakdown).toEqual([{ vat_rate: 0.25, vat_amount: 1400 }, { vat_rate: 0.06, vat_amount: 600 }])
    // Each row with its own rate's VAT, 7 000 + 10 600 kr, over four months.
    expect(plan.accrual?.split?.map((month) => month.amount)).toEqual([4400, 4400, 4400, 4400])
  })

  it('splits what the editor opens with: for a company without avdragsrätt the read lines as one gross row', () => {
    const lines = {
      ...reading({}, { subtotal: 6600, vatAmount: 1460, total: 8060 }),
      lineItems: [
        { description: 'Licens', quantity: 1, unitPrice: 5600, lineTotal: 5600, vatRate: 25 },
        { description: 'Tidning', quantity: 1, unitPrice: 1000, lineTotal: 1000, vatRate: 6 },
      ],
      vatBreakdown: [{ rate: 25, base: 5600, amount: 1400 }, { rate: 6, base: 1000, amount: 60 }],
    } as Extraction
    const plan = planOneClick(input({ ...unpaid, reading: lines, company: { vatRegistered: false, cashMethod: false, supplierInvoices: true } }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'accrual_period'])
    // The editor's one 8 060 kr row.
    expect(plan.accrual?.split?.map((month) => month.amount)).toEqual([2015, 2015, 2015, 2015])
  })

  it('holds the invoice to the limit, never a row: two rate rows each below it, together at or above it', () => {
    // 4 000 kr at 25 % and 4 000 kr at 6 %: an 8 000 kr invoice against the 7 000 kr limit.
    const twoRates = (base: number) =>
      ({
        ...reading({}, { subtotal: base * 2, vatAmount: base * 0.31, total: base * 2.31 }),
        vatBreakdown: [{ rate: 25, base, amount: base * 0.25 }, { rate: 6, base, amount: base * 0.06 }],
      }) as Extraction
    const plan = planOneClick(input({ ...unpaid, reading: twoRates(4000) }))
    expect(plan.invoice?.items.map((item) => item.amount)).toEqual([4000, 4000])
    expect([plan.ask, plan.reason]).toEqual(['editor', 'accrual_period'])
    expect(plan.accrual?.split?.map((month) => month.amount)).toEqual([2000, 2000, 2000, 2000])
    // 3 000 + 3 000 kr is below the limit as a whole: one click, in one month.
    const below = planOneClick(input({ ...unpaid, reading: twoRates(3000) }))
    expect(below.invoice?.items.map((item) => item.amount)).toEqual([3000, 3000])
    expect(below).toMatchObject({ form: 'register', ask: null })
    expect(below.accrual ?? null).toBeNull()
  })

  it('asks for one paid later, which one click would register and settle', () => {
    const plan = planOneClick(input({ ...unpaid, bank: { ...BANK, date: '2026-03-28', amountSek: -12500.04 } }))
    expect([plan.form, plan.ask, plan.reason]).toEqual(['register_and_settle', 'editor', 'accrual_period'])
  })

  it('asks for one paid at once that the package registers and settles, measured on the cost in kronor', () => {
    const plan = planOneClick(input({ ...unpaid, bank: { ...BANK, date: '2026-03-03', amountSek: -12500.04 } }))
    expect([plan.form, plan.ask, plan.reason]).toEqual(['direct', 'editor', 'accrual_period'])
    expect(plan.accrual?.split?.[0]).toEqual({ period_month: '2026-03-01', amount: 2500.01 })
  })

  it('books in one click where no editor carries a periodisering: a receipt, a linked row, the package off', () => {
    const atOnce = { ...BANK, date: '2026-03-03', amountSek: -12500.04 }
    expect(planOneClick(input({ ...unpaid, kind: 'receipt', bank: atOnce }))).toMatchObject({ form: 'direct', ask: null })
    expect(planOneClick(input({ ...unpaid, bank: { ...atOnce, source: 'matched' as const } }))).toMatchObject({ form: 'direct', ask: null })
    expect(
      planOneClick(input({ ...unpaid, bank: atOnce, company: { vatRegistered: true, cashMethod: false, supplierInvoices: false } })),
    ).toMatchObject({ form: 'direct', ask: null })
  })

  it('registers in one click below the limit, over one month, and without a limit only above zero', () => {
    expect(planOneClick(input({ ...unpaid, accrualLimitSek: 12000 }))).toMatchObject({ form: 'register', ask: null })
    expect(planOneClick(input({ ...unpaid, reading: reading({ servicePeriodEnd: '2026-03-31' }) }))).toMatchObject({ ask: null })
    // Not read: the lower limit, 5 000 kr.
    expect(planOneClick(input({ ...unpaid, accrualLimitSek: undefined })).reason).toBe('accrual_period')
    // K3: no limit.
    expect(planOneClick(input({ ...unpaid, accrualLimitSek: null, reading: reading({}, { subtotal: 400, vatAmount: 100, total: 500 }) })).reason).toBe(
      'accrual_period',
    )
  })

  it('books under kontantmetoden as before: the purchase is booked when it is paid', () => {
    const plan = planOneClick(
      input({ ...unpaid, bank: { ...BANK, date: '2026-03-28', amountSek: -12500.04 }, company: { vatRegistered: true, cashMethod: true, supplierInvoices: true } }),
    )
    expect(plan).toMatchObject({ form: 'register_and_settle', ask: null })
  })

  it('makes a period wholly before the invoice month an upplupen kostnad, still asked', () => {
    const plan = planOneClick(input({ ...unpaid, reading: reading({ invoiceDate: '2026-07-10', dueDate: '2026-08-09' }) }))
    expect([plan.ask, plan.reason]).toEqual(['editor', 'accrual_period'])
  })

  it('never asks under reverse charge, and measures a foreign invoice in kronor at its rate', () => {
    const eu = doc({
      documentKind: 'supplier_invoice',
      supplier: { name: 'Cloud GmbH', vatNumber: 'DE123456789', address: 'Hauptstrasse 1, 10115 Berlin, Germany' },
      invoice: { invoiceNumber: 'E-1', invoiceDate: '2026-03-02', dueDate: '2026-04-01', currency: 'EUR', servicePeriodStart: '2026-03-01', servicePeriodEnd: '2026-06-30' },
      totals: { subtotal: 2000, vatAmount: 0, total: 2000 },
    })
    const euCard = { id: 'sup-8', supplierType: 'eu_business', defaultExpenseAccount: '5420', paymentTermsDays: 30 }
    expect(planOneClick(input({ ...unpaid, reading: eu, supplier: euCard, invoiceRate: 11.5 })).reason).not.toBe('accrual_period')

    // A Swedish seller billing in euro without VAT: the line's kronor at the invoice's rate.
    const euro = { ...licence, invoice: { ...licence.invoice, currency: 'EUR' }, totals: { subtotal: 1000, vatAmount: 0, total: 1000 } } as Extraction
    const above = planOneClick(input({ ...unpaid, reading: euro, invoiceRate: 11.5 }))
    expect([above.reason, above.accrual?.split?.[0].amount]).toEqual(['accrual_period', 2875])
    expect(planOneClick(input({ ...unpaid, reading: euro, invoiceRate: 5 })).reason).toBe('unpaid')
  })
})

describe('oneClickOutcome', () => {
  it('says the Wispr plan books in one click, in codes only', async () => {
    const { oneClickOutcome } = await import('../inkorg-one-click')
    const wispr = input({ kind: 'supplier_invoice', reading: WISPR, paidByReceipt: true, receiptDate: '2026-10-13' })
    const outcome = oneClickOutcome(wispr, planOneClick(wispr), { category: false, seller: false })
    expect(outcome).toEqual({
      oneClick: true,
      form: 'direct',
      ask: null,
      reason: 'paid_by_receipt',
      vat: 'reverse_charge',
      category: 'expense.software.saas',
      region: 'non_eu',
      bank: 'proposal',
      kind: 'supplier_invoice',
      answered: { category: false, seller: false },
    })
    // Nothing a person wrote, no amount and no name, reaches the log.
    const text = JSON.stringify(outcome)
    expect(text).not.toMatch(/Wispr|150|Market Street/)
  })

  it('names why a plan does not book', async () => {
    const { oneClickOutcome } = await import('../inkorg-one-click')
    const noCategory = input({ category: null })
    expect(oneClickOutcome(noCategory, planOneClick(noCategory), { category: false, seller: false })).toMatchObject({
      oneClick: false,
      ask: 'category',
      reason: 'no_category',
    })
    const noBank = input({ bank: null })
    expect(oneClickOutcome(noBank, planOneClick(noBank), { category: false, seller: false })).toMatchObject({ oneClick: false, bank: 'none' })
  })
})

describe("the company's own invoice (crm#1830)", () => {
  it('is never booked as a cost in one click, with or without a bank row', () => {
    const own = { ...doc({ documentKind: 'other', totals: { subtotal: 120, vatAmount: 30, total: 150 } }), sellerIsOwnCompany: true }
    for (const bank of [BANK, { ...BANK, source: 'matched' as const }, null]) {
      const plan = planOneClick(input({ kind: 'other', reading: own, bank }))
      expect(plan.form).toBeNull()
      expect(plan.reason).toBe('own_invoice')
      expect(plan.lines).toEqual([])
    }
  })
})
