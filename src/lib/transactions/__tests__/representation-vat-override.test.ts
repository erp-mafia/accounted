import { describe, expect, it } from 'vitest'
import type { MappingResult, Transaction } from '@/types'
import { multiplyDivideOre, roundOre } from '@/lib/money'
import { getVatRate } from '@/lib/bookkeeping/vat-entries'
import {
  applyRepresentationVat,
  editedReadingReceipt,
  representationReceiptVat,
  type RepresentationReceiptVat,
} from '../representation-vat-override'

/** A purchase booked on 6072 with one Swedish input VAT line, as the category builder makes it. */
function mapping(over: Partial<MappingResult> = {}, vat = 120): MappingResult {
  return {
    rule: null,
    debit_account: '6072',
    credit_account: '1930',
    risk_level: 'NONE',
    confidence: 1,
    requires_review: true,
    default_private: false,
    vat_lines: [{ account_number: '2641', debit_amount: vat, credit_amount: 0, description: 'Ingående moms' }],
    description: 'Representation',
    ...over,
  }
}

/** The row's amount and currency; a legacy row may carry no currency, which is kronor. */
const purchase = (amount = -1120, currency: string | null = 'SEK') =>
  ({ amount, currency }) as unknown as Pick<Transaction, 'amount' | 'currency'>

type ApplyInput = Parameters<typeof applyRepresentationVat>[0]

/**
 * applyRepresentationVat on a receipt read with the VAT per rate the call
 * states (its breakdown's valid entries, else the booking's line at the
 * treatment's rate), unless the case names its own receipt.
 */
function apply(input: Omit<ApplyInput, 'receipt'> & { receipt?: ApplyInput['receipt'] }) {
  const entries = Array.isArray(input.breakdown)
    ? (input.breakdown as Array<{ vat_rate?: unknown; vat_amount?: unknown } | null>).flatMap((one) =>
        typeof one?.vat_rate === 'number' && one.vat_rate > 1 && typeof one.vat_amount === 'number' && one.vat_amount > 0
          ? [{ rate: one.vat_rate, vat: one.vat_amount, net: roundOre(one.vat_amount / (one.vat_rate / 100)) }]
          : [],
      )
    : []
  const rate = roundOre(getVatRate(input.treatment ?? 'standard_25') * 100)
  const vat = input.mappingResult.vat_lines[0]?.debit_amount ?? 0
  const lines = entries.length > 0 ? entries : vat > 0 && rate > 0 ? [{ rate, vat, net: roundOre(vat / (rate / 100)) }] : []
  const receipt: RepresentationReceiptVat = { lines, basis: 'receipt', vatAmount: roundOre(lines.reduce((sum, line) => sum + line.vat, 0)) }
  return applyRepresentationVat({ receipt, ...input })
}

describe('applyRepresentationVat: one rate, read off the booking', () => {
  it('holds 12 % to 36 kr per person: 2 people at a 1 120 kr dinner deduct 72 kr of the 120 kr', () => {
    const outcome = apply({ mappingResult: mapping(), transaction: purchase(), treatment: 'reduced_12', participants: 2 })

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.mappingResult.vat_lines).toEqual([
      { account_number: '2641', debit_amount: 72, credit_amount: 0, description: 'Ingående moms, representation 2 deltagare, högst 36 kr/person' },
    ])
    expect(outcome.applied).toEqual({
      participants: 2,
      rule: 'cap_single_rate',
      deductible_vat: 72,
      non_deductible_vat: 48,
      per_person_cap: 36,
      basis: 'receipt',
      lines: [{ rate: 12, vat: 120, net: 1000 }],
    })
  })

  it('deducts all of it when the cap is not reached', () => {
    const outcome = apply({ mappingResult: mapping(), transaction: purchase(), treatment: 'reduced_12', participants: 10 })

    expect(outcome.ok && outcome.mappingResult.vat_lines[0]).toMatchObject({ debit_amount: 120, description: 'Ingående moms, representation 10 deltagare' })
    expect(outcome.ok && outcome.applied).toMatchObject({ rule: 'actual', deductible_vat: 120, non_deductible_vat: 0 })
  })

  it('holds 25 % to 75 kr per person', () => {
    const outcome = apply({
      mappingResult: mapping({}, 250),
      transaction: purchase(-1250),
      treatment: 'standard_25',
      participants: 3,
    })

    expect(outcome.ok && outcome.mappingResult.vat_lines[0].debit_amount).toBe(225)
    expect(outcome.ok && outcome.applied).toMatchObject({ rule: 'cap_single_rate', per_person_cap: 75, non_deductible_vat: 25 })
  })

  it('books no VAT line when nobody is documented as taking part: the cost line takes the whole amount', () => {
    const outcome = apply({ mappingResult: mapping(), transaction: purchase(), treatment: 'reduced_12', participants: 0 })

    expect(outcome.ok && outcome.mappingResult.vat_lines).toEqual([])
    expect(outcome.ok && outcome.applied).toMatchObject({ rule: 'no_participants', deductible_vat: 0, non_deductible_vat: 120 })
  })

  it('leaves the mapping it was given untouched', () => {
    const given = mapping()
    apply({ mappingResult: given, transaction: purchase(), treatment: 'reduced_12', participants: 2 })
    expect(given).toEqual(mapping())
  })
})

