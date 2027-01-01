import { describe, it, expect } from 'vitest'
import { applyTemplate, convertLibraryToBookingTemplate, deriveTemplateLinesFromBooking, getTemplateScope, LIBRARY_TEMPLATE_PREFIX, libraryLinesForSkattekonto, libraryLinesTouchSkattekonto, linesWithoutDimensions, templateAccountNames, templateLinesToSave, templateLineVatRate, templateShareLines, templateLinesUnbalanced, withTemplateLineAccount } from '../template-library'
import { BookingTemplateLineSchema } from '../booking-template-schemas'
import { roundOre } from '@/lib/money'
import { lineBalance } from '../line-balance'
import type { BookingTemplateLibrary, BookingTemplateLibraryLine } from '@/types'

function makeLibraryTemplate(lines: BookingTemplateLibraryLine[], overrides: Partial<BookingTemplateLibrary> = {}): BookingTemplateLibrary {
  return {
    id: 'tpl-1',
    company_id: 'co-1',
    team_id: null,
    created_by: 'user-1',
    name: 'Test template',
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

describe('applyTemplate', () => {
  it('copies dimensions onto business lines only', () => {
    const lines: BookingTemplateLibraryLine[] = [
      {
        account: '5410',
        label: 'Förbrukning',
        side: 'debit',
        type: 'business',
        ratio: 1,
        dimensions: { '1': 'KS01', '6': 'P001' },
      },
      // A bag on a settlement line is not a template's to set: it is dropped.
      { account: '1930', label: 'Bank', side: 'credit', type: 'settlement', ratio: 1, dimensions: { '6': 'P001' } },
    ]
    const result = applyTemplate(lines, 1000)
    expect(result[0].dimensions).toEqual({ '1': 'KS01', '6': 'P001' })
    expect(result[1].dimensions).toBeUndefined()
  })

  it('adds no dimensions key to a line without a bag, or with an empty one', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '5410', label: 'Förbrukning', side: 'debit', type: 'business', ratio: 1, dimensions: { '1': ' ' } },
      { account: '1930', label: 'Bank', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    for (const line of applyTemplate(lines, 1000)) expect(line).not.toHaveProperty('dimensions')
  })

  it('creates simple two-line debit/credit entries', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '1630', label: 'Skattekonto', side: 'debit', type: 'business', ratio: 1.0 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1.0 },
    ]
    const result = applyTemplate(lines, 10000)
    expect(result).toHaveLength(2)
    expect(result[0]).toEqual({
      account_number: '1630',
      debit_amount: '10000.00',
      credit_amount: '',
      line_description: 'Skattekonto',
    })
    expect(result[1]).toEqual({
      account_number: '1930',
      debit_amount: '',
      credit_amount: '10000.00',
      line_description: 'Företagskonto',
    })
  })

  it('calculates VAT correctly for reverse charge (EU purchase)', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '4010', label: 'Varuinköp', side: 'debit', type: 'business', ratio: 1.0 },
      { account: '2614', label: 'Utgående moms', side: 'credit', type: 'vat', vat_rate: 0.25 },
      { account: '2645', label: 'Ingående moms', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1.0 },
    ]
    // Total payment is 10000 SEK. The supplier charged no VAT, so the payment
    // IS the beskattningsunderlag: fiktiv moms = 10000 * 0.25 on top, never
    // extracted out of the total.
    const result = applyTemplate(lines, 10000)
    expect(result).toHaveLength(4)
    // Business line = 10000 * 1.0
    expect(result[0].debit_amount).toBe('10000.00')
    // VAT = 10000 * 0.25 = 2500 on both offsetting legs
    expect(result[1].credit_amount).toBe('2500.00')
    expect(result[2].debit_amount).toBe('2500.00')
    // Settlement = 10000
    expect(result[3].credit_amount).toBe('10000.00')
  })

  it('reverse charge regression: 807.99 gives 202.00, not 161.60 (20%)', () => {
    // User-reported bug: the seeded "Inköp EU-tjänster, omvänd moms 25%"
    // template produced 807.99 * 0.25 / 1.25 = 161.60 (the inclusive
    // back-calculation, i.e. 20% of the amount) instead of 807.99 * 0.25.
    const lines: BookingTemplateLibraryLine[] = [
      { account: '6540', label: 'IT-tjänster', side: 'debit', type: 'business', ratio: 1.0 },
      { account: '2614', label: 'Utgående moms omvänd skattskyldighet 25%', side: 'credit', type: 'vat', vat_rate: 0.25 },
      { account: '2645', label: 'Beräknad ingående moms 25%', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1.0 },
    ]
    const result = applyTemplate(lines, 807.99)
    const byAccount = Object.fromEntries(result.map((l) => [l.account_number, l]))
    expect(byAccount['6540'].debit_amount).toBe('807.99')
    expect(byAccount['2614'].credit_amount).toBe('202.00')
    expect(byAccount['2645'].debit_amount).toBe('202.00')
    expect(byAccount['1930'].credit_amount).toBe('807.99')
    // The entry balances: the fiktiv legs net to zero.
    const sumDebit = result.reduce((s, l) => s + (parseFloat(l.debit_amount || '0') || 0), 0)
    const sumCredit = result.reduce((s, l) => s + (parseFloat(l.credit_amount || '0') || 0), 0)
    expect(sumDebit).toBeCloseTo(sumCredit, 2)
  })

  it('applies a four-decimal share to öre and still balances (särskild löneskatt, crm#1657)', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '7412', label: 'Pensionsförsäkring', side: 'debit', type: 'business', ratio: 1 },
      { account: '7533', label: 'Särskild löneskatt', side: 'debit', type: 'business', ratio: 0.2426 },
      { account: '2514', label: 'Beräknad särskild löneskatt', side: 'credit', type: 'business', ratio: 0.2426 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    const result = applyTemplate(lines, 12345.67)
    const byAccount = Object.fromEntries(result.map((l) => [l.account_number, l]))
    // 12 345.67 * 0.2426 = 2 995.0595... rounded to öre
    expect(byAccount['7533'].debit_amount).toBe('2995.06')
    expect(byAccount['2514'].credit_amount).toBe('2995.06')
    const sumDebit = result.reduce((s, l) => s + (parseFloat(l.debit_amount || '0') || 0), 0)
    const sumCredit = result.reduce((s, l) => s + (parseFloat(l.credit_amount || '0') || 0), 0)
    expect(Math.round(sumDebit * 100) / 100).toBe(Math.round(sumCredit * 100) / 100)
  })

  it('applies reduced-rate reverse charge (2624/2645 at 12%) on top of the base', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '4010', label: 'Varuinköp', side: 'debit', type: 'business', ratio: 1.0 },
      { account: '2624', label: 'Utgående moms omvänd 12%', side: 'credit', type: 'vat', vat_rate: 0.12 },
      { account: '2645', label: 'Beräknad ingående moms 12%', side: 'debit', type: 'vat', vat_rate: 0.12 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1.0 },
    ]
    const result = applyTemplate(lines, 1000)
    expect(result[1].credit_amount).toBe('120.00')
    expect(result[2].debit_amount).toBe('120.00')
  })

  it('save-as-mall then apply round-trips a correct reverse-charge booking', () => {
    // A correctly booked RC purchase saved via "Spara som mall" and re-applied
    // must reproduce the 25%-of-base fiktiv moms, not shrink it to 20%.
    const source = [
      { account_number: '6540', debit_amount: '807.99', credit_amount: '' },
      { account_number: '2645', debit_amount: '202.00', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '202.00' },
      { account_number: '1930', debit_amount: '', credit_amount: '807.99' },
    ]
    const derived = deriveTemplateLinesFromBooking(source)
    expect(derived.find((l) => l.account === '2614')!.vat_rate).toBe(0.25)
    const applied = applyTemplate(derived, 807.99)
    const byAccount = Object.fromEntries(applied.map((l) => [l.account_number, l]))
    expect(byAccount['2614'].credit_amount).toBe('202.00')
    expect(byAccount['2645'].debit_amount).toBe('202.00')
    expect(byAccount['6540'].debit_amount).toBe('807.99')
  })

  it('save-as-mall then apply round-trips a reverse-charge booking with its basis pair (crm#1096)', () => {
    // What the momskod "tjänster utanför EU, 25 %" books on 6540: the 4531 /
    // 4598 basis pair nets to zero like the fiktiv pair. Counted toward the
    // total it doubled it, and the re-applied mall booked half of everything.
    const source = [
      { account_number: '6540', debit_amount: '1000', credit_amount: '' },
      { account_number: '2645', debit_amount: '250', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '250' },
      { account_number: '4531', debit_amount: '1000', credit_amount: '' },
      { account_number: '4598', debit_amount: '', credit_amount: '1000' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000' },
    ]
    const derived = deriveTemplateLinesFromBooking(source)
    expect(derived.find((l) => l.account === '1930')!.type).toBe('settlement')
    expect(derived.find((l) => l.account === '2614')!.vat_rate).toBe(0.25)

    const applied = applyTemplate(derived, 1000)
    expect(applied.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['6540', '1000.00', ''],
      ['2645', '250.00', ''],
      ['2614', '', '250.00'],
      ['4531', '1000.00', ''],
      ['4598', '', '1000.00'],
      ['1930', '', '1000.00'],
    ])
  })

  // A basis pair the mall did not know as one counted toward the total: the
  // total doubled, every share halved and the applied mall did not balance.
  const asRows = (lines: ReadonlyArray<readonly [string, string, string]>) =>
    lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount }))
  const roundTrip = (lines: ReadonlyArray<readonly [string, string, string]>, total: number) =>
    applyTemplate(deriveTemplateLinesFromBooking(asRows(lines)), total)
      .map((l) => [l.account_number, l.debit_amount, l.credit_amount])
  const inOre = (lines: ReadonlyArray<readonly [string, string, string]>) =>
    lines.map(([account, debit, credit]) => [account, debit && `${debit}.00`, credit && `${credit}.00`])

  it('save-as-mall then apply rebuilds a reverse-charge verifikat whose basis pair is offset on a chart\'s own 4599', () => {
    // As a source system books the pair: 4535 against its own 4599, not BAS 4598.
    const verifikat = [
      ['6540', '1000', ''],
      ['2645', '250', ''],
      ['2614', '', '250'],
      ['4535', '1000', ''],
      ['4599', '', '1000'],
      ['1930', '', '1000'],
    ] as const
    expect(roundTrip(verifikat, 1000)).toEqual(inOre(verifikat))
  })

  it('save-as-mall then apply rebuilds an import whose basis (4545-4547, ruta 50) is booked as a pair', () => {
    // Import moms on 2615, 2625 or 2635 (rutor 60-62) and its basis on 4545,
    // 4546 or 4547 (ruta 50), offset on 4598 or a chart's own 4599.
    const cases = [
      ['4545', '2615', '250', '4598'], ['4546', '2625', '120', '4598'], ['4547', '2635', '60', '4598'],
      ['4545', '2615', '250', '4599'],
    ] as const
    for (const [basis, output, vat, offset] of cases) {
      const verifikat = [
        ['4080', '1000', ''],
        ['2645', vat, ''],
        [output, '', vat],
        [basis, '1000', ''],
        [offset, '', '1000'],
        ['2440', '', '1000'],
      ] as const
      expect(roundTrip(verifikat, 1000)).toEqual(inOre(verifikat))
    }
  })

  it('save-as-mall then apply rebuilds a verifikat that is the basis pair alone, beside its fiktiv moms', () => {
    // Import moms booked on its own, with its basis on 4545 for ruta 50, and
    // a reverse-charge self-assessment the same way: no payment to leave the
    // pair out of, so the pair carries the total.
    const alone = (basis: string, offset: string, input: string, output: string) => [
      [basis, '1000', ''],
      [offset, '', '1000'],
      [input, '250', ''],
      [output, '', '250'],
    ] as const
    const cases = [
      alone('4545', '4598', '2645', '2615'), alone('4545', '4599', '2645', '2615'),
      alone('4535', '4598', '2645', '2614'), alone('4535', '4599', '2645', '2614'),
      alone('4425', '4598', '2647', '2614'),
    ]
    for (const verifikat of cases) {
      expect(roundTrip(verifikat, 1000)).toEqual(inOre(verifikat))
      // A credit note mirrors every side.
      const mirrored = verifikat.map(([account, debit, credit]) => [account, credit, debit] as const)
      expect(roundTrip(mirrored, 1000)).toEqual(inOre(mirrored))
    }
    // The pair alone without moms books the pair.
    const pairOnly = [['4545', '1000', ''], ['4598', '', '1000']] as const
    expect(roundTrip(pairOnly, 1000)).toEqual(inOre(pairOnly))
  })

  it('save-as-mall then apply rebuilds a verifikat whose 4590-4599 line balances no basis', () => {
    // A chart's own 4590 holds costs to re-invoice. It is an offset only
    // where it balances a basis on the other side.
    const reInvoiced = [
      ['4590', '600', ''],
      ['6540', '400', ''],
      ['1930', '', '1000'],
    ] as const
    const besideACostOnABasisAccount = [
      ['4535', '1000', ''],
      ['2645', '250', ''],
      ['2614', '', '250'],
      ['4590', '', '100'],
      ['1930', '', '900'],
    ] as const
    for (const verifikat of [reInvoiced, besideACostOnABasisAccount]) {
      expect(roundTrip(verifikat, 1000)).toEqual(inOre(verifikat))
    }
  })

  it('save-as-mall then apply rebuilds a basis split by rate under one offset, beside a cost on a basis account', () => {
    const verifikat = [
      ['4531', '600', ''],
      ['6540', '400', ''],
      ['4535', '250', ''],
      ['4536', '150', ''],
      ['4598', '', '400'],
      ['1930', '', '1000'],
    ] as const
    expect(roundTrip(verifikat, 1000)).toEqual(inOre(verifikat))
    expect(templateShareLines(deriveTemplateLinesFromBooking(asRows(verifikat))).map((l) => [l.account, l.ratio]))
      .toEqual([['4531', 0.6], ['6540', 0.4]])
  })

  it('save-as-mall then apply rebuilds one offset for many basis lines', () => {
    // Sixteen purchases on their basis lines, one 4598 for them all: too many
    // to try every combination of, and all of them balance the offset.
    const verifikat = [
      ...Array.from({ length: 16 }, () => [['6540', '62.50', ''], ['4535', '62.50', '']] as const).flat(),
      ['4598', '', '1000'],
      ['2645', '250', ''],
      ['2614', '', '250'],
      ['1930', '', '1000'],
    ] as const
    expect(roundTrip(verifikat, 1000)).toEqual(verifikat.map(([account, debit, credit]) => [
      account, debit && Number(debit).toFixed(2), credit && Number(credit).toFixed(2),
    ]))
  })

  it('save-as-mall then apply rebuilds a pair beside lines that balance nothing', () => {
    const toFixed = (verifikat: ReadonlyArray<readonly [string, string, string]>) =>
      verifikat.map(([account, debit, credit]) => [
        account, debit && Number(debit).toFixed(2), credit && Number(credit).toFixed(2),
      ])
    // A basis split by rate under a 4599, with a chart's own 4590 credited
    // on the same side: the 4590 is no part of the pair.
    const besideA4590 = [
      ['6540', '1000', ''],
      ['4535', '250', ''],
      ['4536', '150', ''],
      ['4599', '', '400'],
      ['4590', '', '100'],
      ['1930', '', '900'],
    ] as const
    // Ten basis lines on one account under one 4599, beside a cost booked
    // straight on another basis account: too many lines to try every
    // combination of, but one account balances the offset.
    const tenOnOneAccount = [
      ['4531', '600', ''],
      ['6540', '400', ''],
      ...Array.from({ length: 10 }, () => ['4535', '25', ''] as const),
      ['4599', '', '250'],
      ['1930', '', '1000'],
    ] as const
    for (const verifikat of [besideA4590, tenOnOneAccount]) {
      expect(roundTrip(verifikat, 1000)).toEqual(toFixed(verifikat))
    }
  })

  it('reads a 4598 that balances no basis as the offset it always is, as main did', () => {
    // The legs two öre apart: no amount pairs them, but BAS keeps nothing
    // else on 4598, so the pair stays out of the total and the mall balances.
    const applied = applyTemplate(deriveTemplateLinesFromBooking(asRows([
      ['6540', '1000', ''],
      ['2645', '250', ''],
      ['2614', '', '250'],
      ['4535', '1000', ''],
      ['4598', '', '1000.02'],
      ['1930', '', '999.98'],
    ])), 1000)
    const sum = (side: 'debit_amount' | 'credit_amount') => applied.reduce((s, l) => s + (Number(l[side]) || 0), 0)
    expect(roundOre(sum('debit_amount'))).toBe(roundOre(sum('credit_amount')))
    expect(applied.find((l) => l.account_number === '6540')!.debit_amount).toBe('1000.00')
    // A mall typed by hand with the offset's share left unset.
    expect(templateShareLines([
      { account: '6540', label: '', side: 'debit', type: 'business', ratio: 0.6 },
      { account: '6550', label: '', side: 'debit', type: 'business', ratio: 0.4 },
      { account: '4535', label: '', side: 'debit', type: 'business', ratio: 0.6 },
      { account: '4598', label: '', side: 'credit', type: 'business' },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]).map((l) => l.account)).toEqual(['6540', '6550'])
  })

  it('save-as-mall then apply rebuilds an import at 12 % on half of the total, with or without its basis pair', () => {
    // Import moms has no reverse-charge basis to read a rate from: the pair
    // reads 6 % off the amounts, which books it back on any total split the
    // same way. Booked straight on 4546 it reads the same, as on main.
    const withPair = [
      ['4080', '500', ''],
      ['5710', '500', ''],
      ['2645', '60', ''],
      ['2625', '', '60'],
      ['4546', '500', ''],
      ['4598', '', '500'],
      ['2440', '', '1000'],
    ] as const
    const onTheBasisAccount = [
      ['4546', '500', ''],
      ['5710', '500', ''],
      ['2645', '60', ''],
      ['2625', '', '60'],
      ['2440', '', '1000'],
    ] as const
    for (const verifikat of [withPair, onTheBasisAccount]) {
      expect(roundTrip(verifikat, 1000)).toEqual(inOre(verifikat))
    }
  })

  it('keeps a 45xx cost line in the total when no 4598 offset sits beside it', () => {
    const derived = deriveTemplateLinesFromBooking([
      { account_number: '4535', debit_amount: '1000', credit_amount: '' },
      { account_number: '2645', debit_amount: '250', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '250' },
      { account_number: '2440', debit_amount: '', credit_amount: '1000' },
    ])
    expect(derived.find((l) => l.account === '4535')).toMatchObject({ type: 'business', ratio: 1 })
    expect(derived.find((l) => l.account === '2440')).toMatchObject({ type: 'settlement', ratio: 1 })
  })

  it('handles representation with 25% input VAT', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '6072', label: 'Representation', side: 'debit', type: 'business', ratio: 1.0 },
      { account: '2641', label: 'Ingående moms', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1.0 },
    ]
    // Total paid = 1250 (1000 + 250 VAT)
    const result = applyTemplate(lines, 1250)
    expect(result).toHaveLength(3)
    // Business = 1000: the cost net of the VAT taken out of the same total
    expect(result[0].debit_amount).toBe('1000.00')
    // VAT = 1250 * 0.25 / 1.25 = 250
    expect(result[1].debit_amount).toBe('250.00')
    // Settlement = 1250
    expect(result[2].credit_amount).toBe('1250.00')
    expect(lineBalance(result).balanced).toBe(true)
  })

  it('rounds monetary values to 2 decimal places', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '4010', label: 'Varuinköp', side: 'debit', type: 'business', ratio: 1.0 },
      { account: '2641', label: 'Ingående moms', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: 'Bank', side: 'credit', type: 'settlement', ratio: 1.0 },
    ]
    // 333.33 should produce clean rounding
    const result = applyTemplate(lines, 333.33)
    // 333.33 - 66.67: the cost net of the VAT
    expect(result[0].debit_amount).toBe('266.66')
    // 333.33 * 0.25 / 1.25 = 66.666 → 66.67
    expect(result[1].debit_amount).toBe('66.67')
    expect(result[2].credit_amount).toBe('333.33')
    expect(lineBalance(result).balanced).toBe(true)
  })
})

