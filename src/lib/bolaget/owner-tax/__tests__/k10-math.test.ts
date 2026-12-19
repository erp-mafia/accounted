/**
 * The K10 underlag under the 3:12 rules from inkomstår 2026 (IL 57 kap.
 * after SFS 2025:1361), worked through with the figures of the
 * swedish-tax-planning skill: grundbelopp 4 x 80 600 = 322 400 kr, the
 * lönebaserat utrymme 50 % x (ägarandel x löneunderlag - 8 x 80 600),
 * capped at 50 x the highest cash pay of the owner or a närstående,
 * interest (omkostnadsbelopp - 100 000) x
 * (2.55 % + 9 pp) = 11.55 %, sparat utdelningsutrymme carried without
 * uplift, and the takbelopp 90 x 83 400 = 7 506 000 kr.
 */
import { describe, expect, it } from 'vitest'
import { computeK10, payrollShareOf, type K10Input } from '../k10-math'
import { k10Parameters, serviceCeiling, supportedK10Years } from '../k10-parameters'

const P2026 = k10Parameters(2026)!

function input(over: Partial<Omit<K10Input, 'dividend'>> & { payroll?: number; ownPay?: number; cost?: number; saved?: number; div?: number } = {}): K10Input {
  const { payroll = 0, ownPay = 0, cost = 25_000, saved = 0, div = 0, ...rest } = over
  return {
    params: P2026,
    shares_at_start: 1_000,
    total_shares_at_start: 1_000,
    other_holdings_pct: null,
    payroll_base: { amount: payroll, source: 'payroll', detail_sv: '' },
    own_pay: { amount: ownPay, source: 'payroll', detail_sv: '' },
    cost_basis: { amount: cost, source: 'register', detail_sv: '' },
    saved_dividend_space: { amount: saved, source: 'owner', detail_sv: '' },
    dividend: { amount: div, source: 'ledger', detail_sv: '' },
    ...rest,
  }
}

function line(result: ReturnType<typeof computeK10>, key: string): number {
  return result.lines.find((l) => l.key === key)!.amount
}

describe('k10 parameters', () => {
  it('holds the published figures from 2026 and nothing before the reform', () => {
    expect(P2026).toEqual({ income_year: 2026, ibb_prior_year: 80_600, ibb_income_year: 83_400, slr_percent: 2.55 })
    // IBB 2026 83 400 (SFS 2025:1002), IBB 2027 86 600 (SFS 2026:1870),
    // statslåneräntan 30 November 2026 2,88 % (Riksgälden, 2026-11-26).
    expect(k10Parameters(2027)).toEqual({ income_year: 2027, ibb_prior_year: 83_400, ibb_income_year: 86_600, slr_percent: 2.88 })
    expect(k10Parameters(2025)).toBeNull()
    expect(k10Parameters(2028)).toBeNull()
    expect(supportedK10Years()).toEqual([2026, 2027])
  })
})