describe('applyRepresentationVat: the receipt\'s VAT per rate', () => {
  it('shares the 300 kr base by proportion for food and alcohol above it, where that beats the schablon', () => {
    // 4 people: food 1 600 kr + 192 kr moms, wine 800 kr + 200 kr moms:
    // 392 x 1 200 / 2 400 = 196, more than the schablon's 4 x 46 = 184.
    const outcome = apply({
      mappingResult: mapping({}, 299.14),
      transaction: purchase(-2792),
      treatment: 'reduced_12',
      participants: 4,
      breakdown: [{ vat_rate: 12, vat_amount: 192 }, { vat_rate: 25, vat_amount: 200 }],
    })

    expect(outcome.ok && outcome.mappingResult.vat_lines).toEqual([
      { account_number: '2641', debit_amount: 196, credit_amount: 0, description: 'Ingående moms, representation 4 deltagare, underlag 300 kr/person' },
    ])
    expect(outcome.ok && outcome.applied).toMatchObject({
      rule: 'proportional_mixed',
      deductible_vat: 196,
      non_deductible_vat: 196,
      per_person_cap: null,
      basis: 'receipt',
      lines: [{ rate: 12, vat: 192, net: 1600 }, { rate: 25, vat: 200, net: 800 }],
    })
  })

  it('gives the 46 kr schablon where it beats the proportional share', () => {
    // 1 person: food 300 + 36, wine 40 + 10: 46 x 300 / 340 = 40,59 against the schablon's 46.
    const outcome = apply({
      mappingResult: mapping({}, 41.36),
      transaction: purchase(-386),
      treatment: 'reduced_12',
      participants: 1,
      breakdown: [{ vat_rate: 12, vat_amount: 36 }, { vat_rate: 25, vat_amount: 10 }],
    })

    expect(outcome.ok && outcome.mappingResult.vat_lines[0]).toMatchObject({
      debit_amount: 46,
      description: 'Ingående moms, representation 1 deltagare, schablon 46 kr/person',
    })
    expect(outcome.ok && outcome.applied).toMatchObject({ rule: 'schablon_mixed', per_person_cap: 46, non_deductible_vat: 0 })
  })

  it('deducts the VAT charged when the receipt is within 300 kr per person, and leaves a tip outside', () => {
    // 4 people: food 700 + 84, wine 300 + 75, and a 100 kr tip in the bank amount.
    const outcome = apply({
      mappingResult: mapping({}, 134.89),
      transaction: purchase(-1259),
      treatment: 'reduced_12',
      participants: 4,
      breakdown: [{ vat_rate: 12, vat_amount: 84 }, { vat_rate: 25, vat_amount: 75 }],
    })

    expect(outcome.ok && outcome.mappingResult.vat_lines[0].debit_amount).toBe(159)
    expect(outcome.ok && outcome.applied).toMatchObject({ rule: 'actual', non_deductible_vat: 0 })
  })

  it('shares the base by proportion where the VAT charged is under the schablon', () => {
    // 10 people: food 3 400 + 408, wine 40 + 10: 418 kr moms, under 460 kr.
    const outcome = apply({
      mappingResult: mapping({}, 413.36),
      transaction: purchase(-3858),
      treatment: 'reduced_12',
      participants: 10,
      breakdown: [{ vat_rate: 12, vat_amount: 408 }, { vat_rate: 25, vat_amount: 10 }],
    })

    expect(outcome.ok && outcome.applied).toMatchObject({ rule: 'proportional_mixed', deductible_vat: 364.53, per_person_cap: null })
    expect(outcome.ok && outcome.mappingResult.vat_lines[0].description).toBe('Ingående moms, representation 10 deltagare, underlag 300 kr/person')
  })

  it.each([
    ['not a list', { vat_rate: 12, vat_amount: 10 }],
    ['empty', []],
    ['a rate twice', [{ vat_rate: 12, vat_amount: 10 }, { vat_rate: 12, vat_amount: 5 }]],
    ['a rate that is not Swedish', [{ vat_rate: 19, vat_amount: 10 }]],
    ['a rate as a fraction', [{ vat_rate: 0.12, vat_amount: 10 }]],
    ['no VAT', [{ vat_rate: 12, vat_amount: 0 }]],
    ['VAT as text', [{ vat_rate: 12, vat_amount: '10' }]],
    ['implying more than was paid', [{ vat_rate: 25, vat_amount: 300 }]],
  ])('refuses a breakdown that is %s', (_case, breakdown) => {
    const outcome = apply({
      mappingResult: mapping(),
      transaction: purchase(),
      treatment: 'reduced_12',
      participants: 2,
      breakdown,
    })

    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'representation_vat_breakdown' } })
  })
})