describe('applyTemplate: a mall with one cost/revenue line and ordinary moms books the net', () => {
  // The mall editor shows no share on a lone cost/revenue line: it stays 1.
  // Booked at total x 1 beside an ordinary moms line that takes the VAT out of
  // the same total, the verifikat was short by exactly the VAT on the other side.
  const amounts = [100, 1000, 1234.56, 99.99, 3333.33, 0.7, 1.26, 987654.33]
  const amountsOf = (lines: BookingTemplateLibraryLine[], total: number) =>
    applyTemplate(lines, total).map((l) => [l.account_number, l.debit_amount || l.credit_amount])

  it('books a purchase with one cost line and 25 % ingående moms at the net, as the editor saves it', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '2018', label: '', side: 'credit', type: 'settlement', ratio: 1 },
      { account: '2641', label: '', side: 'debit', type: 'vat', ratio: 1, vat_rate: 0.25 },
      { account: '4000', label: '', side: 'debit', type: 'business' },
    ]
    expect(amountsOf(lines, 1000)).toEqual([['2018', '1000.00'], ['2641', '200.00'], ['4000', '800.00']])
    for (const total of amounts) expect(lineBalance(applyTemplate(lines, total)).balanced).toBe(true)
  })

  it('books one cost line at 12 % and 6 % to the öre, where no share typed with four decimals does', () => {
    for (const vat_rate of [0.12, 0.06]) {
      const lines: BookingTemplateLibraryLine[] = [
        { account: '2018', label: '', side: 'credit', type: 'settlement', ratio: 1 },
        { account: '5831', label: '', side: 'debit', type: 'business', ratio: 1 },
        { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate },
      ]
      for (const total of amounts) {
        const result = applyTemplate(lines, total)
        expect(lineBalance(result).balanced).toBe(true)
        // The cost is the total less the VAT, the gross split's net.
        expect(Number(result[1].debit_amount)).toBe(roundOre(total - Number(result[2].debit_amount)))
      }
    }
    expect(amountsOf([
      { account: '2018', label: '', side: 'credit', type: 'settlement', ratio: 1 },
      { account: '5831', label: '', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.12 },
    ], 1000)).toEqual([['2018', '1000.00'], ['5831', '892.86'], ['2641', '107.14']])
  })

  it('books a sale with one revenue line and utgående moms at the net, saved with share 1, the net\'s share or none', () => {
    for (const ratio of [1, 0.8, undefined]) {
      const lines: BookingTemplateLibraryLine[] = [
        { account: '1930', label: '', side: 'debit', type: 'settlement', ratio: 1 },
        { account: '3001', label: '', side: 'credit', type: 'business', ...(ratio === undefined ? {} : { ratio }) },
        { account: '2610', label: '', side: 'credit', type: 'vat', vat_rate: 0.25 },
      ]
      expect(amountsOf(lines, 1250)).toEqual([['1930', '1250.00'], ['3001', '1000.00'], ['2610', '250.00']])
    }
  })

  it('balances a mall saved from a verifikat at 12 %, whose share has four decimals', () => {
    const derived = deriveTemplateLinesFromBooking([
      { account_number: '5831', debit_amount: '892.86', credit_amount: '' },
      { account_number: '2641', debit_amount: '107.14', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000.00' },
    ])
    for (const total of amounts) expect(lineBalance(applyTemplate(derived, total)).balanced).toBe(true)
  })

  it('books every mall that already balanced exactly as before', () => {
    const balancedBefore: BookingTemplateLibraryLine[][] = [
      // Representation with its share set to the net (the system mall's 0.8)
      [
        { account: '6072', label: '', side: 'debit', type: 'business', ratio: 0.8 },
        { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
        { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
      ],
      // Reverse charge: the fiktiv moms nets out, the cost is the whole total
      [
        { account: '4010', label: '', side: 'debit', type: 'business', ratio: 1 },
        { account: '2614', label: '', side: 'credit', type: 'vat', vat_rate: 0.25 },
        { account: '2645', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
        { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
      ],
      // Reverse charge with its basis pair, which is no share of the cost
      [
        { account: '4535', label: '', side: 'debit', type: 'business', ratio: 1 },
        { account: '4598', label: '', side: 'credit', type: 'business', ratio: 1 },
        { account: '6540', label: '', side: 'debit', type: 'business', ratio: 1 },
        { account: '2614', label: '', side: 'credit', type: 'vat', vat_rate: 0.25 },
        { account: '2645', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
        { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
      ],
      // A transfer without moms
      [
        { account: '1630', label: '', side: 'debit', type: 'business', ratio: 1 },
        { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
      ],
    ]
    for (const lines of balancedBefore) expect(lineBalance(applyTemplate(lines, 1000)).balanced).toBe(true)
    expect(amountsOf(balancedBefore[0], 1000)).toEqual([['6072', '800.00'], ['2641', '200.00'], ['1930', '1000.00']])
    expect(amountsOf(balancedBefore[1], 1000)).toEqual([['4010', '1000.00'], ['2614', '250.00'], ['2645', '250.00'], ['1930', '1000.00']])
    expect(amountsOf(balancedBefore[2], 1000)).toEqual([
      ['4535', '1000.00'], ['4598', '1000.00'], ['6540', '1000.00'], ['2614', '250.00'], ['2645', '250.00'], ['1930', '1000.00'],
    ])
  })

  it('keeps the shares of a mall with several cost/revenue lines', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '5420', label: '', side: 'debit', type: 'business', ratio: 0.4 },
      { account: '6991', label: '', side: 'debit', type: 'business', ratio: 0.4 },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(amountsOf(lines, 1000)).toEqual([['5420', '400.00'], ['6991', '400.00'], ['2641', '200.00'], ['1930', '1000.00']])
  })

  // A mistake in another line must still show as a verifikat that does not
  // balance: the cost line is never stretched to cover it.
  it('keeps total x share when the ordinary moms sits across from the cost line', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '2018', label: '', side: 'credit', type: 'settlement', ratio: 1 },
      { account: '2641', label: '', side: 'credit', type: 'vat', ratio: 1, vat_rate: 0.25 },
      { account: '5460', label: '', side: 'debit', type: 'business' },
    ]
    expect(amountsOf(lines, 1000)).toEqual([['2018', '1000.00'], ['2641', '200.00'], ['5460', '1000.00']])
    expect(lineBalance(applyTemplate(lines, 1000)).balanced).toBe(false)
  })

  it('keeps total x share beside reverse charge with its input moms on 2641', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '4535', label: '', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '2614', label: '', side: 'credit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(amountsOf(lines, 1000)).toEqual([['4535', '1000.00'], ['2641', '200.00'], ['2614', '250.00'], ['1930', '1000.00']])
    expect(lineBalance(applyTemplate(lines, 1000)).balanced).toBe(false)
  })

  it('keeps total x share when two moms rates are taken out of one total', () => {
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '5831', debit_amount: '852.00', credit_amount: '' },
      { account_number: '2641', debit_amount: '60.00', credit_amount: '' },
      { account_number: '2641', debit_amount: '88.00', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000.00' },
    ])
    expect(applyTemplate(lines, 1000)[0].debit_amount).toBe('852.00')
  })

  it('keeps total x share when the share leaves a part without moms', () => {
    // Saved from D 5010 1100, D 2641 250, K 1930 1350: 100 kr of the cost had no moms.
    const purchase = deriveTemplateLinesFromBooking([
      { account_number: '5010', debit_amount: '1100.00', credit_amount: '' },
      { account_number: '2641', debit_amount: '250.00', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '1350.00' },
    ])
    expect(applyTemplate(purchase, 1350)[0].debit_amount).toBe('1099.98')
    expect(lineBalance(applyTemplate(purchase, 1350)).balanced).toBe(false)
    const sale = deriveTemplateLinesFromBooking([
      { account_number: '1930', debit_amount: '1100.00', credit_amount: '' },
      { account_number: '3001', debit_amount: '', credit_amount: '900.00' },
      { account_number: '2611', debit_amount: '', credit_amount: '200.00' },
    ])
    expect(lineBalance(applyTemplate(sale, 1100)).balanced).toBe(false)
    const zeroShare: BookingTemplateLibraryLine[] = [
      { account: '1930', label: '', side: 'debit', type: 'settlement', ratio: 1 },
      { account: '3001', label: '', side: 'credit', type: 'business', ratio: 0 },
      { account: '2610', label: '', side: 'credit', type: 'vat', vat_rate: 0.25 },
    ]
    expect(amountsOf(zeroShare, 1250)).toEqual([['1930', '1250.00'], ['3001', '0.00'], ['2610', '250.00']])
    // One unit off the net's share in the fourth decimal is a part without moms
    // too: D 5010 80 010, D 2641 19 990, K 1930 100 000 saves 0,8001.
    const nearNet = deriveTemplateLinesFromBooking([
      { account_number: '5010', debit_amount: '80010.00', credit_amount: '' },
      { account_number: '2641', debit_amount: '19990.00', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '100000.00' },
    ])
    expect(nearNet[0].ratio).toBe(0.8001)
    expect(applyTemplate(nearNet, 100000)[0].debit_amount).toBe('80010.00')
    expect(lineBalance(applyTemplate(nearNet, 100000)).balanced).toBe(false)
  })

  it('keeps total x share beside a second moms line without a rate, so a mall that balanced still does', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '5410', label: '', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '2618', label: '', side: 'credit', type: 'vat', vat_rate: 0, ratio: 0.2 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(amountsOf(lines, 1000)).toEqual([['5410', '1000.00'], ['2641', '200.00'], ['2618', '200.00'], ['1930', '1000.00']])
    expect(lineBalance(applyTemplate(lines, 1000)).balanced).toBe(true)
  })

  it('keeps total x share when the payment is not the total, so a mall saved with the net as its total still balances', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '5410', label: '', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1.2 },
    ]
    expect(amountsOf(lines, 1000)).toEqual([['5410', '1000.00'], ['2641', '200.00'], ['1930', '1200.00']])
    expect(lineBalance(applyTemplate(lines, 1000)).balanced).toBe(true)
  })

  it('keeps total x share when the moms line sits on an account that holds no ordinary moms', () => {
    for (const account of ['5710', '2650', '8314']) {
      const lines: BookingTemplateLibraryLine[] = [
        { account: '4000', label: '', side: 'debit', type: 'business', ratio: 1 },
        { account, label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
        { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
      ]
      expect(amountsOf(lines, 1000)).toEqual([['4000', '1000.00'], [account, '200.00'], ['1930', '1000.00']])
      expect(lineBalance(applyTemplate(lines, 1000)).balanced).toBe(false)
    }
  })

  it('books the net at a negative total too', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '4000', label: '', side: 'debit', type: 'business' },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '2018', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(amountsOf(lines, -1000)).toEqual([['4000', '-800.00'], ['2641', '-200.00'], ['2018', '-1000.00']])
  })

  it('keeps total x share when a reverse-charge or import basis account sits beside ordinary moms', () => {
    const basisAsCost: BookingTemplateLibraryLine[] = [
      { account: '4535', label: '', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(amountsOf(basisAsCost, 1000)).toEqual([['4535', '1000.00'], ['2641', '200.00'], ['1930', '1000.00']])
    expect(lineBalance(applyTemplate(basisAsCost, 1000)).balanced).toBe(false)
    const importAsCost: BookingTemplateLibraryLine[] = [
      { account: '4545', label: '', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(lineBalance(applyTemplate(importAsCost, 1000)).balanced).toBe(false)
    const pairBesideCost: BookingTemplateLibraryLine[] = [
      { account: '4535', label: '', side: 'debit', type: 'business', ratio: 1 },
      { account: '4598', label: '', side: 'credit', type: 'business', ratio: 1 },
      { account: '6540', label: '', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(applyTemplate(pairBesideCost, 1000)[2].debit_amount).toBe('1000.00')
    expect(lineBalance(applyTemplate(pairBesideCost, 1000)).balanced).toBe(false)
  })

  it('keeps total x share without moms, and at a zero total', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '6570', label: '', side: 'debit', type: 'business', ratio: 1 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(amountsOf(lines, 500)).toEqual([['6570', '500.00'], ['1930', '500.00']])
    expect(amountsOf(lines, 0)).toEqual([['6570', '0.00'], ['1930', '0.00']])
    const withMoms: BookingTemplateLibraryLine[] = [
      { account: '4000', label: '', side: 'debit', type: 'business' },
      { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '2018', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(amountsOf(withMoms, 0)).toEqual([['4000', '0.00'], ['2641', '0.00'], ['2018', '0.00']])
  })
})

describe('deriveTemplateLinesFromBooking', () => {
  it('preserves dimensions on derived business lines only', () => {
    const lines = deriveTemplateLinesFromBooking([
      {
        account_number: '5420',
        debit_amount: '385.40',
        credit_amount: '',
        dimensions: { '1': 'KS01', '6': 'P001' },
      },
      { account_number: '2641', debit_amount: '96.40', credit_amount: '', dimensions: { '1': 'KS01' } },
      { account_number: '2893', debit_amount: '', credit_amount: '481.80', dimensions: { '1': 'KS01' } },
    ])
    expect(lines.find((l) => l.account === '5420')!.dimensions).toEqual({
      '1': 'KS01',
      '6': 'P001',
    })
    expect(lines.find((l) => l.account === '2641')).not.toHaveProperty('dimensions')
    expect(lines.find((l) => l.account === '2893')).not.toHaveProperty('dimensions')
  })

  it('a derived template gives the booking its tags back when applied', () => {
    const derived = deriveTemplateLinesFromBooking([
      { account_number: '5420', debit_amount: '400.00', credit_amount: '', dimensions: { '6': 'P001' } },
      { account_number: '1930', debit_amount: '', credit_amount: '400.00' },
    ])
    const applied = applyTemplate(derived, 250)
    expect(applied.find((l) => l.account_number === '5420')!.dimensions).toEqual({ '6': 'P001' })
    expect(applied.find((l) => l.account_number === '1930')).not.toHaveProperty('dimensions')
  })

  it('classifies cost + input VAT + settlement (the Bokför direkt shape)', () => {
    // Mirrors the screenshot: 2641 D 96.40, 5420 D 385.40, 2893 K 481.80.
    const lines = deriveTemplateLinesFromBooking(
      [
        { account_number: '2641', debit_amount: '96.40', credit_amount: '' },
        { account_number: '5420', debit_amount: '385.40', credit_amount: '' },
        { account_number: '2893', debit_amount: '', credit_amount: '481.80' },
      ],
      { '2641': 'Debiterad ingående moms', '5420': 'Programvaror', '2893': 'Avräkning ägare' },
    )

    const vat = lines.find((l) => l.account === '2641')!
    expect(vat.type).toBe('vat')
    expect(vat.vat_rate).toBe(0.25)
    expect(vat.side).toBe('debit')

    const cost = lines.find((l) => l.account === '5420')!
    expect(cost.type).toBe('business')
    expect(cost.label).toBe('Programvaror')

    const settlement = lines.find((l) => l.account === '2893')!
    expect(settlement.type).toBe('settlement')
    expect(settlement.ratio).toBe(1)
    expect(settlement.side).toBe('credit')

    // Exactly one business + one settlement → convertible for the tx picker.
    expect(convertLibraryToBookingTemplate(
      { id: 'x', company_id: null, team_id: null, created_by: null, name: 'n', description: '', category: 'other', entity_type: 'all', lines, is_system: false, is_active: true, created_at: '', updated_at: '' },
    )).not.toBeNull()
  })

  it('re-applying the derived template reproduces the original split (± öre)', () => {
    const source = [
      { account_number: '5420', debit_amount: '385.40', credit_amount: '' },
      { account_number: '2641', debit_amount: '96.40', credit_amount: '' },
      { account_number: '2893', debit_amount: '', credit_amount: '481.80' },
    ]
    const applied = applyTemplate(deriveTemplateLinesFromBooking(source), 481.8)
    const byAccount = Object.fromEntries(applied.map((l) => [l.account_number, l]))
    expect(Number(byAccount['5420'].debit_amount)).toBeCloseTo(385.4, 1)
    expect(Number(byAccount['2641'].debit_amount)).toBeCloseTo(96.36, 1)
    expect(Number(byAccount['2893'].credit_amount)).toBeCloseTo(481.8, 2)
  })

  it('derives a simple two-line transfer (one business + one settlement)', () => {
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '1630', debit_amount: '10000', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '10000' },
    ])
    expect(lines).toHaveLength(2)
    expect(lines.filter((l) => l.type === 'settlement')).toHaveLength(1)
    expect(lines.filter((l) => l.type === 'business')).toHaveLength(1)
    // The credit leg is tagged settlement on an equal-amount tie.
    expect(lines.find((l) => l.account === '1930')!.type).toBe('settlement')
  })

  it('falls back to the account number when no name is supplied', () => {
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '1630', debit_amount: '500', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '500' },
    ])
    expect(lines.every((l) => l.label.length > 0)).toBe(true)
    expect(lines.find((l) => l.account === '1630')!.label).toBe('1630')
  })

  it('drops rows without a 4-digit account or amount and returns [] below two lines', () => {
    expect(
      deriveTemplateLinesFromBooking([
        { account_number: '', debit_amount: '100', credit_amount: '' },
        { account_number: '19', debit_amount: '', credit_amount: '100' },
        { account_number: '1930', debit_amount: '0', credit_amount: '' },
      ]),
    ).toEqual([])
  })

  it('snaps a 12% VAT line to the reduced rate', () => {
    // Hotel: 5830 net 1000, 2641 VAT 120, 1930 gross 1120.
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '5830', debit_amount: '1000', credit_amount: '' },
      { account_number: '2641', debit_amount: '120', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '1120' },
    ])
    expect(lines.find((l) => l.account === '2641')!.vat_rate).toBe(0.12)
    expect(lines.find((l) => l.account === '1930')!.type).toBe('settlement')
  })

  // A dagskassa books both reduced rates side by side: card, cash and Swish
  // in, sales at 6 % (3003, moms 2631) and at 12 % (3002, moms 2621) out.
  // Read against the whole day's total, each moms line came out wrong.
  const dagskassa = [
    { account_number: '1686', debit_amount: '2100', credit_amount: '' },
    { account_number: '1910', debit_amount: '560', credit_amount: '' },
    { account_number: '1930', debit_amount: '1200', credit_amount: '' },
    { account_number: '3003', debit_amount: '', credit_amount: '1000' },
    { account_number: '2631', debit_amount: '', credit_amount: '60' },
    { account_number: '3002', debit_amount: '', credit_amount: '2500' },
    { account_number: '2621', debit_amount: '', credit_amount: '300' },
  ]
  const vatRates = (lines: BookingTemplateLibraryLine[]) =>
    lines.filter((l) => l.type === 'vat').map((l) => [l.account, l.vat_rate])

  it('gives each utgående moms line of a two-rate dagskassa its own account\'s rate', () => {
    expect(vatRates(deriveTemplateLinesFromBooking(dagskassa))).toEqual([['2631', 0.06], ['2621', 0.12]])
  })

  it('reads the rate off the account, not the amounts, when every line carries the same amount', () => {
    // A verifikat typed with 1 kr on each line, only to save its accounts.
    const placeholder = dagskassa.map((row) => ({
      ...row,
      debit_amount: row.debit_amount ? '1' : '',
      credit_amount: row.credit_amount ? '1' : '',
    }))
    expect(vatRates(deriveTemplateLinesFromBooking(placeholder))).toEqual([['2631', 0.06], ['2621', 0.12]])
  })

  it('stores the line as the mall editor saves a moms line left on its account', () => {
    const vatLines = deriveTemplateLinesFromBooking(dagskassa).filter((l) => l.type === 'vat')
    // The editor saves a moms line without a chosen rate with its account's
    // rate (templateLinesToSave)...
    const leftOnAccount = vatLines.map(({ vat_rate: _rate, ...line }) => line)
    expect(templateLinesToSave(leftOnAccount, 'ratio')).toEqual(vatLines)
    // ...and reads that rate as following the account (withTemplateLineAccount):
    // the 6 % line moved to 2611 is 25 %.
    const moved = withTemplateLineAccount(vatLines[0], '2611')
    expect(moved.vat_rate).toBeUndefined()
    expect(templateLineVatRate(moved)).toBe(0.25)
  })

  it('keeps a single-rate sale at its rate', () => {
    // Restaurant food: 1930 gross 1120, 3002 net 1000, 2621 moms 120.
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '1930', debit_amount: '1120', credit_amount: '' },
      { account_number: '3002', debit_amount: '', credit_amount: '1000' },
      { account_number: '2621', debit_amount: '', credit_amount: '120' },
    ])
    expect(vatRates(lines)).toEqual([['2621', 0.12]])
  })

  it('still reads ingående moms (2641, for no one rate) off the amounts', () => {
    // A book at 6 %: 6970 net 500, 2641 moms 30, 1930 gross 530.
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '6970', debit_amount: '500', credit_amount: '' },
      { account_number: '2641', debit_amount: '30', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '530' },
    ])
    expect(vatRates(lines)).toEqual([['2641', 0.06]])
  })

  it('keeps a moms line that carries the whole total booking the whole amount', () => {
    // No moms on a base: a moms balance moved, vilande to ordinary moms or
    // onto the skattekonto. Read as 0 %, such a line books the whole total.
    const transfers = [
      [
        { account_number: '2618', debit_amount: '250', credit_amount: '' },
        { account_number: '2611', debit_amount: '', credit_amount: '250' },
      ],
      [
        { account_number: '2611', debit_amount: '2500', credit_amount: '' },
        { account_number: '1630', debit_amount: '', credit_amount: '2500' },
      ],
    ]
    for (const rows of transfers) {
      const derived = deriveTemplateLinesFromBooking(rows)
      expect(derived.filter((l) => l.type === 'vat').every((l) => l.vat_rate === 0)).toBe(true)
      expect(applyTemplate(derived, 1000).map((l) => [l.account_number, l.debit_amount, l.credit_amount]))
        .toEqual(rows.map((r) => [r.account_number, r.debit_amount ? '1000.00' : '', r.credit_amount ? '1000.00' : '']))
    }
  })

  it('leaves a reverse-charge pair to the basis it was self-assessed on', () => {
    // Non-EU services at 12 % on the basis account 4532: the fiktiv pair
    // 2645 / 2624 is 12 % of the 1000 basis.
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '4532', debit_amount: '1000', credit_amount: '' },
      { account_number: '2645', debit_amount: '120', credit_amount: '' },
      { account_number: '2624', debit_amount: '', credit_amount: '120' },
      { account_number: '2440', debit_amount: '', credit_amount: '1000' },
    ])
    expect(vatRates(lines)).toEqual([['2645', 0.12], ['2624', 0.12]])
  })

  // Without a basis line a fiktiv pair's rate is read off the amounts against
  // the whole total. Where that reading does not book the pair back, the
  // output account decides: 2614, 2624 and 2634 are 25, 12 and 6 % (rutor
  // 30-32), the import accounts 2615, 2625 and 2635 the same (rutor 60-62),
  // and the input leg takes the rate of the output leg it offsets.
  const applied = (lines: BookingTemplateLibraryLine[], total: number) =>
    applyTemplate(lines, total).map((l) => [l.account_number, l.debit_amount, l.credit_amount])

  it('reads a reverse-charge pair\'s rate off its output account when every line carries the same amount', () => {
    // A verifikat typed with 1 kr on each line, only to save its accounts:
    // the pair read 100 %, snapped to 25 % whatever the account.
    const cases = [
      ['2614', '2645', 0.25, '250.00'], ['2624', '2645', 0.12, '120.00'], ['2634', '2645', 0.06, '60.00'],
      ['2624', '2647', 0.12, '120.00'],
      ['2615', '2645', 0.25, '250.00'], ['2625', '2645', 0.12, '120.00'], ['2635', '2645', 0.06, '60.00'],
    ] as const
    for (const [output, input, rate, vat] of cases) {
      const lines = deriveTemplateLinesFromBooking([
        { account_number: '4010', debit_amount: '1', credit_amount: '' },
        { account_number: input, debit_amount: '1', credit_amount: '' },
        { account_number: output, debit_amount: '', credit_amount: '1' },
        { account_number: '2440', debit_amount: '', credit_amount: '1' },
      ])
      expect(vatRates(lines)).toEqual([[input, rate], [output, rate]])
      // Applied, both legs book the rate on top of the total.
      expect(applied(lines, 1000)).toEqual([
        ['4010', '1000.00', ''],
        [input, vat, ''],
        [output, '', vat],
        ['2440', '', '1000.00'],
      ])
    }
  })

  it('gives a pair on part of the total its output account\'s rate, as its basis pair does', () => {
    // An EU service at 25 % on 600 of a 1000 payment, the other 400 without
    // moms. Read against the whole total the pair was 15 %, snapped to 12 %:
    // neither the 150 nor 2614's rate. A ratio mall books moms on the whole
    // total, so with or without its 4531 / 4598 basis pair the mall books 25 %
    // of the total; a per-line mall keeps the 150.
    const rows = [
      { account_number: '6540', debit_amount: '600', credit_amount: '' },
      { account_number: '2645', debit_amount: '150', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '150' },
      { account_number: '6550', debit_amount: '400', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000' },
    ]
    const withBasisPair = [
      ...rows,
      { account_number: '4531', debit_amount: '600', credit_amount: '' },
      { account_number: '4598', debit_amount: '', credit_amount: '600' },
    ]
    for (const source of [rows, withBasisPair]) {
      const lines = deriveTemplateLinesFromBooking(source)
      expect(vatRates(lines)).toEqual([['2645', 0.25], ['2614', 0.25]])
      expect(applied(lines, 1000).filter(([account]) => account === '2645' || account === '2614'))
        .toEqual([['2645', '250.00', ''], ['2614', '', '250.00']])
    }
  })

  it('keeps a rate read off the amounts that books the pair back', () => {
    // 12 % on half of the total reads as 6 %, which books the 60 back on any
    // total split the same way; a pair booked at 12 % on 2614 is booked back
    // at 12 %. The account's rate would change what such a mall books.
    const cases = [
      [[
        { account_number: '6540', debit_amount: '500', credit_amount: '' },
        { account_number: '6550', debit_amount: '500', credit_amount: '' },
        { account_number: '2645', debit_amount: '60', credit_amount: '' },
        { account_number: '2624', debit_amount: '', credit_amount: '60' },
        { account_number: '2440', debit_amount: '', credit_amount: '1000' },
      ], 0.06, '60.00'],
      [[
        { account_number: '6540', debit_amount: '1000', credit_amount: '' },
        { account_number: '2645', debit_amount: '120', credit_amount: '' },
        { account_number: '2614', debit_amount: '', credit_amount: '120' },
        { account_number: '2440', debit_amount: '', credit_amount: '1000' },
      ], 0.12, '120.00'],
    ] as const
    for (const [rows, rate, vat] of cases) {
      const lines = deriveTemplateLinesFromBooking([...rows])
      expect(lines.filter((l) => l.type === 'vat').map((l) => l.vat_rate)).toEqual([rate, rate])
      expect(applied(lines, 1000).filter(([account]) => account.startsWith('26')).map(([, d, c]) => d || c))
        .toEqual([vat, vat])
    }
  })

  it('pairs each input leg with one output leg, so two rates keep both pairs whole', () => {
    // Two pairs of one amount: each 2645 line offsets one output leg, so
    // neither takes the other pair's rate and the mall still balances.
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '6540', debit_amount: '1', credit_amount: '' },
      { account_number: '2645', debit_amount: '1', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '1' },
      { account_number: '4010', debit_amount: '1', credit_amount: '' },
      { account_number: '2645', debit_amount: '1', credit_amount: '' },
      { account_number: '2624', debit_amount: '', credit_amount: '1' },
      { account_number: '1930', debit_amount: '', credit_amount: '2' },
    ])
    expect(vatRates(lines)).toEqual([['2645', 0.25], ['2614', 0.25], ['2645', 0.12], ['2624', 0.12]])
  })

  it('pairs legs a rounding öre apart', () => {
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '4010', debit_amount: '1', credit_amount: '' },
      { account_number: '2645', debit_amount: '1.01', credit_amount: '' },
      { account_number: '2624', debit_amount: '', credit_amount: '1' },
      { account_number: '3740', debit_amount: '', credit_amount: '0.01' },
      { account_number: '2440', debit_amount: '', credit_amount: '1' },
    ])
    expect(vatRates(lines)).toEqual([['2645', 0.12], ['2624', 0.12]])
  })

  it('decides a pair\'s rate once, so legs a rounding öre apart keep one rate', () => {
    // 12 % on 1000 with the legs an öre apart: the reading books 2614 back
    // and 2645 is an öre further off. Decided leg by leg, 2645 took 25 % and
    // the mall booked 1250 against 1120.
    const straddling = deriveTemplateLinesFromBooking([
      { account_number: '6540', debit_amount: '1000', credit_amount: '' },
      { account_number: '2645', debit_amount: '120.02', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '120.01' },
      { account_number: '3740', debit_amount: '', credit_amount: '0.01' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000' },
    ])
    expect(vatRates(straddling)).toEqual([['2645', 0.12], ['2614', 0.12]])
    const mirrored = deriveTemplateLinesFromBooking([
      { account_number: '6540', debit_amount: '1000', credit_amount: '' },
      { account_number: '3740', debit_amount: '0.01', credit_amount: '' },
      { account_number: '2645', debit_amount: '120.01', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '120.02' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000' },
    ])
    const [input, output] = mirrored.filter((l) => l.type === 'vat')
    expect(input.vat_rate).toBe(output.vat_rate)
  })

  it('leaves an output leg beside an input leg it does not match to the amounts, as before', () => {
    // Half of the fiktiv moms deductible (2645 carries 75 of the 150 on
    // 2614), and one 2645 line for two output legs: no input leg offsets one
    // output leg, and an output leg's own rate alone would split them.
    const partlyDeducted = deriveTemplateLinesFromBooking([
      { account_number: '6540', debit_amount: '1075', credit_amount: '' },
      { account_number: '2645', debit_amount: '75', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '150' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000' },
    ])
    expect(vatRates(partlyDeducted)).toEqual([['2645', 0.06], ['2614', 0.12]])
    const oneInputLine = deriveTemplateLinesFromBooking([
      { account_number: '6540', debit_amount: '240', credit_amount: '' },
      { account_number: '4010', debit_amount: '500', credit_amount: '' },
      { account_number: '2645', debit_amount: '120', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '60' },
      { account_number: '2624', debit_amount: '', credit_amount: '60' },
      { account_number: '2440', debit_amount: '', credit_amount: '740' },
    ])
    expect(vatRates(oneInputLine)).toEqual([['2645', 0.12], ['2614', 0.06], ['2624', 0.06]])
  })

  // crm#1321: a card or Swish payout, 1930 D / 1580 K at the same amount. The
  // equal-amount tie went to the credit leg and tagged the receivable
  // "Betalning", which the bank dialog then rewrote to 1930.
  it('tags the bank line settlement when both legs carry the total (crm#1321)', () => {
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '1930', debit_amount: '495', credit_amount: '' },
      { account_number: '1580', debit_amount: '', credit_amount: '495' },
    ])
    expect(lines.map((l) => [l.account, l.side, l.type])).toEqual([
      ['1930', 'debit', 'settlement'],
      ['1580', 'credit', 'business'],
    ])
    expect(lines.find((l) => l.account === '1580')!.ratio).toBe(1)
  })

  it('tags the bank line settlement on a debit-side revenue booking as well', () => {
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '3004', debit_amount: '', credit_amount: '1200' },
      { account_number: '1930', debit_amount: '1200', credit_amount: '' },
    ])
    expect(lines.find((l) => l.account === '1930')!.type).toBe('settlement')
    expect(lines.find((l) => l.account === '3004')!.type).toBe('business')
  })

  it('keeps the amount rule between two bank lines (a transfer): the credit leg', () => {
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '1940', debit_amount: '5000', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '5000' },
    ])
    expect(lines.find((l) => l.account === '1930')!.type).toBe('settlement')
    expect(lines.find((l) => l.account === '1940')!.type).toBe('business')
  })

  it('never tags a bank line that carries only part of the total: the mall must stay balanced', () => {
    // Paid partly from the bank and partly by the owner. The settlement leg
    // takes the whole total, so it has to be the line that carries it.
    const source = [
      { account_number: '5410', debit_amount: '1000', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '600' },
      { account_number: '2893', debit_amount: '', credit_amount: '400' },
    ]
    const lines = deriveTemplateLinesFromBooking(source)
    expect(lines.find((l) => l.account === '5410')!.type).toBe('settlement')
    const applied = applyTemplate(lines, 1000)
    const debit = applied.reduce((s, l) => s + (parseFloat(l.debit_amount) || 0), 0)
    const credit = applied.reduce((s, l) => s + (parseFloat(l.credit_amount) || 0), 0)
    expect(debit).toBeCloseTo(credit, 2)
    expect(applied.find((l) => l.account_number === '1930')!.credit_amount).toBe('600.00')
  })

  it('keeps the amount rule when no bank line is booked (owner paid)', () => {
    const lines = deriveTemplateLinesFromBooking([
      { account_number: '2893', debit_amount: '', credit_amount: '481.80' },
      { account_number: '5420', debit_amount: '481.80', credit_amount: '' },
    ])
    expect(lines.find((l) => l.account === '2893')!.type).toBe('settlement')
  })
})

