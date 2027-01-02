import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  roundOre,
  atMostTwoDecimals,
  parseAmountInput,
  parseAmountTerm,
  parseDecimalInput,
  parseDecimalInputByLanguage,
  formatAmountInput,
  truncateToWholeKronor,
  roundToWholeKronor,
  ORE_TOLERANCE,
  ORE_ROUNDING_ACCOUNT,
  equalOre,
  isZeroOre,
  sumOre,
  multiplyOre,
  multiplyDivideOre,
  parseSwedishAmount,
  inferDecimalMark,
} from '@/lib/money'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'

describe('roundOre', () => {
  it('rounds exact-half öre values up where naive Math.round fails', () => {
    // The whole reason this helper exists: 1.005 stored as 1.00499999… makes
    // naive Math.round(x*100)/100 yield 1.00. roundOre must give 1.01.
    expect(roundOre(1.005)).toBe(1.01)
    expect(roundOre(2.675)).toBe(2.68)
    expect(roundOre(0.615)).toBe(0.62)
  })

  it('rounds exact halves up at every magnitude, not only near 1', () => {
    // The Number.EPSILON nudge this helper used to carry is a fixed absolute
    // quantity, while the gap between neighbouring doubles doubles with every
    // power of two. From roughly 2.13 upward the nudge was too small and these
    // all rounded down: 10.075 came back as 10.07, 8.575 as 8.57.
    expect(roundOre(2.135)).toBe(2.14)
    expect(roundOre(8.575)).toBe(8.58)
    expect(roundOre(10.075)).toBe(10.08)
    expect(roundOre(1005.005)).toBe(1005.01)
    expect(roundOre(12345.675)).toBe(12345.68)
  })

  it('leaves well-formed decimals untouched', () => {
    expect(roundOre(1.234)).toBe(1.23)
    expect(roundOre(1.235)).toBe(1.24)
    expect(roundOre(100)).toBe(100)
    expect(roundOre(1234.56)).toBe(1234.56)
  })

  it('leaves well-formed decimals untouched at large magnitude too', () => {
    expect(roundOre(98765.43)).toBe(98765.43)
    expect(roundOre(1234567.89)).toBe(1234567.89)
    expect(roundOre(99999999.99)).toBe(99999999.99)
    expect(roundOre(12345.671)).toBe(12345.67)
    expect(roundOre(12345.679)).toBe(12345.68)
  })

  it('collapses accumulated float drift', () => {
    expect(roundOre(0.1 + 0.2)).toBe(0.3)
    expect(roundOre(16073.999999999998)).toBe(16074)
  })

  it('preserves the sign of negative zero', () => {
    expect(Object.is(roundOre(-0), -0)).toBe(true)
    expect(roundOre(0)).toBe(0)
  })

  it('collapses a sub-öre negative to a plain zero, never -0', () => {
    // Intl renders -0 as "-0,00 kr". A residual smaller than half an öre is
    // nothing, so it must not carry a sign into a report.
    expect(Object.is(roundOre(-0.001), -0)).toBe(false)
    expect(roundOre(-0.001)).toBe(0)
    expect(roundOre(-0.004)).toBe(0)
    expect(roundOre(-0.006)).toBe(-0.01)
  })

  it('passes non-finite values through untouched', () => {
    // The decimal shift goes through String(n); 'NaNe2' and 'Infinitye2' are
    // not parseable numbers, so non-finite inputs must never reach it.
    expect(Number.isNaN(roundOre(NaN))).toBe(true)
    expect(roundOre(Infinity)).toBe(Infinity)
    expect(roundOre(-Infinity)).toBe(-Infinity)
  })

  it('handles negative amounts', () => {
    expect(roundOre(-1.234)).toBe(-1.23)
    expect(roundOre(-99.999)).toBe(-100)
    // Negative exact halves round toward positive infinity: Math.round's own
    // asymmetry, kept deliberately. -1.005 → -1.00, not -1.01. Symmetric
    // away-from-zero rounding would move credit notes and reversals one öre
    // relative to the invoices they cancel, so it is a product decision, not a
    // refactor. Pinned here so it cannot flip silently.
    expect(roundOre(-1.005)).toBe(-1)
    expect(roundOre(-10.075)).toBe(-10.07)
    expect(roundOre(-12345.675)).toBe(-12345.67)
  })

  it('rounds every positive exact half up across a full sweep of magnitudes', () => {
    // Values are built from string literals so the test never asks the same
    // float arithmetic the helper is fixing to say what the input "really" is.
    // Expected values come from integer arithmetic on thousandths.
    const failures: string[] = []
    for (let thousandths = 5; thousandths < 200_000; thousandths += 10) {
      const literal = `${Math.floor(thousandths / 1000)}.${String(thousandths % 1000).padStart(3, '0')}`
      const expected = Number(`${(thousandths + 5) / 10}e-2`)
      const actual = roundOre(Number(literal))
      if (!Object.is(actual, expected)) failures.push(`${literal} → ${actual}, expected ${expected}`)
    }
    expect(failures).toEqual([])
  })
})