describe('applyRepresentationVat: a vat_amount in the same call', () => {
  it('refuses one above the rule\'s figure and says what the rule gives', () => {
    const outcome = apply({
      mappingResult: mapping(),
      transaction: purchase(),
      treatment: 'reduced_12',
      participants: 2,
      vatAmount: 120,
    })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'TX_CATEGORIZE_REPRESENTATION_VAT_ABOVE_CAP',
      details: { vat_amount: 120, deductible_vat: 72, participants: 2, rule: 'cap_single_rate', per_person_cap: 36 },
    })
    expect(!outcome.ok && outcome.message.sv).toContain('72,00 kr')
  })

  it('books one at or under it, as stated', () => {
    const outcome = apply({
      mappingResult: mapping(),
      transaction: purchase(),
      treatment: 'reduced_12',
      participants: 2,
      vatAmount: 60,
    })

    expect(outcome.ok && outcome.mappingResult.vat_lines[0]).toMatchObject({
      debit_amount: 60,
      description: 'Ingående moms, representation 2 deltagare (enligt underlag)',
    })
    expect(outcome.ok && outcome.applied).toMatchObject({ deductible_vat: 60, stated_vat_amount: 60, non_deductible_vat: 60 })
  })

  it.each([0, -5, Number.NaN])('refuses a vat_amount of %s', (vatAmount) => {
    const outcome = apply({ mappingResult: mapping(), transaction: purchase(), treatment: 'reduced_12', participants: 2, vatAmount })
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'vat_amount' } })
  })
})

describe('applyRepresentationVat: food at 6 %', () => {
  it('holds a 6 % meal (food from a shop) to 18 kr per person', () => {
    // 1 060 kr: 1 000 kr food and 60 kr moms, for 3 people.
    const outcome = apply({ mappingResult: mapping({}, 60), transaction: purchase(-1060), treatment: 'reduced_6', participants: 3 })

    expect(outcome.ok && outcome.mappingResult.vat_lines[0]).toMatchObject({ debit_amount: 54, description: 'Ingående moms, representation 3 deltagare, högst 18 kr/person' })
    expect(outcome.ok && outcome.applied).toMatchObject({ rule: 'cap_single_rate', per_person_cap: 18, lines: [{ rate: 6, vat: 60, net: 1000 }] })
  })

  it('deducts 6 % and 12 % lines within the base as charged', () => {
    // 3 people: shop food 333,33 + 20 and restaurant food 500 + 60, under 900 kr.
    const outcome = apply({
      mappingResult: mapping(),
      transaction: purchase(-913.33),
      treatment: 'reduced_12',
      participants: 3,
      breakdown: [{ vat_rate: 12, vat_amount: 60 }, { vat_rate: 6, vat_amount: 20 }],
    })

    expect(outcome.ok && outcome.applied).toMatchObject({ rule: 'actual', deductible_vat: 80 })
  })
})

