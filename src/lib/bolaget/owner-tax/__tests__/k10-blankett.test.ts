/**
 * The K10 underlag laid out as blankett K10 (2026P4): the fältkoder of
 * Skatteverket's field-name table, hela kronor, and the blankett's own
 * arithmetic. The Valter case is Skatteverket's worked example on "Beräkna
 * ditt gränsbelopp" (gränsbelopp 1 250 000 kr, lönebaserat utrymme 177 600 kr).
 */
import { describe, expect, it } from 'vitest'
import { computeK10, type K10Figure, type K10Input } from '../k10-math'
import { k10Blankett, k10BlankettType, type K10BlankettArgs } from '../k10-blankett'
import { k10Parameters } from '../k10-parameters'

const fig = (amount: number, source: K10Figure['source'] = 'computed'): K10Figure => ({ amount, source, detail_sv: '' })

function input(over: Partial<K10Input> = {}): K10Input {
  return {
    params: k10Parameters(2026)!,
    shares_at_start: 500,
    total_shares_at_start: 500,
    other_holdings_pct: null,
    payroll_base: fig(1_000_000, 'payroll'),
    own_pay: fig(600_000, 'payroll'),
    cost_basis: fig(25_000, 'register'),
    saved_dividend_space: fig(750_000, 'owner'),
    dividend: fig(100_000, 'ledger'),
    ...over,
  }
}

function blankett(i: K10Input, over: Partial<Omit<K10BlankettArgs, 'input' | 'result'>> = {}) {
  return k10Blankett({ input: i, result: computeK10(i), payroll_part_year: false, transfers_out: [], has_subsidiaries: false, ...over })!
}

const codes = (b: ReturnType<typeof blankett>) => Object.fromEntries(b.fields.map((f) => [f.code, f.value]))

describe('k10BlankettType', () => {
  it('names the 2026 blankettblock and none for a year Skatteverket has not published', () => {
    expect(k10BlankettType(2026)).toBe('K10-2026P4')
    expect(k10BlankettType(2027)).toBeNull()
    expect(k10Blankett({ input: input({ params: k10Parameters(2027)! }), result: computeK10(input({ params: k10Parameters(2027)! })), payroll_part_year: false, transfers_out: [], has_subsidiaries: false })).toBeNull()
  })
})

