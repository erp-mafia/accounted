import { describe, it, expect, vi } from 'vitest'
import {
  calculateSalary,
  calculateAvgifterRate,
  prorateBaseSalaryForPeriod,
} from '../calculation-engine'
import { isFSkattPayslip } from '../declared-avgifter'
import { payslipLineFlags } from '../line-item-roles'
import { OneOffTaxAllocationError } from '../one-off-tax'
import { deriveAbsenceLineItems, type AbsenceDay, type DeriveInput } from '../derive-absence-line-items'
import { dailyDivisor } from '../work-schedule'
import { roundOre } from '@/lib/money'
import type { PayrollConfig } from '../payroll-config'
import type { TaxTableRate } from '../tax-tables'

// Mock personnummer module
vi.mock('../personnummer', () => ({
  decryptPersonnummer: (encrypted: string) => {
    // Return mock personnummer based on encrypted value
    if (encrypted === 'mock_old_person') return '193501011234'
    if (encrypted === 'mock_young_person') return '200301011234'
    if (encrypted === 'mock_senior_person') return '195801011234'
    // A value the key cannot open (a missing or wrong key in that environment).
    if (encrypted === 'mock_unreadable') throw new Error('Unsupported state or unable to authenticate data')
    // Generic helper: 'mock_born_YYYY' resolves to a Jan-1 birth in YYYY.
    // Used by ungdomsrabatt boundary tests so each case names its own year
    // explicitly rather than depending on a global mock alias.
    const m = /^mock_born_(\d{4})$/.exec(encrypted)
    if (m) return `${m[1]}01011234`
    return '199001011234' // Default: born 1990
  },
  calculateAgeAtYearStart: (pnr: string, year: number) => {
    // Mirrors the real implementation: birth-year based (age attained by
    // Dec 31 of the prior year), matching Skatteverket's cohort ranges.
    const birthYear = parseInt(pnr.slice(0, 4))
    return year - 1 - birthYear
  },
}))

const config2026: PayrollConfig = {
  configYear: 2026,
  avgifterTotal: 0.3142,
  avgifterAlderspension: 0.1021,
  avgifterSjukforsakring: 0.0355,
  avgifterForaldraforsakring: 0.0200,
  avgifterEfterlevandepension: 0.0030,
  avgifterArbetsmarknad: 0.0264,
  avgifterArbetsskada: 0.0010,
  avgifterAllmanLoneavgift: 0.1262,
  avgifterReduced65plus: 0.1021,
  avgifterYouthRate: 0.2081,
  avgifterYouthSalaryCap: 25000,
  avgifterVaxaStodRate: 0.1021,
  avgifterVaxaStodCap: 35000,
  avgifterMinimumAnnual: 1000,
  egenavgifterTotal: 0.2897,
  slpRate: 0.2426,
  prisbasbelopp: 59200,
  inkomstbasbelopp: 83400,
  maxPgi: 625500,
  sgiCeiling: 592000,
  statligSkattBrytpunkt: 660400,
  traktamenteHeldag: 300,
  traktamenteHalvdag: 150,
  traktamenteNatt: 150,
  milersattningEgenBil: 25,
  milersattningFormansbilFossil: 12,
  milersattningFormansbilEl: 9.50,
  kostformanHeldag: 310,
  kostformanLunch: 124,
  kostformanFrukost: 62,
  friskvardCap: 5000,
  bilformanSlr: 0.0255,
  sjuklonRate: 0.80,
  karensavdragFactor: 0.20,
  maxKarensavdragPerYear: 10,
  reducedAvgiftAge: 67,
}

const emptyTaxRates: TaxTableRate[] = []

function makeBasicInput(overrides = {}) {
  return {
    employmentType: 'employee' as const,
    salaryType: 'monthly' as const,
    monthlySalary: 40000,
    employmentDegree: 100,
    taxTableNumber: null,
    taxColumn: 1,
    isSidoinkomst: false,
    jamkningPercentage: null,
    jamkningValidFrom: null,
    jamkningValidTo: null,
    fSkattStatus: 'a_skatt',
    personnummer: 'mock_standard',
    paymentDate: '2026-04-25',
    vacationRule: 'procentregeln' as const,
    vacationDaysPerYear: 25,
    semestertillaggRate: 0.0043,
    vaxaStodEligible: false,
    vaxaStodStart: null,
    vaxaStodEnd: null,
    lineItems: [],
    ...overrides,
  }
}

