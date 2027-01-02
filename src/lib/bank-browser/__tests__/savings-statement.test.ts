import { describe, it, expect } from 'vitest'
import { parseBankFile } from '@/lib/import/bank-file/parser'

// The worker's savings statement (services/northmill-browser savingsStatement): Northmill's CSV
// shape with the OCR as Kontonummer, the balance, and no rows while the account has none.
const savings = [
  'Kontonummer,40000000000017', 'Saldo,"0,00",SEK', 'Kontohavare,', 'Org. Nr,5560001234', 'Period,', '',
  'Bokföringsdag,Beskrivning,Belopp,Saldo,Valuta', '',
].join('\n')

describe('Northmill savings statement', () => {
  it('reads as an empty Northmill statement without blocking issues', () => {
    const parsed = parseBankFile(savings, 'northmill.csv', 'northmill')
    expect(parsed.transactions).toEqual([])
    expect(parsed.issues.filter((i) => i.severity === 'error')).toEqual([])
  })
})

describe('creating a savings account', () => {
  it('keeps its OCR reference through the create request', async () => {
    const { CreateCashAccountRequestSchema, splitCreateCashAccountRequest } = await import('@/lib/api/schemas')
    const request = CreateCashAccountRequestSchema.parse({
      name: 'Northmill sparkonto', currency: 'SEK', invoice_payee: false,
      payee: { bank_name: 'Northmill Bank', bankgiro: '463-9399' }, external_reference: '40000000000017',
    })
    const split = splitCreateCashAccountRequest(request)
    expect(split.kind).toBe('bank')
    expect(split.input).toMatchObject({ external_reference: '40000000000017', payee: { bankgiro: '463-9399' } })
  })
})

describe('Northmill savings statement with rows', () => {
  it('reads a deposit with its amount and balance', () => {
    const file = [
      'Kontonummer,40000000000017', 'Saldo,"1000,00",SEK', 'Kontohavare,', 'Org. Nr,5560001234', 'Period,', '',
      'Bokföringsdag,Beskrivning,Belopp,Saldo,Valuta', '2026-12-03,"sparande","1000,00","1000,00",SEK', '',
    ].join('\n')
    const parsed = parseBankFile(file, 'northmill.csv', 'northmill')
    expect(parsed.issues.filter((i) => i.severity === 'error')).toEqual([])
    expect(parsed.transactions).toHaveLength(1)
    expect(parsed.transactions[0]).toMatchObject({ date: '2026-12-03', amount: 1000, balance: 1000 })
  })
})
