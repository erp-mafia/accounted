import { describe, expect, it } from 'vitest'
import { receiptlessPayment } from '../receiptless-payments'

const out = (description: string, merchant_name: string | null = null) => receiptlessPayment({ amount: -100, description, merchant_name })

describe('receiptlessPayment', () => {
  it('knows a payment to Skatteverket wherever the row names it', () => {
    expect(out('Skatteverket')).toBe('tax_account')
    expect(out('Betalning BG 5050-1055 Skatteverket')).toBe('tax_account')
    expect(out('SKATTEVERKET     BG 50501055')).toBe('tax_account')
    expect(out('Insättning skattekontot')).toBe('tax_account')
  })

  it("knows the bank's own fees as the banks write them", () => {
    for (const text of ['Bankavgifter', 'Avgifter Nordea', 'Kostnad', 'Pris banktjänster enligt faktura', 'Bankgiro number fee', 'Kortavgift']) {
      expect(out(text)).toBe('bank_fee')
    }
  })

  it('knows a salary payout, a supplier payment file and an utlägg payout', () => {
    for (const text of ['Lön', 'LÖNER', 'Lön oktober', 'Lön 2026-11', 'Lönesumma', 'Fil lön 3']) expect(out(text)).toBe('salary')
    for (const text of ['Fil bet 12', 'LBE5050-1234', 'LBE 123-4567']) expect(out(text)).toBe('supplier_payment_batch')
    expect(out('Utlägg Anna')).toBe('expense_payout')
  })

  it('reads the merchant name as well as the text', () => {
    expect(out('Överföring via internet', 'Skatteverket')).toBe('tax_account')
  })

  it('leaves a purchase as one, also when a word only appears inside it', () => {
    for (const text of ['VERCEL INC. COVINA', 'Löparskor AB', 'Bokhandeln Lön och skatt', 'Kostnadsfri frakt AB', 'Avgiftsfri parkering', 'Utläggsappen AB', 'BG Autogiro', 'Betalning BG 123-4567 Fortnox Finans']) {
      expect(out(text)).toBeNull()
    }
  })

  it('never takes money coming in for one', () => {
    expect(receiptlessPayment({ amount: 500, description: 'Skatteverket' })).toBeNull()
    expect(receiptlessPayment({ amount: 0, description: 'Lön' })).toBeNull()
  })
})