describe('calculateSalary', () => {
  it('deducts a derived absence row once even though it carries is_gross_deduction', () => {
    // 31 500 kr monthly, one VAB day at daily rate 1 500: gross must be 30 000,
    // not 28 500. The derived rows carry is_gross_deduction for the booking
    // split, and Step 4 must not consume them a second time.
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 31500,
        lineItems: [
          {
            itemType: 'vab',
            amount: -1500,
            isTaxable: true,
            isAvgiftBasis: true,
            isVacationBasis: true,
            isGrossDeduction: true,
            isNetDeduction: false,
          },
        ],
      }),
      config2026,
      emptyTaxRates,
    )
    expect(result.grossSalary).toBe(30000)
    expect(result.grossDeductions).toBe(0)
  })

  it('still applies a genuine bruttolöneavdrag next to absence rows', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 31500,
        lineItems: [
          { itemType: 'sick_karens', amount: -1163.08, isTaxable: true, isAvgiftBasis: true, isVacationBasis: false, isGrossDeduction: true, isNetDeduction: false },
          { itemType: 'deduction', amount: -1000, isTaxable: true, isAvgiftBasis: true, isVacationBasis: false, isGrossDeduction: true, isNetDeduction: false },
        ],
      }),
      config2026,
      emptyTaxRates,
    )
    expect(result.grossSalary).toBe(29336.92)
    expect(result.grossDeductions).toBe(1000)
  })

  it('calculates basic monthly salary correctly', () => {
    const result = calculateSalary(makeBasicInput(), config2026, emptyTaxRates)

    expect(result.grossSalary).toBe(40000)
    // With no tax table, falls back to 30%
    expect(result.taxWithheld).toBe(12000)
    expect(result.netSalary).toBe(28000)
    expect(result.avgifterRate).toBe(0.3142)
    expect(result.avgifterAmount).toBe(Math.round(40000 * 0.3142 * 100) / 100)
    expect(result.vacationAccrual).toBe(Math.round(40000 * 0.12 * 100) / 100)
    expect(result.steps.length).toBeGreaterThan(0)
  })

  it('applies employment degree', () => {
    const result = calculateSalary(
      makeBasicInput({ employmentDegree: 50 }),
      config2026,
      emptyTaxRates
    )

    expect(result.grossSalary).toBe(20000)
    expect(result.taxWithheld).toBe(6000) // 30% of 20000
    expect(result.netSalary).toBe(14000)
  })

  it('calculates hourly salary', () => {
    const result = calculateSalary(
      makeBasicInput({
        salaryType: 'hourly',
        monthlySalary: 0,
        hourlyRate: 250,
        hoursWorked: 160,
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.grossSalary).toBe(40000) // 250 * 160
  })

  it('rounds an hourly salary that lands on an exact half öre up', () => {
    // 150,45 kr × 0,5 h is exactly 75,225 kr. The naive Math.round(x * 100) / 100
    // gave 75,22 because the double nearest 75,225 sits just below it.
    const result = calculateSalary(
      makeBasicInput({
        salaryType: 'hourly',
        monthlySalary: 0,
        hourlyRate: 150.45,
        hoursWorked: 0.5,
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.grossSalary).toBe(75.23)
  })

  it('rounds an hourly salary on the exact product, not on its float', () => {
    // 150,45 kr × 1,5 h is exactly 225,675 kr, but the float product is
    // 225,67499999999998: rounding the float gave 225,67.
    const result = calculateSalary(
      makeBasicInput({
        salaryType: 'hourly',
        monthlySalary: 0,
        hourlyRate: 150.45,
        hoursWorked: 1.5,
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.grossSalary).toBe(225.68)
  })

  it('rounds arbetsgivaravgifter on the exact product, not on its float', () => {
    // 20 675 kr × 31,42 % is exactly 6 496,085 kr, but the float product is
    // 6 496,084999999999: rounding the float gave 6 496,08.
    const result = calculateSalary(makeBasicInput({ monthlySalary: 20675 }), config2026, emptyTaxRates)

    expect(result.grossSalary).toBe(20675)
    expect(result.avgifterAmount).toBe(6496.09)
  })

  it('rounds the standard part of the youth avgifter on the exact product', () => {
    // 45 675 kr for a 20-year-old: 25 000 × 20,81 % = 5 202,50 and
    // 20 675 × 31,42 % = 6 496,085 exactly (the float gives 6 496,084999…).
    const result = calculateSalary(
      makeBasicInput({ monthlySalary: 45675, personnummer: 'mock_born_2005', paymentDate: '2026-05-25' }),
      config2026,
      emptyTaxRates
    )

    expect(result.avgifterCategory).toBe('youth')
    expect(result.avgifterAmount).toBe(11698.59)
  })

  it('rounds the vacation accrual on the exact product', () => {
    // 20 000,30 kr × 15 % is exactly 3 000,045 kr; the float product is
    // 3 000,0449999999996, which both the naive form and roundOre took to 3 000,04.
    const result = calculateSalary(
      makeBasicInput({ monthlySalary: 20000.3, vacationPayRate: 0.15 }),
      config2026,
      emptyTaxRates
    )

    expect(result.vacationAccrual).toBe(3000.05)
  })

  it('applies sidoinkomst flat 30%', () => {
    const result = calculateSalary(
      makeBasicInput({ isSidoinkomst: true }),
      config2026,
      emptyTaxRates
    )

    expect(result.taxWithheld).toBe(12000) // 30% of 40000
  })

  it('exempts F-skatt compensation from withholding and employer contributions', () => {
    const result = calculateSalary(
      makeBasicInput({ fSkattStatus: 'f_skatt' }),
      config2026,
      emptyTaxRates
    )

    expect(result.taxWithheld).toBe(0)
    expect(result.netSalary).toBe(40000)
    expect(result.avgifterRate).toBe(0)
    expect(result.avgifterAmount).toBe(0)
    expect(result.avgifterBasis).toBe(0)
    expect(result.avgifterCategory).toBe('exempt')
    expect(result.vacationAccrualAvgifter).toBe(0)
    expect(result.totalEmployerCost).toBe(result.grossSalary + result.vacationAccrual)
  })

  it.each([
    ['F-skatt', { fSkattStatus: 'f_skatt' }, true],
    ['F-skatt and exempt for the age', { fSkattStatus: 'f_skatt', personnummer: 'mock_old_person' }, true],
    ['A-skatt', {}, false],
    ['exempt for the age', { personnummer: 'mock_old_person' }, false],
    ['idrottsersättning', { sportsCompensation: true, monthlySalary: 5000 }, false],
  ])('stores a payslip that says whether it was calculated with F-skatt: %s', (_name, overrides, expected) => {
    const result = calculateSalary(makeBasicInput(overrides), config2026, emptyTaxRates)
    expect(isFSkattPayslip({ avgifter_basis: result.avgifterBasis, avgifter_category: result.avgifterCategory })).toBe(expected)
  })

  it('applies unverified flat 30%', () => {
    const result = calculateSalary(
      makeBasicInput({ fSkattStatus: 'not_verified' }),
      config2026,
      emptyTaxRates
    )

    expect(result.taxWithheld).toBe(12000)
  })

  it('applies jämkning when valid', () => {
    const result = calculateSalary(
      makeBasicInput({
        jamkningPercentage: 15,
        jamkningValidFrom: '2026-01-01',
        jamkningValidTo: '2026-12-31',
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.taxWithheld).toBe(6000) // 15% of 40000
  })

  it('does not apply jämkning when valid_to is null (#2058: an incomplete beslut is inert)', () => {
    // Every write path now rejects this shape; rows stored before that fix
    // still exist and must keep falling back to the table (or the 30 % here).
    const result = calculateSalary(
      makeBasicInput({
        jamkningPercentage: 15,
        jamkningValidFrom: '2026-01-01',
        jamkningValidTo: null,
        paymentDate: '2026-04-25',
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.taxWithheld).toBe(12000)
  })

  it('does not apply jämkning when valid_from is null', () => {
    const result = calculateSalary(
      makeBasicInput({
        jamkningPercentage: 15,
        jamkningValidFrom: null,
        jamkningValidTo: '2026-12-31',
        paymentDate: '2026-04-25',
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.taxWithheld).toBe(12000)
  })

  it('does not apply jämkning when outside date range', () => {
    const result = calculateSalary(
      makeBasicInput({
        jamkningPercentage: 15,
        jamkningValidFrom: '2025-01-01',
        jamkningValidTo: '2025-12-31',
        paymentDate: '2026-04-25',
      }),
      config2026,
      emptyTaxRates
    )

    // Should fall back to 30% since jämkning expired
    expect(result.taxWithheld).toBe(12000)
  })

  describe('pay lines given (payLinesAsGiven, external-pay-lines.ts)', () => {
    const row = (itemType: string, amount: number) => ({
      itemType,
      amount,
      isTaxable: true,
      isAvgiftBasis: true,
      isVacationBasis: true,
      isGrossDeduction: false,
      isNetDeduction: false,
    })

    it('takes Step 1 from the own Grundlön rows, not from the monthly salary', () => {
      const result = calculateSalary(
        makeBasicInput({
          payLinesAsGiven: true,
          lineItems: [row('monthly_salary', 20000), row('monthly_salary', 11500.5), row('other', 1200)],
        }),
        config2026,
        emptyTaxRates,
      )

      expect(result.grossSalary).toBe(32700.5)
      expect(result.steps.find((step) => step.label === 'Grundlön (lönerader)')).toMatchObject({
        input: { count: 2 },
        output: 31500.5,
      })
      // Procentregeln accrues on what was paid.
      expect(result.vacationAccrual).toBe(roundOre(32700.5 * 0.12))
    })

    it('takes Step 1 from the Timlön rows for hourly pay, whatever the rate and hours say', () => {
      const result = calculateSalary(
        makeBasicInput({
          payLinesAsGiven: true,
          salaryType: 'hourly',
          monthlySalary: 0,
          hourlyRate: 250,
          hoursWorked: 160,
          lineItems: [row('hourly_salary', 7400), row('monthly_salary', 500)],
        }),
        config2026,
        emptyTaxRates,
      )

      // The Grundlön row on an hourly payslip is pay on top, a Step 2 addition.
      expect(result.grossSalary).toBe(7900)
      expect(result.steps.find((step) => step.label === 'Grundlön (timavlönad, lönerader)')).toMatchObject({
        output: 7400,
      })
    })

    it('pays a base of 0 when no own base row was sent', () => {
      const result = calculateSalary(
        makeBasicInput({ payLinesAsGiven: true, lineItems: [row('other', 900)] }),
        config2026,
        emptyTaxRates,
      )
      expect(result.grossSalary).toBe(900)
    })

    it('pays the sent semesterersättning row once and adds none of its own', () => {
      const result = calculateSalary(
        makeBasicInput({
          payLinesAsGiven: true,
          vacationRule: 'semesterersattning',
          lineItems: [
            row('monthly_salary', 40000),
            { ...row('semesterersattning', 4800), isVacationBasis: false },
          ],
        }),
        config2026,
        emptyTaxRates,
      )

      expect(result.vacationCompensation).toBe(0)
      expect(result.grossSalary).toBe(44800)
      expect(result.vacationAccrual).toBe(0)
    })

    it('leaves the calculation as before when omitted', () => {
      const plain = calculateSalary(makeBasicInput({ lineItems: [row('monthly_salary', 1)] }), config2026, emptyTaxRates)
      expect(plain.grossSalary).toBe(40000)
    })
  })

  it('handles line item additions', () => {
    const result = calculateSalary(
      makeBasicInput({
        lineItems: [
          { itemType: 'bonus', amount: 5000, isTaxable: true, isAvgiftBasis: true, isVacationBasis: true, isGrossDeduction: false, isNetDeduction: false },
        ],
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.grossSalary).toBe(45000) // 40000 + 5000
    expect(result.taxWithheld).toBe(13500) // 30% of 45000
  })

  it('applies gross deductions before tax', () => {
    const result = calculateSalary(
      makeBasicInput({
        lineItems: [
          { itemType: 'gross_deduction_pension', amount: -5000, isTaxable: true, isAvgiftBasis: true, isVacationBasis: false, isGrossDeduction: true, isNetDeduction: false },
        ],
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.grossSalary).toBe(35000) // 40000 - 5000
    expect(result.grossDeductions).toBe(5000)
    expect(result.taxWithheld).toBe(10500) // 30% of 35000 (tax on reduced amount)
  })

  it('applies net deductions after tax', () => {
    const result = calculateSalary(
      makeBasicInput({
        lineItems: [
          { itemType: 'net_deduction_advance', amount: -3000, isTaxable: false, isAvgiftBasis: false, isVacationBasis: false, isGrossDeduction: false, isNetDeduction: true },
        ],
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.grossSalary).toBe(40000) // Unaffected
    expect(result.taxWithheld).toBe(12000) // 30% of 40000 (tax on full amount)
    expect(result.netDeductions).toBe(3000)
    expect(result.netSalary).toBe(25000) // 40000 - 12000 - 3000
  })

  it('calculates vacation accrual with procentregeln', () => {
    const result = calculateSalary(
      makeBasicInput({ vacationRule: 'procentregeln', vacationDaysPerYear: 25 }),
      config2026,
      emptyTaxRates
    )

    expect(result.vacationAccrual).toBe(Math.round(40000 * 0.12 * 100) / 100)
  })

  it('uses 14.4% for 30+ vacation days', () => {
    const result = calculateSalary(
      makeBasicInput({ vacationRule: 'procentregeln', vacationDaysPerYear: 30 }),
      config2026,
      emptyTaxRates
    )

    expect(result.vacationAccrual).toBe(Math.round(40000 * 0.144 * 100) / 100)
  })

  it('pays semesterersättning directly when vacation_rule = semesterersattning', () => {
    const result = calculateSalary(
      makeBasicInput({ vacationRule: 'semesterersattning', vacationDaysPerYear: 25 }),
      config2026,
      emptyTaxRates
    )

    const expectedCompensation = Math.round(40000 * 0.12 * 100) / 100
    expect(result.vacationCompensation).toBe(expectedCompensation)
    expect(result.grossSalary).toBe(40000 + expectedCompensation)
    expect(result.vacationAccrual).toBe(0)
    expect(result.vacationAccrualAvgifter).toBe(0)
    // Avgifter basis includes the compensation
    expect(result.avgifterBasis).toBe(40000 + expectedCompensation)
  })

  it('uses 14.4% for semesterersättning with 30+ vacation days', () => {
    const result = calculateSalary(
      makeBasicInput({ vacationRule: 'semesterersattning', vacationDaysPerYear: 30 }),
      config2026,
      emptyTaxRates
    )

    expect(result.vacationCompensation).toBe(Math.round(40000 * 0.144 * 100) / 100)
    expect(result.vacationAccrual).toBe(0)
  })

  it('semesterersättning includes vacation-basis line items (e.g. overtime)', () => {
    const result = calculateSalary(
      makeBasicInput({
        vacationRule: 'semesterersattning',
        vacationDaysPerYear: 25,
        lineItems: [
          { itemType: 'overtime', amount: 5000, isTaxable: true, isAvgiftBasis: true, isVacationBasis: true, isGrossDeduction: false, isNetDeduction: false },
        ],
      }),
      config2026,
      emptyTaxRates
    )

    // 12% × (40000 base + 5000 overtime) = 5400
    expect(result.vacationCompensation).toBe(5400)
    // 40000 base + 5000 overtime + 5400 semesterersättning
    expect(result.grossSalary).toBe(50400)
  })

  it('does not double-count base salary line items in vacation basis', () => {
    // The API auto-creates a monthly_salary line item with amount = baseSalary
    // and is_vacation_basis: true. The engine must not add it on top of its
    // own baseSalary computation: otherwise procentregeln/semesterersättning
    // would compute 2× the correct amount.
    const monthlyResult = calculateSalary(
      makeBasicInput({
        monthlySalary: 40000,
        employmentDegree: 50, // grundlön = 20000
        vacationRule: 'procentregeln',
        lineItems: [
          { itemType: 'monthly_salary', amount: 20000, isTaxable: true, isAvgiftBasis: true, isVacationBasis: true, isGrossDeduction: false, isNetDeduction: false },
        ],
      }),
      config2026,
      emptyTaxRates
    )
    expect(monthlyResult.vacationAccrual).toBe(2400) // 12% × 20000, not 12% × 40000

    const compResult = calculateSalary(
      makeBasicInput({
        monthlySalary: 40000,
        employmentDegree: 50,
        vacationRule: 'semesterersattning',
        lineItems: [
          { itemType: 'monthly_salary', amount: 20000, isTaxable: true, isAvgiftBasis: true, isVacationBasis: true, isGrossDeduction: false, isNetDeduction: false },
        ],
      }),
      config2026,
      emptyTaxRates
    )
    expect(compResult.vacationCompensation).toBe(2400)
    expect(compResult.grossSalary).toBe(22400) // 20000 base + 2400 comp
  })

  it('skips accrual when vacation_rule = none', () => {
    const result = calculateSalary(
      makeBasicInput({ vacationRule: 'none' }),
      config2026,
      emptyTaxRates
    )

    expect(result.vacationAccrual).toBe(0)
    expect(result.vacationCompensation).toBe(0)
    expect(result.grossSalary).toBe(40000)
  })

  it('adds benefit values to tax base but not gross', () => {
    const result = calculateSalary(
      makeBasicInput({
        lineItems: [
          { itemType: 'benefit_car', amount: 3000, isTaxable: true, isAvgiftBasis: true, isVacationBasis: false, isGrossDeduction: false, isNetDeduction: false },
        ],
      }),
      config2026,
      emptyTaxRates
    )

    expect(result.grossSalary).toBe(40000) // Benefits don't add to gross
    expect(result.benefitValues).toBe(3000)
    expect(result.taxableIncome).toBe(43000) // gross + benefits
    expect(result.taxWithheld).toBe(12900) // 30% of 43000
    expect(result.netSalary).toBe(27100) // 40000 - 12900
  })

  it('includes employer cost calculation', () => {
    const result = calculateSalary(makeBasicInput(), config2026, emptyTaxRates)

    const expectedAvgifter = Math.round(40000 * 0.3142 * 100) / 100
    const expectedVacation = Math.round(40000 * 0.12 * 100) / 100
    const expectedVacationAvgifter = Math.round(expectedVacation * 0.3142 * 100) / 100
    const expectedCost = Math.round((40000 + expectedAvgifter + expectedVacation + expectedVacationAvgifter) * 100) / 100

    expect(result.totalEmployerCost).toBe(expectedCost)
  })
})

// ============================================================
// Partial-month employment proration
// ============================================================
//
// May 2026 calendar (Mon-Fri only):
//   May 1 (Fri), May 4-8 (5), May 11-15 (5), May 18-22 (5), May 25-29 (5)
//   → 21 workdays total in May.
// An employee hired May 15 (Fri) works May 15, 18-22, 25-29 → 11 workdays.
// 11 / 21 ≈ 0.5238 → 40 000 SEK × 0.5238 ≈ 20 952,38 SEK.

describe('partial-month employment proration', () => {
  it('prorates base salary for an employee hired mid-month', () => {
    const result = calculateSalary(
      makeBasicInput({
        periodStart: '2026-05-01',
        periodEnd: '2026-05-31',
        employmentStart: '2026-05-15',
        employmentEnd: null,
      }),
      config2026,
      emptyTaxRates,
    )

    // 40 000 × 11 / 21 = 20 952,38 (rounded via engine's r())
    expect(result.grossSalary).toBeCloseTo(20952.38, 2)
  })

  it('prorates base salary for an employee terminated mid-month', () => {
    const result = calculateSalary(
      makeBasicInput({
        periodStart: '2026-05-01',
        periodEnd: '2026-05-31',
        employmentStart: '2020-01-01',
        employmentEnd: '2026-05-15',
      }),
      config2026,
      emptyTaxRates,
    )

    // May 1, 4-8, 11-15 = 11 workdays → 40 000 × 11 / 21
    expect(result.grossSalary).toBeCloseTo(20952.38, 2)
  })

  it('does not prorate when the employee covers the full period', () => {
    const result = calculateSalary(
      makeBasicInput({
        periodStart: '2026-05-01',
        periodEnd: '2026-05-31',
        employmentStart: '2024-01-01',
        employmentEnd: null,
      }),
      config2026,
      emptyTaxRates,
    )

    expect(result.grossSalary).toBe(40000)
  })

  it('returns 0 gross when employment does not overlap the period', () => {
    const result = calculateSalary(
      makeBasicInput({
        periodStart: '2026-05-01',
        periodEnd: '2026-05-31',
        employmentStart: '2026-06-01',
        employmentEnd: null,
      }),
      config2026,
      emptyTaxRates,
    )

    expect(result.grossSalary).toBe(0)
  })

  it('combines employment proration with employment_degree', () => {
    const result = calculateSalary(
      makeBasicInput({
        employmentDegree: 50,
        periodStart: '2026-05-01',
        periodEnd: '2026-05-31',
        employmentStart: '2026-05-15',
        employmentEnd: null,
      }),
      config2026,
      emptyTaxRates,
    )

    // 40 000 × 50% × 11 / 21 = 20 000 × 11 / 21 ≈ 10 476,19
    expect(result.grossSalary).toBeCloseTo(10476.19, 2)
  })

  it('skips proration when period bounds are missing (backward compat)', () => {
    const result = calculateSalary(
      makeBasicInput({
        employmentStart: '2026-05-15',
        employmentEnd: null,
      }),
      config2026,
      emptyTaxRates,
    )

    expect(result.grossSalary).toBe(40000)
  })

  it('subtracts unpaid_leave once on top of proration (no double-counting)', () => {
    // 40 000 × 11/21 (mid-month hire) − 2 × 40 000/21 (two unpaid days)
    //   = 20 952,38 − 3 809,52
    //   = 17 142,86
    const result = calculateSalary(
      makeBasicInput({
        periodStart: '2026-05-01',
        periodEnd: '2026-05-31',
        employmentStart: '2026-05-15',
        employmentEnd: null,
        lineItems: [
          {
            itemType: 'unpaid_leave',
            amount: -3809.52, // = 2 × Math.round((40000/21) * 100) / 100
            isTaxable: true,
            isAvgiftBasis: true,
            isVacationBasis: false,
            isGrossDeduction: false,
            isNetDeduction: false,
          },
        ],
      }),
      config2026,
      emptyTaxRates,
    )

    expect(result.grossSalary).toBeCloseTo(17142.86, 2)
  })
})

describe('prorateBaseSalaryForPeriod', () => {
  it('returns 1 when all dates are missing', () => {
    expect(prorateBaseSalaryForPeriod(undefined, undefined, undefined, undefined)).toBe(1)
  })

  it('returns 1 when employment fully covers the period', () => {
    expect(
      prorateBaseSalaryForPeriod('2020-01-01', null, '2026-05-01', '2026-05-31'),
    ).toBe(1)
  })

  it('returns 11/21 for May 2026 mid-month hire on the 15th', () => {
    const ratio = prorateBaseSalaryForPeriod(
      '2026-05-15',
      null,
      '2026-05-01',
      '2026-05-31',
    )
    expect(ratio).toBeCloseTo(11 / 21, 6)
  })

  it('returns 0 when employment ends before the period starts', () => {
    expect(
      prorateBaseSalaryForPeriod('2020-01-01', '2026-04-30', '2026-05-01', '2026-05-31'),
    ).toBe(0)
  })

  it('returns 0 when employment starts after the period ends', () => {
    expect(
      prorateBaseSalaryForPeriod('2026-06-01', null, '2026-05-01', '2026-05-31'),
    ).toBe(0)
  })
})

// ============================================================
// Hardening: realistic API flow & cross-rule invariants
// ============================================================
//
// These tests mirror the actual production input shape, where the
// "Lägg till anställd" endpoint auto-creates a base salary line item
// (monthly_salary or hourly_salary) before the engine runs. The plain
// `makeBasicInput()` cases above don't include that line item, so they
// miss the double-counting class of bug. The helper below adds it.

type LineItem = {
  itemType: string
  amount: number
  isTaxable: boolean
  isAvgiftBasis: boolean
  isVacationBasis: boolean
  isGrossDeduction: boolean
  isNetDeduction: boolean
}

function baseLineItem(amount: number, type: 'monthly_salary' | 'hourly_salary' = 'monthly_salary'): LineItem {
  return {
    itemType: type,
    amount,
    isTaxable: true,
    isAvgiftBasis: true,
    isVacationBasis: true,
    isGrossDeduction: false,
    isNetDeduction: false,
  }
}

function lineItem(overrides: Partial<LineItem> & { itemType: string; amount: number }): LineItem {
  return {
    isTaxable: true,
    isAvgiftBasis: true,
    isVacationBasis: false,
    isGrossDeduction: false,
    isNetDeduction: false,
    ...overrides,
  }
}

describe('kollektivavtal semesterlön rate (vacationPayRate, #2477)', () => {
  const base = {
    monthlySalary: 40000,
    employmentDegree: 100,
    vacationDaysPerYear: 25,
    semestertillaggRate: 0.0043,
    lineItems: [baseLineItem(40000)],
  }

  it('procentregeln accrues at 13.5 % instead of 12 %', () => {
    const r = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'procentregeln', vacationPayRate: 0.135 }),
      config2026, emptyTaxRates
    )
    expect(r.vacationAccrual).toBe(roundOre(40000 * 0.135))
    expect(r.vacationCompensation).toBe(0)
    const step = r.steps.find((s) => s.label.startsWith('Semesteravsättning (procentregeln'))
    expect(step?.label).toBe('Semesteravsättning (procentregeln 13,5 %)')
    expect(step?.input.rate).toBe(0.135)
  })

  it('the statutory rate for the entitlement is a floor: 13.5 % on 30 days accrues 14.4 %', () => {
    const below = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'procentregeln', vacationDaysPerYear: 30, vacationPayRate: 0.135 }),
      config2026, emptyTaxRates
    )
    expect(below.vacationAccrual).toBe(roundOre(40000 * 0.144))
    const above = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'procentregeln', vacationDaysPerYear: 30, vacationPayRate: 0.15 }),
      config2026, emptyTaxRates
    )
    expect(above.vacationAccrual).toBe(roundOre(40000 * 0.15))
  })

  it('semesterersättning pays out 13.5 % into gross', () => {
    const r = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'semesterersattning', vacationPayRate: 0.135 }),
      config2026, emptyTaxRates
    )
    const expected = roundOre(40000 * 0.135)
    expect(r.vacationCompensation).toBe(expected)
    expect(r.grossSalary).toBe(40000 + expected)
    expect(r.vacationAccrual).toBe(0)
  })

  it('null and undefined mean the statutory rate: byte-identical to before', () => {
    const before = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'procentregeln' }),
      config2026, emptyTaxRates
    )
    const withNull = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'procentregeln', vacationPayRate: null }),
      config2026, emptyTaxRates
    )
    expect(withNull.vacationAccrual).toBe(before.vacationAccrual)
    expect(withNull.vacationAccrual).toBe(roundOre(40000 * 0.12))
    expect(withNull.netSalary).toBe(before.netSalary)
  })

  it('sammalöneregeln ignores vacationPayRate: its tillägg is a separate field', () => {
    const without = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'sammaloneregeln' }),
      config2026, emptyTaxRates
    )
    const withRate = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'sammaloneregeln', vacationPayRate: 0.135 }),
      config2026, emptyTaxRates
    )
    expect(withRate.vacationAccrual).toBe(without.vacationAccrual)
    expect(withRate.vacationCompensation).toBe(0)
  })
})

