import { describe, it, expect } from 'vitest'
import {
  draftAccrualEntryDates,
  proposeCreditNoteSendLines,
  proposeDraftCashLines,
  proposeDraftSendLines,
  type DraftVoucherInput,
} from '@/lib/invoices/editor/voucher-preview'
import { planPartialCredit } from '@/lib/invoices/partial-credit'
import { makeInvoice } from '@/tests/helpers'
import type { InvoiceItem } from '@/types'

function input(overrides: Partial<DraftVoucherInput> = {}): DraftVoucherInput {
  return {
    invoiceNumber: '1043',
    invoiceDate: '2026-10-26',
    currency: 'SEK',
    vatTreatment: 'standard_25',
    vatRegistered: true,
    defaultVatRate: 25,
    items: [
      { line_type: 'product', quantity: 2, unit_price: 1000, vat_rate: 25 },
      { line_type: 'text' },
      { line_type: 'product', quantity: 1, unit_price: 500, discount_percent: 10, vat_rate: 25 },
    ],
    entityType: 'aktiebolag',
    ...overrides,
  }
}

function amounts(lines: ReturnType<typeof proposeDraftSendLines>) {
  return lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
}

describe('proposeDraftSendLines', () => {
  it('proposes the accrual voucher from the form rows (discount net, text rows ignored)', () => {
    // 2000 + 450 net, 25 % VAT 612.50, receivable 3062.50
    expect(amounts(proposeDraftSendLines(input()))).toEqual([
      ['1510', '3062.5', ''],
      ['3001', '', '2450'],
      ['2611', '', '612.5'],
    ])
  })

  it('books goods sold abroad on the goods accounts, as the send does', () => {
    const abroad = { items: [{ line_type: 'product' as const, quantity: 2, unit_price: 5000, vat_rate: 0 }] }
    const revenue = (overrides: Partial<DraftVoucherInput>) =>
      amounts(proposeDraftSendLines(input({ ...abroad, ...overrides })))[1]
    expect(revenue({ vatTreatment: 'export', deliveryCountry: 'NO' })).toEqual(['3105', '', '10000'])
    expect(revenue({ vatTreatment: 'reverse_charge', deliveryCountry: 'DE' })).toEqual(['3108', '', '10000'])
    expect(revenue({ vatTreatment: 'export' })).toEqual(['3305', '', '10000'])
  })

  it('books a row under a VAT registration in another country on the accounts it is saved with', () => {
    const under = (item: Partial<DraftVoucherInput['items'][number]>) =>
      amounts(
        proposeDraftSendLines(
          input({ vatTreatment: 'foreign_registration', items: [{ line_type: 'product', quantity: 1, unit_price: 1000, ...item }] }),
        ),
      )
    expect(under({ vat_rate: 0, revenue_account: '3112', vat_account: null })).toEqual([
      ['1510', '1000', ''],
      ['3112', '', '1000'],
    ])
    expect(under({ vat_rate: 25, revenue_account: '3110', vat_account: '2680' })).toEqual([
      ['1510', '1250', ''],
      ['3110', '', '1000'],
      ['2680', '', '250'],
    ])
    // Without its accounts there is nothing to show, and nothing is guessed.
    expect(under({ vat_rate: 25 })).toEqual([])
  })

  it('splits revenue and VAT per rate', () => {
    const lines = proposeDraftSendLines(
      input({
        items: [
          { line_type: 'product', quantity: 1, unit_price: 1000, vat_rate: 25 },
          { line_type: 'product', quantity: 1, unit_price: 100, vat_rate: 12 },
        ],
      }),
    )
    expect(amounts(lines)).toEqual([
      ['1510', '1362', ''],
      ['3001', '', '1000'],
      ['2611', '', '250'],
      ['3002', '', '100'],
      ['2621', '', '12'],
    ])
  })

  it('falls back to the customer default rate for a row without one', () => {
    const lines = proposeDraftSendLines(
      input({ items: [{ line_type: 'product', quantity: 1, unit_price: 100, vat_rate: null }] }),
    )
    expect(amounts(lines)).toEqual([
      ['1510', '125', ''],
      ['3001', '', '100'],
      ['2611', '', '25'],
    ])
  })

  it('books no VAT for a seller that is not momsregistrerad', () => {
    const lines = proposeDraftSendLines(input({ vatRegistered: false }))
    expect(lines.some((l) => l.account_number.startsWith('26'))).toBe(false)
  })

  it('splits a ROT row into 1510 and 1513', () => {
    const lines = proposeDraftSendLines(
      input({
        items: [
          { line_type: 'product', quantity: 10, unit_price: 800, vat_rate: 25, deduction_type: 'rot', work_type: 'bygg' },
        ],
      }),
    )
    const accounts = lines.map((l) => l.account_number)
    expect(accounts).toContain('1513')
    expect(accounts[0]).toBe('1510')
  })

  it('shows nothing for a foreign currency (the SEK amounts need the send-time rate)', () => {
    expect(proposeDraftSendLines(input({ currency: 'EUR' }))).toEqual([])
  })

  it('shows nothing without a priced row', () => {
    expect(proposeDraftSendLines(input({ items: [{ line_type: 'text' }] }))).toEqual([])
    expect(proposeDraftSendLines(input({ items: [] }))).toEqual([])
  })
})

