/**
 * Kontantmetoden bank match, öresavrundning (cash-bank-match-ore): the cash
 * entry books 1930 at what arrived on the bank row and the sub-krona gap to
 * the customer share on 3740, so 1930 follows the bank statement. Revenue
 * and moms stay on the invoice amounts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CreateJournalEntryInput, CreateJournalEntryLineInput, Invoice, InvoiceItem } from '@/types'

vi.mock('../engine', () => ({
  findFiscalPeriod: vi.fn().mockResolvedValue('period-1'),
  createJournalEntry: vi.fn().mockImplementation(
    async (_supabase: unknown, _companyId: string, _userId: string, input: CreateJournalEntryInput) => ({
      id: 'entry-1',
      ...input,
    }),
  ),
}))

const { createJournalEntry } = await import('../engine')
const mockedCreateEntry = vi.mocked(createJournalEntry)
const { buildInvoiceCashLines, invoiceCashBankSek } = await import('../invoice-lines')
const { createInvoiceCashEntry } = await import('../invoice-entries')

function item(overrides: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id: 'item-1',
    invoice_id: 'inv-1',
    description: 'Konsulttjänst',
    quantity: 1,
    unit: 'st',
    unit_price: 987.65,
    line_total: 987.65,
    vat_rate: 25,
    vat_amount: 246.91,
    sort_order: 0,
    created_at: '2026-09-01',
    ...overrides,
  }
}

// 987,65 + 246,91 moms = 1 234,56.
function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: 'inv-1',
    invoice_number: '2026-042',
    total: 1234.56,
    total_sek: null,
    subtotal: 987.65,
    subtotal_sek: null,
    vat_amount: 246.91,
    vat_amount_sek: null,
    currency: 'SEK',
    exchange_rate: null,
    vat_treatment: 'standard_25',
    items: [item()],
    ...overrides,
  } as Invoice
}

const rows = (lines: CreateJournalEntryLineInput[]) =>
  lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])

function balances(lines: CreateJournalEntryLineInput[]): boolean {
  const debit = lines.reduce((s, l) => s + l.debit_amount, 0)
  const credit = lines.reduce((s, l) => s + l.credit_amount, 0)
  return Math.round((debit - credit) * 100) === 0 && debit > 0
}

describe('buildInvoiceCashLines paid with the "Att betala" the invoice states', () => {
  const paid = (row: Invoice, company: { ore_rounding: boolean } | null, knownBankSek?: number) =>
    rows(buildInvoiceCashLines(row, 'aktiebolag', undefined, '1930', knownBankSek, undefined, { oreRounding: { company } }).lines)
  const exact = rows(buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930').lines)
  const rounded = [['1930', 1235, 0], ['3001', 0, 987.65], ['2611', 0, 246.91], ['3740', 0, 0.44]]

  it("rounds by the invoice's own setting, else the company's, else by default", () => {
    expect(paid(invoice(), null)).toEqual(rounded)
    expect(paid(invoice(), { ore_rounding: true })).toEqual(rounded)
    expect(paid(invoice(), { ore_rounding: false })).toEqual(exact)
    expect(paid(invoice({ ore_rounding: false }), { ore_rounding: true })).toEqual(exact)
    expect(paid(invoice({ ore_rounding: true }), { ore_rounding: false })).toEqual(rounded)
  })

  it('a known bank amount wins over what the invoice states', () => {
    expect(paid(invoice(), null, 1234.56)).toEqual(exact)
    expect(paid(invoice(), null, 1234)).toEqual([['1930', 1234, 0], ['3001', 0, 987.65], ['2611', 0, 246.91], ['3740', 0.56, 0]])
  })

  it("a received självfaktura is paid as the buyer's document states it", () => {
    expect(paid(invoice({ is_self_billed: true }), null)).toEqual(exact)
    expect(paid(invoice({ is_self_billed: true }), null, 1235)).toEqual(rounded)
  })

  it('a foreign invoice is paid at its own amount', () => {
    const eur = invoice({
      currency: 'EUR', exchange_rate: 11.5, total: 125.5, subtotal: 100.4, vat_amount: 25.1,
      items: [item({ unit_price: 100.4, line_total: 100.4, vat_amount: 25.1 })],
    })
    expect(paid(eur, null)).toEqual(rows(buildInvoiceCashLines(eur, 'aktiebolag', undefined, '1930').lines))
  })
})

describe('buildInvoiceCashLines with a known bank amount', () => {
  it('paid over (1 235 on 1 234,56): 1930 takes the bank, 3740 credits the 0,44', () => {
    const { lines } = buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', 1235)
    expect(rows(lines)).toEqual([
      ['1930', 1235, 0],
      ['3001', 0, 987.65],
      ['2611', 0, 246.91],
      ['3740', 0, 0.44],
    ])
    expect(balances(lines)).toBe(true)
  })

  it('paid short (1 234 on 1 234,56): 1930 takes the bank, 3740 debits the 0,56', () => {
    const { lines } = buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', 1234)
    expect(rows(lines)).toEqual([
      ['1930', 1234, 0],
      ['3001', 0, 987.65],
      ['2611', 0, 246.91],
      ['3740', 0.56, 0],
    ])
    expect(balances(lines)).toBe(true)
  })

  it('exact payment: the entry is the one without a bank amount, no 3740', () => {
    const exact = buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', 1234.56)
    expect(exact.lines).toEqual(buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930').lines)
    expect(exact.lines.some((l) => l.account_number === '3740')).toBe(false)
  })

  it('a gap of a krona or more is never rounding: the customer share is booked as before', () => {
    const before = buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930').lines
    expect(buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', 1233.56).lines).toEqual(before)
    expect(buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', 1236).lines).toEqual(before)
  })

  it('a foreign invoice without a bank amount books the customer share at the invoice rate', () => {
    const eur = invoice({
      currency: 'EUR',
      exchange_rate: 11.5,
      total: 125,
      subtotal: 100,
      vat_amount: 25,
      items: [item({ unit_price: 100, line_total: 100, vat_amount: 25 })],
    })
    expect(rows(buildInvoiceCashLines(eur, 'aktiebolag', undefined, '1930').lines)).toEqual([
      ['1930', 1437.5, 0],
      ['3001', 0, 1150],
      ['2611', 0, 287.5],
    ])
  })

  it('ROT: the customer share is what is owed, 1513 and the credits stay put', () => {
    // 1 002 labor + 250,50 moms = 1 252,50; ROT 30 % = 375,75; share 876,75.
    // Saved before the whole-krona rule: the stored öre amount is what books.
    const rot = invoice({
      total: 1252.5,
      subtotal: 1002,
      vat_amount: 250.5,
      deduction_total: 375.75,
      items: [
        item({ unit_price: 1002, line_total: 1002, vat_amount: 250.5, deduction_type: 'rot', deduction_amount: 375.75 }),
      ],
    })
    const before = buildInvoiceCashLines(rot, 'aktiebolag', undefined, '1930').lines
    expect(before[0]).toMatchObject({ account_number: '1930', debit_amount: 876.75 })

    const { lines } = buildInvoiceCashLines(rot, 'aktiebolag', undefined, '1930', 877)
    expect(rows(lines)).toEqual([
      ['1930', 877, 0],
      ['1513', 375.75, 0],
      ['3001', 0, 1002],
      ['2611', 0, 250.5],
      ['3740', 0, 0.25],
    ])
    expect(balances(lines)).toBe(true)
  })

  it('the 3740 line carries the invoice bag like the other legs', () => {
    const tagged = invoice({ default_dimensions: { '6': 'P1' } })
    const { lines } = buildInvoiceCashLines(tagged, 'aktiebolag', undefined, '1930', 1235)
    expect(lines.find((l) => l.account_number === '3740')?.dimensions).toEqual({ '6': 'P1' })
  })
})

describe('invoiceCashBankSek', () => {
  it('is the SEK row amount, undefined for a foreign or missing row', () => {
    expect(invoiceCashBankSek({ amount: 1235, currency: 'SEK' })).toBe(1235)
    expect(invoiceCashBankSek({ amount: 107.39, currency: 'EUR' })).toBeUndefined()
    expect(invoiceCashBankSek(undefined)).toBeUndefined()
  })
})

describe('createInvoiceCashEntry books the bank row it is matched to', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const tx = { id: 'tx-1', cash_account_id: null, date: '2026-09-15', amount: 1235, currency: 'SEK' as const }

  it('a SEK bank row: 1930 is the row amount, 3740 the gap', async () => {
    await createInvoiceCashEntry(
      null as never, 'company-1', 'user-1', invoice(), '2026-09-15', 'aktiebolag', undefined, '1930', tx,
    )
    const input = mockedCreateEntry.mock.calls[0][3]
    expect(input.source_type).toBe('invoice_cash_payment')
    expect(rows(input.lines)).toEqual([
      ['1930', 1235, 0],
      ['3001', 0, 987.65],
      ['2611', 0, 246.91],
      ['3740', 0, 0.44],
    ])
  })

  it('no bank row (mark-paid): the customer share, no 3740', async () => {
    await createInvoiceCashEntry(null as never, 'company-1', 'user-1', invoice(), '2026-09-15', 'aktiebolag', undefined, '1930')
    const input = mockedCreateEntry.mock.calls[0][3]
    expect(input.lines[0]).toMatchObject({ account_number: '1930', debit_amount: 1234.56 })
    expect(input.lines.some((l) => l.account_number === '3740')).toBe(false)
  })
})

describe('buildInvoiceCashLines with an overpayment account (crm#253)', () => {
  it('3740: 1930 takes the bank row, revenue and moms stay on the invoice, 3740 credits the excess', () => {
    const { lines } = buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', 1240, '3740')
    expect(rows(lines)).toEqual([
      ['1930', 1240, 0],
      ['3001', 0, 987.65],
      ['2611', 0, 246.91],
      ['3740', 0, 5.44],
    ])
    expect(balances(lines)).toBe(true)
  })

  it('2420: any excess as an advance from the customer', () => {
    const { lines } = buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', 2000, '2420')
    expect(rows(lines)).toContainEqual(['1930', 2000, 0])
    expect(rows(lines)).toContainEqual(['2420', 0, 765.44])
    expect(balances(lines)).toBe(true)
  })

  it('without an account, or 3740 at the cap, books the customer share as before', () => {
    for (const account of [undefined, '3740']) {
      const { lines } = buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', 1244.56, account)
      expect(rows(lines)[0]).toEqual(['1930', 1234.56, 0])
      expect(lines.map((l) => l.account_number)).not.toContain('2420')
      expect(balances(lines)).toBe(true)
    }
  })
})

// crm#1364: the customer paid 1 234,56 by card, the payment provider paid out
// 1 210,87 and kept 23,69. Revenue and moms are booked on what the customer
// paid; the payout on 1930 and the fee on 6570, with no VAT.
describe('buildInvoiceCashLines with a payment fee account (crm#1364)', () => {
  it('6570: 1930 takes the payout, revenue and moms stay on the invoice, 6570 debits the fee', () => {
    const { lines } = buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', 1210.87, undefined, { feeAccount: '6570' })
    expect(rows(lines)).toEqual([
      ['1930', 1210.87, 0],
      ['3001', 0, 987.65],
      ['2611', 0, 246.91],
      ['6570', 23.69, 0],
    ])
    expect(lines.some((l) => l.account_number.startsWith('264'))).toBe(false)
    expect(balances(lines)).toBe(true)
  })

  it('without the account, or with a gap of a tenth or more, books the customer share as before', () => {
    for (const [bank, account] of [[1210.87, undefined], [1100, '6570']] as const) {
      const { lines } = buildInvoiceCashLines(invoice(), 'aktiebolag', undefined, '1930', bank, undefined, { feeAccount: account })
      expect(rows(lines)[0]).toEqual(['1930', 1234.56, 0])
      expect(lines.map((l) => l.account_number)).not.toContain('6570')
      expect(balances(lines)).toBe(true)
    }
  })

  it('createInvoiceCashEntry books the fee with the matched row', async () => {
    vi.clearAllMocks()
    const tx = { id: 'tx-1', cash_account_id: null, date: '2026-09-15', amount: 1210.87, currency: 'SEK' as const }
    await createInvoiceCashEntry(
      null as never, 'company-1', 'user-1', invoice(), '2026-09-15', 'aktiebolag', undefined, '1930', tx,
      undefined, undefined, { feeAccount: '6570' },
    )
    const input = mockedCreateEntry.mock.calls[0][3]
    expect(rows(input.lines)).toContainEqual(['1930', 1210.87, 0])
    expect(rows(input.lines)).toContainEqual(['6570', 23.69, 0])
    expect(balances(input.lines)).toBe(true)
  })
})

// crm#1364 with #73: a kontantmetod ROT invoice of 10 000 (8 000 + 2 000
// moms) with a 3 000 deduction. The customer owes 7 000 and paid it by card;
// the provider paid out 6 800 and kept 200. The fee is a shortfall of the
// customer's payment only: it is measured against the customer share, and
// Skatteverket's 3 000 (1513 in one step, the payout's second step in two)
// is untouched.
describe('buildInvoiceCashLines: a ROT invoice paid out net of a payment fee', () => {
  const rot = () =>
    invoice({
      total: 10000,
      subtotal: 8000,
      vat_amount: 2000,
      deduction_total: 3000,
      items: [
        item({ unit_price: 8000, line_total: 8000, vat_amount: 2000, deduction_type: 'rot', deduction_amount: 3000 }),
      ],
    })

  it('two steps: the customer share books net of the fee, Skatteverket\'s share waits for the payout', () => {
    const { lines } = buildInvoiceCashLines(rot(), 'aktiebolag', undefined, '1930', 6800, undefined, {
      deferDeductionShare: true,
      feeAccount: '6570',
    })
    expect(rows(lines)).toEqual([
      ['1930', 6800, 0],
      ['3001', 0, 5600],
      ['2611', 0, 1400],
      ['6570', 200, 0],
    ])
    expect(balances(lines)).toBe(true)
  })

  it('one step: 1513 keeps the whole deduction and the fee comes off the bank leg only', () => {
    const { lines } = buildInvoiceCashLines(rot(), 'aktiebolag', undefined, '1930', 6800, undefined, {
      feeAccount: '6570',
    })
    expect(rows(lines)).toEqual([
      ['1930', 6800, 0],
      ['1513', 3000, 0],
      ['3001', 0, 8000],
      ['2611', 0, 2000],
      ['6570', 200, 0],
    ])
    expect(balances(lines)).toBe(true)
  })

  it('the fee cap is a tenth of the customer share, not of the gross invoice', () => {
    // 700 short of 7 000 is a tenth: a partial payment, never a fee.
    const { lines } = buildInvoiceCashLines(rot(), 'aktiebolag', undefined, '1930', 6300, undefined, {
      deferDeductionShare: true,
      feeAccount: '6570',
    })
    expect(rows(lines)[0]).toEqual(['1930', 7000, 0])
    expect(lines.map((l) => l.account_number)).not.toContain('6570')
    expect(balances(lines)).toBe(true)
  })
})
