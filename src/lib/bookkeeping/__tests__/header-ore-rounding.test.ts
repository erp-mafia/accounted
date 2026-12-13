/**
 * An invoice whose header total is its rows' total rounded to whole kronor
 * (an import that stores Att betala as the total and folds the öre into the
 * header net), in every verifikat built from it: the registration at issue,
 * the kreditfaktura, the kontantmetoden payment, and the settlement after
 * them. 1510 carries what the customer is asked to pay, revenue and moms are
 * the rows', and the öre between the two go on 3740 without moms.
 *
 * The expected sums are worked out by hand from the two invoices below, not
 * from the builders.
 */
import { describe, it, expect } from 'vitest'
import { roundOre } from '@/lib/money'
import type { CreateJournalEntryLineInput, Invoice, InvoiceItem } from '@/types'
import { buildCreditNoteLines, buildInvoiceCashLines, buildInvoiceRegistrationLines } from '../invoice-lines'
import type { IssueOreRounding } from '../invoice-lines'
import { proposeSendLines } from '../propose-send-lines'

function item(overrides: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id: 'item-1',
    invoice_id: 'inv-1',
    description: 'Konsulttimmar',
    quantity: 1,
    unit: 'st',
    unit_price: 8862,
    line_total: 8862,
    vat_rate: 25,
    vat_amount: 2215.5,
    sort_order: 0,
    created_at: '2026-12-01',
    ...overrides,
  }
}

// Rows: 8 862 net and 2 215,50 moms, together 11 077,50. Header: 11 078 to
// pay, the moms as the rows state it, the 0,50 folded into the net (8 862,50).
function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: 'inv-1',
    invoice_number: '1001',
    invoice_date: '2026-12-01',
    total: 11078,
    total_sek: 11078,
    subtotal: 8862.5,
    subtotal_sek: 8862.5,
    vat_amount: 2215.5,
    vat_amount_sek: 2215.5,
    currency: 'SEK',
    exchange_rate: null,
    vat_treatment: 'standard_25',
    document_type: 'invoice',
    credited_invoice_id: null,
    items: [item()],
    ...overrides,
  } as Invoice
}

// Rounded down. Rows: 3 125 + 5 000 = 8 125 net, 781,25 + 1 250 = 2 031,25
// moms, together 10 156,25. Header: 10 156 to pay, net 8 124,75.
const roundedDown = (overrides: Partial<Invoice> = {}) =>
  invoice({
    total: 10156,
    total_sek: 10156,
    subtotal: 8124.75,
    subtotal_sek: 8124.75,
    vat_amount: 2031.25,
    vat_amount_sek: 2031.25,
    items: [
      item({ unit_price: 3125, line_total: 3125, vat_amount: 781.25 }),
      item({ id: 'item-2', unit_price: 5000, line_total: 5000, vat_amount: 1250, sort_order: 1 }),
    ],
    ...overrides,
  })

/** The kreditfaktura the credit door writes for it: header and rows negated. */
function creditOf(original: Invoice): Invoice {
  return {
    ...original,
    id: 'cr-1',
    invoice_number: `KR-${original.invoice_number}`,
    credited_invoice_id: original.id,
    total: -original.total,
    total_sek: -original.total,
    subtotal: -original.subtotal,
    subtotal_sek: -original.subtotal,
    vat_amount: -original.vat_amount,
    vat_amount_sek: -original.vat_amount,
    items: (original.items ?? []).map((row) => ({
      ...row,
      invoice_id: 'cr-1',
      unit_price: -row.unit_price,
      line_total: -row.line_total,
      vat_amount: -(row.vat_amount ?? 0),
    })),
  } as Invoice
}

const rows = (lines: readonly CreateJournalEntryLineInput[]) =>
  lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])

/** Debit less credit per account, accounts at zero left out. */
function balances(...entries: Array<readonly CreateJournalEntryLineInput[]>): Record<string, number> {
  const out = new Map<string, number>()
  for (const line of entries.flat()) {
    out.set(line.account_number, roundOre((out.get(line.account_number) ?? 0) + line.debit_amount - line.credit_amount))
  }
  return Object.fromEntries([...out].filter(([, balance]) => balance !== 0))
}