describe('applyRepresentationVat: what it does not decide', () => {

  it.each([
    ['an account that is not representation', { mapping: mapping({ debit_account: '5410' }), treatment: 'reduced_12' as const }, 'account'],
    ['money in', { mapping: mapping(), treatment: 'reduced_12' as const, amount: 1120 }, 'not_a_purchase'],
    ['another currency', { mapping: mapping(), treatment: 'reduced_12' as const, currency: 'EUR' }, 'currency'],
    [
      'a VAT line on another account than input VAT',
      { mapping: mapping({ vat_lines: [{ account_number: '2640', debit_amount: 120, credit_amount: 0, description: 'Ingående moms' }] }), treatment: 'reduced_12' as const },
      'no_swedish_vat',
    ],
    ['no VAT line', { mapping: mapping({ vat_lines: [] }), treatment: 'exempt' as const }, 'no_swedish_vat'],
    [
      'a reverse charge',
      {
        mapping: mapping({
          vat_lines: [
            { account_number: '2645', debit_amount: 280, credit_amount: 0, description: 'Beräknad ingående moms' },
            { account_number: '2614', debit_amount: 0, credit_amount: 280, description: 'Utgående moms omvänd' },
          ],
        }),
        treatment: 'reverse_charge' as const,
      },
      'no_swedish_vat',
    ],
    ['a template that books every line', { mapping: mapping({ all_lines_complete: true }), treatment: 'reduced_12' as const }, 'pattern'],
  ])('refuses %s', (_case, given, reason) => {
    const outcome = apply({
      mappingResult: given.mapping,
      transaction: purchase((given as { amount?: number }).amount ?? -1120, (given as { currency?: string }).currency ?? 'SEK'),
      treatment: given.treatment,
      participants: 2,
    })

    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE', details: { reason } })
  })

  it('takes a row without a currency as kronor', () => {
    expect(apply({ mappingResult: mapping(), transaction: purchase(-1120, null), treatment: 'reduced_12', participants: 2 }).ok).toBe(true)
  })

  it.each([1.5, -1, '4', 10001, null])('refuses %s participants', (participants) => {
    const outcome = apply({ mappingResult: mapping(), transaction: purchase(), treatment: 'reduced_12', participants })
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'representation_participants' } })
  })
})