describe('templateAccountNames (crm#1821)', () => {
  const catalog = [
    { account_number: '1930', account_name: 'Företagskonto' },
    { account_number: '6540', account_name: 'IT-tjänster' },
  ]

  it("labels a company's own account, which BAS does not know, with its name", () => {
    const chart = [
      { account_number: '1930', account_name: 'Företagskonto' },
      { account_number: '1589', account_name: 'Kortfordran egen' },
    ]
    const derived = deriveTemplateLinesFromBooking(
      [
        { account_number: '1930', debit_amount: '1000', credit_amount: '' },
        { account_number: '1589', debit_amount: '', credit_amount: '1000' },
      ],
      templateAccountNames(chart, catalog),
    )
    expect(derived.map((l) => [l.account, l.label])).toEqual([
      ['1930', 'Företagskonto'],
      ['1589', 'Kortfordran egen'],
    ])
  })

  it('reads the catalogue for a standard account the company has not activated', () => {
    expect(templateAccountNames([], catalog)['6540']).toBe('IT-tjänster')
  })

  it("lets the company's own name for an account win, and ignores a blank one", () => {
    const names = templateAccountNames(
      [
        { account_number: '1930', account_name: 'Bank, vardag' },
        { account_number: '6540', account_name: '  ' },
      ],
      catalog,
    )
    expect(names['1930']).toBe('Bank, vardag')
    expect(names['6540']).toBe('IT-tjänster')
  })
})