/** Debit less credit of one entry: 0 when the engine takes it. */
const offBy = (lines: readonly CreateJournalEntryLineInput[]) =>
  roundOre(lines.reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0))

const register = (inv: Invoice, oreRounding?: IssueOreRounding) =>
  buildInvoiceRegistrationLines(inv, 'aktiebolag', undefined, oreRounding ? { oreRounding } : {})

/** A bank payment on the booked receivable: Dr 1930 / Cr 1510. */
const payment = (amount: number): CreateJournalEntryLineInput[] => [
  { account_number: '1930', debit_amount: amount, credit_amount: 0 },
  { account_number: '1510', debit_amount: 0, credit_amount: amount },
]

describe('the registration of an invoice whose header total is rounded to whole kronor', () => {
  it('rounded up: 1510 the 11 078 to pay, revenue and moms the rows, 3740 credits the 0,50', () => {
    const lines = register(invoice())
    expect(rows(lines)).toEqual([
      ['1510', 11078, 0],
      ['3001', 0, 8862],
      ['2611', 0, 2215.5],
      ['3740', 0, 0.5],
    ])
    expect(offBy(lines)).toBe(0)
  })

  it('rounded down: 1510 the 10 156 to pay, 3740 debits the 0,25', () => {
    const lines = register(roundedDown())
    expect(rows(lines)).toEqual([
      ['1510', 10156, 0],
      ['3001', 0, 8125],
      ['2611', 0, 2031.25],
      ['3740', 0.25, 0],
    ])
    expect(offBy(lines)).toBe(0)
  })

  it('one 3740 line, the same, whatever the invoice or the company says about öresavrundning', () => {
    const expected = rows(register(invoice()))
    expect(expected.filter(([account]) => account === '3740')).toHaveLength(1)
    for (const own of [true, false, null]) {
      for (const company of [{ ore_rounding: true }, { ore_rounding: false }, null]) {
        expect(rows(register(invoice({ ore_rounding: own }), { company }))).toEqual(expected)
      }
    }
  })

  it('several rates: each rate books its own moms, the one gap goes on 3740', () => {
    // 1 000,40 + 250,10 at 25 %, 500 + 60 at 12 %: 1 810,50 under 1 811.
    const lines = register(invoice({
      total: 1811,
      total_sek: 1811,
      subtotal: 1500.9,
      subtotal_sek: 1500.9,
      vat_amount: 310.1,
      vat_amount_sek: 310.1,
      items: [
        item({ unit_price: 1000.4, line_total: 1000.4, vat_amount: 250.1 }),
        item({ id: 'item-2', unit_price: 500, line_total: 500, vat_rate: 12, vat_amount: 60, sort_order: 1 }),
      ],
    }))
    expect(balances(lines)).toEqual({ '1510': 1811, '3001': -1000.4, '2611': -250.1, '3002': -500, '2621': -60, '3740': -0.5 })
  })

  it("a ROT invoice keeps its stated total: 1510 and 1513 share it, the 3740 line is the header's öre only", () => {
    // Rows 3 250 + 812,50 = 4 062,50 under 4 063; the deduction 1 218 is Skatteverket's.
    const lines = register(
      invoice({
        total: 4063,
        total_sek: 4063,
        subtotal: 3250.5,
        subtotal_sek: 3250.5,
        vat_amount: 812.5,
        vat_amount_sek: 812.5,
        deduction_total: 1218,
        items: [item({ unit_price: 3250, line_total: 3250, vat_amount: 812.5, deduction_type: 'rot', deduction_amount: 1218 })],
      }),
      { company: { ore_rounding: true } },
    )
    expect(balances(lines)).toEqual({ '1510': 2845, '1513': 1218, '3001': -3250, '2611': -812.5, '3740': -0.5 })
  })

  it('a header that adds up to its rows books no 3740 line', () => {
    const lines = register(invoice({ total: 11077.5, total_sek: 11077.5, subtotal: 8862, subtotal_sek: 8862 }))
    expect(rows(lines)).toEqual([
      ['1510', 11077.5, 0],
      ['3001', 0, 8862],
      ['2611', 0, 2215.5],
    ])
  })

  it('a header with öre of its own over rows 2 kr lower is off by those 2 kr, rounded at issue or not', () => {
    // 11 079,50 over rows of 11 077,50. A company that rounds asks for 11 080
    // and books the 0,50 of that step; the 2 kr stay unexplained.
    const header = { total: 11079.5, total_sek: 11079.5, subtotal: 8864, subtotal_sek: 8864 }
    for (const ore_rounding of [true, false]) {
      expect(offBy(register(invoice(header), { company: { ore_rounding } }))).toBe(2)
    }
  })
})