describe('computeK10', () => {
  it('one owner of every share: grundbelopp, lönebaserat utrymme, no interest below 100 000 kr', () => {
    const r = computeK10(input({ payroll: 1_500_000, ownPay: 600_000 }))
    expect(line(r, 'ownership_share')).toBe(100)
    expect(line(r, 'basic_amount_company')).toBe(322_400)
    expect(r.basic_amount).toBe(322_400)
    expect(line(r, 'payroll_deduction')).toBe(644_800)
    // 50 % x (1 500 000 - 644 800) = 427 600, far under 50 x 600 000.
    expect(r.wage_space).toBe(427_600)
    expect(line(r, 'own_pay_cap')).toBe(30_000_000)
    expect(line(r, 'interest_rate')).toBe(11.55)
    expect(r.capital_interest).toBe(0)
    expect(r.annual_limit).toBe(750_000)
    expect(r.total_limit).toBe(750_000)
    expect(r.saved_space_carried_forward).toBe(750_000)
    // Every line names where it comes from.
    expect(r.lines.every((l) => l.source && typeof l.detail_sv === 'string')).toBe(true)
  })

  it('two owners with different holdings: each gets their share, and no own pay caps the lönebaserat utrymme at 0', () => {
    const anna = computeK10(input({ shares_at_start: 600, payroll: 3_000_000, ownPay: 700_000, cost: 300_000 }))
    const bo = computeK10(input({ shares_at_start: 400, payroll: 3_000_000, ownPay: 0, cost: 15_000 }))
    expect(anna.basic_amount).toBe(193_440)
    expect(bo.basic_amount).toBe(128_960)
    // 50 % x (0.6 x 3 000 000 - 644 800) = 577 600.
    expect(anna.wage_space).toBe(577_600)
    // 50 % x (0.4 x 3 000 000 - 644 800) = 277 600 before the cap; 50 x 0 = 0.
    expect(line(bo, 'wage_space_before_cap')).toBe(277_600)
    expect(bo.wage_space).toBe(0)
    // (300 000 - 100 000) x 11.55 % = 23 100.
    expect(anna.capital_interest).toBe(23_100)
    expect(anna.annual_limit).toBe(794_140)
    expect(bo.annual_limit).toBe(128_960)
  })

  it('the 8 IBB deduction leaves nothing for a small share of a small löneunderlag', () => {
    const r = computeK10(input({ shares_at_start: 100, payroll: 1_000_000, ownPay: 500_000 }))
    expect(line(r, 'payroll_owner_share')).toBe(100_000)
    expect(r.wage_space).toBe(0)
  })

  it('a dividend above the gränsbelopp: 2/3 of the part within in kapital, the rest as tjänst', () => {
    const r = computeK10(input({ div: 1_000_000 }))
    expect(r.total_limit).toBe(322_400)
    expect(r.dividend_within_limit).toBe(322_400)
    expect(line(r, 'dividend_capital_taxable')).toBe(214_933.33)
    expect(r.dividend_service).toBe(677_600)
    expect(r.dividend_above_ceiling).toBe(0)
    expect(r.saved_space_carried_forward).toBe(0)
  })

  it('dividend above the takbelopp of 90 IBB goes back to kapital', () => {
    const r = computeK10(input({ div: 8_000_000 }))
    expect(r.dividend_service).toBe(7_506_000)
    expect(r.dividend_above_ceiling).toBe(171_600)
  })

  it('the takbelopp is 90 IBB of the inkomstår, for the owner and the närstående together per company (57:20 a)', () => {
    // Skatteverket: "För inkomstår 2026, deklarationen som du lämnar 2027, är det 7 506 000 kronor."
    expect(serviceCeiling(P2026)).toBe(7_506_000)
    expect(serviceCeiling(k10Parameters(2027)!)).toBe(7_794_000)
    const detail = computeK10(input({ div: 8_000_000 })).lines.find((l) => l.key === 'dividend_service')!.detail_sv
    expect(detail).toContain('7 506 000 kr')
    expect(detail).toContain('för dig och dina närstående tillsammans från bolaget (57 kap. 20 a § IL)')
  })

  it('sparat utdelningsutrymme is carried forward without uplift', () => {
    const r = computeK10(input({ saved: 100_000, div: 50_000 }))
    expect(line(r, 'saved_space_brought_forward')).toBe(100_000)
    expect(r.total_limit).toBe(422_400)
    expect(r.dividend_within_limit).toBe(50_000)
    expect(r.saved_space_carried_forward).toBe(372_400)
  })

  it('makar at the start of the year: one lönebaserat utrymme on both their shares, split per share (57:16 andra stycket)', () => {
    // Audit case B: 50/50, löneunderlag 1 500 000, pay to one of them.
    // Together 50 % x (1 500 000 - 644 800) = 427 600; 500 of 1 000 shares each: 213 800.
    const spouse = { name: 'Bo Ek', shares_at_start: 500, payroll_share: 750_000 }
    const anna = computeK10(input({ shares_at_start: 500, payroll: 1_500_000, ownPay: 700_000, spouse }))
    expect(line(anna, 'payroll_owner_share')).toBe(750_000)
    expect(line(anna, 'payroll_spouse_share')).toBe(750_000)
    expect(line(anna, 'payroll_deduction')).toBe(644_800)
    expect(anna.wage_space).toBe(213_800)
    // Each on their own: 50 % x (750 000 - 644 800) = 52 600.
    const alone = computeK10(input({ shares_at_start: 500, payroll: 1_500_000, ownPay: 700_000 }))
    expect(alone.wage_space).toBe(52_600)
    expect(alone.lines.some((l) => l.key === 'payroll_spouse_share')).toBe(false)
  })

  it('makar with uneven holdings split the joint utrymme per share, each under 50 times the highest pay', () => {
    // 50 % x (2 000 000 - 644 800) = 677 600: 600 shares 406 560, 400 shares 271 040.
    // The higher of the two pays, 5 000, caps both at 50 x 5 000 = 250 000.
    const anna = computeK10(input({ shares_at_start: 600, payroll: 2_000_000, ownPay: 5_000, spouse: { name: 'Bo', shares_at_start: 400, payroll_share: 800_000 } }))
    const bo = computeK10(input({ shares_at_start: 400, payroll: 2_000_000, ownPay: 5_000, spouse: { name: 'Anna', shares_at_start: 600, payroll_share: 1_200_000 } }))
    expect(line(anna, 'wage_space_before_cap')).toBe(406_560)
    expect(line(bo, 'wage_space_before_cap')).toBe(271_040)
    expect(anna.wage_space).toBe(250_000)
    expect(bo.wage_space).toBe(250_000)
  })

  it("Skatteverket's makar example: Amy and Gedion, each capped at 50 x Amy's 500 000 (the highest), not 50 x the sum", () => {
    // Beräkna ditt gränsbelopp, "Lönebaserat utrymme för makar": 4 000 000 kr paid in 2025,
    // (4 000 000 - 644 800) x 0,5 = 1 677 600, Amy 60 % 1 006 560, Gedion 40 % 671 040,
    // "högst vara 25 miljoner kronor (50 × 500 000) vardera för Amy och Gedion".
    const amy = computeK10(input({ shares_at_start: 600, payroll: 4_000_000, ownPay: 500_000, spouse: { name: 'Gedion', shares_at_start: 400, payroll_share: 1_600_000 } }))
    const gedion = computeK10(input({ shares_at_start: 400, payroll: 4_000_000, ownPay: 500_000, spouse: { name: 'Amy', shares_at_start: 600, payroll_share: 2_400_000 } }))
    expect(amy.wage_space).toBe(1_006_560)
    expect(gedion.wage_space).toBe(671_040)
    expect(line(amy, 'own_pay_cap')).toBe(25_000_000)
    expect(line(gedion, 'own_pay_cap')).toBe(25_000_000)
    const own = amy.lines.find((l) => l.key === 'own_pay')!
    expect(own.label_sv).toBe('Högsta kontanta lön 2025 hos dig eller en närstående')
    expect(amy.lines.find((l) => l.key === 'own_pay_cap')!.detail_sv).toContain('inte summan')
  })

  it('a share held part of the year before counts only the pay paid while it was held (57:16 a)', () => {
    // Audit case D: all shares bought 2025-07-01, 1 200 000 paid evenly: 600 000 counts, under 8 IBB.
    const bought = computeK10(input({ payroll: 1_200_000, ownPay: 600_000, payroll_by_holding: [{ shares: 1_000, from: '2025-07-01', payroll: 600_000 }] }))
    expect(line(bought, 'payroll_owner_share')).toBe(600_000)
    expect(bought.wage_space).toBe(0)
    expect(bought.lines.find((l) => l.key === 'payroll_owner_share')!.detail_sv).toContain('16 a')
    // Held all year: the full löneunderlag, 50 % x (1 200 000 - 644 800) = 277 600.
    const allYear = computeK10(input({ payroll: 1_200_000, ownPay: 600_000, payroll_by_holding: [{ shares: 1_000, from: '2025-01-01', payroll: 1_200_000 }] }))
    expect(allYear.wage_space).toBe(277_600)
  })

  it('a spouse without shares at the start of the year changes nothing', () => {
    const r = computeK10(input({ shares_at_start: 500, payroll: 1_500_000, ownPay: 700_000, spouse: { name: 'Bo', shares_at_start: 0, payroll_share: 0 } }))
    expect(r.wage_space).toBe(52_600)
  })

  it('one grundbelopp per owner in all: split by the holdings when the companies together would give more (57:11 a)', () => {
    // Audit case F: 100 % here and 100 % in another fåmansföretag: 322 400 x 100 / 200.
    expect(computeK10(input({ other_holdings_pct: 100 })).basic_amount).toBe(161_200)
    // 100 % here and 10 % elsewhere: 322 400 x 100 / 110.
    expect(computeK10(input({ other_holdings_pct: 10 })).basic_amount).toBe(293_090.91)
    // 30 % here and 50 % elsewhere fit within one grundbelopp: 30 % of 322 400.
    const fits = computeK10(input({ shares_at_start: 300, other_holdings_pct: 50 }))
    expect(fits.basic_amount).toBe(96_720)
    // No other holdings: the full share of the grundbelopp here.
    expect(computeK10(input({ other_holdings_pct: 0 })).basic_amount).toBe(322_400)
    expect(computeK10(input({})).basic_amount).toBe(322_400)
  })

  it('no grundbelopp while an owner who said it is used elsewhere has not given the holdings', () => {
    const r = computeK10(input({ other_holdings_pct: 'unanswered' }))
    expect(r.basic_amount).toBe(0)
    expect(r.lines.find((l) => l.key === 'basic_amount')!.source).toBe('owner')
  })

  it('an owner with no shares at the start of the year has no gränsbelopp of their own', () => {
    const r = computeK10(input({ shares_at_start: 0, payroll: 2_000_000, ownPay: 600_000, div: 10_000 }))
    expect(r.basic_amount).toBe(0)
    expect(r.wage_space).toBe(0)
    expect(r.dividend_service).toBe(10_000)
  })
})

