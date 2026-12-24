import { describe, it, expect } from 'vitest'
import { makeTransaction } from '@/tests/helpers'
import { isSkatteverketPayment, mayCarrySkattekontoOcr, mayPaySkatteverket } from '../skatteverket-payment'

const out = (description: string, extra: Parameters<typeof makeTransaction>[0] = {}) =>
  makeTransaction({ amount: -12225, merchant_name: null, description, original_description: description, ...extra })

/** The company's own OCR to its skattekonto, and another taxpayer's: both of the right shape. */
const OWN_OCR = '1655446688087'
const OTHER_OCR = '1655771133592'

describe('isSkatteverketPayment', () => {
  it('recognises the name with the padded skattekonto bankgiro (crm#1275)', () => {
    expect(isSkatteverketPayment(out('SKATTEVERKET     BG 0000050501055 Bg-bet. via internet'), null)).toBe(true)
  })

  it('recognises the bank short name "SKV:"', () => {
    expect(isSkatteverketPayment(out('SKV: Bg-bet. via internet'), null)).toBe(true)
  })

  it('recognises the bankgiro alone, written either way', () => {
    expect(isSkatteverketPayment(out('BG 5050-1055 OCR 1655771133592'), null)).toBe(true)
    expect(isSkatteverketPayment(out('Bankgiro 50501055'), null)).toBe(true)
  })

  it('recognises the counterparty account when the text says nothing', () => {
    expect(isSkatteverketPayment(out('Bg-bet. via internet', { counterparty_account: '5050-1055' }), null)).toBe(true)
  })

  it('reads the merchant name too', () => {
    expect(isSkatteverketPayment(out('INTERNET BET 4', { merchant_name: 'Skatteverket' }), null)).toBe(true)
  })

  it('leaves money in from Skatteverket alone: a ROT/RUT payout is not a payment to it', () => {
    expect(isSkatteverketPayment(out('SKATTEVERKET ROT UTBETALNING', { amount: 4500 }), null)).toBe(false)
  })

  it('does not match other payees, words that only start like it, or another bankgiro', () => {
    expect(isSkatteverketPayment(out('TELIA SVERIGE AB BG 5051-6905'), null)).toBe(false)
    expect(isSkatteverketPayment(out('SKVALLERBUTIKEN AB'), null)).toBe(false)
    expect(isSkatteverketPayment(out('Faktura 50501055'), null)).toBe(false)
  })
})

describe("isSkatteverketPayment: a line that carries only the company's own OCR", () => {
  it('recognises the number alone and beside other words, in any of the texts', () => {
    expect(isSkatteverketPayment(out(OWN_OCR), OWN_OCR)).toBe(true)
    expect(isSkatteverketPayment(out(`Bg-bet. via internet OCR${OWN_OCR}`), OWN_OCR)).toBe(true)
    expect(isSkatteverketPayment(out('Betalning', { original_description: `Betalning ${OWN_OCR}` }), OWN_OCR)).toBe(true)
    expect(isSkatteverketPayment(out('Betalning', { merchant_name: OWN_OCR }), OWN_OCR)).toBe(true)
  })

  it("does not recognise another taxpayer's OCR, nor any number while the company's own is not known", () => {
    expect(isSkatteverketPayment(out(OTHER_OCR), OWN_OCR)).toBe(false)
    expect(isSkatteverketPayment(out(OWN_OCR), null)).toBe(false)
  })

  it('does not find it inside a longer number', () => {
    expect(isSkatteverketPayment(out(`9${OWN_OCR}`), OWN_OCR)).toBe(false)
    expect(isSkatteverketPayment(out(`${OWN_OCR}4`), OWN_OCR)).toBe(false)
  })

  it('leaves money in alone', () => {
    expect(isSkatteverketPayment(out(OWN_OCR, { amount: 12225 }), OWN_OCR)).toBe(false)
  })
})

describe("mayCarrySkattekontoOcr: when the company's own OCR has to be read", () => {
  it('is a line out with thirteen digits and a right check digit', () => {
    expect(mayCarrySkattekontoOcr(out(OWN_OCR))).toBe(true)
    expect(mayCarrySkattekontoOcr(out(`OCR ${OTHER_OCR}`))).toBe(true)
  })

  it('is no line the rest of the row already answers, and no other number', () => {
    expect(mayCarrySkattekontoOcr(out(`SKATTEVERKET ${OWN_OCR}`))).toBe(false)
    expect(mayCarrySkattekontoOcr(out(OWN_OCR, { counterparty_account: '5050-1055' }))).toBe(false)
    expect(mayCarrySkattekontoOcr(out(OWN_OCR, { amount: 12225 }))).toBe(false)
    expect(mayCarrySkattekontoOcr(out('1655446688080'))).toBe(false)
    expect(mayCarrySkattekontoOcr(out('OCR 1234567897'))).toBe(false)
    expect(mayCarrySkattekontoOcr(out('TELIA SVERIGE AB'))).toBe(false)
    // A supplier's bankgiro padded to thirteen digits keeps its own check digit.
    expect(mayCarrySkattekontoOcr(out('TELIA SVERIGE AB BG 0000050516905 Bg-bet. via internet'))).toBe(false)
  })
})

describe('mayPaySkatteverket: the same question as a filter', () => {
  /** PostgREST's `.or()` of ilike conditions, read here as the database reads it. */
  const passes = (row: ReturnType<typeof out>, ownOcr: string | null = OWN_OCR) =>
    mayPaySkatteverket(ownOcr).split(',').some((condition) => {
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
      out(OWN_OCR),
      out(`OCR${OWN_OCR}`),
      out('Betalning', { merchant_name: OWN_OCR }),
    ]
    for (const row of rows) {
      expect(isSkatteverketPayment(row, OWN_OCR), JSON.stringify(row)).toBe(true)
      expect(passes(row), JSON.stringify(row)).toBe(true)
    }
  })

  it('leaves ordinary payments in the database', () => {
    expect(passes(out('TELIA SVERIGE AB BG 5051-6905'))).toBe(false)
    expect(passes(out('Kortköp ICA', { counterparty_account: '123-4567' }))).toBe(false)
    expect(passes(out(OTHER_OCR))).toBe(false)
    expect(passes(out(OWN_OCR), null)).toBe(false)
  })
})
