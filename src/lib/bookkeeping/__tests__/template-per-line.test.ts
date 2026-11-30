import { describe, it, expect } from 'vitest'
import {
  applyTemplate,
  convertLibraryToBookingTemplate,
  DEFAULT_TEMPLATE_VAT_RATE,
  isPerLineTemplate,
  perLineTemplateFormLines,
  templateFormLines,
  templateLineLabel,
  templateLinesToSave,
  templateLineVatRate,
  withTemplateLineAccount,
} from '../template-library'
import { checkTemplateLines, withLineAmount } from '../template-line-edit'
import { BookingTemplateAmountModeSchema, BookingTemplateLineSchema } from '../booking-template-schemas'
import type { BookingTemplateLibrary, BookingTemplateLibraryLine } from '@/types'

function makeTemplate(lines: BookingTemplateLibraryLine[], overrides: Partial<BookingTemplateLibrary> = {}): BookingTemplateLibrary {
  return {
    id: 'tpl-dagskassa',
    company_id: 'co-1',
    team_id: null,
    created_by: 'user-1',
    name: 'Dagskassa',
    description: '',
    category: 'other',
    entity_type: 'all',
    lines,
    is_system: false,
    is_active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

const CHART: Record<string, string> = {
  '1910': 'Kassa',
  '1580': 'Fordringar för kontokort och frikort',
  '1930': 'Företagskonto',
  '3001': 'Försäljning inom Sverige, 25 % moms',
  '3002': 'Försäljning inom Sverige, 12 % moms',
  '3003': 'Försäljning inom Sverige, 6 % moms',
  '2611': 'Utgående moms på försäljning inom Sverige, 25 %',
  '2621': 'Utgående moms på försäljning inom Sverige, 12 %',
  '2631': 'Utgående moms på försäljning inom Sverige, 6 %',
}
const accountName = (account: string) => CHART[account]

// A daily cash register report: fixed rows, no text on most of them, VAT
// lines without a rate of their own.
const Z_REPORT_LINES: BookingTemplateLibraryLine[] = [
  { account: '1910', label: '', side: 'debit', type: 'settlement' },
  { account: '1580', label: 'Kort', side: 'debit', type: 'settlement' },
  { account: '1930', label: '', side: 'debit', type: 'settlement' },
  { account: '3001', label: '', side: 'credit', type: 'business', dimensions: { '1': 'KS01' } },
  { account: '3002', label: '', side: 'credit', type: 'business' },
  { account: '3003', label: '', side: 'credit', type: 'business' },
  { account: '2611', label: '', side: 'credit', type: 'vat' },
  { account: '2621', label: '', side: 'credit', type: 'vat' },
  { account: '2631', label: '', side: 'credit', type: 'vat' },
]
const perLine = makeTemplate(Z_REPORT_LINES, { amount_mode: 'per_line' })

/** Types one figure on the line of `account`, on the side its template line books. */
function typed<L extends { account_number: string; debit_amount: string; credit_amount: string }>(
  lines: L[],
  account: string,
  value: string,
): L[] {
  const index = lines.findIndex((l) => l.account_number === account)
  const side = Z_REPORT_LINES[index].side === 'debit' ? 'debit_amount' : 'credit_amount'
  return withLineAmount(lines, index, side, value)
}

describe('isPerLineTemplate', () => {
  it('is a per-line template only when its mode says so; a row without the mode is a ratio template', () => {
    expect(isPerLineTemplate({ amount_mode: 'per_line' })).toBe(true)
    expect(isPerLineTemplate({ amount_mode: 'ratio' })).toBe(false)
    expect(isPerLineTemplate({})).toBe(false)
    expect(isPerLineTemplate({ amount_mode: null })).toBe(false)
  })
})

describe('per-line template apply', () => {
  it('gives every line its own empty amount, its text (or the account name) and a business line its dimensions', () => {
    const lines = templateFormLines(perLine, 5000, accountName)
    expect(lines).toHaveLength(Z_REPORT_LINES.length)
    for (const line of lines) {
      expect(line.debit_amount).toBe('')
      expect(line.credit_amount).toBe('')
    }
    expect(lines.map((l) => l.line_description)).toEqual([
      'Kassa',
      'Kort',
      'Företagskonto',
      'Försäljning inom Sverige, 25 % moms',
      'Försäljning inom Sverige, 12 % moms',
      'Försäljning inom Sverige, 6 % moms',
      'Utgående moms på försäljning inom Sverige, 25 %',
      'Utgående moms på försäljning inom Sverige, 12 %',
      'Utgående moms på försäljning inom Sverige, 6 %',
    ])
    expect(lines[3].dimensions).toEqual({ '1': 'KS01' })
    expect(lines[6]).not.toHaveProperty('dimensions')
  })

  it('ignores the total it is handed: a per-line template has none', () => {
    expect(templateFormLines(perLine, 5000, accountName)).toEqual(perLineTemplateFormLines(Z_REPORT_LINES, accountName))
    expect(templateFormLines(perLine, 0, accountName)).toEqual(perLineTemplateFormLines(Z_REPORT_LINES, accountName))
  })

  it('drops the lines left empty or at 0 and books the balanced rest', () => {
    let lines = templateFormLines(perLine, 0, accountName)
    lines = typed(lines, '1910', '1120')
    lines = typed(lines, '1580', '1000')
    lines = typed(lines, '1930', '0')
    lines = typed(lines, '3001', '800')
    lines = typed(lines, '2611', '200')
    lines = typed(lines, '3002', '1000')
    lines = typed(lines, '2621', '120')
    // 3003 and 2631 left empty: no 6 % sales today.

    const check = checkTemplateLines(lines)
    expect(check.bookable).toBe(true)
    expect(check.difference).toBe(0)
    expect(check.totalDebit).toBe(2120)
    expect(check.totalCredit).toBe(2120)
    expect(check.postLines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1910', 1120, 0],
      ['1580', 1000, 0],
      ['3001', 0, 800],
      ['3002', 0, 1000],
      ['2611', 0, 200],
      ['2621', 0, 120],
    ])
    expect(check.postLines.find((l) => l.account_number === '3001')).toMatchObject({
      line_description: 'Försäljning inom Sverige, 25 % moms',
      dimensions: { '1': 'KS01' },
    })
  })

  it('refuses to book while debit and credit differ, and says by how much', () => {
    let lines = templateFormLines(perLine, 0, accountName)
    lines = typed(lines, '1910', '1120')
    lines = typed(lines, '3001', '800')
    lines = typed(lines, '2611', '200')

    const check = checkTemplateLines(lines)
    expect(check.bookable).toBe(false)
    expect(check.difference).toBe(120)
    expect(check.incomplete).toBe(0)
  })

  it('refuses to book with nothing typed', () => {
    const check = checkTemplateLines(templateFormLines(perLine, 0, accountName))
    expect(check.bookable).toBe(false)
    expect(check.postLines).toEqual([])
  })
})

describe('ratio templates stay as they were', () => {
  const ratioLines: BookingTemplateLibraryLine[] = [
    { account: '4010', label: 'Varuinköp', side: 'debit', type: 'business', ratio: 0.8 },
    { account: '2641', label: 'Ingående moms', side: 'debit', type: 'vat', vat_rate: 0.25 },
    { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1 },
  ]

  it('templateFormLines books a ratio template, or one without a mode, exactly as applyTemplate', () => {
    for (const template of [makeTemplate(ratioLines), makeTemplate(ratioLines, { amount_mode: 'ratio' })]) {
      expect(templateFormLines(template, 1250)).toEqual(applyTemplate(ratioLines, 1250))
    }
    expect(applyTemplate(ratioLines, 1250)).toEqual([
      { account_number: '4010', debit_amount: '1000.00', credit_amount: '', line_description: 'Varuinköp' },
      { account_number: '2641', debit_amount: '250.00', credit_amount: '', line_description: 'Ingående moms' },
      { account_number: '1930', debit_amount: '', credit_amount: '1250.00', line_description: 'Företagskonto' },
    ])
  })

  it('a label wins over the account name, as typed', () => {
    expect(applyTemplate(ratioLines, 1250, accountName).map((l) => l.line_description)).toEqual([
      'Varuinköp',
      'Ingående moms',
      'Företagskonto',
    ])
  })

  it('a set rate wins over the account: 25 % on 2621 stays 25 %', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '3002', label: 'Försäljning', side: 'credit', type: 'business', ratio: 0.8 },
      { account: '2621', label: 'Moms', side: 'credit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: 'Bank', side: 'debit', type: 'settlement', ratio: 1 },
    ]
    expect(applyTemplate(lines, 1250)[1].credit_amount).toBe('250.00')
  })

  it('a rate of 0 set on a line books as before, never the account rate', () => {
    // A set 0 is a set rate: the line takes the total by its share, as it
    // always did, and 2611 does not turn it into 25 % moms.
    const lines: BookingTemplateLibraryLine[] = [
      { account: '2611', label: 'Moms', side: 'credit', type: 'vat', vat_rate: 0 },
      { account: '1930', label: 'Bank', side: 'debit', type: 'settlement', ratio: 1 },
    ]
    expect(applyTemplate(lines, 1000)[0].credit_amount).toBe('1000.00')
  })
})