describe('a real difference between the header and the rows stays unbalanced, so the engine refuses it', () => {
  it.each([
    ['a krona or more off', { total: 11079, total_sek: 11079, subtotal: 8863.5, subtotal_sek: 8863.5 }, 1.5],
    // 11 077,50 rounds to 11 078, never to 11 077.
    ['the wrong way round', { total: 11077, total_sek: 11077, subtotal: 8861.5, subtotal_sek: 8861.5 }, -0.5],
    ['off by öre, not to whole kronor', { total: 11077.9, total_sek: 11077.9, subtotal: 8862.4, subtotal_sek: 8862.4 }, 0.4],
    // The öre sit in the moms, so they are no rounding of the amount to pay.
    ['the moms differs from the rows', { subtotal: 8862, subtotal_sek: 8862, vat_amount: 2216, vat_amount_sek: 2216 }, 0.5],
  ])('%s', (_name, header, off) => {
    const lines = register(invoice(header as Partial<Invoice>), { company: { ore_rounding: false } })
    expect(lines.some((l) => l.account_number === '3740')).toBe(false)
    expect(offBy(lines)).toBe(off)
  })

  it('öresavrundning is for kronor: a whole euro total over rows with cents gets no 3740 line', () => {
    const lines = register(invoice({ currency: 'EUR', exchange_rate: 11, total_sek: 121858, subtotal_sek: 97487.5, vat_amount_sek: 24370.5 }))
    expect(lines.some((l) => l.account_number === '3740')).toBe(false)
  })
})

describe('1510 ends at zero', () => {
  it.each([
    ['rounded up', invoice(), 11078],
    ['rounded down', roundedDown(), 10156],
  ])('paid in full or in parts (%s)', (_name, inv, toPay) => {
    const issued = register(inv)
    expect(balances(issued, payment(toPay))['1510']).toBeUndefined()
    expect(balances(issued, payment(5000), payment(toPay - 5000))['1510']).toBeUndefined()
  })

  it.each([
    ['rounded up', invoice()],
    ['rounded down', roundedDown()],
  ])('credited in full: the pair nets to zero on every account (%s)', (_name, inv) => {
    const credited = buildCreditNoteLines(creditOf(inv), 'aktiebolag', 'A-1')
    expect(offBy(credited)).toBe(0)
    expect(credited.filter((l) => l.account_number === '3740')).toHaveLength(1)
    expect(balances(register(inv), credited)).toEqual({})
  })

  it('the credit of one rounded up: Cr 1510 11 078 and Dr 3740 0,50 against the rows', () => {
    expect(balances(buildCreditNoteLines(creditOf(invoice()), 'aktiebolag', 'A-1'))).toEqual({
      '1510': -11078,
      '3001': 8862,
      '2611': 2215.5,
      '3740': 0.5,
    })
  })

  it("an original whose own verifikat carries the rows' total is credited with exactly that, and no 3740 line", () => {
    // Issued in another system with 1510 at 11 077,50: what its verifikat
    // booked beyond the total is -0,50 (creditNoteIssueOre).
    const lines = buildCreditNoteLines(creditOf(invoice()), 'aktiebolag', 'A-1', { oreRounding: { mirror: -0.5 } })
    expect(rows(lines)).toEqual([
      ['3001', 8862, 0],
      ['2611', 2215.5, 0],
      ['1510', 0, 11077.5],
    ])
  })

  it('a credited ROT invoice: 1510, 1513 and 3740 all take back what the registration booked', () => {
    const rot = invoice({
      total: 4063,
      total_sek: 4063,
      subtotal: 3250.5,
      subtotal_sek: 3250.5,
      vat_amount: 812.5,
      vat_amount_sek: 812.5,
      deduction_total: 1218,
      items: [item({ unit_price: 3250, line_total: 3250, vat_amount: 812.5, deduction_type: 'rot', deduction_amount: 1218 })],
    })
    expect(balances(register(rot), buildCreditNoteLines(creditOf(rot), 'aktiebolag', 'A-1'))).toEqual({})
  })

  it('a credit whose header is off its rows by a real amount follows the rows, as before', () => {
    const odd = creditOf(invoice({ total: 11080, total_sek: 11080, subtotal: 8864.5, subtotal_sek: 8864.5 }))
    const lines = buildCreditNoteLines(odd, 'aktiebolag', 'A-1')
    expect(balances(lines)).toEqual({ '1510': -11077.5, '3001': 8862, '2611': 2215.5 })
  })
})