describe('hardening: vacation rule contract', () => {
  // Same input across all 4 vacation rules, locking in the relationships
  // between them. This is the contract a Swedish accountant relies on.
  const base = {
    monthlySalary: 40000,
    employmentDegree: 100,
    vacationDaysPerYear: 25,
    semestertillaggRate: 0.0043,
    lineItems: [baseLineItem(40000)],
  }

  it('procentregeln: 12% accrued, 0 paid out', () => {
    const r = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'procentregeln' }),
      config2026, emptyTaxRates
    )
    expect(r.grossSalary).toBe(40000)
    expect(r.vacationCompensation).toBe(0)
    expect(r.vacationAccrual).toBe(4800)
  })

  it('semesterersattning: 0 accrued, 12% paid out into gross', () => {
    const r = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'semesterersattning' }),
      config2026, emptyTaxRates
    )
    expect(r.grossSalary).toBe(44800) // 40000 + 4800
    expect(r.vacationCompensation).toBe(4800)
    expect(r.vacationAccrual).toBe(0)
  })

  it('sammaloneregeln: only tillägg accrued, 0 paid out', () => {
    const r = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'sammaloneregeln' }),
      config2026, emptyTaxRates
    )
    expect(r.grossSalary).toBe(40000)
    expect(r.vacationCompensation).toBe(0)
    // månadslön 40000 × 0.43% × 25/12 ≈ 358.33
    expect(r.vacationAccrual).toBeCloseTo(358.33, 1)
  })

  it('none: nothing accrued, nothing paid out', () => {
    const r = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'none' }),
      config2026, emptyTaxRates
    )
    expect(r.grossSalary).toBe(40000)
    expect(r.vacationCompensation).toBe(0)
    expect(r.vacationAccrual).toBe(0)
    expect(r.vacationAccrualAvgifter).toBe(0)
  })

  it('procentregeln and semesterersattning produce identical totalEmployerCost', () => {
    // Different bookkeeping (2920 accrual vs 7285 cash) but the same total
    // cost to the company. Locking this is the cheapest sanity check.
    const proc = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'procentregeln' }),
      config2026, emptyTaxRates
    )
    const semer = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'semesterersattning' }),
      config2026, emptyTaxRates
    )
    expect(semer.totalEmployerCost).toBeCloseTo(proc.totalEmployerCost, 1)
  })
})

describe('hardening: boundaries', () => {
  it('vacation_days_per_year = 29 uses 12%', () => {
    const r = calculateSalary(
      makeBasicInput({ vacationRule: 'procentregeln', vacationDaysPerYear: 29 }),
      config2026, emptyTaxRates
    )
    expect(r.vacationAccrual).toBeCloseTo(40000 * 0.12, 1)
  })

  it('vacation_days_per_year = 30 uses 14.4%', () => {
    const r = calculateSalary(
      makeBasicInput({ vacationRule: 'procentregeln', vacationDaysPerYear: 30 }),
      config2026, emptyTaxRates
    )
    expect(r.vacationAccrual).toBeCloseTo(40000 * 0.144, 1)
  })

  it('semesterersättning at 29 vs 30 days flips rate', () => {
    const r29 = calculateSalary(
      makeBasicInput({ vacationRule: 'semesterersattning', vacationDaysPerYear: 29 }),
      config2026, emptyTaxRates
    )
    const r30 = calculateSalary(
      makeBasicInput({ vacationRule: 'semesterersattning', vacationDaysPerYear: 30 }),
      config2026, emptyTaxRates
    )
    expect(r29.vacationCompensation).toBeCloseTo(40000 * 0.12, 1)
    expect(r30.vacationCompensation).toBeCloseTo(40000 * 0.144, 1)
  })

  it('jämkning expires on validTo (inclusive)', () => {
    const r = calculateSalary(
      makeBasicInput({
        jamkningPercentage: 10,
        jamkningValidFrom: '2026-01-01',
        jamkningValidTo: '2026-04-30',
        paymentDate: '2026-04-30',
      }),
      config2026, emptyTaxRates
    )
    expect(r.taxWithheld).toBe(4000) // 10% × 40000: still valid on the last day
  })

  it('jämkning not applied the day after validTo', () => {
    const r = calculateSalary(
      makeBasicInput({
        jamkningPercentage: 10,
        jamkningValidFrom: '2026-01-01',
        jamkningValidTo: '2026-04-30',
        paymentDate: '2026-05-01',
      }),
      config2026, emptyTaxRates
    )
    expect(r.taxWithheld).toBe(12000) // fallback 30%
  })
})

describe('hardening: sammalöneregeln', () => {
  it('part-time worker gets half the tillägg of a full-timer', () => {
    const full = calculateSalary(
      makeBasicInput({
        vacationRule: 'sammaloneregeln', monthlySalary: 40000, employmentDegree: 100,
        lineItems: [baseLineItem(40000)],
      }),
      config2026, emptyTaxRates
    )
    const half = calculateSalary(
      makeBasicInput({
        vacationRule: 'sammaloneregeln', monthlySalary: 40000, employmentDegree: 50,
        lineItems: [baseLineItem(20000)],
      }),
      config2026, emptyTaxRates
    )
    expect(half.vacationAccrual).toBeCloseTo(full.vacationAccrual / 2, 1)
  })

  it('respects custom semestertillagg_rate (CBA 0.8%)', () => {
    const r = calculateSalary(
      makeBasicInput({
        vacationRule: 'sammaloneregeln', semestertillaggRate: 0.008,
        lineItems: [baseLineItem(40000)],
      }),
      config2026, emptyTaxRates
    )
    // 40000 × 0.8% × 25/12 ≈ 666.67
    expect(r.vacationAccrual).toBeCloseTo(666.67, 1)
  })

  it('values the tillägg on the monthly salary, not the dagslön', () => {
    const r = calculateSalary(
      makeBasicInput({
        vacationRule: 'sammaloneregeln', monthlySalary: 36000,
        lineItems: [baseLineItem(36000)],
      }),
      config2026, emptyTaxRates
    )
    // Semesterlagen 16a §: the tillägg is a share of the MONTHLY salary per
    // vacation day (154.80/day here), and only the month's earned share
    // (25/12 days) accrues. Valuing it off a dagslön (36000/21) and booking
    // all 25 days every run produced 184.29, under-provisioning 2920 by ~43%.
    expect(r.vacationAccrual).toBeCloseTo(322.5, 1)
  })

  it('accrues a day at exactly the tillägg a taken day is valued at', () => {
    const monthlySalary = 36000
    const semestertillaggRate = 0.0043
    const run = calculateSalary(
      makeBasicInput({
        vacationRule: 'sammaloneregeln', monthlySalary, semestertillaggRate,
        lineItems: [baseLineItem(monthlySalary)],
      }),
      config2026, emptyTaxRates
    )
    const accrualPerDay = run.vacationAccrual / (25 / 12)
    const payoutPerDay = roundOre(monthlySalary * semestertillaggRate)

    // 2920 is credited here and relieved at monthly × tillägg per taken day
    // (dayValueSek in semesterberedning.ts). When the two bases disagreed
    // the liability drifted negative on every taken day, which is the defect
    // this pins: provision and payout must value a day identically.
    expect(accrualPerDay).toBeCloseTo(payoutPerDay, 2)
  })

  it('does not take the schedule divisor: a 4-day week accrues the same tillägg', () => {
    const r = calculateSalary(
      makeBasicInput({
        vacationRule: 'sammaloneregeln', monthlySalary: 30000,
        dailyDivisor: dailyDivisor(4),
        lineItems: [baseLineItem(30000)],
      }),
      config2026, emptyTaxRates
    )
    // Semestertillägg is a share of the MONTHLY salary per vacation day, so a
    // 4-day week earns the same tillägg as a 5-day week on the same monthly
    // salary: 30000 x 0.43% x 25/12.
    expect(r.vacationAccrual).toBeCloseTo(268.75, 2)
  })
})

describe('sammalöneregeln: rörliga lönedelar (Semesterlagen 16 a § tredje stycket, #60 B)', () => {
  const base = {
    vacationRule: 'sammaloneregeln' as const,
    monthlySalary: 30000,
    semestertillaggRate: 0.0043,
  }
  const ob = lineItem({ itemType: 'ob_weekend', amount: 5000, isVacationBasis: true })

  it('accrues 12 % of the variable pay on top of the tillägg', () => {
    const without = calculateSalary(
      makeBasicInput({ ...base, lineItems: [baseLineItem(30000)] }),
      config2026, emptyTaxRates
    )
    const withOb = calculateSalary(
      makeBasicInput({ ...base, lineItems: [baseLineItem(30000), ob] }),
      config2026, emptyTaxRates
    )
    // The issue's probe: 5 000 kr OB left the accrual at 268,75 kr; it rises by 600 kr.
    expect(without.vacationAccrual).toBe(268.75)
    expect(withOb.vacationAccrual).toBe(868.75)
    expect(withOb.vacationAccrualAvgifter).toBe(roundOre(868.75 * 0.3142))
    expect(withOb.grossSalary).toBe(35000)
    const step = withOb.steps.find((s) => s.label.startsWith('Semesteravsättning rörliga lönedelar'))
    expect(step).toMatchObject({ input: { variable_pay: 5000, rate: 0.12 }, output: 600 })
  })

  it('counts every semesterlönegrundande wage addition: övertid, bonus, provision, övrigt', () => {
    const r = calculateSalary(
      makeBasicInput({
        ...base,
        lineItems: [
          baseLineItem(30000),
          lineItem({ itemType: 'overtime_50', amount: 1000, isVacationBasis: true }),
          lineItem({ itemType: 'bonus', amount: 2000, isVacationBasis: true }),
          lineItem({ itemType: 'commission', amount: 3000, isVacationBasis: true }),
          lineItem({ itemType: 'other', amount: 4000, isVacationBasis: true }),
        ],
      }),
      config2026, emptyTaxRates
    )
    expect(r.vacationAccrual).toBe(roundOre(268.75 + 10000 * 0.12))
  })

  it('leaves out absence, semesterersättning and lines outside the semester base', () => {
    const r = calculateSalary(
      makeBasicInput({
        ...base,
        lineItems: [
          baseLineItem(30000),
          // Absence adjusts the fixed salary: not variable pay, even when flagged.
          lineItem({ itemType: 'sick_day2_14', amount: -800, isVacationBasis: true, isGrossDeduction: true }),
          // Semesterlön is not semesterlönegrundande.
          lineItem({ itemType: 'semesterersattning', amount: 900, isVacationBasis: true }),
          // Taxable traktamente is not semester base (its flag says so).
          lineItem({ itemType: 'traktamente_taxable', amount: 700, isVacationBasis: false }),
          // A bonus the operator flagged outside the semester base stays outside.
          lineItem({ itemType: 'bonus', amount: 600, isVacationBasis: false }),
        ],
      }),
      config2026, emptyTaxRates
    )
    expect(r.vacationAccrual).toBe(268.75)
    expect(r.steps.some((s) => s.label.startsWith('Semesteravsättning rörliga lönedelar'))).toBe(false)
  })

  it('uses the semesterlön percentage: 14,4 % at 30 days, a higher kollektivavtal rate', () => {
    const thirty = calculateSalary(
      makeBasicInput({ ...base, vacationDaysPerYear: 30, lineItems: [baseLineItem(30000), ob] }),
      config2026, emptyTaxRates
    )
    // tillägg 30000 x 0,43 % x 30/12 = 322,50, plus 5000 x 14,4 %.
    expect(thirty.vacationAccrual).toBe(roundOre(322.5 + 5000 * 0.144))
    const cba = calculateSalary(
      makeBasicInput({ ...base, vacationPayRate: 0.135, lineItems: [baseLineItem(30000), ob] }),
      config2026, emptyTaxRates
    )
    expect(cba.vacationAccrual).toBe(roundOre(268.75 + 5000 * 0.135))
  })

  it('a negative correction of variable pay lowers the accrual', () => {
    const r = calculateSalary(
      makeBasicInput({
        ...base,
        lineItems: [baseLineItem(30000), ob, lineItem({ itemType: 'correction', amount: -1000, isVacationBasis: true })],
      }),
      config2026, emptyTaxRates
    )
    expect(r.vacationAccrual).toBe(roundOre(268.75 + 4000 * 0.12))
  })

  it('a run without variable pay is unchanged: same accrual, same breakdown', () => {
    const r = calculateSalary(
      makeBasicInput({ ...base, lineItems: [baseLineItem(30000)] }),
      config2026, emptyTaxRates
    )
    const labels = r.steps.map((s) => s.label)
    expect(labels.filter((l) => l.startsWith('Semesteravsättning'))).toEqual([
      'Semesteravsättning (sammalöneregeln, tillägg 0,43 %)',
    ])
  })

  it('procentregeln keeps the variable pay in its own 12 % base, counted once', () => {
    const r = calculateSalary(
      makeBasicInput({ ...base, vacationRule: 'procentregeln', lineItems: [baseLineItem(30000), ob] }),
      config2026, emptyTaxRates
    )
    expect(r.vacationAccrual).toBe(roundOre(35000 * 0.12))
    expect(r.steps.some((s) => s.label.startsWith('Semesteravsättning rörliga lönedelar'))).toBe(false)
  })
})