/**
 * Hand-worked cases for inkomstår 2026 against IL 57 kap. as amended by SFS
 * 2025:1361 (10, 11, 11 a, 13, 16, 16 a, 17 §§): IBB 2025 80 600, IBB 2026
 * 83 400, statslåneränta 30 November 2025 2,55 %. Cases B (makar), D (part
 * of the year) and F (several companies) are above.
 */
describe('computeK10: hand-worked 2026 cases', () => {
  it('A: one owner of every share, pay and a dividend within the gränsbelopp', () => {
    // 322 400 + 50 % x (1 200 000 - 644 800) = 600 000; 25 000 < 100 000 gives no interest.
    const r = computeK10(input({ payroll: 1_200_000, ownPay: 600_000, div: 500_000 }))
    expect(r.basic_amount).toBe(322_400)
    expect(r.wage_space).toBe(277_600)
    expect(r.capital_interest).toBe(0)
    expect(r.total_limit).toBe(600_000)
    expect(r.dividend_within_limit).toBe(500_000)
    expect(line(r, 'dividend_capital_taxable')).toBe(333_333.33)
    expect(r.saved_space_carried_forward).toBe(100_000)
  })

  it('C: no pay, a high omkostnadsbelopp and sparat utrymme from 2025 carried without uplift', () => {
    // (500 000 - 100 000) x 11,55 % = 46 200; 322 400 + 46 200 + 200 000 = 568 600.
    const r = computeK10(input({ cost: 500_000, saved: 200_000 }))
    expect(r.capital_interest).toBe(46_200)
    expect(r.annual_limit).toBe(368_600)
    expect(r.total_limit).toBe(568_600)
    expect(r.saved_space_carried_forward).toBe(568_600)
  })

  it('H: a dividend above the gränsbelopp and the takbelopp of 90 IBB 2026', () => {
    const r = computeK10(input({ payroll: 1_200_000, ownPay: 600_000, div: 9_000_000 }))
    expect(r.dividend_within_limit).toBe(600_000)
    expect(r.dividend_service).toBe(7_506_000)
    expect(r.dividend_above_ceiling).toBe(894_000)
  })

  it('no own pay leaves no lönebaserat utrymme; the 50 times cap binds on a small own pay', () => {
    expect(computeK10(input({ payroll: 5_000_000, ownPay: 0 })).wage_space).toBe(0)
    // 50 % x (5 000 000 - 644 800) = 2 177 600, capped at 50 x 10 000.
    expect(computeK10(input({ payroll: 5_000_000, ownPay: 10_000 })).wage_space).toBe(500_000)
  })
})