describe('multiplyOre', () => {
  it('rounds the decimal product, not the float one, half away from zero: what round(a * b, 2) answers in PostgreSQL', () => {
    // 33.33 * 11.5 is 383.29499999999996 as a double and 383.295 in decimals.
    expect(roundOre(33.33 * 11.5)).toBe(383.29)
    expect(multiplyOre(33.33, 11.5)).toBe(383.3)
    expect(multiplyOre(79999.99, 11.5)).toBe(919999.89)
    expect(multiplyOre(80000.01, 10.25)).toBe(820000.1)
    expect(multiplyOre(1.005, 10.25)).toBe(10.3)
    expect(multiplyOre(1.005, 1)).toBe(1.01)
    expect(multiplyOre(100, 11.4532871)).toBe(1145.33)
  })

  it('keeps exact products, signs, zero and large or exponent-written numbers', () => {
    expect(multiplyOre(500, 11.5)).toBe(5750)
    expect(multiplyOre(-33.33, 11.5)).toBe(-383.3)
    expect(multiplyOre(33.33, -11.5)).toBe(-383.3)
    expect(multiplyOre(0, 11.5)).toBe(0)
    expect(multiplyOre(1e21, 2)).toBe(2e21)
    expect(multiplyOre(1e-7, 1)).toBe(0)
    expect(multiplyOre(123456789.12, 9.87654321)).toBe(1219326312.31)
    expect(Number.isNaN(multiplyOre(Number.NaN, 1))).toBe(true)
  })
})

describe('multiplyDivideOre', () => {
  it('rounds the exact decimal quotient, half away from zero, where the floats lose the half', () => {
    // 37.62 * 300 / 304 is exactly 37.125; in floats it rounds to 37.12.
    expect(roundOre(37.62 * (300 / 304))).toBe(37.12)
    expect(multiplyDivideOre(37.62, 300, 304)).toBe(37.13)
    expect(multiplyDivideOre(43.3, 300, 350)).toBe(37.11)
    expect(multiplyDivideOre(1, 1, 3)).toBe(0.33)
    expect(multiplyDivideOre(2, 1, 3)).toBe(0.67)
    expect(multiplyDivideOre(0.01, 1, 2)).toBe(0.01)
  })

  it('keeps signs, zero, exponent-written numbers, and answers NaN for a zero divisor', () => {
    expect(multiplyDivideOre(-0.01, 1, 2)).toBe(-0.01)
    expect(multiplyDivideOre(37.62, -300, 304)).toBe(-37.13)
    expect(multiplyDivideOre(37.62, 300, -304)).toBe(-37.13)
    expect(multiplyDivideOre(-37.62, -300, 304)).toBe(37.13)
    expect(multiplyDivideOre(0, 300, 304)).toBe(0)
    expect(Object.is(multiplyDivideOre(-1e-7, 1, 1), 0)).toBe(true)
    expect(multiplyDivideOre(1e21, 3, 2)).toBe(1.5e21)
    expect(multiplyDivideOre(123456789.12, 1, 1e-2)).toBe(12345678912)
    expect(Number.isNaN(multiplyDivideOre(1, 1, 0))).toBe(true)
    expect(Number.isNaN(multiplyDivideOre(Number.NaN, 1, 1))).toBe(true)
  })
})