describe('hardening: realistic combined scenarios', () => {
  it('monthly worker with overtime, benefit, pension deduction, semesterersättning', () => {
    const r = calculateSalary(
      makeBasicInput({
        vacationRule: 'semesterersattning',
        vacationDaysPerYear: 25,
        lineItems: [
          baseLineItem(40000),
          lineItem({ itemType: 'overtime', amount: 5000, isVacationBasis: true }),
          lineItem({ itemType: 'benefit_car', amount: 3000 }), // not vacation basis
          lineItem({ itemType: 'gross_deduction_pension', amount: -2000, isGrossDeduction: true, isVacationBasis: false }),
        ],
      }),
      config2026, emptyTaxRates
    )

    // Vacation basis = 40000 base + 5000 overtime (benefits excluded, gross deduction excluded)
    // Semesterersättning = 12% × 45000 = 5400
    expect(r.vacationCompensation).toBe(5400)
    // Gross = 40000 + 5000 overtime + 5400 semer − 2000 pension = 48400
    expect(r.grossSalary).toBe(48400)
    // Tax base = gross + benefits = 48400 + 3000 = 51400
    expect(r.taxableIncome).toBe(51400)
    expect(r.taxWithheld).toBe(15420) // 30% fallback
    // Avgifter basis = gross + benefits = 51400
    expect(r.avgifterBasis).toBe(51400)
    expect(r.vacationAccrual).toBe(0)
  })

  it('hourly worker with no manual line items still gets correct semesterersättning', () => {
    // Production sends an hourly_salary line item with the computed amount.
    const r = calculateSalary(
      makeBasicInput({
        salaryType: 'hourly',
        monthlySalary: 0,
        hourlyRate: 250,
        hoursWorked: 160,
        vacationRule: 'semesterersattning',
        lineItems: [baseLineItem(40000, 'hourly_salary')],
      }),
      config2026, emptyTaxRates
    )
    expect(r.vacationCompensation).toBe(4800) // 12% × 40000, not 12% × 80000
    expect(r.grossSalary).toBe(44800)
  })

  it('benefits do not inflate semesterersättning basis', () => {
    // Förmånsvärden are NOT vacation basis (employee doesn't earn vacation
    // pay on the value of their company car). The engine must exclude them.
    const r = calculateSalary(
      makeBasicInput({
        vacationRule: 'semesterersattning',
        lineItems: [
          baseLineItem(40000),
          lineItem({ itemType: 'benefit_car', amount: 10000, isVacationBasis: false }),
        ],
      }),
      config2026, emptyTaxRates
    )
    // Should be 12% × 40000 = 4800, not 12% × 50000 = 6000
    expect(r.vacationCompensation).toBe(4800)
  })
})

describe('hardening: invariants', () => {
  it('netSalary + taxWithheld + netDeductions = grossSalary (always)', () => {
    for (const rule of ['procentregeln', 'sammaloneregeln', 'none', 'semesterersattning'] as const) {
      const r = calculateSalary(
        makeBasicInput({
          vacationRule: rule,
          lineItems: [
            baseLineItem(40000),
            lineItem({ itemType: 'net_deduction_advance', amount: -2000, isNetDeduction: true, isTaxable: false, isAvgiftBasis: false }),
          ],
        }),
        config2026, emptyTaxRates
      )
      const reconstructed = Math.round((r.netSalary + r.taxWithheld + r.netDeductions) * 100) / 100
      expect(reconstructed).toBeCloseTo(r.grossSalary, 1)
    }
  })

  it('totalEmployerCost = grossSalary + avgifterAmount + vacationAccrual + vacationAccrualAvgifter', () => {
    for (const rule of ['procentregeln', 'sammaloneregeln', 'none', 'semesterersattning'] as const) {
      const r = calculateSalary(
        makeBasicInput({ vacationRule: rule, lineItems: [baseLineItem(40000)] }),
        config2026, emptyTaxRates
      )
      const expected = Math.round((r.grossSalary + r.avgifterAmount + r.vacationAccrual + r.vacationAccrualAvgifter) * 100) / 100
      expect(expected).toBeCloseTo(r.totalEmployerCost, 1)
    }
  })

  it('avgifterAmount = avgifterBasis × avgifterRate (within rounding)', () => {
    const r = calculateSalary(
      makeBasicInput({ lineItems: [baseLineItem(40000)] }),
      config2026, emptyTaxRates
    )
    expect(r.avgifterAmount).toBeCloseTo(r.avgifterBasis * r.avgifterRate, 1)
  })

  it('semesterersattning never produces both vacationAccrual and vacationCompensation', () => {
    const r = calculateSalary(
      makeBasicInput({
        vacationRule: 'semesterersattning',
        lineItems: [baseLineItem(40000)],
      }),
      config2026, emptyTaxRates
    )
    expect(r.vacationAccrual).toBe(0)
    expect(r.vacationCompensation).toBeGreaterThan(0)
  })
})

describe('hardening: tax table lookup (not just flat fallback)', () => {
  const taxRates: TaxTableRate[] = [
    { tableYear: 2026, tableNumber: 32, columnNumber: 1, incomeFrom: 0, incomeTo: 20000, kind: 'amount', taxAmount: 3000 },
    { tableYear: 2026, tableNumber: 32, columnNumber: 1, incomeFrom: 20001, incomeTo: 30000, kind: 'amount', taxAmount: 5500 },
    { tableYear: 2026, tableNumber: 32, columnNumber: 1, incomeFrom: 30001, incomeTo: 80000, kind: 'amount', taxAmount: 10000 },
    { tableYear: 2026, tableNumber: 32, columnNumber: 1, incomeFrom: 80001, incomeTo: 9999999, kind: 'percent', taxPercent: 35 },
  ]

  it('uses table lookup when taxTableNumber is set', () => {
    const r = calculateSalary(
      makeBasicInput({ taxTableNumber: 32, taxColumn: 1, monthlySalary: 25000, lineItems: [baseLineItem(25000)] }),
      config2026, taxRates
    )
    expect(r.taxWithheld).toBe(5500)
  })

  it('applies percent-of-income brackets for salaries above the krona section (over 80 000 kr)', () => {
    const r = calculateSalary(
      makeBasicInput({ taxTableNumber: 32, taxColumn: 1, monthlySalary: 100000, lineItems: [baseLineItem(100000)] }),
      config2026, taxRates
    )
    expect(r.taxWithheld).toBe(35000)
  })

  it('semesterersättning pushes brutto into a higher tax bracket', () => {
    // Base 25000 + 12% semer = 28000, still in 20001-30000 bracket
    const semer = calculateSalary(
      makeBasicInput({
        taxTableNumber: 32, taxColumn: 1, monthlySalary: 25000,
        vacationRule: 'semesterersattning',
        lineItems: [baseLineItem(25000)],
      }),
      config2026, taxRates
    )
    expect(semer.grossSalary).toBe(28000)
    expect(semer.taxWithheld).toBe(5500) // still bracket 2
  })
})

describe('calculateAvgifterRate', () => {
  it('returns the exempt rate for F-skatt before age-based rules', () => {
    const result = calculateAvgifterRate(
      makeBasicInput({ fSkattStatus: 'f_skatt', personnummer: 'mock_senior_person' }),
      config2026,
      2026
    )

    expect(result.rate).toBe(0)
    expect(result.amount).toBe(0)
    expect(result.basis).toBe(0)
    expect(result.category).toBe('exempt')
    expect(result.steps).toEqual([
      expect.objectContaining({
        label: 'Avgiftskategori',
        output: null,
      }),
    ])
  })

  it('returns standard rate for normal employee', () => {
    const result = calculateAvgifterRate(
      makeBasicInput(),
      config2026,
      2026
    )

    expect(result.rate).toBe(0.3142)
    expect(result.category).toBe('standard')
  })

  it('returns reduced rate for 67+ employee', () => {
    const result = calculateAvgifterRate(
      makeBasicInput({ personnummer: 'mock_senior_person' }),
      config2026,
      2026
    )

    expect(result.rate).toBe(0.1021)
    expect(result.category).toBe('reduced_65plus')
  })

  it('keeps the standard rate for born 1959 (turns 67 during 2026)', () => {
    // "Fyllt 67 vid årets ingång" 2026 = born 1958 or earlier; born 1959
    // gets the reduced rate from 2027. Jan-1 birthday, the exact edge.
    const result = calculateAvgifterRate(
      makeBasicInput({ personnummer: 'mock_born_1959' }),
      config2026,
      2026
    )

    expect(result.rate).toBe(0.3142)
    expect(result.category).toBe('standard')
  })

  it('returns 0% for born ≤1937', () => {
    const result = calculateAvgifterRate(
      makeBasicInput({ personnummer: 'mock_old_person' }),
      config2026,
      2026
    )

    expect(result.rate).toBe(0)
    expect(result.category).toBe('exempt')
  })

  it('marks an unreadable personnummer instead of passing the standard rate off as the answer', () => {
    const result = calculateAvgifterRate(
      makeBasicInput({ personnummer: 'mock_unreadable' }),
      config2026,
      2026
    )

    expect(result.personnummerUnreadable).toBe(true)
  })

  it('flags the whole result when the personnummer cannot be read, and only then', () => {
    const unreadable = calculateSalary(makeBasicInput({ personnummer: 'mock_unreadable' }), config2026, emptyTaxRates)
    expect(unreadable.personnummerUnreadable).toBe(true)

    for (const personnummer of ['mock_standard', 'mock_senior_person', 'mock_old_person', 'mock_born_2004']) {
      const readable = calculateSalary(makeBasicInput({ personnummer, paymentDate: '2026-05-25' }), config2026, emptyTaxRates)
      expect(readable.personnummerUnreadable).toBe(false)
    }
    // F-skatt needs no age: no personnummer is read, nothing is missing.
    const fSkatt = calculateSalary(
      makeBasicInput({ fSkattStatus: 'f_skatt', personnummer: 'mock_unreadable' }),
      config2026,
      emptyTaxRates,
    )
    expect(fSkatt.personnummerUnreadable).toBe(false)
  })

  it('keeps the full rate for a växa-stöd employee inside the window (Lag 2025:1334)', () => {
    // Växa-stöd is a refund applied for after filing since 2026, never a
    // reduced sats: the AGI must carry the full avgifter.
    const result = calculateAvgifterRate(
      makeBasicInput({
        vaxaStodEligible: true,
        vaxaStodStart: '2025-01-01',
        vaxaStodEnd: '2026-12-31',
      }),
      config2026,
      2026
    )

    expect(result.rate).toBe(0.3142)
    expect(result.category).toBe('standard')
  })

  // Ungdomsrabatt 2026-2027 (Prop. 2025/26:66). Eligibility test is
  // age >= 18 AND age < 23 at årets ingång, applied by Skatteverket as
  // birth-year cohorts (2026: born 2003-2007). Cases below pin all four
  // cohort boundaries plus the period-window edges. Fixture birthdays are
  // Jan 1, the exact edge the old birthday-inclusive age math misread.
  describe('youth rate (ungdomsrabatt 2026-2027)', () => {
    it('NOT eligible: born 2008 (17 vid årets ingång 2026, too young)', () => {
      const result = calculateAvgifterRate(
        makeBasicInput({ personnummer: 'mock_born_2008', paymentDate: '2026-05-25' }),
        config2026,
        2026,
      )
      expect(result.category).toBe('standard')
      expect(result.rate).toBe(0.3142)
    })

    it('eligible: born 2007 (18 vid årets ingång, lower boundary)', () => {
      const result = calculateAvgifterRate(
        makeBasicInput({ personnummer: 'mock_born_2007', paymentDate: '2026-05-25' }),
        config2026,
        2026,
      )
      expect(result.category).toBe('youth')
      expect(result.rate).toBe(0.2081)
    })

    it('eligible: born 2003 (22 vid årets ingång, upper boundary)', () => {
      const result = calculateAvgifterRate(
        makeBasicInput({ personnummer: 'mock_born_2003', paymentDate: '2026-05-25' }),
        config2026,
        2026,
      )
      expect(result.category).toBe('youth')
      expect(result.rate).toBe(0.2081)
    })

    // Regression: this is the case Skatteverket's AGI validator rejected.
    // The previous implementation incorrectly accepted age 23 at year start.
    it('NOT eligible: born 2002 (23 vid årets ingång, just over)', () => {
      const result = calculateAvgifterRate(
        makeBasicInput({ personnummer: 'mock_born_2002', paymentDate: '2026-05-25' }),
        config2026,
        2026,
      )
      expect(result.category).toBe('standard')
      expect(result.rate).toBe(0.3142)
    })

    it('NOT eligible: in cohort but paid March 2026 (before period starts)', () => {
      const result = calculateAvgifterRate(
        makeBasicInput({ personnummer: 'mock_born_2004', paymentDate: '2026-03-15' }),
        config2026,
        2026,
      )
      expect(result.category).toBe('standard')
      expect(result.rate).toBe(0.3142)
    })

    it('NOT eligible: in cohort but paid October 2027 (after period ends)', () => {
      const config2027: PayrollConfig = { ...config2026, configYear: 2027 }
      const result = calculateAvgifterRate(
        makeBasicInput({ personnummer: 'mock_born_2005', paymentDate: '2027-10-10' }),
        config2027,
        2027,
      )
      expect(result.category).toBe('standard')
      expect(result.rate).toBe(0.3142)
    })

    it('eligible: payment exactly April 1 2026 (period start edge)', () => {
      const result = calculateAvgifterRate(
        makeBasicInput({ personnummer: 'mock_born_2004', paymentDate: '2026-04-01' }),
        config2026,
        2026,
      )
      expect(result.category).toBe('youth')
      expect(result.rate).toBe(0.2081)
    })

    it('eligible: payment exactly September 30 2027 (period end edge)', () => {
      const config2027: PayrollConfig = { ...config2026, configYear: 2027 }
      const result = calculateAvgifterRate(
        makeBasicInput({ personnummer: 'mock_born_2005', paymentDate: '2027-09-30' }),
        config2027,
        2027,
      )
      expect(result.category).toBe('youth')
      expect(result.rate).toBe(0.2081)
    })
  })
})

describe('calculateSalary: youth cap', () => {
  // The 25 000 SEK monthly cap is applied by calculateSalary (not
  // calculateAvgifterRate) so it has to be exercised through the integration
  // path. Salary above the cap: discounted portion at 20.81%, excess at 31.42%.
  it('applies 20.81% on first 25 000 SEK and 31.42% on the excess', () => {
    const result = calculateSalary(
      makeBasicInput({
        personnummer: 'mock_born_2004', // age 21 at year start 2026
        paymentDate: '2026-06-25',
        monthlySalary: 30000,
      }),
      config2026,
      [],
    )
    // 25 000 × 0.2081 + 5 000 × 0.3142 = 5 202.50 + 1 571.00 = 6 773.50
    expect(result.avgifterAmount).toBeCloseTo(6773.5, 1)
    expect(result.avgifterCategory).toBe('youth')
  })

  it('applies pure 20.81% when salary is at or below the cap', () => {
    const result = calculateSalary(
      makeBasicInput({
        personnummer: 'mock_born_2004',
        paymentDate: '2026-06-25',
        monthlySalary: 20000,
      }),
      config2026,
      [],
    )
    // 20 000 × 0.2081 = 4 162.00
    expect(result.avgifterAmount).toBeCloseTo(4162, 1)
    expect(result.avgifterCategory).toBe('youth')
  })
})