describe('kontantmetoden: the payment of the same invoice books the same öre', () => {
  it('3740 is the same on the payment entry as on the registration', () => {
    for (const inv of [invoice(), roundedDown()]) {
      const { lines } = buildInvoiceCashLines(inv, 'aktiebolag', undefined, '1930')
      const registered = balances(register(inv))
      expect(balances(lines)).toEqual({ ...Object.fromEntries(Object.entries(registered).filter(([a]) => a !== '1510')), '1930': registered['1510'] })
    }
  })

  it("the two ROT/RUT steps: the customer's payment carries the header's öre, and its credit takes it back", () => {
    // Rows 4 062,50, the deduction 1 218: the customer pays 2 845 and owes
    // 2 844,50 by the rows. Skatteverket's 1 218 is booked at its payout.
    const rot = invoice({
      total: 4063,
      total_sek: 4063,
      subtotal: 3250.5,
      subtotal_sek: 3250.5,
      vat_amount: 812.5,
      vat_amount_sek: 812.5,
      deduction_total: 1218,
      items: [item({ unit_price: 3250, line_total: 3250, vat_amount: 812.5, deduction_type: 'rot', deduction_amount: 1218 })],
    })
    const { lines } = buildInvoiceCashLines(rot, 'aktiebolag', undefined, '1930', undefined, undefined, { deferDeductionShare: true })
    expect(offBy(lines)).toBe(0)
    const paid = balances(lines)
    expect(paid['1930']).toBe(2845)
    expect(paid['3740']).toBe(-0.5)
    expect(roundOre(paid['3001']! + paid['2611']!)).toBe(-2844.5)
    // Credited before any payout: the customer is owed the 2 845 back.
    const credited = buildCreditNoteLines(creditOf(rot), 'aktiebolag', 'A-1', { deductionBookedSek: 0 })
    expect(balances(lines, credited)).toEqual({ '1930': 2845, '1510': -2845 })
  })
})

describe('the send preview shows the lines the issue books', () => {
  it.each([
    ['rounded up', invoice()],
    ['rounded down', roundedDown()],
    ['a kreditfaktura', creditOf(invoice())],
  ])('%s', (_name, inv) => {
    const proposed = proposeSendLines({ invoice: inv, entityType: 'aktiebolag', oreRounding: { company: { ore_rounding: true } } })
    const booked = inv.credited_invoice_id ? buildCreditNoteLines(inv, 'aktiebolag') : register(inv)
    expect(proposed.map((l) => [l.account_number, Number(l.debit_amount || 0), Number(l.credit_amount || 0)])).toEqual(rows(booked))
    expect(proposed.filter((l) => l.account_number === '3740')).toHaveLength(1)
  })
})