describe('templateShareLines', () => {
  // What the mall editor (TemplateForm) shows share inputs for and checks
  // sums to 1.0: a basis pair there read as three shares summing to 3.
  it('leaves the basis pair of a reverse-charge mall out of the shares (crm#1096)', () => {
    const derived = deriveTemplateLinesFromBooking([
      { account_number: '6540', debit_amount: '1000', credit_amount: '' },
      { account_number: '2645', debit_amount: '250', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '250' },
      { account_number: '4531', debit_amount: '1000', credit_amount: '' },
      { account_number: '4598', debit_amount: '', credit_amount: '1000' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000' },
    ])
    expect(templateShareLines(derived).map((l) => [l.account, l.ratio])).toEqual([['6540', 1]])
  })

  it('keeps every cost line of a split mall beside the basis pair', () => {
    // A momskod on 6540 (600) and none on 6550 (400): the fiktiv moms is 25 %
    // of the 600 basis. Read against the whole total it was 15 %, snapped to 12 %.
    const derived = deriveTemplateLinesFromBooking([
      { account_number: '6540', debit_amount: '600', credit_amount: '' },
      { account_number: '2645', debit_amount: '150', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '150' },
      { account_number: '4531', debit_amount: '600', credit_amount: '' },
      { account_number: '4598', debit_amount: '', credit_amount: '600' },
      { account_number: '6550', debit_amount: '400', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000' },
    ])
    const shares = templateShareLines(derived)
    expect(shares.map((l) => [l.account, l.ratio])).toEqual([['6540', 0.6], ['6550', 0.4]])
    expect(shares.reduce((sum, l) => sum + (l.ratio ?? 1), 0)).toBe(1)
    expect(derived.filter((l) => l.type === 'vat').map((l) => [l.account, l.vat_rate]))
      .toEqual([['2645', 0.25], ['2614', 0.25]])
  })

  it('reads a fiktiv leg\'s rate from a cost line on a basis account in a split booking', () => {
    // 4531 carries its own basis (600), so there is no 4598 pair to read.
    const derived = deriveTemplateLinesFromBooking([
      { account_number: '4531', debit_amount: '600', credit_amount: '' },
      { account_number: '2645', debit_amount: '150', credit_amount: '' },
      { account_number: '2614', debit_amount: '', credit_amount: '150' },
      { account_number: '6550', debit_amount: '400', credit_amount: '' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000' },
    ])
    expect(derived.filter((l) => l.type === 'vat').map((l) => [l.account, l.vat_rate]))
      .toEqual([['2645', 0.25], ['2614', 0.25]])
  })

  it('leaves an import basis pair and a pair offset on a chart\'s own 4599 out of the shares', () => {
    const shares = (offset: string, basis: string) => templateShareLines(deriveTemplateLinesFromBooking([
      { account_number: '6540', debit_amount: '600', credit_amount: '' },
      { account_number: '6550', debit_amount: '400', credit_amount: '' },
      { account_number: '2645', debit_amount: '150', credit_amount: '' },
      { account_number: basis === '4545' ? '2615' : '2614', debit_amount: '', credit_amount: '150' },
      { account_number: basis, debit_amount: '600', credit_amount: '' },
      { account_number: offset, debit_amount: '', credit_amount: '600' },
      { account_number: '1930', debit_amount: '', credit_amount: '1000' },
    ])).map((l) => [l.account, l.ratio])
    expect(shares('4598', '4545')).toEqual([['6540', 0.6], ['6550', 0.4]])
    expect(shares('4599', '4535')).toEqual([['6540', 0.6], ['6550', 0.4]])
    expect(shares('4599', '4545')).toEqual([['6540', 0.6], ['6550', 0.4]])
  })

  it('keeps a line that balances no basis a share: a chart\'s own 4590, a cost on a basis account', () => {
    const shares = (rows: Array<[string, string, string]>) => templateShareLines(deriveTemplateLinesFromBooking(
      rows.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
    )).map((l) => [l.account, l.ratio])
    // Costs to re-invoice on 4590, with and without a pair beside them.
    expect(shares([['4590', '600', ''], ['6540', '400', ''], ['1930', '', '1000']]))
      .toEqual([['4590', 0.6], ['6540', 0.4]])
    expect(shares([
      ['4590', '600', ''], ['6540', '400', ''], ['2645', '100', ''], ['2614', '', '100'],
      ['4535', '400', ''], ['4598', '', '400'], ['1930', '', '1000'],
    ])).toEqual([['4590', 0.6], ['6540', 0.4]])
    // An import cost booked straight on 4545 beside another purchase's pair.
    expect(shares([
      ['4545', '600', ''], ['6540', '300', ''], ['6550', '100', ''], ['2645', '75', ''], ['2614', '', '75'],
      ['4535', '300', ''], ['4598', '', '300'], ['1930', '', '1000'],
    ])).toEqual([['4545', 0.6], ['6540', 0.3], ['6550', 0.1]])
    // A basis split over six lines: each share is rounded to four decimals,
    // so their sum is a few of those off the offset's.
    expect(shares([
      ['6540', '740.70', ''], ['6550', '259.30', ''],
      ...Array.from({ length: 6 }, (): [string, string, string] => ['4535', '123.45', '']),
      ['4598', '', '740.70'], ['1930', '', '1000'],
    ])).toEqual([['6540', 0.7407], ['6550', 0.2593]])
    // A share typed on another line that passes through the offset's keeps
    // its input: the offset pairs with the basis beside it.
    expect(templateShareLines([
      { account: '4545', label: '', side: 'debit', type: 'business', ratio: 0.3 },
      { account: '6540', label: '', side: 'debit', type: 'business', ratio: 0.3 },
      { account: '6550', label: '', side: 'debit', type: 'business', ratio: 0.1 },
      { account: '4535', label: '', side: 'debit', type: 'business', ratio: 0.3 },
      { account: '4598', label: '', side: 'credit', type: 'business', ratio: 0.3 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]).map((l) => l.account)).toEqual(['4545', '6540', '6550'])
    // A mall typed by hand: the pair's legs carry the same share.
    expect(templateShareLines([
      { account: '4590', label: '', side: 'debit', type: 'business', ratio: 0.6 },
      { account: '6540', label: '', side: 'debit', type: 'business', ratio: 0.4 },
      { account: '4535', label: '', side: 'debit', type: 'business', ratio: 0.4 },
      { account: '4599', label: '', side: 'credit', type: 'business', ratio: 0.4 },
      { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 },
    ]).map((l) => l.account)).toEqual(['4590', '6540'])
  })

  it('counts a 45xx line without a 4598 offset as the cost line it is', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '4535', label: 'Tjänster EU', side: 'debit', type: 'business', ratio: 1 },
      { account: '2645', label: 'Moms', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '2614', label: 'Moms', side: 'credit', type: 'vat', vat_rate: 0.25 },
      { account: '2440', label: 'Leverantörsskulder', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(templateShareLines(lines).map((l) => l.account)).toEqual(['4535'])
  })
})

describe('templateLinesUnbalanced', () => {
  const payment = { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 } as const
  const cost = (account: string, side: 'debit' | 'credit', ratio: number) =>
    ({ account, label: '', side, type: 'business', ratio }) as const
  const moms = { account: '2641', label: '', side: 'debit', type: 'vat', vat_rate: 0.25 } as const

  // The editor warned that the shares were not 1.0 together on a mall whose
  // preview balanced, and the person took it for a mall that cannot be used.
  it('is quiet on a pension with its särskild löneskatt: shares on both sides that balance', () => {
    expect(templateLinesUnbalanced([
      payment, cost('7410', 'debit', 1), cost('7533', 'debit', 0.2426), cost('2514', 'credit', 0.2426),
    ])).toBe(false)
  })

  it('is quiet on shares that add up to the total, thirds included', () => {
    expect(templateLinesUnbalanced([payment, cost('5010', 'debit', 0.6), cost('5020', 'debit', 0.4)])).toBe(false)
    expect(templateLinesUnbalanced([
      payment, cost('5010', 'debit', 0.3333), cost('5020', 'debit', 0.3333), cost('5060', 'debit', 0.3333),
    ])).toBe(false)
  })

  it('warns when the shares book more or less than the total', () => {
    expect(templateLinesUnbalanced([payment, cost('5010', 'debit', 0.6), cost('5020', 'debit', 0.6)])).toBe(true)
    expect(templateLinesUnbalanced([payment, cost('5010', 'debit', 0.5), cost('5020', 'debit', 0.4)])).toBe(true)
  })

  it('counts the moms: two cost lines beside it share the net, not the total', () => {
    expect(templateLinesUnbalanced([payment, moms, cost('5010', 'debit', 0.4), cost('5020', 'debit', 0.4)])).toBe(false)
    expect(templateLinesUnbalanced([payment, moms, cost('5010', 'debit', 0.5), cost('5020', 'debit', 0.5)])).toBe(true)
  })

  // No share is shown on a single cost line, so the lines themselves are what is wrong.
  it('warns on one cost line whose payment is missing, doubled or on the same side', () => {
    expect(templateLinesUnbalanced([cost('5410', 'debit', 1), { ...payment, side: 'debit' }])).toBe(true)
    expect(templateLinesUnbalanced([cost('5410', 'debit', 1), moms])).toBe(true)
    expect(templateLinesUnbalanced([cost('5410', 'debit', 1), payment, { ...payment, account: '1940' }])).toBe(true)
  })

  it('is quiet on one cost line and its payment, with or without moms', () => {
    expect(templateLinesUnbalanced([cost('5410', 'debit', 1), payment])).toBe(false)
    expect(templateLinesUnbalanced([cost('5410', 'debit', 1), moms, payment])).toBe(false)
  })
})

describe('linesWithoutDimensions', () => {
  it('drops the dimensions of every line and keeps the rest of the line', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '5410', label: 'Förbrukning', side: 'debit', type: 'business', ratio: 1, dimensions: { '1': 'KS01', '6': 'P001' } },
      { account: '2641', label: 'Ingående moms', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: 'Bank', side: 'credit', type: 'settlement', ratio: 1, dimensions: {} },
    ]
    const stripped = linesWithoutDimensions(lines)
    expect(stripped).toEqual([
      { account: '5410', label: 'Förbrukning', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: 'Ingående moms', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: 'Bank', side: 'credit', type: 'settlement', ratio: 1 },
    ])
    for (const line of stripped) expect(line).not.toHaveProperty('dimensions')
    // The lines handed in are left as they were.
    expect(lines[0].dimensions).toEqual({ '1': 'KS01', '6': 'P001' })
  })
})

