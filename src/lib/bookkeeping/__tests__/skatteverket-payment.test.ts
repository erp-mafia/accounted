import { describe, it, expect } from 'vitest'
import { makeTransaction } from '@/tests/helpers'
import { MAY_PAY_SKATTEVERKET, isSkatteverketPayment } from '../skatteverket-payment'

const out = (description: string, extra: Parameters<typeof makeTransaction>[0] = {}) =>
  makeTransaction({ amount: -12225, merchant_name: null, description, original_description: description, ...extra })

describe('isSkatteverketPayment', () => {
  it('recognises the name with the padded skattekonto bankgiro (crm#1275)', () => {
    expect(isSkatteverketPayment(out('SKATTEVERKET     BG 0000050501055 Bg-bet. via internet'))).toBe(true)
  })

  it('recognises the bank short name "SKV:"', () => {
    expect(isSkatteverketPayment(out('SKV: Bg-bet. via internet'))).toBe(true)
  })

  it('recognises the bankgiro alone, written either way', () => {
    expect(isSkatteverketPayment(out('BG 5050-1055 OCR 1655771133592'))).toBe(true)
    expect(isSkatteverketPayment(out('Bankgiro 50501055'))).toBe(true)
  })

  it('recognises the counterparty account when the text says nothing', () => {
    expect(isSkatteverketPayment(out('Bg-bet. via internet', { counterparty_account: '5050-1055' }))).toBe(true)
  })

  it('reads the merchant name too', () => {
    expect(isSkatteverketPayment(out('INTERNET BET 4', { merchant_name: 'Skatteverket' }))).toBe(true)
  })

  it('leaves money in from Skatteverket alone: a ROT/RUT payout is not a payment to it', () => {
    expect(isSkatteverketPayment(out('SKATTEVERKET ROT UTBETALNING', { amount: 4500 }))).toBe(false)
  })

  it('does not match other payees, words that only start like it, or another bankgiro', () => {
    expect(isSkatteverketPayment(out('TELIA SVERIGE AB BG 5051-6905'))).toBe(false)
    expect(isSkatteverketPayment(out('SKVALLERBUTIKEN AB'))).toBe(false)
    expect(isSkatteverketPayment(out('Faktura 50501055'))).toBe(false)
  })
})

describe('MAY_PAY_SKATTEVERKET: the same question as a filter', () => {
  /** PostgREST's `.or()` of ilike conditions, read here as the database reads it. */
  const passes = (row: ReturnType<typeof out>) =>
    MAY_PAY_SKATTEVERKET.split(',').some((condition) => {
      const [column, operator, pattern] = condition.split('.') as [string, string, string]
      expect(operator).toBe('ilike')
      const like = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[^\w]/g, '\\$&')).join('.*')}$`, 'is')
      const value = row[column as keyof typeof row]
      return typeof value === 'string' && like.test(value)
    })

  it('lets every row through that the function accepts', () => {
    const rows = [
      out('SKATTEVERKET     BG 0000050501055 Bg-bet. via internet'),
      out('SKV: Bg-bet. via internet'),
      out('  skv 12345'),
      out('BG 5050-1055 OCR 1655771133592'),
      out('Bankgiro 50501055'),
      out('Bg-bet. via internet', { counterparty_account: '5050-1055' }),
      out('Bg-bet. via internet', { counterparty_account: '0000050501055' }),
      out('Bg-bet. via internet', { counterparty_account: '50 50 10 55' }),
      out('INTERNET BET 4', { merchant_name: 'Skatteverket' }),
      out('Betalning', { original_description: 'SKATTEVERKET MALMÖ' }),
    ]
    for (const row of rows) {
      expect(isSkatteverketPayment(row), JSON.stringify(row)).toBe(true)
      expect(passes(row), JSON.stringify(row)).toBe(true)
    }
  })

  it('leaves ordinary payments in the database', () => {
    expect(passes(out('TELIA SVERIGE AB BG 5051-6905'))).toBe(false)
    expect(passes(out('Kortköp ICA', { counterparty_account: '123-4567' }))).toBe(false)
  })
})