describe('roundToWholeKronor', () => {
  it('rounds to the nearest krona, 50 öre up', () => {
    expect(roundToWholeKronor(31249.5)).toBe(31250)
    expect(roundToWholeKronor(31249.49)).toBe(31249)
    expect(roundToWholeKronor(31250)).toBe(31250)
  })

  it('does not flip a krona on IEEE drift around the half', () => {
    expect(roundToWholeKronor(31249.499999999996)).toBe(31250)
  })

  it('rounds a negative half toward zero and normalizes -0', () => {
    expect(roundToWholeKronor(-0.5)).toBe(0)
    expect(Object.is(roundToWholeKronor(-0.4), -0)).toBe(false)
    expect(roundToWholeKronor(-1200.5)).toBe(-1200)
  })
})

describe('truncateToWholeKronor', () => {
  it('drops the öre entirely: truncation, never rounding', () => {
    // öretal bortfaller (SFF 2011:1261 22 kap. 1 §): 16 073,84 declares and
    // draws as 16 073, and even ,99 never rounds up.
    expect(truncateToWholeKronor(16073.84)).toBe(16073)
    expect(truncateToWholeKronor(16073.99)).toBe(16073)
    expect(truncateToWholeKronor(16073.5)).toBe(16073)
    expect(truncateToWholeKronor(0.84)).toBe(0)
  })

  it('leaves whole-krona amounts untouched', () => {
    expect(truncateToWholeKronor(16073)).toBe(16073)
    expect(truncateToWholeKronor(0)).toBe(0)
  })

  it('does not lose a krona to IEEE drift just below an integer', () => {
    // 51 158 × 0,3142 style float noise: a true 16 074,00 stored as
    // 16 073,999999999998 must not truncate to 16 073.
    expect(truncateToWholeKronor(16073.999999999998)).toBe(16074)
    expect(truncateToWholeKronor(6.999999999999999)).toBe(7)
  })

  it('truncates negative amounts toward zero and normalizes -0', () => {
    expect(truncateToWholeKronor(-5.99)).toBe(-5)
    expect(truncateToWholeKronor(-0.84)).toBe(0)
    expect(Object.is(truncateToWholeKronor(-0.84), -0)).toBe(false)
  })
})

describe('ORE_TOLERANCE / equalOre / isZeroOre', () => {
  it('is half an öre', () => {
    expect(ORE_TOLERANCE).toBe(0.005)
  })

  it('treats sub-öre float drift as equal', () => {
    expect(equalOre(0.1 + 0.2, 0.3)).toBe(true) // classic 0.30000000000000004
    expect(equalOre(100.001, 100.0)).toBe(true)
  })

  it('flags a real one-öre discrepancy as not equal', () => {
    expect(equalOre(100.01, 100.0)).toBe(false)
  })

  it('isZeroOre absorbs drift around zero', () => {
    expect(isZeroOre(0.1 + 0.2 - 0.3)).toBe(true)
    expect(isZeroOre(0.01)).toBe(false)
  })
})

describe('atMostTwoDecimals', () => {
  it('takes whole öre of any size, typed or added up', () => {
    for (const value of [0, 33.33, 1.13, 10.1 + 0.2, 100000000.1 + 0.2, 299364653.41, 5093819976.27, -33.33]) {
      expect(atMostTwoDecimals(value), String(value)).toBe(true)
    }
  })

  it('refuses a part of an öre', () => {
    for (const value of [33.333, 0.001, 1.005, 299364653.415, -33.333, Number.NaN]) {
      expect(atMostTwoDecimals(value), String(value)).toBe(false)
    }
  })
})

describe('sumOre', () => {
  it('sums then rounds once', () => {
    expect(sumOre([0.1, 0.2])).toBe(0.3)
    expect(sumOre([1.005, 1.005])).toBe(2.01)
    expect(sumOre([])).toBe(0)
  })

  it('rounds a large total half up like roundOre does', () => {
    expect(sumOre([10000, 0.075])).toBe(10000.08)
    expect(sumOre([8.575])).toBe(8.58)
  })
})