/** A periodiserad 100 000 kr row at 25 %. */
function accrualLine(start: string, end: string, account: string) {
  return {
    line_type: 'product' as const,
    quantity: 1,
    unit_price: 100000,
    vat_rate: 25,
    accrual_period_start: start,
    accrual_period_end: end,
    accrual_balance_account: account,
  }
}

// #114: the preview copied a hand-picked subset of the form row and credited
// 3001 where the booking credits the line's interim or own account.
describe('proposeDraftSendLines books what the send books (#114)', () => {
  // The issue's sandbox invoice F005: 100 000 kr for September on an
  // invoice dated 2026-10-26, Balanskonto 1790.
  const september = accrualLine('2026-09-01', '2026-09-30', '1790')

  it('credits 1790 for an upplupen intäkt, as the posted B verifikat does', () => {
    expect(amounts(proposeDraftSendLines(input({ items: [september] })))).toEqual([
      ['1510', '125000', ''],
      ['1790', '', '100000'],
      ['2611', '', '25000'],
    ])
  })

  it('credits 2970 for a förutbetald intäkt, and 2970 when no account was picked (the write default)', () => {
    const novemberDecember = accrualLine('2026-11-01', '2026-12-31', '2970')
    expect(amounts(proposeDraftSendLines(input({ items: [novemberDecember] })))[1]).toEqual(['2970', '', '100000'])
    expect(
      amounts(proposeDraftSendLines(input({ items: [{ ...novemberDecember, accrual_balance_account: null }] })))[1],
    ).toEqual(['2970', '', '100000'])
  })

  it('credits revenue for a row with half a period, and never defers a ROT row', () => {
    expect(
      amounts(proposeDraftSendLines(input({ items: [{ ...september, accrual_period_end: '' }] })))[1],
    ).toEqual(['3001', '', '100000'])
    const rot = proposeDraftSendLines(
      input({ items: [{ ...september, unit_price: 800, deduction_type: 'rot', work_type: 'bygg' }] }),
    )
    expect(rot.map((l) => l.account_number)).toEqual(['1510', '1513', '3001', '2611'])
  })

  it("credits the line's own account (an article's or the Konto strip's)", () => {
    const lines = proposeDraftSendLines(
      input({ items: [{ line_type: 'product', quantity: 1, unit_price: 1000, vat_rate: 25, revenue_account: '3041' }] }),
    )
    expect(amounts(lines)).toEqual([
      ['1510', '1250', ''],
      ['3041', '', '1000'],
      ['2611', '', '250'],
    ])
  })

  it("puts the line's dimensions over the invoice's on its revenue line", () => {
    const lines = proposeDraftSendLines(
      input({
        defaultDimensions: { '6': 'P1' },
        items: [
          { line_type: 'product', quantity: 1, unit_price: 1000, vat_rate: 25, dimensions: { '1': 'KS1' } },
          { line_type: 'product', quantity: 1, unit_price: 500, vat_rate: 25, dimensions: null },
        ],
      }),
    )
    expect(lines.filter((l) => l.account_number === '3001').map((l) => [l.credit_amount, l.dimensions])).toEqual([
      ['1000', { '1': 'KS1', '6': 'P1' }],
      ['500', { '6': 'P1' }],
    ])
  })
})