describe('calculateSalary: växa-stöd is a refund, not a reduced sats (Lag 2025:1334)', () => {
  // From redovisningsperiod 202601 the AGI carries the full avgifter and the
  // company applies to Skatteverket for the refund afterwards. The engine
  // declares 31,42 % and only notes the expected refund: the avgifter except
  // ålderspensionsavgiften (21,21 pp) on the underlag up to the 35 000 kr cap.
  const vaxa = (overrides = {}) =>
    makeBasicInput({
      paymentDate: '2026-09-25',
      employmentStart: '2025-06-01',
      vaxaStodEligible: true,
      vaxaStodStart: '2025-06-01',
      vaxaStodEnd: '2027-05-31',
      ...overrides,
    })
  const refundStep = (steps: Array<{ label: string }>) => steps.find((s) => s.label.startsWith('Växa-stöd'))

  it('declares the full 31,42 % on 40 000 kr and notes a 7 423,50 kr refund on the capped 35 000 kr', () => {
    const result = calculateSalary(vaxa({ monthlySalary: 40000 }), config2026, emptyTaxRates)

    expect(result.avgifterRate).toBe(0.3142)
    expect(result.avgifterCategory).toBe('standard')
    // 40 000 × 0,3142 = 12 568, no cap split
    expect(result.avgifterAmount).toBe(12568)
    // 35 000 × (0,3142 - 0,1021) = 7 423,50
    expect(result.vaxaStodRefund).toEqual({ amount: 7423.5 })
    expect(refundStep(result.steps)).toMatchObject({
      label: 'Växa-stöd: ansök om återbetalning hos Skatteverket',
      input: { refund_basis: 35000, refund_rate: 0.2121, cap: 35000 },
      output: 7423.5,
    })
    // Nothing else moves: employer cost and semester avgifter use the full sats.
    expect(result.vacationAccrualAvgifter).toBe(roundOre(result.vacationAccrual * 0.3142))
    expect(result.totalEmployerCost).toBe(
      roundOre(result.grossSalary + 12568 + result.vacationAccrual + result.vacationAccrualAvgifter),
    )
  })

  it('refunds 21,21 % of the whole underlag below the cap', () => {
    const result = calculateSalary(vaxa({ monthlySalary: 30000 }), config2026, emptyTaxRates)
    expect(result.avgifterAmount).toBe(9426)
    // 30 000 × 0,2121 = 6 363
    expect(result.vaxaStodRefund).toEqual({ amount: 6363 })
  })

  it('keeps an open window (no end date) open until the 24th calendar month, as the employee API documents', () => {
    // Window starts 2025-06: month 24 is 2027-05, month 25 is 2027-06.
    const inside = calculateSalary(vaxa({ vaxaStodEnd: null, paymentDate: '2027-05-25' }), config2026, emptyTaxRates)
    expect(inside.vaxaStodRefund).toEqual({ amount: 7423.5 })

    const after = calculateSalary(vaxa({ vaxaStodEnd: null, paymentDate: '2027-06-25' }), config2026, emptyTaxRates)
    expect(after.avgifterAmount).toBe(12568)
    expect(after.vaxaStodRefund).toBeNull()
    expect(refundStep(after.steps)).toBeUndefined()
  })

  it('notes nothing outside the window or when the employee is not eligible', () => {
    for (const input of [
      vaxa({ paymentDate: '2027-06-25' }),
      vaxa({ vaxaStodStart: '2026-10-01' }),
      vaxa({ vaxaStodEligible: false }),
    ]) {
      const result = calculateSalary(input, config2026, emptyTaxRates)
      expect(result.avgifterRate).toBe(0.3142)
      expect(result.vaxaStodRefund).toBeNull()
      expect(refundStep(result.steps)).toBeUndefined()
    }
  })

  it('keeps the youth rate and notes the refund without an amount when ungdomsrabatt applies', () => {
    const result = calculateSalary(
      vaxa({ personnummer: 'mock_born_2004', monthlySalary: 20000 }),
      config2026,
      emptyTaxRates,
    )
    expect(result.avgifterCategory).toBe('youth')
    expect(result.avgifterAmount).toBe(4162)
    expect(result.vaxaStodRefund).toEqual({ amount: null })
    expect(refundStep(result.steps)).toMatchObject({ output: null })
  })

  it('states no amount for an employment started before 2024-05-01 (a cap the config does not carry)', () => {
    const result = calculateSalary(
      vaxa({ employmentStart: '2024-03-01', vaxaStodStart: '2024-03-01', paymentDate: '2026-02-25' }),
      config2026,
      emptyTaxRates,
    )
    expect(result.avgifterAmount).toBe(12568)
    expect(result.vaxaStodRefund).toEqual({ amount: null })
  })

  it('states no amount when the month gives FoU-avdrag, which lowers the refund, and changes no figure', () => {
    const without = calculateSalary(vaxa({ monthlySalary: 40000 }), config2026, emptyTaxRates)
    const result = calculateSalary(vaxa({ monthlySalary: 40000, rdDeduction: true }), config2026, emptyTaxRates)
    expect(result.vaxaStodRefund).toEqual({ amount: null })
    expect(refundStep(result.steps)).toMatchObject({
      formula: expect.stringContaining('när FoU-avdrag görs, som sänker återbetalningen'),
      output: null,
    })
    expect(result.avgifterAmount).toBe(without.avgifterAmount)
    expect(result.totalEmployerCost).toBe(without.totalEmployerCost)
    // Without växa-stöd there is no notice to lower.
    expect(
      calculateSalary(vaxa({ vaxaStodEligible: false, rdDeduction: true }), config2026, emptyTaxRates).vaxaStodRefund,
    ).toBeNull()
  })

  it('notes nothing for a 67+ employee or an F-skatt payee: nothing beyond ålderspensionsavgiften to refund', () => {
    for (const input of [vaxa({ personnummer: 'mock_senior_person' }), vaxa({ fSkattStatus: 'f_skatt' })]) {
      const result = calculateSalary(input, config2026, emptyTaxRates)
      expect(result.vaxaStodRefund).toBeNull()
      expect(refundStep(result.steps)).toBeUndefined()
    }
  })
})

describe('calculateSalary: shift premiums (OB-tillägg och övertid)', () => {
  it('treats ob_weekend as an addition to gross salary', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 40000,
        lineItems: [
          baseLineItem(40000),
          lineItem({
            itemType: 'ob_weekend',
            amount: 660,
            isTaxable: true,
            isAvgiftBasis: true,
            isVacationBasis: true,
          }),
        ],
      }),
      config2026,
      emptyTaxRates,
    )
    // Gross = base 40000 + 660 OB
    expect(result.grossSalary).toBe(40660)
    // Avgifter basis includes the OB amount
    expect(result.avgifterBasis).toBe(40660)
  })

  it('overtime_50 + ob_night flow into additions step', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 40000,
        lineItems: [
          baseLineItem(40000),
          lineItem({
            itemType: 'overtime_50',
            amount: 1500,
            isTaxable: true,
            isAvgiftBasis: true,
            isVacationBasis: true,
          }),
          lineItem({
            itemType: 'ob_night',
            amount: 900,
            isTaxable: true,
            isAvgiftBasis: true,
            isVacationBasis: true,
          }),
        ],
      }),
      config2026,
      emptyTaxRates,
    )
    // Gross = 40000 + 1500 + 900 = 42400
    expect(result.grossSalary).toBe(42400)
    expect(result.avgifterBasis).toBe(42400)
    // Should label step as additions including OB
    const additionStep = result.steps.find((s) => s.label.includes('Tillägg'))
    expect(additionStep).toBeDefined()
    expect(additionStep?.output).toBe(2400)
  })
})

describe('öresavrundning (roundNetToWholeKrona)', () => {
  const r2 = (x: number) => Math.round(x * 100) / 100

  const bonus = (amount: number) => ({
    itemType: 'bonus' as const,
    amount,
    isTaxable: true,
    isAvgiftBasis: true,
    isVacationBasis: false,
    isGrossDeduction: false,
    isNetDeduction: false,
  })

  const netDeduction = (amount: number) => ({
    itemType: 'net_deduction_other' as const,
    amount,
    isTaxable: false,
    isAvgiftBasis: false,
    isVacationBasis: false,
    isGrossDeduction: false,
    isNetDeduction: true,
  })

  it('is off by default: net keeps its öre and netRounding is 0', () => {
    const result = calculateSalary(
      makeBasicInput({ fSkattStatus: 'f_skatt', lineItems: [bonus(0.63)] }),
      config2026,
      emptyTaxRates,
    )
    expect(result.netSalary).toBe(40000.63)
    expect(result.netRounding).toBe(0)
    expect(result.steps.find((s) => s.label.includes('Öresavrundning'))).toBeUndefined()
  })

  it('rounds a .01 net up to the next whole krona (rounding 0.99)', () => {
    const result = calculateSalary(
      makeBasicInput({ fSkattStatus: 'f_skatt', lineItems: [bonus(0.01)], roundNetToWholeKrona: true }),
      config2026,
      emptyTaxRates,
    )
    expect(result.netSalary).toBe(40001)
    expect(result.netRounding).toBe(0.99)
  })

  it('rounds a .99 net up by a single öre', () => {
    const result = calculateSalary(
      makeBasicInput({ fSkattStatus: 'f_skatt', lineItems: [bonus(0.99)], roundNetToWholeKrona: true }),
      config2026,
      emptyTaxRates,
    )
    expect(result.netSalary).toBe(40001)
    expect(result.netRounding).toBe(0.01)
  })

  it('leaves a whole-krona net untouched (no rounding step)', () => {
    const result = calculateSalary(
      makeBasicInput({ roundNetToWholeKrona: true }),
      config2026,
      emptyTaxRates,
    )
    expect(result.netSalary).toBe(28000)
    expect(result.netRounding).toBe(0)
    expect(result.steps.find((s) => s.label.includes('Öresavrundning'))).toBeUndefined()
  })

  it('rounds only the net: gross, tax and avgifter stay exact', () => {
    // Tax withholding is always whole kronor (SFF 22 kap. 1 §), so the öre
    // comes from the gross: 40000.30 − 12000 = 28000.30 → 28001.
    const result = calculateSalary(
      makeBasicInput({ lineItems: [bonus(0.3)], roundNetToWholeKrona: true }),
      config2026,
      emptyTaxRates,
    )
    expect(result.grossSalary).toBe(40000.3)
    expect(result.taxWithheld).toBe(12000)
    expect(result.netSalary).toBe(28001)
    expect(result.netRounding).toBe(0.7)
    expect(result.avgifterAmount).toBe(r2(40000.3 * 0.3142))
    const step = result.steps.find((s) => s.label.includes('Öresavrundning'))
    expect(step).toBeDefined()
    expect(step?.output).toBe(28001)
  })

  it('applies after nettolöneavdrag', () => {
    const result = calculateSalary(
      makeBasicInput({
        fSkattStatus: 'f_skatt',
        lineItems: [netDeduction(-100.75)],
        roundNetToWholeKrona: true,
      }),
      config2026,
      emptyTaxRates,
    )
    // 40000 - 100.75 = 39899.25 → up to 39900
    expect(result.netSalary).toBe(39900)
    expect(result.netRounding).toBe(0.75)
  })

  it('never rounds a zero payout', () => {
    const result = calculateSalary(
      makeBasicInput({ monthlySalary: 0, roundNetToWholeKrona: true }),
      config2026,
      emptyTaxRates,
    )
    expect(result.netSalary).toBe(0)
    expect(result.netRounding).toBe(0)
  })

  it('keeps total employer cost on the shared definition (rounding excluded)', () => {
    // Payslip summary, KPI cards and lönejournal all recompute employer cost
    // as gross + avgifter + semester + avgifter-på-semester; the engine must
    // match or the same payslip would print two different totals. The öre
    // cost is carried by the 3740 ledger line instead.
    const result = calculateSalary(
      makeBasicInput({ lineItems: [bonus(0.3)], roundNetToWholeKrona: true }),
      config2026,
      emptyTaxRates,
    )
    expect(result.netRounding).toBeGreaterThan(0)
    expect(result.totalEmployerCost).toBe(
      r2(
        result.grossSalary +
          result.avgifterAmount +
          result.vacationAccrual +
          result.vacationAccrualAvgifter,
      ),
    )
  })
})

describe('recurring line flags through the engine', () => {
  // Pins the payroll math for derived recurring rows: the flags produced by
  // payslipLineFlags must actually move gross, the tax base and the AGA
  // base when run through calculateSalary (regression guard for #2044).
  it('a recurring gross deduction reduces gross, tax base and AGA base, not the semester base', () => {
    const flags = payslipLineFlags('gross_deduction_other')
    const base = calculateSalary(makeBasicInput(), config2026, emptyTaxRates)
    const withDeduction = calculateSalary(
      makeBasicInput({
        lineItems: [
          {
            itemType: 'gross_deduction_other' as const,
            amount: -500,
            isTaxable: flags.is_taxable,
            isAvgiftBasis: flags.is_avgift_basis,
            isVacationBasis: flags.is_vacation_basis,
            isGrossDeduction: flags.is_gross_deduction,
            isNetDeduction: flags.is_net_deduction,
          },
        ],
      }),
      config2026,
      emptyTaxRates,
    )

    expect(withDeduction.grossDeductions).toBe(500)
    expect(withDeduction.grossSalary).toBe(base.grossSalary - 500)
    expect(withDeduction.taxableIncome).toBe(base.taxableIncome - 500)
    expect(withDeduction.avgifterBasis).toBe(base.avgifterBasis - 500)
    expect(withDeduction.avgifterAmount).toBeLessThan(base.avgifterAmount)
    // The DECISIONS.md judgment call: the semester base stays untouched.
    expect(withDeduction.vacationAccrual).toBe(base.vacationAccrual)
  })

  it('a recurring net deduction reduces only the paid-out net', () => {
    const flags = payslipLineFlags('net_deduction_union')
    const base = calculateSalary(makeBasicInput(), config2026, emptyTaxRates)
    const withDeduction = calculateSalary(
      makeBasicInput({
        lineItems: [
          {
            itemType: 'net_deduction_union' as const,
            amount: -300,
            isTaxable: flags.is_taxable,
            isAvgiftBasis: flags.is_avgift_basis,
            isVacationBasis: flags.is_vacation_basis,
            isGrossDeduction: flags.is_gross_deduction,
            isNetDeduction: flags.is_net_deduction,
          },
        ],
      }),
      config2026,
      emptyTaxRates,
    )

    expect(withDeduction.grossSalary).toBe(base.grossSalary)
    expect(withDeduction.taxableIncome).toBe(base.taxableIncome)
    expect(withDeduction.avgifterBasis).toBe(base.avgifterBasis)
    expect(withDeduction.netDeductions).toBe(300)
    expect(withDeduction.netSalary).toBe(base.netSalary - 300)
  })
})