describe('lib/bokslut/rounding back-compat re-export', () => {
  it('exposes the same roundOre/ORE_TOLERANCE from the legacy path', async () => {
    const legacy = await import('@/lib/bokslut/rounding')
    expect(legacy.roundOre(1.005)).toBe(1.01)
    expect(legacy.roundOre(10.075)).toBe(10.08)
    expect(legacy.ORE_TOLERANCE).toBe(ORE_TOLERANCE)
  })
})

describe('ORE_ROUNDING_ACCOUNT', () => {
  it('is a real BAS 2026 account named Öres- och kronutjämning (#2687)', () => {
    // Every flow that books a sub-krona residual imports this constant, so it
    // must point at the catalogue's rounding account, not a near-miss like
    // 3741 (which BAS does not have).
    const reference = getBASReference(ORE_ROUNDING_ACCOUNT)
    expect(ORE_ROUNDING_ACCOUNT).toBe('3740')
    expect(reference?.account_name).toBe('Öres- och kronutjämning')
    expect(reference?.account_class).toBe(3)
  })
})

describe('parseAmountInput', () => {
  it('reads the Swedish form a person types or pastes: space groups, decimal comma', () => {
    expect(parseAmountInput('12 345,67')).toBe(12345.67)
    expect(parseAmountInput('1 234 567,89')).toBe(1234567.89)
    expect(parseAmountInput('12345,67')).toBe(12345.67)
  })

  it('accepts non-breaking and narrow no-break spaces as group separators', () => {
    // sv-SE Intl formatting and copied bank statements use U+00A0 / U+202F.
    expect(parseAmountInput('12\u00a0345,67')).toBe(12345.67)
    expect(parseAmountInput('12\u202f345,67')).toBe(12345.67)
    expect(parseAmountInput('1\u2009000')).toBe(1000)
  })

  it('accepts a dot as decimal separator', () => {
    expect(parseAmountInput('12345.67')).toBe(12345.67)
    expect(parseAmountInput('12 345.67')).toBe(12345.67)
  })

  it('reads dot or comma thousands when the other mark is the decimal', () => {
    expect(parseAmountInput('1.234,56')).toBe(1234.56)
    expect(parseAmountInput('1,234.56')).toBe(1234.56)
    expect(parseAmountInput('1.234.567,89')).toBe(1234567.89)
    expect(parseAmountInput('1,234,567.89')).toBe(1234567.89)
  })

  it('accepts an ASCII hyphen or a Unicode minus sign', () => {
    expect(parseAmountInput('-500')).toBe(-500)
    expect(parseAmountInput('\u2212500')).toBe(-500)
    expect(parseAmountInput('\u221212 345,67')).toBe(-12345.67)
  })

  it('trims surrounding whitespace and tolerates a half-typed decimal', () => {
    expect(parseAmountInput('  100  ')).toBe(100)
    expect(parseAmountInput('12,')).toBe(12)
    expect(parseAmountInput(',5')).toBe(0.5)
  })

  it('rounds to the öre with roundOre', () => {
    expect(parseAmountInput('1,005')).toBe(roundOre(1.005))
    expect(parseAmountInput('10,075')).toBe(10.08)
    expect(parseAmountInput('0,001')).toBe(0)
  })

  it('never returns negative zero', () => {
    expect(Object.is(parseAmountInput('-0'), 0)).toBe(true)
    expect(Object.is(parseAmountInput('-0,001'), 0)).toBe(true)
  })

  it('returns null for empty or non-amount input instead of guessing', () => {
    for (const input of [
      '',
      '   ',
      '-',
      ',',
      'abc',
      '12 kr',
      '1e5',
      'Infinity',
      '0x10',
      '12,3,4',
      '1.234.567',
      '1,23.45',
      '12-3',
      '--5',
      null,
      undefined,
    ]) {
      expect(parseAmountInput(input as string | null | undefined), String(input)).toBeNull()
    }
  })
})