describe('draftAccrualEntryDates (#114)', () => {
  it('an upplupen intäkt books on the last day of each month (the posted H verifikat: 2026-09-30)', () => {
    expect(draftAccrualEntryDates(input({ items: [accrualLine('2026-09-01', '2026-09-30', '1790')] }))).toEqual(['2026-09-30'])
    expect(draftAccrualEntryDates(input({ items: [accrualLine('2026-07-01', '2026-09-30', '1790')] }))).toEqual([
      '2026-07-31',
      '2026-08-31',
      '2026-09-30',
    ])
  })

  it('a förutbetald intäkt dissolves on the first of each month, never before the invoice date', () => {
    expect(draftAccrualEntryDates(input({ items: [accrualLine('2026-11-01', '2026-12-31', '2970')] }))).toEqual([
      '2026-11-01',
      '2026-12-01',
    ])
    // Months already begun book on the invoice date (catch-up), the rest on their first.
    expect(draftAccrualEntryDates(input({ items: [accrualLine('2026-09-01', '2026-11-30', '2970')] }))).toEqual([
      '2026-10-26',
      '2026-10-26',
      '2026-11-01',
    ])
  })

  it('merges every line in date order and skips the rows the send does not defer', () => {
    expect(
      draftAccrualEntryDates(
        input({
          items: [
            accrualLine('2026-11-01', '2026-11-30', '2970'),
            { line_type: 'product', quantity: 1, unit_price: 10, vat_rate: 25 },
            accrualLine('2026-09-01', '2026-09-30', '1790'),
            { ...accrualLine('2026-11-01', '2026-12-31', '2970'), deduction_type: 'rot', work_type: 'bygg' },
          ],
        }),
      ),
    ).toEqual(['2026-09-30', '2026-11-01'])
    // Reverse charge and export keep their statutory account: never deferred.
    expect(
      draftAccrualEntryDates(
        input({ vatTreatment: 'reverse_charge_domestic', items: [{ ...accrualLine('2026-11-01', '2026-12-31', '2970'), vat_rate: 0 }] }),
      ),
    ).toEqual([])
    expect(draftAccrualEntryDates(input())).toEqual([])
  })
})

describe('proposeDraftCashLines (kontantfaktura, crm#1281)', () => {
  function cash(lines: ReturnType<typeof proposeDraftCashLines>) {
    return lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
  }

  it('debits the chosen payment account against revenue and VAT: no 1510', () => {
    expect(cash(proposeDraftCashLines(input(), '1940'))).toEqual([
      ['1940', 3062.5, 0],
      ['3001', 0, 2450],
      ['2611', 0, 612.5],
    ])
  })

  it('keeps the Skatteverket share of a ROT row on 1513; the customer share is what was paid', () => {
    const lines = proposeDraftCashLines(
      input({ items: [{ line_type: 'product', quantity: 1, unit_price: 1000, vat_rate: 25, deduction_type: 'rot', work_type: 'bygg' }] }),
      '1930',
    )
    const byAccount = Object.fromEntries(lines.map((l) => [l.account_number, l]))
    expect(byAccount['1510']).toBeUndefined()
    expect(byAccount['1513'].debit_amount).toBeGreaterThan(0)
    expect(byAccount['1930'].debit_amount + byAccount['1513'].debit_amount).toBe(1250)
  })

  it('under kontantmetoden shows the first step of a ROT row: what the customer paid, with its öre, and no 1513', () => {
    // 550 + 137,50 moms, 30 % ROT in whole kronor (206): the customer pays 688 - 206.
    const row = { line_type: 'product' as const, quantity: 1, unit_price: 550, vat_rate: 25, deduction_type: 'rot' as const, work_type: 'bygg' }
    const lines = cash(proposeDraftCashLines(input({ items: [row], oreRounding: true }), '1930', { deferDeductionShare: true }))
    expect(lines).toEqual([
      ['1930', 482, 0],
      ['3001', 0, 385.2],
      ['2611', 0, 96.3],
      ['3740', 0, 0.5],
    ])
  })

  it("shows the form's öresavrundning on 3740, as the payment at issue books it", () => {
    // 2000 + 450 net, 612,50 moms: 3 062,50 is paid with 3 063.
    expect(cash(proposeDraftCashLines(input({ oreRounding: true }), '1930'))).toEqual([
      ['1930', 3063, 0],
      ['3001', 0, 2450],
      ['2611', 0, 612.5],
      ['3740', 0, 0.5],
    ])
    expect(cash(proposeDraftCashLines(input({ oreRounding: false }), '1930'))[0]).toEqual(['1930', 3062.5, 0])
  })

  it('shows nothing for a foreign currency or without a priced row', () => {
    expect(proposeDraftCashLines(input({ currency: 'EUR' }), '1930')).toEqual([])
    expect(proposeDraftCashLines(input({ items: [{ line_type: 'text' }] }), '1930')).toEqual([])
  })
})

