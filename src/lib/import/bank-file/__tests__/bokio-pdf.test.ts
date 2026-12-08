import { describe, it, expect } from 'vitest'
import { bokioStatementFromLines, statementAmount } from '../pdf-statement'
import { bokioFormat } from '../formats/bokio'
import { detectFileFormat } from '../parser'

const cell = (x: number, text: string) => ({ x, text })
const lines = [
  [cell(40, 'Bokio Företagskonto - Kontoutdrag'), cell(500, 'Sida 1 of 1')],
  [cell(40, 'Från datum : 2023-01-01'), cell(300, 'Kontonummer : 9660-1234567')],
  [cell(40, 'Transaktionsdatum Bokföringsdatum'), cell(230, 'Text/Mottagare'), cell(422, 'Belopp'), cell(528, 'Saldo')],
  [cell(40, '2026-11-23'), cell(140, '2026-11-23'), cell(230, 'tele2'), cell(424, '−99,00'), cell(536, '0,00')],
  // A text ending in digits next to a spaced amount: the columns keep them apart.
  [cell(40, '2026-11-02'), cell(140, '2026-11-02'), cell(230, '40012'), cell(406, '12 000,00'), cell(512, '12 345,67')],
]

describe('Bokio Företagskonto PDF statement', () => {
  it('reads amounts with Unicode minus and spaced thousands', () => {
    expect(statementAmount('−12 345,67')).toBe(-12345.67)
    expect(statementAmount('60 000,00')).toBe(60000)
    expect(statementAmount('tele2')).toBeNull()
  })

  it('reads the account and each row by its columns', () => {
    const read = bokioStatementFromLines(lines)
    expect(read?.account).toBe('9660-1234567')
    expect(read?.rows).toEqual([
      ['2026-11-23', '2026-11-23', 'tele2', -99, 0],
      ['2026-11-02', '2026-11-02', '40012', 12000, 12345.67],
    ])
    expect(bokioStatementFromLines([[cell(40, 'Någon annan PDF')]])).toBeNull()
  })

  it('parses the statement text into transactions on the account', () => {
    const text = ['#BOKIO-KONTOUTDRAG', 'Kontonummer;9660-1234567', 'Transaktionsdatum;Bokföringsdatum;Text;Belopp;Saldo',
      '2026-11-23;2026-11-23;tele2;-99.00;0.00', '2026-11-02;2026-11-02;40012;12000.00;12345.67'].join('\n')
    expect(detectFileFormat(text, 'x.pdf')?.id).toBe('bokio')
    const parsed = bokioFormat.parse(text)
    expect(parsed.transactions.map((t) => [t.date, t.description, t.amount, t.balance])).toEqual([
      ['2026-11-23', 'tele2', -99, 0], ['2026-11-02', '40012', 12000, 12345.67],
    ])
    expect(parsed.account).toMatchObject({ clearing: '9660', account_number: '1234567' })
  })
})