describe('parseAmountInput call sites', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../../', rel), 'utf8')

  it('"Betalt i SEK" on a supplier invoice reads 12 345,67 into the preview', () => {
    // The page parsed with Number(s.replace(',', '.')): "12 345,67" became
    // NaN, then 0, so the typed SEK figure never reached the mark-paid
    // preview or the booking, and the default SEK amount was booked instead.
    // The payment dialog moved out of the page into SupplierPaymentDialog.
    const src = read('components/supplier-invoices/SupplierPaymentDialog.tsx')
    expect(src).toContain("from '@/lib/money'")
    expect(src).toMatch(/paySekNum = isForeignInvoice \? parseAmountInput\(paySek\)/)
    expect(src).not.toContain(".replace(',', '.')")
    expect(parseAmountInput('12 345,67')).toBe(12345.67)
  })

  it('"Belopp att betala" on a supplier invoice opens at 174,50 and reads a comma or a dot', () => {
    // The field opened at String(remaining_amount) in an <input type="number">,
    // so 174,50 owed showed as "174,5" under "Kvar att betala: 174,50".
    const src = read('components/supplier-invoices/SupplierPaymentDialog.tsx')
    expect(src).not.toContain('String(invoice.remaining_amount)')
    expect(src).toContain('useState(() => formatAmountInput(invoice.remaining_amount))')
    expect(src).toContain('setPayAmount(formatAmountInput(invoice.remaining_amount))')
    expect(src).not.toMatch(/(Number|parseFloat)\(payAmount\)/)
    expect(src).toMatch(/payAmountNum = parseAmountInput\(payAmount\)/)
    const at = src.indexOf('id="payment-amount"')
    const field = src.slice(at, src.indexOf('/>', at))
    expect(field).toContain('inputMode="decimal"')
    expect(field).not.toContain('type="number"')
    expect(formatAmountInput(174.5)).toBe('174,50')
    expect(parseAmountInput('100,25')).toBe(100.25)
    expect(parseAmountInput('100.25')).toBe(100.25)
  })

  it('the payment Bokföring rows read edited line amounts with parseAmountInput', () => {
    // One module for the bank-match dialog and the supplier payment dialog.
    const src = read('components/bookkeeping/payment-preview-lines.ts')
    expect(src).toMatch(/function amountOf\(line: EditablePaymentLine\): number \{\s*return parseAmountInput\(line\.amount\) \?\? 0/)
  })

  /*
   * Every UI field that takes a typed amount, quantity or rate parses it with
   * parseAmountInput or parseDecimalInput. A hand-rolled
   * `Number(s.replace(',', '.'))` reads "12 345,67" as NaN (then 0) and a
   * Unicode minus as nothing, and a local naive round2 rounds 1,005 down.
   */
  const UI_ROOTS = ['components', 'app', 'extensions']
  const uiFiles = (): string[] => {
    const out: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || full.endsWith(path.join('app', 'api'))) continue
          walk(full)
        } else if (/\.tsx?$/.test(entry.name)) {
          out.push(full)
        }
      }
    }
    for (const root of UI_ROOTS) walk(path.resolve(__dirname, '../../', root))
    return out
  }
  const rel = (full: string) => path.relative(path.resolve(__dirname, '../../'), full)

  // Each entry names who removes it.
  const COMMA_PARSE_ALLOWED = new Set([
    // Bank-file preview: reads the file's own decimal mark, like the bank
    // parsers it previews (plan step B3, one parseSwedishAmount).
    'components/import/BankFileColumnMappingStep.tsx',
    // Deleted by the one register review step (plan step H1).
    'components/import/ArticlesEditStep.tsx',
  ])

  it('no UI field parses a typed number with replace(",", ".")', () => {
    const offenders = uiFiles()
      .filter((f) => /replace\(\s*['"],['"]\s*,\s*['"]\.['"]\s*\)/.test(fs.readFileSync(f, 'utf8')))
      .map(rel)
      .filter((f) => !COMMA_PARSE_ALLOWED.has(f))
    expect(offenders).toEqual([])
  })

  it('no UI module keeps a local round2 helper', () => {
    const offenders = uiFiles()
      .filter((f) => /\b(function round2|const round2 =)/.test(fs.readFileSync(f, 'utf8')))
      .map(rel)
    expect(offenders).toEqual([])
  })
})

describe('parseDecimalInput', () => {
  it('reads the same Swedish forms as parseAmountInput, without rounding', () => {
    expect(parseDecimalInput('12 345,6789')).toBe(12345.6789)
    expect(parseDecimalInput('0,125')).toBe(0.125)
    expect(parseDecimalInput('10,8642')).toBe(10.8642)
    expect(parseDecimalInput('\u22121,5')).toBe(-1.5)
  })

  it('refuses the same ambiguous or non-numeric input', () => {
    for (const input of ['', '-', ',', 'abc', '1e5', '12,3,4', '1.234.567', null, undefined]) {
      expect(parseDecimalInput(input as string | null | undefined), String(input)).toBeNull()
    }
  })

  it('never returns negative zero', () => {
    expect(Object.is(parseDecimalInput('-0'), 0)).toBe(true)
  })
})

describe('parseDecimalInputByLanguage', () => {
  it('reads Swedish as parseDecimalInput does: a comma or a dot is the decimal', () => {
    for (const input of ['100,50', '100.50', '1 000,50', '1.000,50', '1,000.50', '10,000', '0,125', '-50', '', 'abc', '1e3', null]) {
      expect(parseDecimalInputByLanguage(input, ','), String(input)).toBe(parseDecimalInput(input))
    }
  })

  it.each([
    ['10,000', 10000],
    ['1,500', 1500],
    ['1,234,567', 1234567],
    ['-1,500', -1500],
    ['1,000.50', 1000.5],
    ['100.50', 100.5],
    ['0.125', 0.125],
  ])('reads %j in English with comma-grouped thousands, as an English number field did: %d', (input, value) => {
    expect(parseDecimalInputByLanguage(input, '.')).toBe(value)
  })

  it.each([
    ['100,50', 100.5],
    ['1,5', 1.5],
    ['1.000,50', 1000.5],
    ['1 000,50', 1000.5],
    ['0,500', 0.5],
    ['-0,500', -0.5],
    [',5', 0.5],
    ['5,', 5],
  ])('reads %j in English, a comma that cannot group thousands, as a decimal comma: %d', (input, value) => {
    expect(parseDecimalInputByLanguage(input, '.')).toBe(value)
  })

  it('keeps every decimal: nothing is rounded to the öre', () => {
    expect(parseDecimalInputByLanguage('0,125', ',')).toBe(0.125)
    expect(parseDecimalInputByLanguage('1.2345', '.')).toBe(1.2345)
    expect(parseDecimalInputByLanguage('1,005', ',')).toBe(1.005)
  })

  it('refuses what is not one number in either language', () => {
    for (const input of ['', '  ', '-', ',', 'abc', '1,5,5', '1e3', '1.2.3', null, undefined]) {
      expect(parseDecimalInputByLanguage(input, ','), String(input)).toBeNull()
      expect(parseDecimalInputByLanguage(input, '.'), String(input)).toBeNull()
    }
  })
})

describe('parseAmountTerm', () => {
  it('parses plain, spaced, and decimal amounts', () => {
    expect(parseAmountTerm('14000')).toBe(14000)
    expect(parseAmountTerm('14 000')).toBe(14000)
    expect(parseAmountTerm('17 500')).toBe(17500) // NBSP thousand separator
    expect(parseAmountTerm('17 500,50')).toBe(17500.5)
    expect(parseAmountTerm('17500.50')).toBe(17500.5)
  })

  it('reads an amount with a trailing "kr", as a list or a total writes it', () => {
    expect(parseAmountTerm('12 500 kr')).toBe(12500)
    expect(parseAmountTerm('12500kr')).toBe(12500)
    expect(parseAmountTerm('12 500,50 Kr')).toBe(12500.5)
  })

  it('rejects non-amounts', () => {
    expect(parseAmountTerm('Testbrand')).toBeNull()
    expect(parseAmountTerm('26-27')).toBeNull()
    expect(parseAmountTerm('14000,123')).toBeNull()
    expect(parseAmountTerm('')).toBeNull()
    expect(parseAmountTerm('kr')).toBeNull()
    expect(parseAmountTerm('12 500 kronor')).toBeNull()
  })
})

describe('formatAmountInput', () => {
  it('writes two decimals with a decimal comma and no grouping', () => {
    expect(formatAmountInput(1234.5)).toBe('1234,50')
    expect(formatAmountInput(1234567.891)).toBe('1234567,89')
    expect(formatAmountInput(-12.3)).toBe('-12,30')
    expect(formatAmountInput(0)).toBe('0,00')
  })

  it('writes a dot for number inputs', () => {
    expect(formatAmountInput(1234.5, '.')).toBe('1234.50')
  })

  it('rounds with roundOre where toFixed rounds the half down', () => {
    expect((1.005).toFixed(2)).toBe('1.00')
    expect(formatAmountInput(1.005, '.')).toBe('1.01')
    expect(formatAmountInput(10.075)).toBe('10,08')
  })

  it('never writes a negative zero', () => {
    expect(formatAmountInput(-0)).toBe('0,00')
    expect(formatAmountInput(-0.001)).toBe('0,00')
  })

  it('round-trips through parseAmountInput', () => {
    for (const n of [0, 1, 0.5, 1.01, 12345.67, -9876.54, 1234567.89]) {
      expect(parseAmountInput(formatAmountInput(n))).toBe(n)
      expect(parseAmountInput(formatAmountInput(n, '.'))).toBe(n)
    }
  })
})

describe('inferDecimalMark (crm#1528)', () => {
  it('reads the mark from any cell that cannot be a thousands grouping', () => {
    expect(inferDecimalMark(['-349.000', '1422.190'])).toBe('.')
    expect(inferDecimalMark(['349.000', '12.5'])).toBe('.')
    expect(inferDecimalMark(['-349,00', '1 234,56'])).toBe(',')
    expect(inferDecimalMark(['1.234,56'])).toBe(',')
    expect(inferDecimalMark(['1,234.56'])).toBe('.')
  })

  it('decides nothing from ambiguous, empty or non-numeric cells alone', () => {
    expect(inferDecimalMark(['349.000', '1.234', '12'])).toBeNull()
    expect(inferDecimalMark(['', null, undefined, 'abc', '-'])).toBeNull()
  })

  it('decides nothing when the cells contradict each other', () => {
    expect(inferDecimalMark(['12.50', '12,50'])).toBeNull()
  })
})

describe('parseSwedishAmount with a known decimal mark (crm#1528)', () => {
  it('without a mark keeps the per-cell reading: a dot-grouped cell is thousands', () => {
    expect(parseSwedishAmount('349.000')).toBe(349000)
    expect(parseSwedishAmount('1.234')).toBe(1234)
  })

  it('with a dot mark reads the dot as the decimal and a comma only as grouping', () => {
    expect(parseSwedishAmount('349.000', '.')).toBe(349)
    expect(parseSwedishAmount('-5000.000', '.')).toBe(-5000)
    expect(parseSwedishAmount('0.500', '.')).toBe(0.5)
    expect(parseSwedishAmount('1,234.56', '.')).toBe(1234.56)
    expect(parseSwedishAmount('1,234', '.')).toBe(1234)
    expect(parseSwedishAmount('\u2212349.000 kr', '.')).toBe(-349)
    expect(parseSwedishAmount('1.234.567', '.')).toBeNull()
    expect(parseSwedishAmount('12,50', '.')).toBeNull()
  })

  it('reads an em dash as a minus, and a dash alone as no amount', () => {
    expect(parseSwedishAmount('\u2014250,50', ',')).toBe(-250.5)
    expect(parseSwedishAmount('\u2014', ',')).toBeNull()
  })

  it('with a comma mark reads the dot only as grouping', () => {
    expect(parseSwedishAmount('1.234', ',')).toBe(1234)
    expect(parseSwedishAmount('1.234,56', ',')).toBe(1234.56)
    expect(parseSwedishAmount('-349,00', ',')).toBe(-349)
    expect(parseSwedishAmount('12.50', ',')).toBeNull()
  })
})