describe('templateLineLabel', () => {
  it('uses the label, else the account name from the chart, else nothing', () => {
    expect(templateLineLabel({ account: '3001', label: 'Bar' }, accountName)).toBe('Bar')
    expect(templateLineLabel({ account: '3001', label: '' }, accountName)).toBe('Försäljning inom Sverige, 25 % moms')
    expect(templateLineLabel({ account: '3001', label: '   ' }, accountName)).toBe('Försäljning inom Sverige, 25 % moms')
    expect(templateLineLabel({ account: '3001', label: '' })).toBe('')
    expect(templateLineLabel({ account: '9999', label: '' }, accountName)).toBe('')
  })

  it('reads a stored line without the label key as one without text', () => {
    const stored = { account: '1910' } as unknown as BookingTemplateLibraryLine
    expect(templateLineLabel(stored, accountName)).toBe('Kassa')
    expect(applyTemplate([stored, { account: '3001', label: 'X', side: 'credit', type: 'business' }], 100, accountName)[0].line_description).toBe('Kassa')
  })
})

describe('templateLineVatRate: the rate from the account', () => {
  it('reads the rate of an utgående moms account for one rate', () => {
    expect(templateLineVatRate({ account: '2611' })).toBe(0.25)
    expect(templateLineVatRate({ account: '2621' })).toBe(0.12)
    expect(templateLineVatRate({ account: '2631' })).toBe(0.06)
  })

  it('has no rate for an account that is for no one rate', () => {
    expect(templateLineVatRate({ account: '2641' })).toBeUndefined()
    expect(templateLineVatRate({ account: '3001' })).toBeUndefined()
  })

  it('keeps a rate set on the line', () => {
    expect(templateLineVatRate({ account: '2621', vat_rate: 0.25 })).toBe(0.25)
    expect(templateLineVatRate({ account: '2641', vat_rate: 0.12 })).toBe(0.12)
  })

  it('applyTemplate takes 12 % and 6 % VAT out of the total on 2621 and 2631 lines without a rate', () => {
    const lines = (vatAccount: string, sales: string): BookingTemplateLibraryLine[] => [
      { account: '1910', label: 'Kassa', side: 'debit', type: 'settlement', ratio: 1 },
      { account: sales, label: 'Försäljning', side: 'credit', type: 'business', ratio: 1 },
      { account: vatAccount, label: 'Moms', side: 'credit', type: 'vat' },
    ]
    expect(applyTemplate(lines('2621', '3002'), 1120)[2].credit_amount).toBe('120.00')
    expect(applyTemplate(lines('2631', '3003'), 1060)[2].credit_amount).toBe('60.00')
    expect(applyTemplate(lines('2611', '3001'), 1250)[2].credit_amount).toBe('250.00')
  })

  it('the converter reads the account rate of a moms line without one', () => {
    const tpl = makeTemplate([
      { account: '3002', label: 'Försäljning', side: 'credit', type: 'business', ratio: 1 },
      { account: '2621', label: 'Moms', side: 'credit', type: 'vat' },
      { account: '1930', label: 'Bank', side: 'debit', type: 'settlement', ratio: 1 },
    ])
    const converted = convertLibraryToBookingTemplate(tpl)
    expect(converted?.vat_treatment).toBe('reduced_12')
    expect(converted?.vat_rate).toBe(0.12)
  })
})