// ============================================================
// Kostnadsersättning (#2331): utlägg, skattefritt traktamente and skattefri
// milersättning ride on the payout only (travel-expenses.md).
// ============================================================

describe('kostnadsersättning: tax-free reimbursements', () => {
  const reimbursement = (itemType: string, amount: number) =>
    lineItem({ itemType, amount, isTaxable: false, isAvgiftBasis: false, isVacationBasis: false })

  it('adds an utlägg line to the net payout but not to gross, tax, avgifter or vacation', () => {
    const base = calculateSalary(makeBasicInput({ lineItems: [baseLineItem(40000)] }), config2026, emptyTaxRates)
    const r = calculateSalary(
      makeBasicInput({ lineItems: [baseLineItem(40000), reimbursement('expense_reimbursement', 1234.5)] }),
      config2026,
      emptyTaxRates,
    )
    expect(r.grossSalary).toBe(base.grossSalary)
    expect(r.taxableIncome).toBe(base.taxableIncome)
    expect(r.taxWithheld).toBe(base.taxWithheld)
    expect(r.avgifterBasis).toBe(base.avgifterBasis)
    expect(r.avgifterAmount).toBe(base.avgifterAmount)
    expect(r.vacationAccrual).toBe(base.vacationAccrual)
    expect(r.totalEmployerCost).toBe(base.totalEmployerCost)
    expect(r.taxFreeReimbursements).toBe(1234.5)
    expect(r.netSalary).toBeCloseTo(base.netSalary + 1234.5, 2)
    expect(r.steps.some((s) => s.label === 'Kostnadsersättning (skattefri)')).toBe(true)
  })

  it('treats skattefritt traktamente and skattefri milersättning the same way', () => {
    const r = calculateSalary(
      makeBasicInput({
        lineItems: [baseLineItem(40000), reimbursement('traktamente_taxfree', 300), reimbursement('mileage_taxfree', 250)],
      }),
      config2026,
      emptyTaxRates,
    )
    expect(r.grossSalary).toBe(40000)
    expect(r.taxFreeReimbursements).toBe(550)
    expect(r.netSalary).toBe(28550)
  })

  it('a payslip that only repays utlägg has gross 0, tax 0, avgifter 0 and a payout equal to the claims', () => {
    const r = calculateSalary(
      makeBasicInput({ monthlySalary: 0, lineItems: [reimbursement('expense_reimbursement', 800)] }),
      config2026,
      emptyTaxRates,
    )
    expect(r.grossSalary).toBe(0)
    expect(r.taxWithheld).toBe(0)
    expect(r.avgifterAmount).toBe(0)
    expect(r.netSalary).toBe(800)
  })

  it('rounds the reimbursed payout up to whole kronor when öresavrundning is on', () => {
    const r = calculateSalary(
      makeBasicInput({
        monthlySalary: 0,
        roundNetToWholeKrona: true,
        lineItems: [reimbursement('expense_reimbursement', 799.4)],
      }),
      config2026,
      emptyTaxRates,
    )
    expect(r.netSalary).toBe(800)
    expect(r.netRounding).toBe(0.6)
  })

  // The line commands refuse a negative one (payslip-line-sign.test.ts); the
  // voucher posts the row with its sign, so the pay must read it the same way.
  it('reads a negative reimbursement line with its sign, as the voucher does', () => {
    const r = calculateSalary(
      makeBasicInput({ lineItems: [baseLineItem(40000), reimbursement('expense_reimbursement', -100)] }),
      config2026,
      emptyTaxRates,
    )
    expect(r.taxFreeReimbursements).toBe(-100)
    expect(r.netSalary).toBe(27900)
  })

  it('invariant: netSalary + tax + netDeductions - reimbursements = grossSalary', () => {
    const r = calculateSalary(
      makeBasicInput({
        lineItems: [
          baseLineItem(40000),
          reimbursement('expense_reimbursement', 1234.5),
          lineItem({ itemType: 'net_deduction_union', amount: -300, isNetDeduction: true, isTaxable: false, isAvgiftBasis: false }),
        ],
      }),
      config2026,
      emptyTaxRates,
    )
    expect(r.netSalary + r.taxWithheld + r.netDeductions - r.taxFreeReimbursements).toBeCloseTo(r.grossSalary, 2)
  })
})

describe('kostnadsersättning above the schablon: taxed as salary', () => {
  it.each(['traktamente_taxable', 'mileage_taxable'])(
    '%s adds to gross, tax and avgifter but not to the vacation basis',
    (itemType) => {
      const base = calculateSalary(makeBasicInput({ lineItems: [baseLineItem(40000)] }), config2026, emptyTaxRates)
      const r = calculateSalary(
        makeBasicInput({ lineItems: [baseLineItem(40000), lineItem({ itemType, amount: 500 })] }),
        config2026,
        emptyTaxRates,
      )
      expect(r.grossSalary).toBe(40500)
      expect(r.taxableIncome).toBe(base.taxableIncome + 500)
      expect(r.taxWithheld).toBeGreaterThan(base.taxWithheld)
      expect(r.avgifterBasis).toBe(base.avgifterBasis + 500)
      expect(r.avgifterAmount).toBeGreaterThan(base.avgifterAmount)
      expect(r.vacationAccrual).toBe(base.vacationAccrual)
      expect(r.taxFreeReimbursements).toBe(0)
      expect(r.netSalary + r.taxWithheld).toBeCloseTo(r.grossSalary, 2)
    },
  )
})

// ============================================================
// Company calculation conventions (lib/salary/calculation-policy.ts)
// ============================================================

import { DEFAULT_SALARY_CALCULATION_POLICY, SalaryCalculationPolicySchema } from '../calculation-policy'

const zeroIncomeTaxRates: TaxTableRate[] = [
  { tableYear: 2026, tableNumber: 33, columnNumber: 1, incomeFrom: 0, incomeTo: 2000, kind: 'amount', taxAmount: 0 },
]

const oneOff = (over: Record<string, unknown> = {}) => ({
  itemType: 'bonus' as const,
  amount: 2500,
  oneOffTaxPercent: 20,
  isTaxable: true,
  isAvgiftBasis: true,
  isVacationBasis: false,
  isGrossDeduction: false,
  isNetDeduction: false,
  ...over,
})

describe('calculation policy: defaults are a no-op', () => {
  it('produces the identical result with the default policy on a mixed payslip', () => {
    const input = makeBasicInput({
      taxTableNumber: 33,
      roundNetToWholeKrona: true,
      monthlySalary: 40000.49,
      employmentStart: '2026-04-15',
      periodStart: '2026-04-01',
      periodEnd: '2026-04-30',
      lineItems: [
        oneOff({ oneOffTaxPercent: null, amount: 1500 }),
        { itemType: 'vab', amount: -1500, isTaxable: true, isAvgiftBasis: true, isVacationBasis: true, isGrossDeduction: true, isNetDeduction: false },
      ],
    })
    const plain = calculateSalary(input, config2026, zeroIncomeTaxRates)
    const withDefaults = calculateSalary({ ...input, calculationPolicy: DEFAULT_SALARY_CALCULATION_POLICY }, config2026, zeroIncomeTaxRates)
    expect(withDefaults).toEqual(plain)
  })
})

describe('calculation policy: engångsskatt (one_off_tax_percent)', () => {
  it('keeps a one-off amount outside the monthly table and taxes it at its flat rate', () => {
    const result = calculateSalary(makeBasicInput({ monthlySalary: 0, taxTableNumber: 33, lineItems: [oneOff()] }), config2026, zeroIncomeTaxRates)
    expect(result.grossSalary).toBe(2500)
    expect(result.taxWithheld).toBe(500)
    expect(result.netSalary).toBe(2000)
    expect(result.steps.find(s => s.label === 'Engångsskatt (20 %)')).toMatchObject({ input: { basis: 2500, percent: 20 }, output: 500 })
    // The table step saw the regular part only.
    expect(result.steps.find(s => s.label.startsWith('Skatteavdrag (tabell'))!.input.taxable_income).toBe(0)
  })

  it('drops the öre by statute and rounds to nearest only under one_off_tax_rounding = nearest', () => {
    const input = makeBasicInput({
      monthlySalary: 0,
      taxTableNumber: 33,
      lineItems: [oneOff({ itemType: 'semesterersattning', amount: 1001.99, oneOffTaxPercent: 32 })],
    })
    expect(calculateSalary(input, config2026, zeroIncomeTaxRates).taxWithheld).toBe(320)
    expect(
      calculateSalary(
        { ...input, calculationPolicy: SalaryCalculationPolicySchema.parse({ one_off_tax_rounding: 'nearest' }) },
        config2026,
        zeroIncomeTaxRates,
      ).taxWithheld,
    ).toBe(321)
  })

  it('groups equal percentages before dropping the öre, so a split payment withholds the same', () => {
    const line = oneOff({ amount: 2, oneOffTaxPercent: 34 })
    const result = calculateSalary(makeBasicInput({ monthlySalary: 0, taxTableNumber: 33, lineItems: [line, line] }), config2026, zeroIncomeTaxRates)
    expect(result.taxWithheld).toBe(1)
    expect(result.steps.filter(s => s.label.startsWith('Engångsskatt'))).toHaveLength(1)
  })

  it('lets a valid jämkning decision govern the one-off amount too', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 0,
        taxTableNumber: 33,
        jamkningPercentage: 15,
        jamkningValidFrom: '2026-01-01',
        jamkningValidTo: '2026-12-31',
        lineItems: [oneOff()],
      }),
      config2026,
      emptyTaxRates,
    )
    expect(result.taxWithheld).toBe(375)
    expect(result.steps.some(s => s.label.startsWith('Engångsskatt'))).toBe(false)
  })

  it('refuses a percentage on a benefit, a deduction or a non-taxable row', () => {
    expect(() =>
      calculateSalary(makeBasicInput({ lineItems: [oneOff({ itemType: 'benefit_car' })] }), config2026, emptyTaxRates),
    ).toThrow('Engångsskatt')
    expect(() =>
      calculateSalary(makeBasicInput({ lineItems: [oneOff({ isNetDeduction: true })] }), config2026, emptyTaxRates),
    ).toThrow('Engångsskatt')
    expect(() =>
      calculateSalary(makeBasicInput({ lineItems: [oneOff({ isTaxable: false })] }), config2026, emptyTaxRates),
    ).toThrow('Engångsskatt')
  })
})

describe('engångsskatt when the deductions exceed the regular pay', () => {
  const grossDeduction = (amount: number) => ({
    itemType: 'gross_deduction_other' as const,
    amount: -amount,
    isTaxable: true,
    isAvgiftBasis: true,
    isVacationBasis: false,
    isGrossDeduction: true,
    isNetDeduction: false,
  })
  const tableStep = (result: ReturnType<typeof calculateSalary>) =>
    result.steps.find(s => s.label.startsWith('Skatteavdrag (tabell'))!

  it('takes the part of a bruttolöneavdrag the regular pay cannot absorb off the engångsbelopp', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 0,
        taxTableNumber: 33,
        lineItems: [oneOff({ amount: 10000, oneOffTaxPercent: 30 }), grossDeduction(1000)],
      }),
      config2026,
      zeroIncomeTaxRates,
    )
    expect(result.taxableIncome).toBe(9000)
    // 30 % of what is left of the bonus, never of more than the taxable income.
    expect(result.taxWithheld).toBe(2700)
    expect(result.steps.find(s => s.label === 'Engångsskatt (30 %)')).toMatchObject({ input: { basis: 9000, percent: 30 }, output: 2700 })
    expect(result.steps.find(s => s.label === 'Engångsbelopp efter avdrag')).toMatchObject({
      input: { one_off_amount: 10000, reduction: 1000 },
      output: 9000,
    })
    expect(tableStep(result).input.taxable_income).toBe(0)
  })

  it('lets the regular pay absorb what it can and the engångsbelopp only the rest', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 2000,
        taxTableNumber: 33,
        lineItems: [oneOff({ amount: 10000, oneOffTaxPercent: 30 }), grossDeduction(3000)],
      }),
      config2026,
      zeroIncomeTaxRates,
    )
    expect(result.taxableIncome).toBe(9000)
    expect(tableStep(result).input.taxable_income).toBe(0)
    expect(result.steps.find(s => s.label === 'Engångsskatt (30 %)')).toMatchObject({ input: { basis: 9000 }, output: 2700 })
  })

  it('leaves the engångsbelopp whole while the regular pay covers the deduction', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 5000,
        taxTableNumber: 33,
        lineItems: [oneOff({ amount: 10000, oneOffTaxPercent: 30 }), grossDeduction(3000)],
      }),
      config2026,
      zeroIncomeTaxRates,
    )
    expect(tableStep(result).input.taxable_income).toBe(2000)
    expect(result.steps.find(s => s.label === 'Engångsskatt (30 %)')).toMatchObject({ input: { basis: 10000 }, output: 3000 })
    expect(result.steps.some(s => s.label === 'Engångsbelopp efter avdrag')).toBe(false)
  })

  it('withholds nothing on an engångsbelopp the deductions use up entirely', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 0,
        taxTableNumber: 33,
        lineItems: [oneOff({ amount: 1000, oneOffTaxPercent: 30 }), grossDeduction(1500)],
      }),
      config2026,
      zeroIncomeTaxRates,
    )
    expect(result.taxableIncome).toBe(-500)
    expect(result.taxWithheld).toBe(0)
  })

  it('stops when the payslip has several percentages and the deductions reach the engångsbelopp', () => {
    expect(() =>
      calculateSalary(
        makeBasicInput({
          monthlySalary: 0,
          taxTableNumber: 33,
          lineItems: [
            oneOff({ amount: 5000, oneOffTaxPercent: 30 }),
            oneOff({ itemType: 'commission', amount: 5000, oneOffTaxPercent: 34 }),
            grossDeduction(1000),
          ],
        }),
        config2026,
        zeroIncomeTaxRates,
      ),
    ).toThrow(OneOffTaxAllocationError)
  })

  it('keeps several percentages when the regular pay covers the deductions', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 2000,
        taxTableNumber: 33,
        lineItems: [
          oneOff({ amount: 5000, oneOffTaxPercent: 30 }),
          oneOff({ itemType: 'commission', amount: 5000, oneOffTaxPercent: 34 }),
          grossDeduction(1000),
        ],
      }),
      config2026,
      zeroIncomeTaxRates,
    )
    expect(result.taxWithheld).toBe(1500 + 1700)
  })

  it('does not stop when a jämkning decision governs the whole payslip', () => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: 0,
        taxTableNumber: 33,
        jamkningPercentage: 20,
        jamkningValidFrom: '2026-01-01',
        jamkningValidTo: '2026-12-31',
        lineItems: [
          oneOff({ amount: 5000, oneOffTaxPercent: 30 }),
          oneOff({ itemType: 'commission', amount: 5000, oneOffTaxPercent: 34 }),
          grossDeduction(1000),
        ],
      }),
      config2026,
      emptyTaxRates,
    )
    expect(result.taxWithheld).toBe(1800)
  })
})