describe('k10Blankett', () => {
  it('fills Skatteverket\'s Valter example point by point', () => {
    const b = blankett(input())
    expect(b).toMatchObject({ blankett: 'K10-2026P4', edition: 'K10_SKV2110-39-04-26-01', filoverforing_opens: '2027-01-07', owner_completes_sv: [] })
    expect(codes(b)).toEqual({
      4531: 500,
      4532: 500,
      // A: 322 400 + 177 600 + 0 + 750 000 = 1 250 000.
      4511: 322_400,
      4521: 177_600,
      4522: 750_000,
      4524: 1_250_000,
      // B: 100 000 within the gränsbelopp, 2/3 of it in kapital with the öre dropped.
      4525: 100_000,
      4731: 1_250_000,
      4732: 1_150_000,
      4734: 1_150_000,
      4736: 100_000,
      4529: 66_666,
      4541: 66_666,
      // D: 1 000 000 - 644 800 = 355 200, half of it 177 600.
      4570: 1_000_000,
      4572: 1_000_000,
      4576: 1_000_000,
      4584: 1_000_000,
      4585: 644_800,
      4586: 355_200,
      4587: 177_600,
    })
    // Header, then A, B and D in the blankett's order, each with its point.
    expect(b.fields.map((f) => f.point)).toEqual([null, null, '1.1', '1.2', '1.4', '1.6', '2.1', '2.2', '2.4', '2.6', '2.7', '2.8', '2.10', '4.1', '4.3', '4.4', '4.9', '4.10', '4.11', '4.12'])
  })

  it('leaves section B out when there is no dividend: 1.6 is then the sparat utdelningsutrymme', () => {
    const c = codes(blankett(input({ dividend: fig(0, 'ledger') })))
    expect(c[4524]).toBe(1_250_000)
    for (const code of ['4525', '4731', '4526', '4732', '4734', '4736', '4529', '4540', '4541']) expect(c[code]).toBeUndefined()
  })

  it('splits a dividend over the gränsbelopp into tjänst up to 90 IBB and kapital above it, and 2.10 sums 2.8 and 2.9', () => {
    const c = codes(blankett(input({ saved_dividend_space: fig(0, 'owner'), dividend: fig(9_000_000, 'ledger') })))
    // Gränsbelopp 500 000; 8 500 000 above it: 7 506 000 tjänst, 994 000 kapital in full.
    expect(c).toMatchObject({ 4524: 500_000, 4525: 9_000_000, 4731: 500_000, 4526: 7_506_000, 4736: 500_000, 4529: 333_333, 4540: 994_000, 4541: 1_327_333 })
    expect(c[4732]).toBeUndefined()
    expect(c[4734]).toBeUndefined()
  })

  it('drops the öre of every amount and works the sums out from the whole kronor, so the blankett adds up', () => {
    // 1 of 3 shares: grundbelopp 107 466,67; löneunderlag 2 500 000,90.
    const i = input({ shares_at_start: 1, total_shares_at_start: 3, payroll_base: fig(2_500_000.9, 'payroll'), saved_dividend_space: fig(0.99, 'owner'), dividend: fig(0, 'ledger') })
    const c = codes(blankett(i))
    expect(c[4511]).toBe(107_466)
    expect(c[4572]).toBe(2_500_000)
    // 2 500 000 x 1/3 = 833 333,33.
    expect(c[4576]).toBe(833_333)
    expect(c[4586]).toBe(833_333 - 644_800)
    expect(c[4587]).toBe(Math.trunc((833_333 - 644_800) / 2))
    expect(c[4524]).toBe(c[4511]! + c[4521]!)
    expect(c[4522]).toBeUndefined()
    for (const v of Object.values(c)) expect(Number.isInteger(v) && v > 0).toBe(true)
  })

  it('caps 1.2 at 50 times the own cash pay while section D shows the utrymme before the cap', () => {
    const c = codes(blankett(input({ own_pay: fig(2_000, 'owner') })))
    expect(c[4587]).toBe(177_600)
    expect(c[4521]).toBe(100_000)
    expect(c[4524]).toBe(322_400 + 100_000 + 750_000)
  })

  it('makar compute D together to 4.12 and split it in 4.13 by their shares', () => {
    const i = input({ shares_at_start: 500, total_shares_at_start: 1_000, payroll_base: fig(1_500_000, 'payroll'), own_pay: fig(1_500_000, 'payroll'), spouse: { name: 'Bo Ek', shares_at_start: 500, payroll_share: 750_000 } })
    const c = codes(blankett(i))
    // Their shares together: all 1 000; 50 % x (1 500 000 - 644 800) = 427 600, half each.
    expect(c).toMatchObject({ 4576: 1_500_000, 4584: 1_500_000, 4586: 855_200, 4587: 427_600, 4588: 213_800, 4521: 213_800 })
    expect(computeK10(i).wage_space).toBe(213_800)
  })

  it('shares acquired in the year before: D from 4.9 on, 4.1-4.8 left to the owner', () => {
    const i = input({ payroll_base: fig(1_200_000, 'payroll'), payroll_by_holding: [{ shares: 500, from: '2025-07-01', payroll: 1_000_000 }] })
    const b = blankett(i, { payroll_part_year: true })
    const c = codes(b)
    expect(c[4570]).toBeUndefined()
    expect(c[4576]).toBeUndefined()
    expect(c).toMatchObject({ 4584: 1_000_000, 4585: 644_800, 4586: 355_200, 4587: 177_600, 4521: 177_600 })
    expect(b.owner_completes_sv.join(' ')).toContain('Punkt 4.1-4.8 fyller du i själv')
  })

  it('says what the owner fills in: a transfer in the year, an omkostnadsbelopp of their own, subsidiaries', () => {
    const b = blankett(input({ cost_basis: fig(400_000, 'owner') }), {
      transfers_out: [{ date: '2026-09-01', shares: 100, reason: 'kop', price_total: 250_000 }],
      has_subsidiaries: true,
    })
    expect(b.owner_completes_sv).toHaveLength(3)
    expect(b.owner_completes_sv[0]).toContain('100 av dina aktier överläts under 2026 (2026-09-01)')
    expect(b.owner_completes_sv[0]).toContain('avsnitt C')
    expect(b.owner_completes_sv[1]).toContain('4558')
    expect(b.owner_completes_sv[2]).toContain('4564-4567')
    // A gift is no sale: no section C.
    const gift = blankett(input(), { transfers_out: [{ date: '2026-03-01', shares: 50, reason: 'gava', price_total: null }] })
    expect(gift.owner_completes_sv[0]).not.toContain('avsnitt C')
  })

  // The blankett works its sums out again in whole kronor; the rules are
  // k10-math's. Whatever moves there must move here: 1.6 stays within the
  // öre the four terms drop of the underlag's gränsbelopp.
  it.each([
    ['one owner', input()],
    ['makar', input({ shares_at_start: 500, total_shares_at_start: 1_000, payroll_base: fig(1_500_000, 'payroll'), own_pay: fig(1_500_000, 'payroll'), spouse: { name: 'Bo Ek', shares_at_start: 500, payroll_share: 750_000 } })],
    ['the 50 x own pay cap', input({ own_pay: fig(3_000, 'payroll') })],
    ['no dividend', input({ dividend: fig(0, 'ledger') })],
    ['odd öre', input({ payroll_base: fig(1_234_567.89, 'payroll'), cost_basis: fig(345_678.91, 'register'), saved_dividend_space: fig(12_345.67, 'owner') })],
  ])('keeps 1.6 to the underlag\'s gränsbelopp (%s)', (_name, i) => {
    const result = computeK10(i)
    const b = blankett(i)
    expect(Math.abs((codes(b)['4524'] ?? 0) - result.total_limit)).toBeLessThan(4)
  })
})
