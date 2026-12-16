/**
 * The booking proposed for an employee's expense report: made only of what
 * the approval form would open with and an account the company used for the
 * seller before, and withheld wherever a person has something to judge.
 */
import { describe, expect, it } from 'vitest'
import type { ReceiptReadingKept } from '../employee-expense-reports'
import { employeeReportOpensWith } from '../employee-report-opens-with'
import { proposeEmployeeReportApproval, proposedFiguresOf, vatIsOneRateOf, type EmployeeReportToPropose } from '../employee-report-proposal'

const reading = (over: Partial<ReceiptReadingKept> = {}): ReceiptReadingKept => ({
  supplier: { name: 'Clas Ohlson AB', vatNumber: 'SE556035865401', address: 'Insjön' },
  invoice: { invoiceDate: '2026-12-07', currency: 'SEK' },
  totals: { total: 349, vatAmount: 69.8 },
  merchantCategory: null,
  legibility: 'good',
  ...over,
})
const report = (over: Partial<EmployeeReportToPropose> = {}): EmployeeReportToPropose => ({
  employee_id: 'emp-1',
  description: null,
  expense_date: '2026-12-07',
  amount_sek: 349,
  stated_amount_sek: null,
  reading: reading(),
  ...over,
})

describe('employeeReportOpensWith', () => {
  it("opens with the employee's words, the report's date and amount, and the receipt's moms and VAT case", () => {
    expect(employeeReportOpensWith(report({ description: ' Skruv till bygget ' }))).toEqual({
      description: 'Skruv till bygget',
      expenseDate: '2026-12-07',
      amount: 349,
      vatAmount: 69.8,
      vatCase: 'domestic',
    })
  })

  it('names it by the seller when the employee said nothing, and leaves empty what the report has none of', () => {
    expect(employeeReportOpensWith(report()).description).toBe('Clas Ohlson AB')
    expect(employeeReportOpensWith({ description: null, expense_date: null, amount_sek: null, reading: null })).toEqual({
      description: '',
      expenseDate: null,
      amount: null,
      vatAmount: null,
      vatCase: null,
    })
  })

  it("takes no moms from a receipt in another currency: its figures are not what the employee is repaid with", () => {
    const euro = reading({ invoice: { invoiceDate: '2026-12-07', currency: 'EUR' }, totals: { total: 30, vatAmount: 6 } })
    expect(employeeReportOpensWith(report({ amount_sek: null, reading: euro }))).toMatchObject({ amount: null, vatAmount: null, vatCase: null })
  })
})

describe('vatIsOneRateOf', () => {
  it('holds for 25, 12 and 6 percent of an amount that includes the moms, within a krona', () => {
    expect(vatIsOneRateOf(349, 69.8)).toBe(true)
    expect(vatIsOneRateOf(112, 12)).toBe(true)
    expect(vatIsOneRateOf(106, 6)).toBe(true)
    expect(vatIsOneRateOf(349, 70.5)).toBe(true)
  })

  it('does not hold for a misread figure or a receipt with several rates', () => {
    expect(vatIsOneRateOf(349, 12.5)).toBe(false)
    // 80 kr of food at 12 % and 20 kr of goods at 25 %.
    expect(vatIsOneRateOf(100, 12.57)).toBe(false)
    expect(vatIsOneRateOf(349, 0)).toBe(false)
  })
})

describe('proposeEmployeeReportApproval', () => {
  it('proposes the whole booking: what the form would open with, on the account the seller was booked on before', () => {
    expect(proposeEmployeeReportApproval(report(), '5410')).toEqual({
      description: 'Clas Ohlson AB',
      expense_date: '2026-12-07',
      amount: 349,
      vat_amount: 69.8,
      expense_account: '5410',
    })
    expect(proposeEmployeeReportApproval(report({ description: 'Skruv till bygget' }), '5410')?.description).toBe('Skruv till bygget')
  })

  it('proposes nothing without an account the company used for the seller, or with one that is no cost account', () => {
    expect(proposeEmployeeReportApproval(report(), null)).toBeNull()
    expect(proposeEmployeeReportApproval(report(), '1930')).toBeNull()
    expect(proposeEmployeeReportApproval(report(), '2641')).toBeNull()
    expect(proposeEmployeeReportApproval(report(), 'abcd')).toBeNull()
  })

  it('proposes nothing for a picture that was not read well, or not read at all', () => {
    for (const legibility of ['partial', 'unreadable', null, undefined] as const) {
      expect(proposedFiguresOf(report({ reading: reading({ legibility }) }))).toBeNull()
    }
    expect(proposedFiguresOf(report({ reading: null }))).toBeNull()
  })

  it('proposes nothing when the employee says the amount that was read is wrong', () => {
    expect(proposedFiguresOf(report({ stated_amount_sek: 359 }))).toBeNull()
  })

  it('proposes nothing without a date, an amount or anything that says what it was', () => {
    expect(proposedFiguresOf(report({ expense_date: null }))).toBeNull()
    expect(proposedFiguresOf(report({ amount_sek: null }))).toBeNull()
    const nameless = reading({ supplier: { name: null, vatNumber: 'SE556035865401', address: null } })
    expect(proposedFiguresOf(report({ reading: nameless }))).toBeNull()
  })

  it('proposes nothing unless the receipt itself shows Swedish moms at one rate', () => {
    // No moms read: a purchase without moms, a meal abroad or a service under reverse charge.
    expect(proposedFiguresOf(report({ reading: reading({ totals: { total: 349, vatAmount: null } }) }))).toBeNull()
    expect(proposedFiguresOf(report({ reading: reading({ totals: { total: 349, vatAmount: 0 } }) }))).toBeNull()
    // Kronor beside a foreign VAT number: whose VAT it is has to be answered.
    const foreign = reading({ supplier: { name: 'Shop GmbH', vatNumber: 'DE123456789', address: 'Berlin' } })
    expect(proposedFiguresOf(report({ reading: foreign }))).toBeNull()
    // Moms no single rate gives on the amount.
    expect(proposedFiguresOf(report({ reading: reading({ totals: { total: 349, vatAmount: 12.5 } }) }))).toBeNull()
    // Moms as large as the amount.
    expect(proposedFiguresOf(report({ amount_sek: 60, reading: reading({ totals: { total: 60, vatAmount: 69.8 } }) }))).toBeNull()
  })

  it('proposes nothing for a meal: what is deductible of it no receipt says', () => {
    for (const merchantCategory of ['restaurant', 'cafe'] as const) {
      const meal = reading({ merchantCategory, totals: { total: 560, vatAmount: 60 } })
      expect(proposedFiguresOf(report({ amount_sek: 560, reading: meal }))).toBeNull()
    }
    // A taxi ride is proposed like any purchase.
    const taxi = reading({ merchantCategory: 'taxi', totals: { total: 318, vatAmount: 18 } })
    expect(proposedFiguresOf(report({ amount_sek: 318, reading: taxi }))).not.toBeNull()
  })

  it("proposes nothing on an account that counts against the employee's wellness allowance", () => {
    expect(proposeEmployeeReportApproval(report(), '7699')).toBeNull()
  })
})