describe('applyRepresentationVat: never more than the receipt shows', () => {
  /** The receipt read with its VAT per rate: 1 000 kr food at 12 %, 120 kr moms. */
  const read12: RepresentationReceiptVat = { lines: [{ rate: 12, vat: 120, net: 1000 }], basis: 'receipt', vatAmount: 120 }

  it('reads the receipt\'s own VAT per rate, whatever rate the booking was built at', () => {
    const outcome = apply({ mappingResult: mapping({}, 224), transaction: purchase(), treatment: 'standard_25', participants: 2, receipt: read12 })

    expect(outcome.ok && outcome.mappingResult.vat_lines[0]).toMatchObject({ debit_amount: 72 })
    expect(outcome.ok && outcome.applied).toMatchObject({ basis: 'receipt', lines: [{ rate: 12, vat: 120, net: 1000 }] })
  })

  it.each([
    ['25 % 224 kr for 4', 4, [{ vat_rate: 25, vat_amount: 224 }]],
    ['12 % 200 kr for 10', 10, [{ vat_rate: 12, vat_amount: 200 }]],
    ['6 % 150 kr for 10', 10, [{ vat_rate: 6, vat_amount: 150 }]],
    ['25 % 120 kr, the receipt\'s VAT at another rate', 2, [{ vat_rate: 25, vat_amount: 120 }]],
    ['the receipt\'s rate and another', 4, [{ vat_rate: 12, vat_amount: 120 }, { vat_rate: 25, vat_amount: 10 }]],
  ])('refuses a breakdown of %s against a receipt read as 12 % 120 kr, and names what it reads', (_case, participants, breakdown) => {
    const outcome = apply({ mappingResult: mapping(), transaction: purchase(), treatment: 'reduced_12', participants, breakdown, receipt: read12 })

    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'representation_vat_breakdown' } })
    expect(!outcome.ok && outcome.message.sv).toContain('12 %: 120,00 kr')
  })

  it('takes a breakdown within an öre of what the receipt reads, and books the receipt\'s figure', () => {
    const outcome = apply({
      mappingResult: mapping(),
      transaction: purchase(),
      treatment: 'reduced_12',
      participants: 10,
      breakdown: [{ vat_rate: 12, vat_amount: 120.01 }],
      receipt: read12,
    })

    expect(outcome.ok && outcome.applied).toMatchObject({ deductible_vat: 120, basis: 'receipt' })
  })

  it('refuses a receipt whose VAT is read but not its rates: the breakdown cannot supply them', () => {
    const outcome = apply({
      mappingResult: mapping(),
      transaction: purchase(),
      treatment: 'reduced_12',
      participants: 2,
      breakdown: [{ vat_rate: 12, vat_amount: 72 }, { vat_rate: 25, vat_amount: 25 }],
      receipt: { lines: [], basis: null, vatAmount: 97 },
    })

    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE', details: { reason: 'rates_unread' } })
    expect(!outcome.ok && outcome.message.sv).not.toContain('exempt')
  })

  it('refuses lines that imply more than the row paid', () => {
    // 120 kr at 6 % is 2 000 kr of food, on a 1 120 kr row.
    const outcome = apply({
      mappingResult: mapping(),
      transaction: purchase(),
      treatment: 'reduced_12',
      participants: 10,
      receipt: { lines: [{ rate: 6, vat: 120, net: 2000 }], basis: 'receipt', vatAmount: 120 },
    })

    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { implied_gross: 2120, paid: 1120 } })
  })

  it.each([
    // The review's case: 107,27 kr at 12 % implies 1 001,19 kr, 5 öre over a 1 001,14 kr row (VAT on an exact half öre).
    ['VAT on an exact half öre', -1001.14, 107.27, true],
    // A receipt that rounds VAT per item: 1 120,00 kr with 120,01 kr.
    ['VAT an öre over, rounded per item', -1120, 120.01, true],
    // 120 kr implies 1 120,00 kr: within 10 öre (an öre of VAT at 12 %, rounded up) of 1 119,90, not of 1 119,89.
    ['the tolerance\'s edge', -1119.9, 120, true],
    ['past the tolerance', -1119.89, 120, false],
  ])('compares in whole öre with an öre of VAT per line: %s', (_case, amount, vat, ok) => {
    const outcome = apply({
      mappingResult: mapping({}, vat),
      transaction: purchase(amount),
      treatment: 'reduced_12',
      participants: 2,
      receipt: { lines: [{ rate: 12, vat, net: roundOre(-amount - vat) }], basis: 'receipt', vatAmount: vat },
    })

    expect(outcome.ok).toBe(ok)
    if (ok) expect(outcome.ok && outcome.mappingResult.vat_lines[0].debit_amount).toBe(72)
  })

  it.each([
    [25, 'standard_25' as const],
    [12, 'reduced_12' as const],
    [6, 'reduced_6' as const],
  ])('takes every correctly rounded %s % receipt, across the half-öre boundaries', (rate, treatment) => {
    const refused: number[] = []
    for (const [from, to] of [[10000, 11000], [100000, 101000], [499000, 500000]]) {
      for (let grossOre = from; grossOre <= to; grossOre++) {
        const gross = grossOre / 100
        const vat = multiplyDivideOre(gross, rate, 100 + rate)
        const outcome = apply({
          mappingResult: mapping({}, vat),
          transaction: purchase(-gross),
          treatment,
          participants: 2,
          receipt: { lines: [{ rate, vat, net: roundOre(gross - vat) }], basis: 'receipt', vatAmount: vat },
        })
        if (!outcome.ok) refused.push(gross)
      }
    }
    expect(refused).toEqual([])
  })

  it('allows the VAT a till rounds item by item: 3 x 145 kr at 12 %, 15,54 kr VAT each, 46,62 kr in all', () => {
    // 46,62 kr at 12 % implies 435,12 kr, 12 öre over the 435 kr paid: within 3 half öre of VAT (14 öre as gross).
    const receipt: RepresentationReceiptVat = { lines: [{ rate: 12, vat: 46.62, net: 388.38 }], basis: 'receipt', vatAmount: 46.62, itemRates: [12, 12, 12] }
    const outcome = apply({ mappingResult: mapping({}, 46.62), transaction: purchase(-435), treatment: 'reduced_12', participants: 3, receipt })

    expect(outcome.ok && outcome.applied).toMatchObject({ deductible_vat: 46.62, rule: 'actual' })
    // The same receipt without its items read keeps an öre per line, and is refused.
    const { itemRates: _itemRates, ...unitemised } = receipt
    expect(apply({ mappingResult: mapping({}, 46.62), transaction: purchase(-435), treatment: 'reduced_12', participants: 3, receipt: unitemised }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { implied_gross: 435.12, paid: 435 } })
  })

  it.each([
    [25, 'standard_25' as const],
    [12, 'reduced_12' as const],
    [6, 'reduced_6' as const],
  ])('takes every %s % receipt a till rounds item by item, for 2 to 10 items of 10 to 30 kr', (rate, treatment) => {
    const refused: string[] = []
    for (const items of [2, 3, 5, 10]) {
      for (let priceOre = 1000; priceOre <= 3000; priceOre++) {
        const price = priceOre / 100
        const vat = roundOre(items * multiplyDivideOre(price, rate, 100 + rate))
        const paid = roundOre(items * price)
        const outcome = apply({
          mappingResult: mapping({}, vat),
          transaction: purchase(-paid),
          treatment,
          participants: 10,
          receipt: { lines: [{ rate, vat, net: roundOre(paid - vat) }], basis: 'receipt', vatAmount: vat, itemRates: Array(items).fill(null) },
        })
        if (!outcome.ok) refused.push(`${items} x ${price}`)
      }
    }
    expect(refused).toEqual([])
  })

  it.each([
    // 72 kr at 12 % and 25 kr at 25 % imply 797 kr: an öre of VAT per line, each at its own rate, is 10 + 5 öre.
    ['at the edge, 15 öre over', -796.85, true],
    ['16 öre over', -796.84, false],
  ])('holds each line of a mixed bill to an öre of VAT at its own rate: %s', (_case, amount, ok) => {
    const outcome = apply({
      mappingResult: mapping({}, 97),
      transaction: purchase(amount),
      treatment: 'reduced_12',
      participants: 2,
      receipt: { lines: [{ rate: 12, vat: 72, net: 600 }, { rate: 25, vat: 25, net: 100 }], basis: 'receipt', vatAmount: 97 },
    })

    expect(outcome.ok).toBe(ok)
  })

  it.each([
    // 1 000 items read at 25 % would allow 5 kr of VAT; the cap is 2 kr, 10 kr as gross over the 1 250 kr the line implies.
    ['at the cap, 10 kr over', -1240, true],
    ['past the cap', -1239.99, false],
  ])('caps the rounding a till may do per item at 2 kr of VAT per rate, however many items are read: %s', (_case, amount, ok) => {
    const outcome = apply({
      mappingResult: mapping({}, 250),
      transaction: purchase(amount),
      treatment: 'standard_25',
      participants: 10,
      receipt: { lines: [{ rate: 25, vat: 250, net: 1000 }], basis: 'edited_reading', vatAmount: 250, itemRates: Array(1000).fill(25) },
    })

    expect(outcome.ok).toBe(ok)
  })

  it('says on the VAT line when the deduction rests on an agent\'s reading alone', () => {
    const outcome = apply({
      mappingResult: mapping(),
      transaction: purchase(),
      treatment: 'reduced_12',
      participants: 2,
      receipt: { ...read12, basis: 'agent_reading' },
    })

    expect(outcome.ok && outcome.applied.basis).toBe('agent_reading')
    expect(outcome.ok && outcome.mappingResult.vat_lines[0].description).toBe('Ingående moms, representation 2 deltagare, högst 36 kr/person (enligt agentens läsning)')
    const edited = apply({ mappingResult: mapping(), transaction: purchase(), treatment: 'reduced_12', participants: 2, receipt: { ...read12, basis: 'edited_reading' } })
    expect(edited.ok && edited.mappingResult.vat_lines[0].description).toBe('Ingående moms, representation 2 deltagare, högst 36 kr/person (enligt ändrad läsning)')
  })

  it('deducts nothing on a receipt read with no VAT', () => {
    const outcome = apply({ mappingResult: mapping(), transaction: purchase(), treatment: 'reduced_12', participants: 2, receipt: { lines: [], basis: 'receipt', vatAmount: 0 } })

    expect(outcome.ok && outcome.mappingResult.vat_lines).toEqual([])
    expect(outcome.ok && outcome.applied).toMatchObject({ deductible_vat: 0, non_deductible_vat: 0 })
  })

  it.each([
    ['no receipt', null, 'none'],
    ['a receipt whose VAT was not read', { lines: [], basis: null, vatAmount: null }, 'vat_unread'],
  ] as Array<[string, RepresentationReceiptVat | null, string]>)('deducts nothing with %s', (_case, receipt, underlag) => {
    const outcome = apply({ mappingResult: mapping(), transaction: purchase(), treatment: 'reduced_12', participants: 2, receipt })

    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE', details: { reason: 'no_underlag', underlag } })
  })
})

