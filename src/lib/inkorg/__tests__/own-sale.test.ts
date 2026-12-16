import { describe, expect, it } from 'vitest'
import type { ExtractedInvoiceLineItem, InvoiceExtractionResult, VatBreakdownItem } from '@/types'
import { ownSaleBooking } from '../own-sale'
import { reading } from './fixtures'

const AB = { vatRegistered: true, entityType: 'aktiebolag' as const }

function line(description: string, lineTotal: number, vatRate: number | null = 25): ExtractedInvoiceLineItem {
  return { description, quantity: 1, unitPrice: lineTotal, lineTotal, vatRate, accountSuggestion: null }
}

/** An own invoice as the Inkorg holds it once the seller is the company: no seller, its number, date and rows. */
function ownInvoice(
  lineItems: ExtractedInvoiceLineItem[],
  totals: Partial<InvoiceExtractionResult['totals']>,
  invoice: Partial<InvoiceExtractionResult['invoice']> = {},
  vatBreakdown: VatBreakdownItem[] = [],
): InvoiceExtractionResult {
  return {
    ...reading({ documentKind: 'other', totals, invoice: { invoiceNumber: '553', invoiceDate: '2026-12-01', ...invoice } }),
    ownCreditNote: false,
    lineItems,
    vatBreakdown,
  }
}

function balance(lines: { debit_amount: number; credit_amount: number }[]): number {
  return Math.round(lines.reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0) * 100)
}

const twoRates = (breakdown: VatBreakdownItem[]) =>
  ownInvoice([line('Rum', 1000, 12), line('Konferens', 2000, 25)], { subtotal: 3000, vatAmount: 620, total: 3620 }, {}, breakdown)