describe('getTemplateScope', () => {
  it('identifies system templates', () => {
    expect(getTemplateScope({ is_system: true, team_id: null, company_id: null })).toBe('system')
  })

  it('identifies team templates', () => {
    expect(getTemplateScope({ is_system: false, team_id: 'team-1', company_id: null })).toBe('team')
  })

  it('identifies company templates', () => {
    expect(getTemplateScope({ is_system: false, team_id: null, company_id: 'comp-1' })).toBe('company')
  })
})

describe('convertLibraryToBookingTemplate', () => {
  it('converts a simple 2-line business + settlement template', () => {
    const tpl = makeLibraryTemplate([
      { account: '6072', label: 'Representation', side: 'debit', type: 'business', ratio: 1 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1 },
    ])
    const result = convertLibraryToBookingTemplate(tpl)
    expect(result).not.toBeNull()
    expect(result!.id).toBe(`${LIBRARY_TEMPLATE_PREFIX}tpl-1`)
    expect(result!.direction).toBe('expense')
    expect(result!.debit_account).toBe('6072')
    expect(result!.credit_account).toBe('1930')
    expect(result!.vat_treatment).toBeNull()
  })

  it('identifies direction "income" when business line is on credit', () => {
    const tpl = makeLibraryTemplate([
      { account: '3001', label: 'Försäljning', side: 'credit', type: 'business', ratio: 1 },
      { account: '1930', label: 'Företagskonto', side: 'debit', type: 'settlement', ratio: 1 },
    ])
    const result = convertLibraryToBookingTemplate(tpl)
    expect(result).not.toBeNull()
    expect(result!.direction).toBe('income')
    expect(result!.debit_account).toBe('1930')
    expect(result!.credit_account).toBe('3001')
  })

  it.each([
    [0.25, 'standard_25'],
    [0.12, 'reduced_12'],
    [0.06, 'reduced_6'],
  ] as const)('extracts VAT treatment for rate %f', (rate, treatment) => {
    const tpl = makeLibraryTemplate([
      { account: '4010', label: 'Varor', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: 'Ingående moms', side: 'debit', type: 'vat', vat_rate: rate },
      { account: '1930', label: 'Bank', side: 'credit', type: 'settlement', ratio: 1 },
    ])
    const result = convertLibraryToBookingTemplate(tpl)
    expect(result).not.toBeNull()
    expect(result!.vat_treatment).toBe(treatment)
    expect(result!.vat_rate).toBe(rate)
  })

  it('detects reverse charge via 2614 fictitious output VAT', () => {
    const tpl = makeLibraryTemplate([
      { account: '4056', label: 'EU-varor', side: 'debit', type: 'business', ratio: 1 },
      { account: '2614', label: 'Utg. moms omv.', side: 'credit', type: 'vat', vat_rate: 0.25 },
      { account: '2645', label: 'Ing. moms omv.', side: 'debit', type: 'vat', vat_rate: 0.25 },
      { account: '1930', label: 'Bank', side: 'credit', type: 'settlement', ratio: 1 },
    ])
    const result = convertLibraryToBookingTemplate(tpl)
    expect(result).not.toBeNull()
    expect(result!.vat_treatment).toBe('reverse_charge')
  })

  it('returns null when there are 2 business lines', () => {
    const tpl = makeLibraryTemplate([
      { account: '6072', label: 'A', side: 'debit', type: 'business', ratio: 0.5 },
      { account: '6073', label: 'B', side: 'debit', type: 'business', ratio: 0.5 },
      { account: '1930', label: 'Bank', side: 'credit', type: 'settlement', ratio: 1 },
    ])
    expect(convertLibraryToBookingTemplate(tpl)).toBeNull()
  })

  it('returns null when there is no settlement line', () => {
    const tpl = makeLibraryTemplate([
      { account: '6072', label: 'A', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', label: 'Moms', side: 'debit', type: 'vat', vat_rate: 0.25 },
    ])
    expect(convertLibraryToBookingTemplate(tpl)).toBeNull()
  })

  it('returns null when business and settlement are on the same side', () => {
    const tpl = makeLibraryTemplate([
      { account: '6072', label: 'A', side: 'debit', type: 'business', ratio: 1 },
      { account: '1930', label: 'Bank', side: 'debit', type: 'settlement', ratio: 1 },
    ])
    expect(convertLibraryToBookingTemplate(tpl)).toBeNull()
  })

  it('returns null when lines is not an array', () => {
    const tpl = makeLibraryTemplate([], { lines: null as unknown as BookingTemplateLibraryLine[] })
    expect(convertLibraryToBookingTemplate(tpl)).toBeNull()
  })

  // Real-world shape from before the editor defaulted new lines to 'vat': users
  // would tap "add line" twice and end up with three lines all typed 'business'
  // (the dropdown default at the time). The converter rightly rejects this;
  // the transaction picker now still surfaces these templates and routes the
  // click to the manual booking editor instead of hiding them.
  it('returns null when every line is typed "business" (pre-#589 default)', () => {
    const tpl = makeLibraryTemplate([
      { account: '5420', label: 'Programvara', side: 'debit', type: 'business', ratio: 1 },
      { account: '2640', label: 'Ingående moms', side: 'debit', type: 'business', ratio: 0.25 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'business', ratio: 1 },
    ])
    expect(convertLibraryToBookingTemplate(tpl)).toBeNull()
  })
})

describe('applyTemplate on shapes the converter rejects', () => {
  // The transaction picker's fallback for unconvertible templates is to open
  // the manual booking dialog with initialLines = applyTemplate(raw.lines, |amount|).
  // These tests pin that path: even when the shape is too rich for the simple
  // debit/credit summary, applyTemplate still produces a usable FormLine[].
  it('still produces lines for a split-expense template (two business legs)', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '5420', label: 'Programvara', side: 'debit', type: 'business', ratio: 0.7 },
      { account: '6991', label: 'Övrigt', side: 'debit', type: 'business', ratio: 0.3 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    const result = applyTemplate(lines, 1000)
    expect(result).toHaveLength(3)
    expect(result[0].debit_amount).toBe('700.00')
    expect(result[1].debit_amount).toBe('300.00')
    expect(result[2].credit_amount).toBe('1000.00')
  })

  it('still produces lines when every leg is typed "business"', () => {
    const lines: BookingTemplateLibraryLine[] = [
      { account: '5420', label: 'Programvara', side: 'debit', type: 'business', ratio: 1 },
      { account: '1930', label: 'Företagskonto', side: 'credit', type: 'business', ratio: 1 },
    ]
    const result = applyTemplate(lines, 250)
    expect(result).toHaveLength(2)
    expect(result[0].debit_amount).toBe('250.00')
    expect(result[1].credit_amount).toBe('250.00')
  })
})

