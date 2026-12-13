import { describe, expect, it } from 'vitest'
import { clearingLedger, clearsAnInvoice, invoicePairLedger, isClearingAccount } from '../invoice-clearing'

describe('invoice clearing', () => {
  it('a clearing account is one in the receivables or the payables group', () => {
    for (const account of ['1510', '1513', '2440', '2441']) expect(isClearingAccount(account), account).toBe(true)
    for (const account of ['1930', '1630', '2890', '2893', '2641', '5420', '3001', '244', '15100']) {
      expect(isClearingAccount(account), account).toBe(false)
    }
  })

  it('names the ledger a clearing account belongs to', () => {
    for (const account of ['1510', '1513']) expect(clearingLedger(account), account).toBe('receivables')
    for (const account of ['2440', '2441']) expect(clearingLedger(account), account).toBe('payables')
    for (const account of ['1930', '2641', '244', '15100']) expect(clearingLedger(account), account).toBeNull()
  })

  it('a verifikat clears an invoice when any of its lines is on one', () => {
    expect(clearsAnInvoice(['2440', '1930'])).toBe(true)
    expect(clearsAnInvoice(['1930', '1510'])).toBe(true)
    expect(clearsAnInvoice(['2440', '6570', '1930'])).toBe(true)
    expect(clearsAnInvoice(['5420', '2641', '1930'])).toBe(false)
    expect(clearsAnInvoice([])).toBe(false)
  })

  it('a learned pair is an invoice\'s own verifikat when its other leg is neither the money nor another clearing', () => {
    const ledger = (debit_account: string, credit_account: string) => invoicePairLedger({ debit_account, credit_account })
    expect(ledger('5410', '2440')).toBe('2440')
    expect(ledger('2441', '5410')).toBe('2441')
    expect(ledger('1510', '3001')).toBe('1510')
    // The payment itself, from a bank or a company card.
    for (const money of ['1930', '1940', '2890', '2480']) expect(ledger('2440', money), money).toBeNull()
    expect(ledger('1930', '1510')).toBeNull()
    // Settled on another balance account: a payment provider's, the owner's.
    expect(ledger('1686', '1510')).toBeNull()
    expect(ledger('2440', '2893')).toBeNull()
    // Bought onto, or sold from, a balance account is still an invoice.
    expect(ledger('1220', '2440')).toBe('2440')
    expect(ledger('1510', '2970')).toBe('1510')
    // A set-off, and a pair no invoice is in.
    expect(ledger('2440', '1510')).toBeNull()
    expect(ledger('5410', '1930')).toBeNull()
  })
})
