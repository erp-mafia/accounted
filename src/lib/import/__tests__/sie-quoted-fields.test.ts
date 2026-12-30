/**
 * SIE 4C, punkt 5.7: every field may stand inside quotation marks, so a program
 * that quotes all of them writes a valid file. A quoted account number was read
 * as another account than the same number without quotes, and a quoted year
 * index as no year at all, which left that file's opening balances out.
 */
import { describe, expect, it } from 'vitest'
import { parseSIEFile } from '../sie-parser'

const PLAIN = [
  '#FLAGGA 0', '#PROGRAM Testprogram 1.0', '#FORMAT PC8', '#GEN 20260301', '#SIETYP 3',
  '#ORGNR 556677-8899', '#FNAMN Testbolaget', '#KPTYP EUBAS97', '#VALUTA SEK',
  '#RAR 0 20260101 20261231', '#RAR -1 20250101 20251231',
  '#DIM 6 Projekt', '#UNDERDIM 7 Etapp 6', '#OBJEKT 6 P1 Emission',
  '#KONTO 1930 Företagskonto', '#KTYP 1930 T', '#SRU 1930 7281',
  '#KONTO 2087 Överkursfond', '#KONTO 3001 Försäljning',
  '#IB 0 1930 500.00 3', '#IB 0 2087 -500.00', '#UB 0 1930 600.00 3', '#UB 0 2087 -500.00', '#RES 0 3001 -100.00 1',
  '#OIB 0 1930 {6 P1} 200.00', '#OUB 0 1930 {6 P1} 300.00', '#PBUDGET 0 202601 3001 {} -100.00',
  '#VER A 1 20260201 Försäljning 20260202 AB',
  '{', '#TRANS 1930 {6 P1} 100.00 20260201 Betalning 1 AB', '#TRANS 3001 {} -100.00', '}',
]

/** The row with every field quoted; an object list is one field of its own kind and is left alone. */
const quoted = (row: string) => row.replace(/(?<=\s)[^\s"{}]+(?=\s|$)/g, '"$&"')

describe('a file whose fields are quoted (SIE 4C, 5.7)', () => {
  const plain = parseSIEFile(PLAIN.join('\n'))

  it('holds what the test says it does', () => {
    expect(plain.issues.filter((issue) => issue.severity !== 'info')).toEqual([])
    expect(plain.header).toMatchObject({ sieType: 3, generatedDate: '2026-03-01', fiscalYears: [{ yearIndex: 0 }, { yearIndex: -1 }] })
    expect(plain.accounts).toEqual([
      { number: '1930', name: 'Företagskonto', accountType: 'T', sruCode: '7281', sruCodes: ['7281'] },
      { number: '2087', name: 'Överkursfond' }, { number: '3001', name: 'Försäljning' },
    ])
    expect([plain.openingBalances.length, plain.closingBalances.length, plain.resultBalances.length, plain.vouchers.length]).toEqual([2, 2, 1, 1])
    expect(quoted('#IB 0 1930 500.00 3')).toBe('#IB "0" "1930" "500.00" "3"')
  })

  it.each(PLAIN.filter((row) => row.startsWith('#')))('reads the same when this row is the quoted one: %s', (row) => {
    expect(parseSIEFile(PLAIN.map((line) => (line === row ? quoted(line) : line)).join('\n'))).toEqual(plain)
  })

  it('reads the same when every row is quoted', () => {
    expect(parseSIEFile(PLAIN.map(quoted).join('\n'))).toEqual(plain)
  })
})