describe('library mall books its literal accounts (regression)', () => {
  // A user's "Inbetalning från kund" mall is D 1930 (bank) / K 1510
  // (kundfordran). The QuickReview fast path used to reduce a library template
  // to a category + one account_override and book D 6991 / K 1930: or, with a
  // VAT line, D 1930 / K 1930 / K 2611: silently dropping the chosen accounts.
  // The transaction picker now routes EVERY library template through the
  // journal-entry editor, whose lines come from applyTemplate. These tests pin
  // the guarantee the editor path relies on: applyTemplate books exactly the
  // accounts/sides the user defined, and never re-derives a counter account.
  const AMOUNT = 5000

  const customerPaymentLines: BookingTemplateLibraryLine[] = [
    { account: '1930', label: 'Inbetalning', side: 'debit', type: 'settlement', ratio: 1 },
    { account: '1510', label: 'Kundfordran', side: 'credit', type: 'business', ratio: 1 },
  ]

  it('books exactly D 1930 / K 1510 with no re-derived accounts', () => {
    const result = applyTemplate(customerPaymentLines, AMOUNT)
    expect(result).toEqual([
      { account_number: '1930', debit_amount: '5000.00', credit_amount: '', line_description: 'Inbetalning' },
      { account_number: '1510', debit_amount: '', credit_amount: '5000.00', line_description: 'Kundfordran' },
    ])
    // The accounts the lossy fast path used to inject must never appear.
    const accounts = result.map((l) => l.account_number)
    expect(accounts).not.toContain('6991')
    expect(accounts).not.toContain('3001')
    expect(accounts).not.toContain('2611')
  })

  it('is blind to business/settlement tagging: same accounts either way', () => {
    // The old converter keyed "direction" (and thus the whole booking) off which
    // leg was tagged business vs settlement. applyTemplate must not: swapping the
    // tags leaves the same accounts on the same sides.
    const swappedTags: BookingTemplateLibraryLine[] = [
      { account: '1930', label: 'Inbetalning', side: 'debit', type: 'business', ratio: 1 },
      { account: '1510', label: 'Kundfordran', side: 'credit', type: 'settlement', ratio: 1 },
    ]
    expect(applyTemplate(swappedTags, AMOUNT)).toEqual(applyTemplate(customerPaymentLines, AMOUNT))
  })

  it('stays balanced (sum debit === sum credit)', () => {
    const result = applyTemplate(customerPaymentLines, 4999.99)
    const sumDebit = result.reduce((s, l) => s + (parseFloat(l.debit_amount || '0') || 0), 0)
    const sumCredit = result.reduce((s, l) => s + (parseFloat(l.credit_amount || '0') || 0), 0)
    expect(sumDebit).toBeCloseTo(sumCredit, 2)
    expect(sumDebit).toBeCloseTo(4999.99, 2)
  })
})