describe('proposeCreditNoteSendLines', () => {
  const original = () => ({
    ...makeInvoice({
      id: 'original-1',
      invoice_number: '1043',
      status: 'sent',
      currency: 'SEK',
      subtotal: 1000,
      vat_amount: 250,
      total: 1250,
      vat_treatment: 'standard_25',
    }),
    items: [
      {
        id: 'item-1',
        invoice_id: 'original-1',
        sort_order: 0,
        line_type: 'product',
        description: 'Konsulttid',
        quantity: 1,
        unit: 'st',
        unit_price: 1000,
        line_total: 1000,
        vat_rate: 25,
        vat_amount: 250,
      } as InvoiceItem,
    ],
  })

  it('reverses the original: 1510 credited, sales and VAT debited', () => {
    const lines = proposeCreditNoteSendLines(original(), { entityType: 'aktiebolag', today: '2026-10-05' })
    const byAccount = Object.fromEntries(lines.map((l) => [l.account_number, l]))
    expect(byAccount['1510'].credit_amount).toBe('1250')
    expect(byAccount['1510'].debit_amount).toBe('')
    expect(byAccount['2611'].debit_amount).toBe('250')
    const sales = lines.find((l) => l.account_number.startsWith('30'))
    expect(sales?.debit_amount).toBe('1000')
  })

  it('shows nothing for an original without a number', () => {
    const unnumbered = { ...original(), invoice_number: null, external_invoice_number: null }
    expect(proposeCreditNoteSendLines(unnumbered, { entityType: 'aktiebolag', today: '2026-10-05' })).toEqual([])
  })

  // 999,75 issued as 1 000: the credit mirrors the öresavrundning its original's issue booked.
  const rounded = () => {
    const o = original()
    return {
      ...o,
      subtotal: 799.8,
      vat_amount: 199.95,
      total: 999.75,
      ore_rounding: true,
      items: [{ ...o.items[0], unit_price: 799.8, line_total: 799.8, vat_amount: 199.95 }],
    }
  }

  it('shows the 3740 row when the original booked its öresavrundning: Cr 1510 1 000, Dr 3740 0,25', () => {
    const lines = proposeCreditNoteSendLines(rounded(), { entityType: 'aktiebolag', today: '2026-10-05', issueOre: 0.25 })
    const byAccount = Object.fromEntries(lines.map((l) => [l.account_number, l]))
    expect(byAccount['1510'].credit_amount).toBe('1000')
    expect(byAccount['3740'].debit_amount).toBe('0.25')
    expect(byAccount['2611'].debit_amount).toBe('199.95')
  })

  it('an original booked at the exact total: no 3740 row', () => {
    const lines = proposeCreditNoteSendLines(rounded(), { entityType: 'aktiebolag', today: '2026-10-05' })
    expect(lines.find((l) => l.account_number === '1510')?.credit_amount).toBe('999.75')
    expect(lines.some((l) => l.account_number === '3740')).toBe(false)
  })

  // A partial credit books its chosen rows at their exact amounts; the credit
  // page passes the öre its original booked only for the one that takes the
  // last of it (creditedOreRounding).
  const partOf = (quantity: number, issueOre?: number) => {
    const o = rounded()
    const hours = { ...o.items[0], quantity: 53, unit_price: 1050, line_total: 55650, vat_amount: 13912.5 }
    const paid = { ...o, status: 'paid' as const, subtotal: 55650, vat_amount: 13912.5, total: 69562.5, items: [hours] }
    const plan = planPartialCredit(paid, [{ line_id: 'item-1', quantity }], [])
    if (!plan.ok) throw new Error(plan.code)
    return proposeCreditNoteSendLines(paid, {
      entityType: 'aktiebolag',
      today: '2026-10-05',
      issueOre,
      partial: { plan, invoiceNumber: 'KR-1043-1' },
    })
  }

  it('a partial credit: only the chosen quantity at its exact amounts, no 3740 row', () => {
    expect(amounts(partOf(4.5))).toEqual([
      ['3001', '4725', ''],
      ['2611', '1181.25', ''],
      ['1510', '', '5906.25'],
    ])
  })

  it('the partial credit that takes all of a rounded original: Cr 1510 what it put there, Dr 3740 the öre', () => {
    // 69 562,50 issued as 69 563.
    const byAccount = Object.fromEntries(partOf(53, 0.5).map((l) => [l.account_number, l]))
    expect(byAccount['1510'].credit_amount).toBe('69563')
    expect(byAccount['3740'].debit_amount).toBe('0.5')
    expect(byAccount['2611'].debit_amount).toBe('13912.5')
  })
})

describe('proposeDraftSendLines: the öresavrundning the send books', () => {
  const ore = (overrides: Partial<DraftVoucherInput> = {}) =>
    input({ items: [{ line_type: 'product', quantity: 1, unit_price: 799.8, vat_rate: 25 }], ...overrides })

  it('the form\'s rounding on: Dr 1510 1 000, Cr 3740 0,25', () => {
    expect(amounts(proposeDraftSendLines(ore({ oreRounding: true })))).toEqual([
      ['1510', '1000', ''],
      ['3001', '', '799.8'],
      ['2611', '', '199.95'],
      ['3740', '', '0.25'],
    ])
  })

  it('the form\'s rounding off: the exact total', () => {
    expect(amounts(proposeDraftSendLines(ore({ oreRounding: false })))).toEqual([
      ['1510', '999.75', ''],
      ['3001', '', '799.8'],
      ['2611', '', '199.95'],
    ])
  })
})