describe('convertLibraryToBookingTemplate on a per-line template', () => {
  it('is never a bank-row category: it has no total to take from the row', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '6570', label: 'Avgift', side: 'debit', type: 'business' },
      { account: '1930', label: 'Bank', side: 'credit', type: 'settlement' },
    ]
    expect(convertLibraryToBookingTemplate(makeTemplate(lines))).not.toBeNull()
    expect(convertLibraryToBookingTemplate(makeTemplate(lines, { amount_mode: 'per_line' }))).toBeNull()
  })
})

describe('withTemplateLineAccount (the template editor)', () => {
  const vatLine = (account: string, vat_rate?: number): BookingTemplateLibraryLine => ({
    account,
    label: '',
    side: 'credit',
    type: 'vat',
    ...(vat_rate === undefined ? {} : { vat_rate }),
  })

  it('a moms line without a rate keeps following its account', () => {
    const next = withTemplateLineAccount(vatLine('2611'), '2621')
    expect(next.account).toBe('2621')
    expect(next).not.toHaveProperty('vat_rate')
    expect(templateLineVatRate(next)).toBe(0.12)
  })

  it("a rate equal to the old account's own follows the new account", () => {
    const next = withTemplateLineAccount(vatLine('2611', 0.25), '2631')
    expect(templateLineVatRate(next)).toBe(0.06)
  })

  it('a rate the person chose that differs from the account stays', () => {
    expect(withTemplateLineAccount(vatLine('2611', 0.12), '2631').vat_rate).toBe(0.12)
    expect(withTemplateLineAccount(vatLine('2641', 0.12), '2640').vat_rate).toBe(0.12)
  })

  it('a line that is not a moms line only changes its account', () => {
    const line: BookingTemplateLibraryLine = { account: '3001', label: 'X', side: 'credit', type: 'business', ratio: 0.5 }
    expect(withTemplateLineAccount(line, '3002')).toEqual({ ...line, account: '3002' })
  })
})