describe('system templates on the company skattekonto account (PH 175)', () => {
  const deposit: BookingTemplateLibraryLine[] = [
    { account: '1630', label: 'Skattekonto', side: 'debit', type: 'business', ratio: 1 },
    { account: '1930', label: 'Företagskonto', side: 'credit', type: 'settlement', ratio: 1 },
  ]

  it('moves only the skattekonto line to 2012', () => {
    expect(libraryLinesTouchSkattekonto(deposit)).toBe(true)
    expect(libraryLinesForSkattekonto(deposit, '2012').map((l) => l.account)).toEqual(['2012', '1930'])
    expect(libraryLinesForSkattekonto(deposit, '2012')[0]).toMatchObject({ label: 'Skattekonto', side: 'debit' })
  })

  it('leaves the lines alone on 1630, without an account, or without a skattekonto line', () => {
    expect(libraryLinesForSkattekonto(deposit, '1630')).toEqual(deposit)
    expect(libraryLinesForSkattekonto(deposit, undefined)).toBe(deposit)
    const sale: BookingTemplateLibraryLine[] = [
      { account: '1930', label: 'Bank', side: 'debit', type: 'settlement' },
      { account: '3001', label: 'Försäljning', side: 'credit', type: 'business', ratio: 1 },
    ]
    expect(libraryLinesTouchSkattekonto(sale)).toBe(false)
    expect(libraryLinesForSkattekonto(sale, '2012')).toBe(sale)
  })
})

describe('BookingTemplateLineSchema', () => {
  const line = { account: '5410', label: 'Förbrukning', side: 'debit', type: 'business' }

  it('accepts optional dimensions on template lines and keeps them', () => {
    const parsed = BookingTemplateLineSchema.safeParse({ ...line, dimensions: { '1': 'KS01', '6': 'P001' } })
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.dimensions).toEqual({ '1': 'KS01', '6': 'P001' })
  })

  it('still accepts a line without dimensions', () => {
    expect(BookingTemplateLineSchema.safeParse(line).success).toBe(true)
  })

  it('refuses a bag the journal lines would refuse', () => {
    expect(BookingTemplateLineSchema.safeParse({ ...line, dimensions: { projekt: 'P001' } }).success).toBe(false)
    expect(BookingTemplateLineSchema.safeParse({ ...line, dimensions: { '6': 'P{1}' } }).success).toBe(false)
  })
})