/**
 * Inkomstår 2027 under the same paragraphs: the inkomstbasbelopp of the year
 * before (57:9), 83 400 for 2026, gives the grundbelopp and the 8 IBB
 * deduction; the takbelopp is 90 inkomstbasbelopp of the year itself (57:20 a),
 * 86 600 for 2027; the interest is statslåneräntan 30 November 2026, 2,88 %,
 * plus 9 percentage points (57:8, 57:11).
 */
describe('computeK10: inkomstår 2027', () => {
  it('grundbelopp 4 x 83 400, 8 x 83 400 off the löneunderlag, interest at 11,88 %, takbelopp 90 x 86 600', () => {
    const r = computeK10(input({ params: k10Parameters(2027)!, payroll: 1_500_000, ownPay: 600_000, cost: 200_000, div: 10_000_000 }))
    expect(r.basic_amount).toBe(333_600)
    expect(line(r, 'payroll_deduction')).toBe(667_200)
    // 50 % x (1 500 000 - 667 200) = 416 400.
    expect(r.wage_space).toBe(416_400)
    expect(line(r, 'interest_rate')).toBe(11.88)
    // (200 000 - 100 000) x 11,88 % = 11 880.
    expect(r.capital_interest).toBe(11_880)
    expect(r.annual_limit).toBe(761_880)
    expect(r.dividend_within_limit).toBe(761_880)
    // 10 000 000 - 761 880 = 9 238 120 above the gränsbelopp, at most 7 794 000 of it as tjänst.
    expect(r.dividend_service).toBe(7_794_000)
    expect(r.dividend_above_ceiling).toBe(1_444_120)
  })
})

describe('the owner share of the löneunderlag', () => {
  it('divides the pay over the shares exactly, not on the float quotient', () => {
    // 600 000,60 × 3 ÷ 8 is exactly 225 000,225 kr: 225 000,23. The float
    // computation gave 225 000,22499…, which rounded to 225 000,22.
    expect(payrollShareOf({ shares: 3, total_shares: 8, payroll_base: 600_000.6 })).toBe(225_000.23)
  })
})