describe('templateLinesToSave', () => {
  const lines: BookingTemplateLibraryLine[] = [
    { account: '1910', label: '', side: 'debit', type: 'settlement', ratio: 1 },
    { account: '3002', label: '', side: 'credit', type: 'business', ratio: 1 },
    { account: '2621', label: '', side: 'credit', type: 'vat' },
    { account: '2641', label: '', side: 'debit', type: 'vat' },
    { account: '2611', label: '', side: 'credit', type: 'vat', vat_rate: 0.12 },
  ]

  it("saves a moms line's rate as the editor shows it: the account's, else the starting rate; a chosen one stays", () => {
    const saved = templateLinesToSave(lines, 'ratio')
    expect(saved.map((l) => l.vat_rate)).toEqual([undefined, undefined, 0.12, DEFAULT_TEMPLATE_VAT_RATE, 0.12])
    expect(saved[0].ratio).toBe(1)
  })

  it('saves a per-line template without shares, keeping accounts, sides and types', () => {
    const saved = templateLinesToSave(lines, 'per_line')
    for (const line of saved) expect(line).not.toHaveProperty('ratio')
    expect(saved.map((l) => [l.account, l.side, l.type])).toEqual(lines.map((l) => [l.account, l.side, l.type]))
  })
})

describe('BookingTemplateLineSchema: text is optional', () => {
  const line = { account: '1910', side: 'debit', type: 'settlement' }

  it('accepts a line without a label, with null, or with an empty one, and stores it as empty', () => {
    for (const body of [line, { ...line, label: null }, { ...line, label: '' }]) {
      const parsed = BookingTemplateLineSchema.safeParse(body)
      expect(parsed.success).toBe(true)
      expect(parsed.success && parsed.data.label).toBe('')
    }
  })

  it('keeps a label as sent', () => {
    const parsed = BookingTemplateLineSchema.safeParse({ ...line, label: 'Kassa' })
    expect(parsed.success && parsed.data.label).toBe('Kassa')
  })
})

describe('BookingTemplateAmountModeSchema', () => {
  it('accepts the two modes and nothing else', () => {
    expect(BookingTemplateAmountModeSchema.safeParse('ratio').success).toBe(true)
    expect(BookingTemplateAmountModeSchema.safeParse('per_line').success).toBe(true)
    expect(BookingTemplateAmountModeSchema.safeParse('total').success).toBe(false)
  })
})
