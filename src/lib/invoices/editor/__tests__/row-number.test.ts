import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { rowNumberText, rowNumberValue } from '@/lib/invoices/editor/row-number'
import { computeLineNet, computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import { lineQuantityIssue } from '@/lib/invoices/line-quantity'
import { deriveNextStep } from '@/components/invoices/invoice-editor-flow'

const LANGUAGES = [',', '.'] as const

// What an invoice row's Antal or À-pris holds for what was typed. The cells
// were number fields: in an English Chrome a price typed "100,50" became
// 10050, so a comma now means decimals whatever the browser's language.
describe('rowNumberValue', () => {
  it.each([
    ['100,50', 100.5, 100.5],
    ['100.50', 100.5, 100.5],
    ['1 000,50', 1000.5, 1000.5],
    ['1000', 1000, 1000],
    ['-50', -50, -50],
    ['', NaN, NaN],
    ['0,5', 0.5, 0.5],
    [',5', 0.5, 0.5],
    ['5,', 5, 5],
    ['abc', NaN, NaN],
    ['1,5,5', NaN, NaN],
    ['1e3', NaN, NaN],
    ['1.000,50', 1000.5, 1000.5],
    ['1,000.50', 1000.5, 1000.5],
    ['10,000', 10, 10000],
  ])('reads %j as %d in Swedish and %d in English', (typed, swedish, english) => {
    expect(rowNumberValue(typed, ',')).toBe(swedish)
    expect(rowNumberValue(typed, '.')).toBe(english)
  })

  // A number field handed react-hook-form `+value` for what it accepted, and
  // NaN for an empty field. Every figure it read right reads the same now,
  // in both languages, with every decimal (quantity step 0.01, price step any).
  it.each(['0', '1', '1000', '15000', '100.5', '100.50', '0.5', '.5', '5.', '-50', '-0.5', '0.125', '1.005', '12345.6789', '0.01'])(
    'reads %j, a figure the number field read right, as the same number',
    (typed) => {
      for (const decimal of LANGUAGES) {
        expect(rowNumberValue(typed, decimal)).toBe(Number(typed))
      }
    },
  )

  it('reads comma-grouped thousands in the English app as an English number field did', () => {
    expect(rowNumberValue('1,500', '.')).toBe(1500)
    expect(rowNumberValue('1,000.50', '.')).toBe(1000.5)
  })

  it('hands NaN for an empty field, as the number field did, so every reader refuses it as before', () => {
    const quantity = rowNumberValue('', ',')
    const unitPrice = rowNumberValue('', ',')
    expect(Number.isNaN(quantity) && Number.isNaN(unitPrice)).toBe(true)
    expect(lineQuantityIssue({ quantity })).toBe('not_a_number')
    expect(
      deriveNextStep({
        isSelfBilled: false,
        customerSelected: true,
        invoiceDate: '2026-12-14',
        dueDate: '2027-01-13',
        receivedDate: '',
        externalInvoiceNumber: '',
        items: [{ line_type: 'product', description: 'Konsulttimme', quantity: 1, unit: 'tim', unit_price: unitPrice }],
        paymentLinkInvalid: false,
        requiresPersonnummer: false,
        personnummer: '',
        requiresHousing: false,
        housingDesignation: '',
      }),
    ).toEqual({ kind: 'row_incomplete', index: 0, field: 'unit_price' })
  })
})

describe('rowNumberValue on text a person might type', () => {
  it.each([
    ['-0,500', -0.5, -0.5],
    ['+50', NaN, 50],
    ['100 kr', NaN, 100],
    ['1e-7', NaN, NaN],
    ['--0,005', NaN, NaN],
    ['−−0,004', NaN, NaN],
    ['−0,5', -0.5, -0.5],
    ['12,500', 12.5, 12500],
    ['2,375', 2.375, 2375],
    ['1 000,50', 1000.5, 1000.5],
    ['1 000,50', 1000.5, 1000.5],
  ])('reads %j as %d in Swedish and %d in English', (typed, swedish, english) => {
    expect(rowNumberValue(typed, ',')).toBe(swedish)
    expect(rowNumberValue(typed, '.')).toBe(english)
  })
})

// Every string over an alphabet, shortest first.
function allStrings(alphabet: readonly string[], maxLength: number): string[] {
  const out = ['']
  let level = ['']
  for (let length = 1; length <= maxLength; length++) {
    const next: string[] = []
    for (const prefix of level) {
      for (const c of alphabet) {
        next.push(prefix + c)
        out.push(prefix + c)
      }
    }
    level = next
  }
  return out
}

const sameReading = (a: number, b: number) => (Number.isNaN(a) && Number.isNaN(b)) || a === b

describe('rowNumberValue, every short string', () => {
  // Digits, both separators, the signs, an exponent, the spaces sv-SE
  // formatting writes (NBSP, narrow NBSP), the Unicode minus and "kr".
  const FULL = [...'0123456789', ',', '.', '-', '+', 'e', 'E', ' ', ' ', ' ', '−', 'k', 'r']
  const SEPARATORS_AND_SIGNS = ['0', '1', '5', ',', '.', '-', '−', ' ']
  const corpus = allStrings(FULL, 4).concat(allStrings(SEPARATORS_AND_SIGNS, 6))

  it('reads every one as NaN or a finite number, never as anything else', () => {
    for (const s of corpus) {
      for (const decimal of LANGUAGES) {
        const value = rowNumberValue(s, decimal)
        if (!(Number.isNaN(value) || Number.isFinite(value))) throw new Error(`${JSON.stringify(s)} ${decimal}: ${value}`)
      }
    }
  })

  it('accepts nothing in the Swedish app but digits, separators, spaces and one leading sign', () => {
    for (const s of corpus) {
      if (Number.isNaN(rowNumberValue(s, ','))) continue
      const compact = s.replace(/\s/g, '').replace(/−/g, '-')
      expect(compact, JSON.stringify(s)).toMatch(/^-?[\d.,]*\d[\d.,]*$/)
    }
  })

  it('reads a leading hyphen or Unicode minus as the negation of the text after it', () => {
    for (const s of corpus) {
      if (/^[-+−]/.test(s.trimStart())) continue
      for (const decimal of LANGUAGES) {
        const unsigned = rowNumberValue(s, decimal)
        for (const sign of ['-', '−']) {
          const signed = rowNumberValue(sign + s, decimal)
          if (!sameReading(signed, -unsigned)) {
            throw new Error(`${JSON.stringify(sign + s)} ${decimal}: ${signed}, unsigned ${unsigned}`)
          }
        }
      }
    }
  })

  it('reads digits with at most one separator as the separator a decimal, or in the English app a comma between whole thousands', () => {
    for (const s of allStrings(['0', '1', '5', '9', ',', '.'], 7)) {
      const separators = s.replace(/\d/g, '')
      if (separators.length > 1 || !/\d/.test(s)) continue
      const [whole, fraction = ''] = s.split(/[.,]/)
      const asDecimal = Number(`${whole || '0'}.${fraction || '0'}`)
      const asThousands = Number(whole + fraction)
      expect(rowNumberValue(s, ','), JSON.stringify(s)).toBe(asDecimal)
      const groupsThousands = /^[1-9]\d{0,2},\d{3}$/.test(s)
      expect(rowNumberValue(s, '.'), JSON.stringify(s)).toBe(groupsThousands ? asThousands : asDecimal)
    }
  })
})

describe('a row typed with a decimal comma', () => {
  it.each(LANGUAGES)('totals 2 x "100,50" as 201,00 kr with 50,25 kr of moms (app decimal %j)', (decimal) => {
    const net = computeLineNet(rowNumberValue('2', decimal), rowNumberValue('100,50', decimal), null)
    expect(net).toBe(201)
    expect(computeLineVat(net, 25)).toBe(50.25)
  })

  it('totals a quantity typed with a comma, and a discount on top', () => {
    expect(computeLineNet(rowNumberValue('1,5', ','), rowNumberValue('1 250', ','), null)).toBe(1875)
    expect(computeLineNet(rowNumberValue('2', ','), rowNumberValue('100,50', ','), 10)).toBe(180.9)
  })
})

describe('rowNumberText', () => {
  it('shows the row number with the language decimal mark, unrounded and ungrouped', () => {
    expect(rowNumberText(100.5, ',')).toBe('100,5')
    expect(rowNumberText(100.5, '.')).toBe('100.5')
    expect(rowNumberText(1500, ',')).toBe('1500')
    expect(rowNumberText(-50, ',')).toBe('-50')
    expect(rowNumberText(0, ',')).toBe('0')
    expect(rowNumberText(0.125, ',')).toBe('0,125')
  })

  it('shows nothing when the row holds no number', () => {
    for (const value of [NaN, null, undefined]) {
      expect(rowNumberText(value, ',')).toBe('')
    }
  })

  it('shows a figure set from outside so that it reads back as the same number', () => {
    for (const value of [0, 1, 1.5, 100.5, 1500, 15000.25, -50, 0.125, 1234567.89, 0.1 + 0.2]) {
      for (const decimal of LANGUAGES) {
        expect(rowNumberValue(rowNumberText(value, decimal), decimal)).toBe(value)
      }
    }
  })
})

describe('the invoice editor row cells', () => {
  const editor = fs.readFileSync(path.join(process.cwd(), 'src/components/invoices/InvoiceEditor.tsx'), 'utf8')

  it.each(['quantity', 'unit_price'])('the row %s is a RowNumberInput holding the form value, not a number field', (field) => {
    const at = editor.indexOf(`name={\`items.\${index}.${field}\`}`)
    expect(at).toBeGreaterThan(-1)
    const cell = editor.slice(at, at + 1200)
    expect(cell).toMatch(/<RowNumberInput\b/)
    expect(cell.slice(0, cell.indexOf('/>'))).not.toContain('type="number"')
    expect(editor).not.toContain(`register(\`items.\${index}.${field}\``)
  })

  it('a typed quantity still moves the hours of a ROT/RUT row that follows it', () => {
    const at = editor.indexOf('name={`items.${index}.quantity`}')
    expect(editor.slice(at, at + 800)).toMatch(/quantityField\.onChange\(value\)\s+followQuantity\(index\)/)
  })
})