describe('calculation policy: signed taxable additions', () => {
  it.each(['other', 'correction', 'semesterersattning'] as const)('pays a signed taxable %s row into gross', (itemType) => {
    const line = oneOff({ itemType, amount: 1500, oneOffTaxPercent: null })
    const result = calculateSalary(makeBasicInput({ lineItems: [line, { ...line, amount: -300 }] }), config2026, emptyTaxRates)
    expect(result.grossSalary).toBe(41200)
    expect(result.netSalary).toBe(28840)
  })

  it('does not turn a gross deduction or a non-taxable row into an addition', () => {
    const deduction = oneOff({ itemType: 'other', amount: -1500, oneOffTaxPercent: null, isGrossDeduction: true })
    const informational = oneOff({ itemType: 'other', amount: 9999, oneOffTaxPercent: null, isTaxable: false })
    const result = calculateSalary(makeBasicInput({ lineItems: [deduction, informational] }), config2026, emptyTaxRates)
    expect(result.grossSalary).toBe(38500)
    expect(result.grossDeductions).toBe(1500)
  })

  it('never earns semesterersättning or vacation accrual on a manual semesterersättning payment', () => {
    const manual = oneOff({ itemType: 'semesterersattning', amount: 2500, oneOffTaxPercent: null, isVacationBasis: true })
    const paidOut = calculateSalary(makeBasicInput({ vacationRule: 'semesterersattning', lineItems: [manual] }), config2026, emptyTaxRates)
    expect(paidOut.vacationCompensation).toBe(4800)
    expect(paidOut.grossSalary).toBe(47300)
    const accrued = calculateSalary(makeBasicInput({ lineItems: [manual] }), config2026, emptyTaxRates)
    expect(accrued.vacationAccrual).toBe(4800)
    expect(accrued.grossSalary).toBe(42500)
  })
})

describe('calculation policy: net_rounding = nearest', () => {
  it.each([
    [40000.49, 40000, -0.49],
    [40000.5, 40001, 0.5],
  ])('rounds %s to the nearest krona and reports the signed difference', (salary, expectedNet, rounding) => {
    const result = calculateSalary(
      makeBasicInput({
        monthlySalary: salary,
        fSkattStatus: 'f_skatt',
        roundNetToWholeKrona: true,
        calculationPolicy: SalaryCalculationPolicySchema.parse({ net_rounding: 'nearest' }),
      }),
      config2026,
      emptyTaxRates,
    )
    expect(result.netSalary).toBe(expectedNet)
    expect(result.netRounding).toBe(rounding)
    expect(result.grossSalary).toBe(salary)
    expect(result.steps.some(s => s.label === 'Öresavrundning (närmaste hela krona)')).toBe(true)
  })

  it('still rounds up under the default', () => {
    const result = calculateSalary(
      makeBasicInput({ monthlySalary: 40000.49, fSkattStatus: 'f_skatt', roundNetToWholeKrona: true }),
      config2026,
      emptyTaxRates,
    )
    expect(result.netSalary).toBe(40001)
    expect(result.netRounding).toBe(0.51)
  })
})

describe('calculation policy: partial_month = annual_calendar_days', () => {
  it('prorates a mid-month start by rounded calendar-day rate only when selected', () => {
    const input = makeBasicInput({
      monthlySalary: 42000,
      fSkattStatus: 'f_skatt',
      employmentStart: '2037-08-10',
      periodStart: '2037-08-01',
      periodEnd: '2037-08-31',
    })
    expect(calculateSalary(input, config2026, emptyTaxRates).grossSalary).toBe(32000)
    const calendar = calculateSalary(
      { ...input, calculationPolicy: SalaryCalculationPolicySchema.parse({ partial_month: 'annual_calendar_days' }) },
      config2026,
      emptyTaxRates,
    )
    expect(calendar.grossSalary).toBe(30378.04)
    expect(calendar.steps[0]).toMatchObject({
      label: 'Grundlön (proportionerad anställningsperiod)',
      input: { calendar_days: 22, overlap_start: '2037-08-10', overlap_end: '2037-08-31' },
      output: 30378.04,
    })
  })
})

describe('skatteavdrag only from cash pay (SFL 10 kap. 3 §)', () => {
  // A table 32 excerpt: a benefit alone lands in a taxed bracket.
  const rates: TaxTableRate[] = [
    { tableYear: 2026, tableNumber: 32, columnNumber: 1, incomeFrom: 0, incomeTo: 2000, kind: 'amount', taxAmount: 0 },
    { tableYear: 2026, tableNumber: 32, columnNumber: 1, incomeFrom: 2001, incomeTo: 6700, kind: 'amount', taxAmount: 558 },
    { tableYear: 2026, tableNumber: 32, columnNumber: 1, incomeFrom: 6701, incomeTo: 9999999, kind: 'amount', taxAmount: 700 },
  ]
  const carBenefit = (amount: number) =>
    lineItem({ itemType: 'benefit_car', amount, isVacationBasis: false })
  const capStep = (steps: Array<{ label: string }>) =>
    steps.find((s) => s.label === 'Skatteavdrag begränsat till kontant lön')

  it('withholds nothing from a car benefit paid without cash salary', () => {
    const r = calculateSalary(
      makeBasicInput({
        taxTableNumber: 32,
        salaryType: 'hourly',
        monthlySalary: 0,
        hourlyRate: 300,
        hoursWorked: 0,
        lineItems: [carBenefit(6615)],
      }),
      config2026,
      rates,
    )
    expect(r.grossSalary).toBe(0)
    expect(r.benefitValues).toBe(6615)
    expect(r.taxableIncome).toBe(6615)
    expect(r.taxWithheld).toBe(0)
    expect(r.netSalary).toBe(0)
    // The table row still shows what the table gives; the cap is its own row.
    expect(r.steps.find((s) => s.label.startsWith('Skatteavdrag (tabell'))).toMatchObject({ output: 558 })
    expect(capStep(r.steps)).toMatchObject({ input: { tax: 558, cash_pay: 0 }, output: 0 })
    // Avgifter are still due on the benefit.
    expect(r.avgifterBasis).toBe(6615)
  })

  it('withholds at most the whole-krona cash pay when the cash is less than the tax', () => {
    const r = calculateSalary(
      makeBasicInput({ taxTableNumber: 32, monthlySalary: 300.75, lineItems: [baseLineItem(300.75), carBenefit(6615)] }),
      config2026,
      rates,
    )
    expect(r.grossSalary).toBe(300.75)
    expect(r.taxWithheld).toBe(300)
    expect(r.netSalary).toBe(0.75)
    expect(capStep(r.steps)).toMatchObject({ input: { tax: 700, cash_pay: 300 }, output: 300 })
  })

  it.each([
    ['sidoinkomst', { isSidoinkomst: true }],
    ['an unverified status', { fSkattStatus: 'not_verified' }],
    ['no tax table', { taxTableNumber: null }],
    ['jämkning', { jamkningPercentage: 20, jamkningValidFrom: '2026-01-01', jamkningValidTo: '2026-12-31' }],
  ])('withholds nothing from a benefit alone with %s', (_name, overrides) => {
    const r = calculateSalary(
      makeBasicInput({ taxTableNumber: 32, monthlySalary: 0, lineItems: [carBenefit(6615)], ...overrides }),
      config2026,
      rates,
    )
    expect(r.taxWithheld).toBe(0)
    expect(r.netSalary).toBe(0)
  })

  it('leaves the tax and the breakdown untouched when the cash covers it', () => {
    const r = calculateSalary(
      makeBasicInput({ taxTableNumber: 32, monthlySalary: 1000, lineItems: [baseLineItem(1000), carBenefit(5000)] }),
      config2026,
      rates,
    )
    expect(r.taxWithheld).toBe(558)
    expect(r.netSalary).toBe(442)
    expect(capStep(r.steps)).toBeUndefined()
  })

  it('takes no förhöjt skatteavdrag once the statutory tax has used the cash', () => {
    const r = calculateSalary(
      makeBasicInput({ taxTableNumber: 32, monthlySalary: 300, extraTaxAmount: 500, lineItems: [baseLineItem(300), carBenefit(6615)] }),
      config2026,
      rates,
    )
    expect(r.taxWithheld).toBe(300)
    expect(r.extraTaxWithheld).toBe(0)
    expect(r.netSalary).toBe(0)
  })

  // A net row that repays the employee is paid out, but it is not pay for
  // work: no tax, extra or statutory, is taken from it.
  const repayment = lineItem({
    itemType: 'net_deduction_other',
    amount: 500,
    isTaxable: false,
    isAvgiftBasis: false,
    isVacationBasis: false,
    isNetDeduction: true,
  })

  it('takes no förhöjt skatteavdrag from a repayment when there is no cash pay', () => {
    const r = calculateSalary(
      makeBasicInput({ taxTableNumber: 32, monthlySalary: 0, extraTaxAmount: 500, lineItems: [carBenefit(6615), repayment] }),
      config2026,
      rates,
    )
    expect(r.taxWithheld).toBe(0)
    expect(r.extraTaxWithheld).toBe(0)
    expect(r.netSalary).toBe(500)
  })

  it('keeps the statutory and extra tax together within the cash pay beside a repayment', () => {
    const r = calculateSalary(
      makeBasicInput({
        taxTableNumber: 32,
        monthlySalary: 1000,
        extraTaxAmount: 500,
        lineItems: [baseLineItem(1000), carBenefit(6615), repayment],
      }),
      config2026,
      rates,
    )
    // 700 statutory + 300 extra = the 1 000 kr cash pay; the 500 kr repayment is paid out whole.
    expect(r.taxWithheld).toBe(1000)
    expect(r.extraTaxWithheld).toBe(300)
    expect(r.netSalary).toBe(500)
  })
})

describe('förhöjt skatteavdrag (SFL 11 kap. 22 §)', () => {
  // Table 33 column 1 around the reported payslip's gross; the bottom bracket is
  // zero tax so a benefit-only payslip has no statutory tax.
  const rates: TaxTableRate[] = [
    { tableYear: 2026, tableNumber: 33, columnNumber: 1, incomeFrom: 0, incomeTo: 5000, kind: 'amount', taxAmount: 0 },
    { tableYear: 2026, tableNumber: 33, columnNumber: 1, incomeFrom: 5001, incomeTo: 26000, kind: 'amount', taxAmount: 4000 },
    { tableYear: 2026, tableNumber: 33, columnNumber: 1, incomeFrom: 26001, incomeTo: 26200, kind: 'amount', taxAmount: 5217 },
    { tableYear: 2026, tableNumber: 33, columnNumber: 1, incomeFrom: 26201, incomeTo: 9999999, kind: 'amount', taxAmount: 8000 },
  ]
  const doTheNorth = (overrides = {}) =>
    makeBasicInput({ taxTableNumber: 33, taxColumn: 1, monthlySalary: 26161.27, ...overrides })
  const extraStep = (steps: Array<{ label: string }>) => steps.find((s) => s.label === 'Extra skatteavdrag (begärt)')

  it("withholds 45 % in total on the reported payslip's figures: 11 772 kr, 6 555 kr of it extra", () => {
    const r = calculateSalary(doTheNorth({ extraTaxPercentage: 45 }), config2026, rates)
    expect(r.grossSalary).toBe(26161.27)
    expect(r.taxWithheld).toBe(11772)
    expect(r.extraTaxWithheld).toBe(6555)
    expect(r.netSalary).toBe(14389.27)
    expect(extraStep(r.steps)).toMatchObject({ output: 6555 })
    // The statutory row still shows the table tax; the extra is its own row.
    expect(r.steps.find((s) => s.label.startsWith('Skatteavdrag (tabell'))?.output).toBe(5217)
  })

  it('adds the kronor form on top of the table tax', () => {
    const r = calculateSalary(doTheNorth({ extraTaxAmount: 500 }), config2026, rates)
    expect(r.taxWithheld).toBe(5717)
    expect(r.extraTaxWithheld).toBe(500)
    expect(r.netSalary).toBe(20444.27)
  })

  it('withholds the table tax only when the percentage is below it', () => {
    const r = calculateSalary(doTheNorth({ extraTaxPercentage: 15 }), config2026, rates)
    expect(r.taxWithheld).toBe(5217)
    expect(r.extraTaxWithheld).toBe(0)
    expect(extraStep(r.steps)).toMatchObject({ output: 0 })
  })

  it('leaves the breakdown untouched when nothing is requested', () => {
    const r = calculateSalary(doTheNorth(), config2026, rates)
    expect(r.taxWithheld).toBe(5217)
    expect(r.extraTaxWithheld).toBe(0)
    expect(extraStep(r.steps)).toBeUndefined()
  })

  describe('with engångsskatt', () => {
    const bonus = {
      itemType: 'bonus' as const,
      amount: 2500,
      oneOffTaxPercent: 20,
      isTaxable: true,
      isAvgiftBasis: true,
      isVacationBasis: false,
      isGrossDeduction: false,
      isNetDeduction: false,
    }

    it('adds the kronor form once', () => {
      const r = calculateSalary(doTheNorth({ extraTaxAmount: 500, lineItems: [bonus] }), config2026, rates)
      // 5 217 table + 500 engångsskatt + 500 extra
      expect(r.taxWithheld).toBe(6217)
      expect(r.extraTaxWithheld).toBe(500)
    })

    it('applies the percentage to the whole income, the one-off part included', () => {
      const r = calculateSalary(doTheNorth({ extraTaxPercentage: 45, lineItems: [bonus] }), config2026, rates)
      // 45 % of 28 661,27 = 12 897; statutory 5 217 + 500 = 5 717
      expect(r.taxWithheld).toBe(12897)
      expect(r.extraTaxWithheld).toBe(7180)
    })
  })

  describe('with jämkning', () => {
    const jamkning = { jamkningPercentage: 20, jamkningValidFrom: '2026-01-01', jamkningValidTo: '2026-12-31' }

    it('adds the kronor form on top of the jämkning tax', () => {
      const r = calculateSalary(doTheNorth({ ...jamkning, extraTaxAmount: 400 }), config2026, rates)
      // 20 % of 26 161,27 = 5 232
      expect(r.taxWithheld).toBe(5632)
      expect(r.extraTaxWithheld).toBe(400)
    })

    it('tops the jämkning tax up to the requested percentage', () => {
      const r = calculateSalary(doTheNorth({ ...jamkning, extraTaxPercentage: 45 }), config2026, rates)
      expect(r.taxWithheld).toBe(11772)
      expect(r.extraTaxWithheld).toBe(6540)
    })
  })

  it.each([
    ['F-skatt', { fSkattStatus: 'f_skatt' }, 0],
    ['sidoinkomst', { isSidoinkomst: true }, 7848],
    ['an unverified status', { fSkattStatus: 'not_verified' }, 7848],
    ['no tax table', { taxTableNumber: null }, 7848],
  ])('does not apply with %s, and the row says so', (_name, overrides, statutory) => {
    const r = calculateSalary(doTheNorth({ ...overrides, extraTaxAmount: 500 }), config2026, rates)
    expect(r.taxWithheld).toBe(statutory)
    expect(r.extraTaxWithheld).toBe(0)
    expect(extraStep(r.steps)).toMatchObject({ output: 0 })
  })

  it('caps the extra at the cash left after the table tax and the net deductions', () => {
    const advance = {
      itemType: 'net_deduction_advance' as const,
      amount: -18000,
      isTaxable: false,
      isAvgiftBasis: false,
      isVacationBasis: false,
      isGrossDeduction: false,
      isNetDeduction: true,
    }
    const r = calculateSalary(doTheNorth({ extraTaxAmount: 5000, lineItems: [advance] }), config2026, rates)
    // 26 161 - 18 000 - 5 217 = 2 944 kr of cash left
    expect(r.extraTaxWithheld).toBe(2944)
    expect(r.taxWithheld).toBe(8161)
    expect(r.netSalary).toBe(0.27)
  })

  it('withholds nothing extra without cash pay', () => {
    const meals = {
      itemType: 'benefit_meals' as const,
      amount: 3000,
      isTaxable: true,
      isAvgiftBasis: true,
      isVacationBasis: false,
      isGrossDeduction: false,
      isNetDeduction: false,
    }
    const r = calculateSalary(
      makeBasicInput({ taxTableNumber: 33, taxColumn: 1, monthlySalary: 0, extraTaxPercentage: 45, lineItems: [meals] }),
      config2026,
      rates,
    )
    expect(r.grossSalary).toBe(0)
    expect(r.taxWithheld).toBe(0)
    expect(r.extraTaxWithheld).toBe(0)
  })
})