describe('editedReadingReceipt', () => {
  const at = (lines: Array<[number, number]>, vatAmount: number | null = null): RepresentationReceiptVat => ({
    lines: lines.map(([rate, vat]) => ({ rate, vat, net: roundOre(vat / (rate / 100)) })),
    basis: lines.length > 0 ? 'receipt' : null,
    vatAmount,
  })

  it('computes on the edited reading alone, marked by who edited it, when no model reading is left', () => {
    expect(editedReadingReceipt(at([[25, 120]], 120), null, 'agent_reading')).toEqual({ ok: true, receipt: { ...at([[25, 120]], 120), basis: 'agent_reading' } })
    expect(editedReadingReceipt(at([[25, 120]], 120), null, 'edited_reading')).toEqual({ ok: true, receipt: { ...at([[25, 120]], 120), basis: 'edited_reading' } })
  })

  it('takes the model\'s reading where the agent\'s shows the same VAT per rate, within an öre', () => {
    const model = at([[12, 120]], 120)
    expect(editedReadingReceipt(at([[12, 120.01]], 120.01), model, 'agent_reading')).toEqual({ ok: true, receipt: model })
    // A reading never edited is the model's own.
    expect(editedReadingReceipt(model, model, 'edited_reading')).toEqual({ ok: true, receipt: model })
  })

  it.each([
    ['another rate for the same VAT (the review\'s case)', at([[25, 120]], 120), at([[12, 120]], 120)],
    ['another amount at the same rate', at([[12, 150]], 150), at([[12, 120]], 120)],
    ['rates the model read, dropped', at([], 120), at([[12, 120]], 120)],
    ['another VAT total than the model read, without rates', at([[12, 150]], 150), at([], 120)],
  ])('leaves %s to a person (reading_disagrees)', (_case, agent, model) => {
    const outcome = editedReadingReceipt(agent, model, 'edited_reading')

    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE', details: { reason: 'reading_disagrees' } })
    expect(!outcome.ok && outcome.message.sv).toContain('Modellens:')
    expect(JSON.stringify(outcome)).not.toContain('exempt')
  })

  it('computes on the agent\'s rates, marked as such, where the model read the same total without rates', () => {
    expect(editedReadingReceipt(at([[12, 72], [25, 25]], 97), at([], 97), 'agent_reading')).toMatchObject({ ok: true, receipt: { basis: 'agent_reading' } })
  })
})