describe('ownSaleBooking', () => {
  it('books the sale against kundfordringar as an invoice issued here books it, on the invoice date', () => {
    const sale = ownSaleBooking(ownInvoice([line('Konsulttimmar', 10000)], { subtotal: 10000, vatAmount: 2500, total: 12500 }), AB)
    expect(sale.invoiceNumber).toBe('553')
    expect(sale.invoiceDate).toBe('2026-12-01')
    expect(sale.description).toBe('Kundfaktura 553')
    expect(sale.lines).toEqual([
      { account_number: '1510', debit_amount: 12500, credit_amount: 0, description: 'Faktura 553' },
      { account_number: '3001', debit_amount: 0, credit_amount: 10000, description: 'Försäljning faktura 553' },
      { account_number: '2611', debit_amount: 0, credit_amount: 2500, description: 'Utgående moms 25% faktura 553' },
    ])
  })

  it('books each sats on its own revenue and moms account, at the moms its specification states', () => {
    const sale = ownSaleBooking(
      twoRates([
        { rate: 12, base: 1000, amount: 120 },
        { rate: 25, base: 2000, amount: 500 },
      ]),
      AB,
    )
    expect(sale.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1510', 3620, 0],
      ['3002', 0, 1000],
      ['2621', 0, 120],
      ['3001', 0, 2000],
      ['2611', 0, 500],
    ])
  })

  it('takes the moms on each base for several satser without a specification only when it sums to the moms total', () => {
    expect(ownSaleBooking(twoRates([]), AB).lines.map((l) => [l.account_number, l.credit_amount])).toEqual([
      ['1510', 0],
      ['3002', 1000],
      ['2621', 120],
      ['3001', 2000],
      ['2611', 500],
    ])
    const off = ownInvoice([line('Rum', 1000, 12), line('Konferens', 2000, 25)], { subtotal: 3000, vatAmount: 610, total: 3610 })
    expect(ownSaleBooking(off, AB).lines).toEqual([])
  })

  it('proposes nothing for a moms specification that does not fit the rows', () => {
    // A specification that does not sum to the moms total.
    expect(
      ownSaleBooking(
        twoRates([
          { rate: 12, base: 1000, amount: 120 },
          { rate: 25, base: 2000, amount: 490 },
        ]),
        AB,
      ).lines,
    ).toEqual([])
  })

  it('books the öre of a total rounded to whole kronor on 3740, with 1510 at the rounded total', () => {
    const sale = ownSaleBooking(ownInvoice([line('Varor', 999.8)], { subtotal: 999.8, vatAmount: 249.95, total: 1250 }), AB)
    expect(balance(sale.lines)).toBe(0)
    expect(sale.lines.find((l) => l.account_number === '1510')?.debit_amount).toBe(1250)
    expect(sale.lines.find((l) => l.account_number === '2611')?.credit_amount).toBe(249.95)
    expect(sale.lines.find((l) => l.account_number === '3740')?.credit_amount).toBe(0.25)
  })

  it('books the moms the document states, one öre off the moms on its net', () => {
    const sale = ownSaleBooking(ownInvoice([line('Tjänst', 100.02)], { subtotal: 100.02, vatAmount: 25.01, total: 125.03 }), AB)
    expect(sale.lines.find((l) => l.account_number === '2611')?.credit_amount).toBe(25.01)
    expect(balance(sale.lines)).toBe(0)
  })

  it('reads one row off the totals when no lines were read, at the sats the moms is of the net', () => {
    const sale = ownSaleBooking(ownInvoice([], { vatAmount: 120, total: 1120 }), AB)
    expect(sale.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1510', 1120, 0],
      ['3002', 0, 1000],
      ['2621', 0, 120],
    ])
  })

  it('proposes nothing from totals whose moms fits no one sats, or with no moms read', () => {
    expect(ownSaleBooking(ownInvoice([], { vatAmount: 100, total: 1100 }), AB).lines).toEqual([])
    expect(ownSaleBooking(ownInvoice([], { total: 1100 }), AB).lines).toEqual([])
  })

  it('never puts a moms of its own in place of the one the document states', () => {
    // Moms of zero beside rows read without a sats: no 25 % is assumed.
    expect(ownSaleBooking(ownInvoice([line('Hyra', 1000, null)], { vatAmount: 0, total: 1000 }), AB).lines).toEqual([])
    // A 12 % invoice whose rows carry no sats.
    expect(ownSaleBooking(ownInvoice([line('Rum', 1000, null)], { subtotal: 1000, vatAmount: 120, total: 1120 }), AB).lines).toEqual([])
    // A stated moms that is no 25 % of the net.
    expect(ownSaleBooking(ownInvoice([line('Tjänst', 1000)], { subtotal: 1000, vatAmount: 260, total: 1260 }), AB).lines).toEqual([])
    expect(ownSaleBooking(ownInvoice([line('Tjänst', 60.12)], { subtotal: 60.12, vatAmount: 15.06, total: 75 }), AB).lines).toEqual([])
  })

  it('proposes nothing when the rows and the moms do not tie to the total', () => {
    expect(ownSaleBooking(ownInvoice([line('Tjänst', 1000)], { subtotal: 1000, vatAmount: 250, total: 1300 }), AB).lines).toEqual([])
  })

  it('proposes nothing for a row below zero: a ROT or RUT deduction books on 1513, not as a sale', () => {
    const rot = ownInvoice([line('Arbete', 10000), line('ROT-avdrag', -3750, 0)], { subtotal: 10000, vatAmount: 2500, total: 8750 })
    expect(ownSaleBooking(rot, AB).lines).toEqual([])
    // A company that is not momsregistrerad: a deduction line that would sum to the total with the rest.
    const folded = ownInvoice([line('Arbete', 1000, 0), line('Avdrag', -200, 0)], { subtotal: 800, vatAmount: 0, total: 800 })
    expect(ownSaleBooking(folded, { vatRegistered: false, entityType: 'aktiebolag' }).lines).toEqual([])
  })

  it('proposes nothing for a line below zero inside a sats: a förskott already invoiced books on 2420, and a rabatt cannot be told from it', () => {
    const forskott = ownInvoice([line('Arbete', 10000), line('Avgår förskottsfaktura', -4000)], { subtotal: 6000, vatAmount: 1500, total: 7500 })
    expect(ownSaleBooking(forskott, AB).lines).toEqual([])
  })

  it('holds the read lines of a company that is not momsregistrerad to the document\'s net and total', () => {
    const notRegistered = { vatRegistered: false, entityType: 'enskild_firma' as const }
    // A deduction not read as a line: the lines are more than the total.
    expect(ownSaleBooking(ownInvoice([line('Arbete', 1000, 0)], { total: 800 }), notRegistered).lines).toEqual([])
    expect(ownSaleBooking(ownInvoice([line('Arbete', 1000, 0), line('RUT-avdrag', 200, 0)], { total: 800 }), notRegistered).lines).toEqual([])
    // Lines that do not sum to the net the document states.
    expect(ownSaleBooking(ownInvoice([line('A', 600, 0), line('B', 400, 0)], { subtotal: 800, total: 800 }), notRegistered).lines).toEqual([])
    // Lines that sum to the stated net, the total rounded to whole kronor: the öre on 3740.
    const rounded = ownInvoice([line('Tjänst', 999.6, 0)], { subtotal: 999.6, vatAmount: 0, total: 1000 })
    expect(ownSaleBooking(rounded, notRegistered).lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1510', 1000, 0],
      ['3100', 0, 999.6],
      ['3740', 0, 0.4],
    ])
  })

  it('proposes nothing for a reading made the company\'s own before it was written down whether it is a credit note', () => {
    const { ownCreditNote: _unknown, ...before } = ownInvoice([line('Tjänst', 1000)], { subtotal: 1000, vatAmount: 250, total: 1250 })
    expect(ownSaleBooking(before, AB).lines).toEqual([])
  })

  it('leaves the revenue account of a 0 % row for the person: export, EU, omvänd and momsfri each have their own ruta', () => {
    const sale = ownSaleBooking(ownInvoice([line('Konsult EU', 5000, 0)], { subtotal: 5000, vatAmount: 0, total: 5000 }), AB)
    expect(sale.lines).toEqual([
      { account_number: '1510', debit_amount: 5000, credit_amount: 0, description: 'Faktura 553' },
      { account_number: '', debit_amount: 0, credit_amount: 5000, description: 'Försäljning faktura 553' },
    ])
  })

  it('books a company that is not momsregistrerad on its momsfri sales account, by legal form', () => {
    const doc = ownInvoice([line('Tjänst', 1000, 0)], { subtotal: 1000, vatAmount: 0, total: 1000 })
    expect(ownSaleBooking(doc, { vatRegistered: false, entityType: 'aktiebolag' }).lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1510', 1000, 0],
      ['3004', 0, 1000],
    ])
    expect(ownSaleBooking(doc, { vatRegistered: false, entityType: 'enskild_firma' }).lines[1].account_number).toBe('3100')
  })

  it('proposes nothing when a company that is not momsregistrerad states moms: it is owed to the state, never revenue', () => {
    const doc = ownInvoice([line('Tjänst', 800)], { subtotal: 800, vatAmount: 200, total: 1000 })
    expect(ownSaleBooking(doc, { vatRegistered: false, entityType: 'aktiebolag' }).lines).toEqual([])
  })

  it('gives a foreign-currency invoice its accounts without amounts: the kronor are typed', () => {
    const sale = ownSaleBooking(ownInvoice([line('Consulting', 1000)], { subtotal: 1000, vatAmount: 250, total: 1250 }, { currency: 'EUR' }), AB)
    expect(sale.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1510', 0, 0],
      ['3001', 0, 0],
      ['2611', 0, 0],
    ])
  })

  it('proposes nothing for a credit note, an empty reading or an unknown legal form', () => {
    expect(ownSaleBooking(ownInvoice([line('Kredit', -1000)], { subtotal: -1000, vatAmount: -250, total: -1250 }), AB).lines).toEqual([])
    // A credit note printed with positive amounts names the invoice it credits.
    const printedPositive = ownInvoice([line('Kredit', 1000)], { subtotal: 1000, vatAmount: 250, total: 1250 }, { creditedInvoiceNumber: '550' })
    expect(ownSaleBooking(printedPositive, AB).lines).toEqual([])
    expect(ownSaleBooking(null, AB)).toEqual({ invoiceNumber: '', invoiceDate: null, description: 'Kundfaktura', lines: [] })
    const doc = ownInvoice([line('Tjänst', 1000)], { subtotal: 1000, vatAmount: 250, total: 1250 })
    expect(ownSaleBooking(doc, { vatRegistered: true, entityType: null }).lines).toEqual([])
  })

  it('proposes nothing when the moms specification names other satser than the rows read off the totals', () => {
    // 600 at 25 % and 1 300 at 6 %: the moms total is 12 % of the whole net, which is no sats on the document.
    const mixed = ownInvoice([], { subtotal: 1900, vatAmount: 228, total: 2128 }, {}, [
      { rate: 25, base: 600, amount: 150 },
      { rate: 6, base: 1300, amount: 78 },
    ])
    expect(ownSaleBooking(mixed, AB).lines).toEqual([])
    // 1 200 at 25 % and 1 300 at 0 %: likewise 12 % of the whole net.
    const withExempt = ownInvoice([], { subtotal: 2500, vatAmount: 300, total: 2800 }, {}, [
      { rate: 25, base: 1200, amount: 300 },
      { rate: 0, base: 1300, amount: 0 },
    ])
    expect(ownSaleBooking(withExempt, AB).lines).toEqual([])
    // One sats on both sides, but the specification's moms is not the moms total.
    const offByTen = ownInvoice([line('Tjänst', 1000)], { subtotal: 1000, vatAmount: 250, total: 1250 }, {}, [{ rate: 25, base: 1000, amount: 240 }])
    expect(ownSaleBooking(offByTen, AB).lines).toEqual([])
    // The same sats on both sides: the proposal stands, also beside a line of the specification with nothing on it.
    const fits = ownInvoice([line('Tjänst', 1000)], { subtotal: 1000, vatAmount: 250, total: 1250 }, {}, [
      { rate: 25, base: 1000, amount: 250 },
      { rate: 12, base: 0, amount: 0 },
    ])
    expect(ownSaleBooking(fits, AB).lines.map((l) => l.account_number)).toEqual(['1510', '3001', '2611'])
    // One sats printed on two lines, goods and services.
    const twoLines = ownInvoice([line('Varor', 600), line('Tjänst', 400)], { subtotal: 1000, vatAmount: 250, total: 1250 }, {}, [
      { rate: 25, base: 600, amount: 150 },
      { rate: 25, base: 400, amount: 100 },
    ])
    expect(ownSaleBooking(twoLines, AB).lines.map((l) => [l.account_number, l.credit_amount])).toEqual([
      ['1510', 0],
      ['3001', 1000],
      ['2611', 250],
    ])
  })

  it('proposes nothing when the specification carries moms at a sats that could not be read', () => {
    const unread = [
      { rate: null, base: 1000, amount: 120 },
      { rate: null, base: 2000, amount: 500 },
    ] as unknown as VatBreakdownItem[]
    expect(ownSaleBooking(twoRates(unread), AB).lines).toEqual([])
  })

  it('proposes nothing for a company that is not momsregistrerad whose specification names a sats without a moms read', () => {
    const doc = ownInvoice([], { total: 1000 }, {}, [{ rate: 25, base: 800, amount: null }] as unknown as VatBreakdownItem[])
    expect(ownSaleBooking(doc, { vatRegistered: false, entityType: 'aktiebolag' }).lines).toEqual([])
    // A line with nothing on it states no moms.
    const empty = ownInvoice([], { total: 1000 }, {}, [{ rate: 25, base: 0, amount: 0 }])
    expect(ownSaleBooking(empty, { vatRegistered: false, entityType: 'aktiebolag' }).lines.map((l) => l.account_number)).toEqual(['1510', '3004'])
  })

  it('books a document without moms read off its totals at its stated net, the rounding to whole kronor on 3740', () => {
    const doc = ownInvoice([], { subtotal: 999.6, vatAmount: 0, total: 1000 })
    const sale = ownSaleBooking(doc, { vatRegistered: false, entityType: 'aktiebolag' })
    expect(sale.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1510', 1000, 0],
      ['3004', 0, 999.6],
      ['3740', 0, 0.4],
    ])
  })

  it('proposes nothing for a credit note the reader took for one before it became the company\'s own', () => {
    const doc = { ...ownInvoice([line('Tjänst', 1000)], { subtotal: 1000, vatAmount: 250, total: 1250 }), ownCreditNote: true }
    expect(ownSaleBooking(doc, AB).lines).toEqual([])
  })

  it('texts without a number when the invoice has none', () => {
    const sale = ownSaleBooking(ownInvoice([line('Tjänst', 100)], { subtotal: 100, vatAmount: 25, total: 125 }, { invoiceNumber: null }), AB)
    expect(sale.description).toBe('Kundfaktura')
    expect(sale.lines.map((l) => l.description)).toEqual(['Faktura', 'Försäljning faktura', 'Utgående moms 25% faktura'])
  })
})