// ============================================================
// Semesterlönegrundande frånvaro in the procentregeln base (#60 part C)
//
// Semesterlagen 16 b § andra och tredje stycket: the pay for a day of
// semesterlönegrundande absence (17-17 b §§) is left out of the base, which
// instead gets the income the employee would have had working. Absence that
// does not qualify is pay never earned and lowers the base. The real absence
// derivation feeds the engine here, as run-calculation does.
// ============================================================

describe('procentregeln base with absence (Semesterlagen 16 b §, #60 C)', () => {
  const deriveFor = (over: Partial<DeriveInput>) =>
    deriveAbsenceLineItems({
      monthlySalary: 30000,
      payrollConfig: config2026,
      periodDays: [],
      lookbackSickDates: [],
      vabDaysYtd: 0,
      parentalDaysPregnancyYtd: 0,
      ...over,
    })
  const toEngineLines = (lines: ReturnType<typeof deriveFor>['lineItems']) =>
    lines.map((li) => ({
      itemType: li.item_type,
      amount: li.amount,
      isTaxable: li.is_taxable,
      isAvgiftBasis: li.is_avgift_basis,
      isVacationBasis: li.is_vacation_basis,
      isGrossDeduction: li.is_gross_deduction,
      isNetDeduction: false,
    }))
  const day = (absence_date: string, absence_type: AbsenceDay['absence_type'], hours = 8): AbsenceDay => ({
    absence_date,
    absence_type,
    hours,
  })

  describe('monthly pay (30 000 kr)', () => {
    /** Runs one month with the given absence; the accrual and its base. */
    const month = (
      periodDays: AbsenceDay[],
      over: Partial<DeriveInput> = {},
      vacationRule: 'procentregeln' | 'semesterersattning' = 'procentregeln',
    ) => {
      const derived = deriveFor({ periodDays, ...over })
      const result = calculateSalary(
        makeBasicInput({
          monthlySalary: 30000,
          vacationRule,
          lineItems: [baseLineItem(30000), ...toEngineLines(derived.lineItems)],
          qualifyingAbsenceHours: derived.qualifyingAbsenceHours || undefined,
        }),
        config2026, emptyTaxRates,
      )
      return { result, derived }
    }

    it('keeps the full salary in the base for VAB within the cap (the issue probe: was 3 428,57)', () => {
      const { result } = month([day('2026-04-10', 'vab')], { vabDaysYtd: 10 })
      expect(result.grossSalary).toBe(28571.43)
      expect(result.vacationAccrual).toBe(3600)
      expect(result.steps.find((s) => s.label.startsWith('Semesteravsättning'))!.input).toMatchObject({ vacation_basis: 30000 })
    })

    it('lowers the base for VAB past the cap (the issue probe: was 3 600)', () => {
      const { result } = month([day('2026-04-10', 'vab')], { vabDaysYtd: 120 })
      expect(result.vacationAccrual).toBe(roundOre(28571.43 * 0.12))
    })

    it('lowers the base for unpaid leave (the issue probe: was 3 600)', () => {
      const { result } = month([day('2026-04-10', 'unpaid_leave')])
      expect(result.grossSalary).toBe(28571.43)
      expect(result.vacationAccrual).toBe(roundOre(28571.43 * 0.12))
    })

    it('keeps the full salary in the base for sick days, karens and day 15+ included', () => {
      const sick = Array.from({ length: 16 }, (_, i) => day(`2026-04-${String(6 + i).padStart(2, '0')}`, 'sick'))
      const { result } = month(sick)
      expect(result.grossSalary).toBeLessThan(30000)
      expect(result.vacationAccrual).toBe(3600)
    })

    it('keeps parental leave within the cap and lowers the base for the dates past it', () => {
      const within = month([day('2026-04-10', 'parental')], { parentalDaysPregnancyYtd: 0 })
      const past = month([day('2026-04-10', 'parental')], { parentalDaysPregnancyYtd: 120 })
      expect(within.result.vacationAccrual).toBe(3600)
      expect(past.result.vacationAccrual).toBe(roundOre(28571.43 * 0.12))
    })

    it('gives semesterersättning the same base', () => {
      const vab = month([day('2026-04-10', 'vab')], {}, 'semesterersattning')
      const unpaid = month([day('2026-04-10', 'unpaid_leave')], {}, 'semesterersattning')
      expect(vab.result.vacationCompensation).toBe(3600)
      expect(unpaid.result.vacationCompensation).toBe(roundOre(28571.43 * 0.12))
      expect(vab.result.vacationAccrual).toBe(0)
    })

    it('adds no breakdown step: the monthly salary already is the income the employee would have had', () => {
      const { result } = month([day('2026-04-10', 'vab')])
      expect(result.steps.some((s) => s.label.startsWith('Semesterlönegrundande frånvaro'))).toBe(false)
      // A caller passing hours for monthly pay changes nothing either.
      const withHours = calculateSalary(
        makeBasicInput({ monthlySalary: 30000, lineItems: [baseLineItem(30000)], qualifyingAbsenceHours: 40 }),
        config2026, emptyTaxRates,
      )
      expect(withHours.vacationAccrual).toBe(3600)
      expect(withHours.steps.some((s) => s.label.startsWith('Semesterlönegrundande frånvaro'))).toBe(false)
    })
  })

  describe('hourly pay (200 kr/h, 120 worked hours = 24 000 kr)', () => {
    const month = (
      periodDays: AbsenceDay[],
      over: Partial<DeriveInput> = {},
      vacationRule: 'procentregeln' | 'semesterersattning' | 'sammaloneregeln' | 'none' = 'procentregeln',
    ) => {
      const derived = deriveFor({
        monthlySalary: 0,
        salaryType: 'hourly',
        hourlyRate: 200,
        hoursPerDay: 8,
        hoursPerWeek: 40,
        workdaysPerWeek: 5,
        periodDays,
        ...over,
      })
      const result = calculateSalary(
        makeBasicInput({
          salaryType: 'hourly' as const,
          monthlySalary: 0,
          hourlyRate: 200,
          hoursWorked: 120,
          vacationRule,
          lineItems: [baseLineItem(24000, 'hourly_salary'), ...toEngineLines(derived.lineItems)],
          qualifyingAbsenceHours: derived.qualifyingAbsenceHours || undefined,
        }),
        config2026, emptyTaxRates,
      )
      return { result, derived }
    }
    const sick3 = [day('2026-04-06', 'sick'), day('2026-04-07', 'sick'), day('2026-04-08', 'sick')]

    it('puts the hours the employee would have worked at full timlön in the base, not the 80 % sjuklön', () => {
      const { result } = month(sick3)
      // Paid: 24 000 + 3 840 sjuklön - 1 280 karens. Base: 24 000 + 24 h x 200.
      expect(result.grossSalary).toBe(26560)
      expect(result.vacationAccrual).toBe(roundOre(28800 * 0.12))
      const step = result.steps.find((s) => s.label === 'Semesterlönegrundande frånvaro (Semesterlagen 16 b §)')
      expect(step).toMatchObject({ input: { hourly_rate: 200, hours: 24 }, output: 4800 })
      // Before #60 C the base held the 3 840 sjuklön: 27 840 x 12 %.
      expect(result.vacationAccrual).not.toBe(roundOre(27840 * 0.12))
    })

    it('adds the VAB hours within the cap and nothing past it', () => {
      expect(month([day('2026-04-10', 'vab', 6)]).result.vacationAccrual).toBe(roundOre(25200 * 0.12))
      expect(month([day('2026-04-10', 'vab', 6)], { vabDaysYtd: 120 }).result.vacationAccrual).toBe(2880)
    })

    it('adds the parental hours within the cap', () => {
      expect(month([day('2026-04-10', 'parental')]).result.vacationAccrual).toBe(roundOre(25600 * 0.12))
    })

    it('adds nothing for unpaid leave', () => {
      const { result } = month([day('2026-04-10', 'unpaid_leave')])
      expect(result.vacationAccrual).toBe(2880)
      expect(result.steps.some((s) => s.label.startsWith('Semesterlönegrundande frånvaro'))).toBe(false)
    })

    it('gives semesterersättning the same base, with the step before it', () => {
      const { result } = month(sick3, {}, 'semesterersattning')
      expect(result.vacationCompensation).toBe(roundOre(28800 * 0.12))
      const labels = result.steps.map((s) => s.label)
      expect(labels.indexOf('Semesterlönegrundande frånvaro (Semesterlagen 16 b §)')).toBe(
        labels.findIndex((l) => l.startsWith('Semesterersättning (')) - 1,
      )
    })

    it('leaves sammalöneregeln and no vacation rule untouched', () => {
      const none = month(sick3, {}, 'none').result
      expect(none.vacationAccrual).toBe(0)
      expect(none.steps.some((s) => s.label.startsWith('Semesterlönegrundande frånvaro'))).toBe(false)
      const samma = month(sick3, {}, 'sammaloneregeln').result
      expect(samma.steps.some((s) => s.label.startsWith('Semesterlönegrundande frånvaro'))).toBe(false)
    })

    it('reads exactly as before without absence', () => {
      const without = month([]).result
      const omitted = calculateSalary(
        makeBasicInput({
          salaryType: 'hourly' as const,
          monthlySalary: 0,
          hourlyRate: 200,
          hoursWorked: 120,
          lineItems: [baseLineItem(24000, 'hourly_salary')],
        }),
        config2026, emptyTaxRates,
      )
      expect(without).toEqual(omitted)
      expect(without.vacationAccrual).toBe(2880)
    })
  })
})

describe('calculateSalary: idrottsersättning', () => {
  const sports = (overrides = {}) =>
    calculateSalary(makeBasicInput({ sportsCompensation: true, ...overrides }), config2026, emptyTaxRates)

  it('takes no tax and no avgifter, and names why in the breakdown', () => {
    const result = sports({ monthlySalary: 5000 })
    expect(result).toMatchObject({
      grossSalary: 5000,
      taxWithheld: 0,
      netSalary: 5000,
      avgifterRate: 0,
      avgifterBasis: 0,
      avgifterAmount: 0,
      avgifterCategory: 'sports_compensation',
      vacationAccrualAvgifter: 0,
    })
    expect(result.steps.map((step) => step.label)).toContain('Skatteavdrag (idrottsersättning)')
  })

  it.each([
    ['sidoinkomst', { isSidoinkomst: true }],
    ['an unverified skattsedel', { fSkattStatus: 'not_verified' }],
    ['jämkning', { jamkningPercentage: 20, jamkningValidFrom: '2026-01-01', jamkningValidTo: '2026-12-31' }],
    ['an extra skatteavdrag', { extraTaxAmount: 500 }],
  ])('takes no tax with %s either', (_name, overrides) => {
    expect(sports(overrides)).toMatchObject({ taxWithheld: 0, avgifterAmount: 0, avgifterCategory: 'sports_compensation' })
  })

  it('leaves F-skatt as it was', () => {
    expect(sports({ fSkattStatus: 'f_skatt' }).avgifterCategory).toBe('exempt')
  })

  it('needs no readable personnummer: the age decides nothing', () => {
    expect(sports({ personnummer: 'mock_unreadable' }).personnummerUnreadable).toBe(false)
  })
})

describe('calculateSalary: an A1 certificate from another country', () => {
  const insuredAbroad = (overrides = {}) =>
    calculateSalary(makeBasicInput({ foreignSocialInsurance: true, ...overrides }), config2026, emptyTaxRates)

  it('takes the same tax as without it and no avgifter, benefits included, and names why in the breakdown', () => {
    const lineItems = [{ itemType: 'benefit_car', amount: 4000, isTaxable: true, isAvgiftBasis: true, isVacationBasis: false, isGrossDeduction: false, isNetDeduction: false }]
    const ordinary = calculateSalary(makeBasicInput({ isSidoinkomst: true, lineItems }), config2026, emptyTaxRates)
    const result = insuredAbroad({ isSidoinkomst: true, lineItems })
    expect(ordinary.taxWithheld).toBeGreaterThan(0)
    expect(ordinary.avgifterAmount).toBeGreaterThan(0)
    expect(result).toMatchObject({
      grossSalary: ordinary.grossSalary,
      taxWithheld: ordinary.taxWithheld,
      netSalary: ordinary.netSalary,
      vacationAccrual: ordinary.vacationAccrual,
      avgifterRate: 0,
      avgifterBasis: 0,
      avgifterAmount: 0,
      avgifterCategory: 'foreign_social_insurance',
      vacationAccrualAvgifter: 0,
    })
    expect(result.steps.map((step) => step.formula)).toContain('Annat lands socialförsäkring (A1-intyg): inga arbetsgivaravgifter')
  })

  it('leaves F-skatt and idrottsersättning to their own rules', () => {
    expect(insuredAbroad({ fSkattStatus: 'f_skatt' }).avgifterCategory).toBe('exempt')
    expect(insuredAbroad({ sportsCompensation: true })).toMatchObject({ taxWithheld: 0, avgifterCategory: 'sports_compensation' })
  })

  it('notes no växa-stöd refund: there are no avgifter to refund', () => {
    const vaxa = { vaxaStodEligible: true, vaxaStodStart: '2026-01-01', vaxaStodEnd: null }
    expect(calculateSalary(makeBasicInput(vaxa), config2026, emptyTaxRates).vaxaStodRefund).toBeTruthy()
    expect(insuredAbroad(vaxa).vaxaStodRefund).toBeFalsy()
  })
})