describe('representationReceiptVat', () => {
  it('reads the charged groups per rate, the base as read, rates as percent or fraction', () => {
    expect(
      representationReceiptVat({
        vatBreakdown: [
          { rate: 0.12, base: 600, amount: 72 },
          { rate: 25, base: 60, amount: 15 },
          { rate: 25, base: 40, amount: 10 },
          { rate: 25, base: 0, amount: 0 },
          { rate: 0, base: 323, amount: 0 },
        ],
        totals: { vatAmount: 97 },
      }),
    ).toEqual({ lines: [{ rate: 12, vat: 72, net: 600 }, { rate: 25, vat: 25, net: 100 }], basis: 'receipt', vatAmount: 97 })
  })

  it('takes the net as the VAT over the rate when no base is read', () => {
    expect(representationReceiptVat({ vatBreakdown: [{ rate: 12, amount: 120 }] })).toEqual({
      lines: [{ rate: 12, vat: 120, net: 1000 }],
      basis: 'receipt',
      vatAmount: null,
    })
  })

  it('puts a VAT total at the one rate the line items carry, a tip at 0 % aside', () => {
    expect(
      representationReceiptVat({
        vatBreakdown: [],
        lineItems: [{ lineTotal: 1120, vatRate: 12 }, { lineTotal: 100, vatRate: 0 }],
        totals: { vatAmount: 120, total: 1220 },
      }),
    ).toEqual({ lines: [{ rate: 12, vat: 120, net: 1000 }], basis: 'line_items', vatAmount: 120, itemRates: [12, 0] })
  })

  it.each([
    ['carry several rates and no breakdown splits the VAT', [{ vatRate: 12 }, { vatRate: 25 }], { vatAmount: 97, subtotal: 700 }],
    ['carry a rate that is not Swedish', [{ vatRate: 15 }], { vatAmount: 150, total: 1150 }],
    ['show 25 % where the amounts show 12 %', [{ vatRate: 25 }], { vatAmount: 120, subtotal: 1000 }],
  ])('leaves the rates unread when the line items %s', (_case, lineItems, totals) => {
    expect(representationReceiptVat({ lineItems, totals })).toEqual({ lines: [], basis: null, vatAmount: totals.vatAmount, itemRates: lineItems.map((item) => item.vatRate) })
  })

  it('takes the amounts\' rate when a line item has no rate read, and only one the other items agree with', () => {
    expect(representationReceiptVat({ lineItems: [{ vatRate: 12 }, { vatRate: null }], totals: { vatAmount: 120, subtotal: 1000 } }))
      .toMatchObject({ lines: [{ rate: 12, vat: 120 }], basis: 'inferred' })
    expect(representationReceiptVat({ lineItems: [{ vatRate: 12 }, { vatRate: null }], totals: { vatAmount: 120, total: 1220 } }))
      .toEqual({ lines: [], basis: null, vatAmount: 120, itemRates: [12, null] })
  })

  it.each([
    ['the subtotal', { subtotal: 1000, vatAmount: 120, total: 1120 }, 12],
    ['the total less the VAT', { vatAmount: 120, total: 1120 }, 12],
    ['the total less the VAT and the öresavrundning', { vatAmount: 250.3, total: 1252, roundingAmount: 0.5 }, 25],
    ['a 6 % receipt', { subtotal: 1056.6, vatAmount: 63.4 }, 6],
  ])('infers the one Swedish rate a VAT total is on its net at, from %s', (_case, totals, rate) => {
    expect(representationReceiptVat({ vatBreakdown: [], totals })).toMatchObject({ lines: [{ rate, vat: totals.vatAmount }], basis: 'inferred' })
  })

  it.each([
    ['a mixed bill (food and wine)', { subtotal: 700, vatAmount: 97 }],
    ['a total that holds a tip', { vatAmount: 120, total: 1220 }],
    ['amounts too small to tell the rate', { subtotal: 0.1, vatAmount: 0.01 }],
  ])('infers no rate from %s', (_case, totals) => {
    expect(representationReceiptVat({ vatBreakdown: [], totals })).toEqual({ lines: [], basis: null, vatAmount: totals.vatAmount })
  })

  it('reads no VAT from a reading that states none, and a VAT of 0 as nothing charged', () => {
    expect(representationReceiptVat({ vatBreakdown: [], totals: { vatAmount: null } })).toBeNull()
    expect(representationReceiptVat(null)).toBeNull()
    expect(representationReceiptVat({ totals: { vatAmount: 0 } })).toEqual({ lines: [], basis: 'receipt', vatAmount: 0 })
  })
})
