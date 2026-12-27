import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/salary/personnummer', () => ({
  decryptPersonnummer: vi.fn((v: string) => v),
  maskPersonnummer: vi.fn(() => '19900101-****'),
}))

import {
  buildPayslipData,
  issuedPayslipSections,
  parsePayslipAudienceParam,
  parsePayslipPreviewParam,
  payslipFileName,
  payslipSectionsFor,
  type PayslipAudience,
} from '../build-payslip-data'

const run = { period_year: 2026, period_month: 6, payment_date: '2026-06-25' }

const EMPLOYER: PayslipAudience = { kind: 'employer' }

const employee = {
  first_name: 'Anna',
  last_name: 'Exempelsson',
  personnummer: 'enc',
  employment_type: 'employee',
  tax_table_number: 33,
  tax_column: 1,
  clearing_number: '8327',
  bank_account_number: '9876543',
}

function sre(overrides: Record<string, unknown> = {}) {
  return {
    gross_salary: 35000,
    tax_withheld: 8000,
    tax_withheld_override: null,
    avgifter_rate: 0.3142,
    avgifter_basis: 35000,
    avgifter_category: 'standard',
    avgifter_amount: 10997,
    avgifter_amount_override: null,
    avgifter_basis_override: null,
    override_reason: null,
    net_salary: 27000,
    vacation_accrual: 4200,
    vacation_accrual_avgifter: 1319.74,
    ytd_gross: 210000,
    ytd_tax: 48000,
    ytd_net: 162000,
    calculation_breakdown: { steps: [{ label: 'Bruttolön', formula: '35000', output: 35000 }] },
    line_items: [
      { description: 'Grundlön', amount: 35000, sort_order: 0 },
    ],
    ...overrides,
  }
}

describe('buildPayslipData', () => {
  it('says the avgifter on the semesteravsättning are adjusted away with the avgiftsunderlag', () => {
    const LABEL = 'Manuell justering: Arbetsgivaravgifter på semesteravsättning'
    const build = (accrualAvgifter: number, over: Record<string, unknown> = {}) =>
      buildPayslipData({
        run,
        sre: sre({
          avgifter_amount_override: 0,
          avgifter_basis_override: 0,
          override_reason: 'Omfattas av ett annat lands socialförsäkring',
          vacation_accrual_avgifter: accrualAvgifter,
          ...over,
        }),
        employee,
        company: { name: 'Bolaget AB', org_number: '5560000000' },
        audience: EMPLOYER,
      })
    const adjusted = build(0)
    expect(adjusted.employerCost).toMatchObject({ avgifterAmount: 0, vacationAccrualAvgifter: 0, totalEmployerCost: 39200 })
    expect(adjusted.breakdownSteps).toContainEqual({ label: LABEL, formula: 'Omfattas av ett annat lands socialförsäkring', output: 0 })
    // A correction of variable pay takes semesteravsättning back: the calculation's step has avgifter on it too.
    expect(build(0, { vacation_accrual: -240 }).breakdownSteps?.map((step) => step.label)).toContain(LABEL)
    expect(build(0, { vacation_accrual: 0 }).breakdownSteps?.map((step) => step.label)).not.toContain(LABEL)
    // Booked before the adjustment reached them: the payslip shows what was booked.
    const booked = build(1319.74)
    expect(booked.employerCost?.vacationAccrualAvgifter).toBe(1319.74)
    expect(booked.breakdownSteps?.map((step) => step.label)).not.toContain(LABEL)
  })

  it('assembles the payslip without overrides', () => {
    const data = buildPayslipData({ run, sre: sre(), employee, company: { name: 'Bolaget AB', org_number: '5560000000' }, audience: EMPLOYER })

    expect(data.grossSalary).toBe(35000)
    expect(data.taxWithheld).toBe(8000)
    expect(data.netSalary).toBe(27000)
    expect(data.taxReference).toBe('Tabell 33, kol 1')
    expect(data.employmentType).toBe('Anställd')
    expect(data.bankAccount).toBe('8327-****6543')
    expect(data.employerCost?.totalEmployerCost).toBe(35000 + 10997 + 4200 + 1319.74)
    expect(data.breakdownSteps).toHaveLength(1)
    expect(data.personnummerMasked).toBe('19900101-****')
  })

  it('leaves the växa-stöd refund note off the employee payslip: it is an instruction to the employer', () => {
    const data = buildPayslipData({
      run,
      sre: sre({
        calculation_breakdown: {
          steps: [
            { label: 'Bruttolön', formula: '35000', output: 35000 },
            { label: 'Växa-stöd: ansök om återbetalning hos Skatteverket', formula: 'växa-stöd sänker inte avgiften', output: null },
          ],
        },
      }),
      employee,
      company: { name: 'Bolaget AB', org_number: null },
      audience: EMPLOYER,
    })

    expect((data.breakdownSteps ?? []).map(s => s.label)).toEqual(['Bruttolön'])
  })

  it('coalesces tax/avgifter overrides and adjusts net accordingly', () => {
    const data = buildPayslipData({
      run,
      sre: sre({
        tax_withheld_override: 7000,
        avgifter_amount_override: 9000,
        override_reason: 'jämkning',
      }),
      employee,
      company: { name: 'Bolaget AB', org_number: null },
      audience: EMPLOYER,
    })

    // 1000 kr less tax withheld → 1000 kr more net
    expect(data.taxWithheld).toBe(7000)
    expect(data.netSalary).toBe(28000)
    expect(data.employerCost?.avgifterAmount).toBe(9000)
    expect(data.employerCost?.totalEmployerCost).toBe(35000 + 9000 + 4200 + 1319.74)
    // Engine steps stay, override rows appended with the reason
    const labels = (data.breakdownSteps ?? []).map(s => s.label)
    expect(labels).toContain('Manuell justering: Skatteavdrag')
    expect(labels).toContain('Manuell justering: Arbetsgivaravgifter')
    const overrideRow = (data.breakdownSteps ?? []).find(
      s => s.label === 'Manuell justering: Skatteavdrag',
    )
    expect(overrideRow?.formula).toBe('jämkning')
  })

  it('ignores an avgifter override on an F-skatt payee, as the booking and the AGI do', () => {
    // An F-skatt payee forms no underlag for arbetsgivaravgifter, so the
    // override never reaches the verifikat or the AGI; the payslip used to
    // print it anyway.
    const data = buildPayslipData({
      run,
      sre: sre({ avgifter_basis: 0, avgifter_category: 'exempt', avgifter_amount: 0, avgifter_amount_override: 5000, override_reason: 'fel' }),
      employee,
      company: { name: 'Bolaget AB', org_number: '5560000000' },
      audience: EMPLOYER,
    })

    expect(data.employerCost?.avgifterAmount).toBe(0)
    expect(data.employerCost?.totalEmployerCost).toBe(40519.74)
    expect(data.breakdownSteps?.some((step) => step.label === 'Manuell justering: Arbetsgivaravgifter')).toBe(false)
  })

  it('falls back to schablon tax reference and omits bank account when data missing', () => {
    const data = buildPayslipData({
      run,
      sre: sre(),
      employee: {
        ...employee,
        tax_table_number: null,
        clearing_number: null,
        bank_account_number: null,
      },
      company: { name: 'Bolaget AB', org_number: null },
      audience: EMPLOYER,
    })

    expect(data.taxReference).toBe('Schablon 30%')
    expect(data.bankAccount).toBeUndefined()
    expect(data.companyOrgNumber).toBe('')
  })

  it('sorts line items by sort_order', () => {
    const data = buildPayslipData({
      run,
      sre: sre({
        line_items: [
          { description: 'Förmån', amount: 500, sort_order: 2 },
          { description: 'Grundlön', amount: 35000, sort_order: 0 },
        ],
      }),
      employee,
      company: { name: 'Bolaget AB', org_number: null },
      audience: EMPLOYER,
    })

    expect(data.lineItems.map(li => li.description)).toEqual(['Grundlön', 'Förmån'])
  })
})

describe('buildPayslipData: tax table the run used (#3400)', () => {
  const company = { name: 'Bolaget AB', org_number: null }

  it('prints the table the run was calculated on after the employee moved to another table', () => {
    const data = buildPayslipData({
      run,
      sre: sre({ tax_table_number: 33, tax_column: 1, tax_table_year: 2026 }),
      employee: { ...employee, tax_table_number: 34, tax_column: 2 },
      company,
      audience: EMPLOYER,
    })

    expect(data.taxReference).toBe('Tabell 33, kol 1')
  })

  it('prints the same table on the employee copy', () => {
    const data = buildPayslipData({
      run,
      sre: sre({ tax_table_number: 33, tax_column: 1, tax_table_year: 2026 }),
      employee: { ...employee, tax_table_number: 34, tax_column: 2 },
      company,
      audience: { kind: 'employee', settings: null },
    })

    expect(data.taxReference).toBe('Tabell 33, kol 1')
  })

  it('falls back to the employee row for a run row that never had the snapshot written', () => {
    const data = buildPayslipData({
      run,
      sre: sre({ tax_table_number: null, tax_column: null, tax_table_year: null }),
      employee: { ...employee, tax_table_number: 34, tax_column: 2 },
      company,
      audience: EMPLOYER,
    })

    expect(data.taxReference).toBe('Tabell 34, kol 2')
  })

  it('prints Schablon 30% for a run taxed without a table even if the employee has one now', () => {
    const data = buildPayslipData({
      run,
      sre: sre({ tax_table_number: null, tax_column: 1, tax_table_year: 2026 }),
      employee: { ...employee, tax_table_number: 34, tax_column: 1 },
      company,
      audience: EMPLOYER,
    })

    expect(data.taxReference).toBe('Schablon 30%')
  })

  it.each([null, 33])('says no tax was withheld on idrottsersättning, whatever table is on file (%s)', (tax_table_number) => {
    const data = buildPayslipData({
      run,
      sre: sre({ tax_table_number, tax_column: 1, tax_table_year: 2026, avgifter_category: 'sports_compensation' }),
      employee: { ...employee, tax_table_number, tax_column: 1 },
      company,
      audience: EMPLOYER,
    })

    expect(data.taxReference).toBe('Inget skatteavdrag (idrottsersättning)')
  })

  it('does not say so next to a tax entered by hand', () => {
    const data = buildPayslipData({
      run,
      sre: sre({ avgifter_category: 'sports_compensation', tax_withheld_override: 500 }),
      employee,
      company,
      audience: EMPLOYER,
    })
    expect(data.taxReference).toBe('Idrottsersättning')
  })

  it('prints column 1 when the snapshot has a table but no column, as the engine calculated', () => {
    const data = buildPayslipData({
      run,
      sre: sre({ tax_table_number: 33, tax_column: null, tax_table_year: 2026 }),
      employee: { ...employee, tax_table_number: 34, tax_column: 3 },
      company,
      audience: EMPLOYER,
    })

    expect(data.taxReference).toBe('Tabell 33, kol 1')
  })
})

describe('buildPayslipData: förhöjt skatteavdrag', () => {
  const company = { name: 'Bolaget AB', org_number: null }

  it('carries the frozen extra next to the total tax', () => {
    const data = buildPayslipData({ run, sre: sre({ tax_withheld: 11000, extra_tax_withheld: 3000, net_salary: 24000 }), employee, company, audience: EMPLOYER })
    expect(data.taxWithheld).toBe(11000)
    expect(data.extraTaxWithheld).toBe(3000)
    expect(data.netSalary).toBe(24000)
  })

  it('drops the split under a per-run tax override: the override is one figure', () => {
    const data = buildPayslipData({
      run,
      sre: sre({ tax_withheld: 11000, extra_tax_withheld: 3000, net_salary: 24000, tax_withheld_override: 9000 }),
      employee,
      company,
      audience: EMPLOYER,
    })
    expect(data.taxWithheld).toBe(9000)
    expect(data.extraTaxWithheld).toBe(0)
    expect(data.netSalary).toBe(26000)
  })

  it('reads a row calculated before the column existed as no extra', () => {
    const data = buildPayslipData({ run, sre: sre(), employee, company, audience: EMPLOYER })
    expect(data.extraTaxWithheld).toBe(0)
  })
})

describe('payslipFileName', () => {
  it('builds the period-stamped filename', () => {
    expect(payslipFileName(run, employee)).toBe('lonespec_Exempelsson_Anna_2026-06.pdf')
  })
})

describe('buildPayslipData: engångsskatt', () => {
  it('marks a line taxed at a flat one-off percentage in its description', () => {
    const data = buildPayslipData({
      run,
      sre: sre({
        line_items: [
          { description: 'Grundlön', amount: 35000, sort_order: 0, one_off_tax_percent: null },
          { description: 'Bonus', amount: 5000, sort_order: 10, one_off_tax_percent: 30 },
        ],
      }),
      employee,
      company: { name: 'Bolaget AB', org_number: null },
      audience: EMPLOYER,
    })
    expect(data.lineItems.map(li => li.description)).toEqual(['Grundlön', 'Bonus (engångsskatt 30 %)'])
  })
})

describe('buildPayslipData: audience (crm#202)', () => {
  const company = { name: 'Bolaget AB', org_number: '5560000000' }
  const withOverride = sre({ tax_withheld_override: 7000, override_reason: 'jämkning' })
  const build = (audience: PayslipAudience) =>
    buildPayslipData({ run, sre: withOverride, employee, company, audience })

  it('keeps both sections on the employer view, whatever the company switches say', () => {
    const data = build(EMPLOYER)
    expect(data.employerCost).not.toBeNull()
    expect(data.breakdownSteps?.map(s => s.label)).toEqual(['Bruttolön', 'Manuell justering: Skatteavdrag'])
  })

  it('omits Arbetsgivarkostnad from the employee copy when its switch is off', () => {
    const data = build({
      kind: 'employee',
      settings: { salary_payslip_show_employer_cost: false, salary_payslip_show_breakdown: true },
    })
    expect(data.employerCost).toBeNull()
  })

  it('never leaks the employer cost through Beräkningsunderlag when only the employer cost switch is off', () => {
    // The engine's steps carry the employer cost figures themselves.
    const steps = [
      { label: 'Bruttolön', formula: '35000', output: 35000 },
      { label: 'Arbetsgivaravgifter', formula: '35000 x 31,42 %', output: 10997 },
      { label: 'Semesteravsättning (procentregeln 12 %)', formula: '35000 x 12 %', output: 4200 },
      { label: 'Arbetsgivaravgifter på semesteravsättning', formula: '4200 x 31,42 %', output: 1319.74 },
      { label: 'Total arbetsgivarkostnad', formula: 'summa', output: 51516.74 },
    ]
    const data = buildPayslipData({
      run,
      sre: sre({ calculation_breakdown: { steps }, avgifter_amount_override: 10000, override_reason: 'justering' }),
      employee,
      company,
      audience: {
        kind: 'employee',
        settings: { salary_payslip_show_employer_cost: false, salary_payslip_show_breakdown: true },
      },
    })
    const serialized = JSON.stringify(data)
    expect(serialized).not.toContain('Arbetsgivaravgifter')
    expect(serialized).not.toContain('Total arbetsgivarkostnad')
    expect(serialized).not.toContain('Semesteravsättning')
    expect(serialized).not.toContain('51516.74')
    expect(serialized).not.toContain('10997')
    expect(data.breakdownSteps).toBeUndefined()
    expect(data.employerCost).toBeNull()

    // The employer's own view of the same run keeps every step.
    const employerView = buildPayslipData({
      run,
      sre: sre({ calculation_breakdown: { steps }, avgifter_amount_override: 10000, override_reason: 'justering' }),
      employee,
      company,
      audience: EMPLOYER,
    })
    expect(employerView.breakdownSteps?.map(s => s.label)).toContain('Total arbetsgivarkostnad')
    expect(employerView.breakdownSteps?.map(s => s.label)).toContain('Manuell justering: Arbetsgivaravgifter')
  })

  it('requires the employer cost for the breakdown: sections follow both switches together', () => {
    const sectionsFor = (employerCost: boolean, breakdown: boolean) =>
      payslipSectionsFor({
        kind: 'employee',
        settings: { salary_payslip_show_employer_cost: employerCost, salary_payslip_show_breakdown: breakdown },
      })
    expect(sectionsFor(true, true)).toEqual({ employerCost: true, breakdown: true })
    expect(sectionsFor(true, false)).toEqual({ employerCost: true, breakdown: false })
    expect(sectionsFor(false, true)).toEqual({ employerCost: false, breakdown: false })
    expect(sectionsFor(false, false)).toEqual({ employerCost: false, breakdown: false })
  })

  it('omits Beräkningsunderlag (engine and override steps) from the employee copy when its switch is off', () => {
    const data = build({
      kind: 'employee',
      settings: { salary_payslip_show_employer_cost: true, salary_payslip_show_breakdown: false },
    })
    expect(data.breakdownSteps).toBeUndefined()
    expect(data.employerCost?.totalEmployerCost).toBe(35000 + 10997 + 4200 + 1319.74)
  })

  it('never changes the pay itself: gross, tax and net are the same on every copy', () => {
    const employer = build(EMPLOYER)
    const employee = build({
      kind: 'employee',
      settings: { salary_payslip_show_employer_cost: false, salary_payslip_show_breakdown: false },
    })
    expect(employee.grossSalary).toBe(employer.grossSalary)
    expect(employee.taxWithheld).toBe(employer.taxWithheld)
    expect(employee.netSalary).toBe(employer.netSalary)
    expect(employee.lineItems).toEqual(employer.lineItems)
  })

  it('prints both sections on the employee copy of a company without a settings row or with null columns', () => {
    expect(payslipSectionsFor({ kind: 'employee', settings: null })).toEqual({ employerCost: true, breakdown: true })
    expect(
      payslipSectionsFor({
        kind: 'employee',
        settings: { salary_payslip_show_employer_cost: null, salary_payslip_show_breakdown: null },
      }),
    ).toEqual({ employerCost: true, breakdown: true })
  })
})

describe('buildPayslipData: sections fixed when the run was issued (BFL 7 kap. 1 §)', () => {
  const company = { name: 'Bolaget AB', org_number: '5560000000' }
  const HIDDEN_NOW: PayslipAudience = {
    kind: 'employee',
    settings: { salary_payslip_show_employer_cost: false, salary_payslip_show_breakdown: false },
  }
  const SHOWN_NOW: PayslipAudience = {
    kind: 'employee',
    settings: { salary_payslip_show_employer_cost: true, salary_payslip_show_breakdown: true },
  }
  const issuedShown = {
    ...run,
    payslip_sections_issued_at: '2026-06-24T08:00:00.000Z',
    payslip_show_employer_cost: true,
    payslip_show_breakdown: true,
  }
  const issuedHidden = {
    ...run,
    payslip_sections_issued_at: '2026-06-24T08:00:00.000Z',
    payslip_show_employer_cost: false,
    payslip_show_breakdown: false,
  }

  it('keeps both sections on a run sent with them shown after the company hides them', () => {
    const data = buildPayslipData({ run: issuedShown, sre: sre(), employee, company, audience: HIDDEN_NOW })
    expect(data.employerCost).not.toBeNull()
    expect(data.breakdownSteps?.map(s => s.label)).toEqual(['Bruttolön'])
  })

  it('keeps both sections hidden on a run sent with them hidden after the company shows them again', () => {
    const data = buildPayslipData({ run: issuedHidden, sre: sre(), employee, company, audience: SHOWN_NOW })
    expect(data.employerCost).toBeNull()
    expect(data.breakdownSteps).toBeUndefined()
  })

  it('follows the live switches on a run not yet sent', () => {
    const notSent = {
      ...run,
      payslip_sections_issued_at: null,
      payslip_show_employer_cost: null,
      payslip_show_breakdown: null,
    }
    const hidden = buildPayslipData({ run: notSent, sre: sre(), employee, company, audience: HIDDEN_NOW })
    expect(hidden.employerCost).toBeNull()
    expect(hidden.breakdownSteps).toBeUndefined()
    const shown = buildPayslipData({ run: notSent, sre: sre(), employee, company, audience: SHOWN_NOW })
    expect(shown.employerCost).not.toBeNull()
    expect(shown.breakdownSteps).toHaveLength(1)
  })

  it('prints everything on the employer view of an issued run, whatever it was issued with', () => {
    const data = buildPayslipData({ run: issuedHidden, sre: sre(), employee, company, audience: EMPLOYER })
    expect(data.employerCost).not.toBeNull()
    expect(data.breakdownSteps).toHaveLength(1)
  })

  it('reads a snapshot only once it carries an issue time, and never shows the breakdown without the employer cost', () => {
    expect(issuedPayslipSections(null)).toBeNull()
    expect(issuedPayslipSections({ payslip_sections_issued_at: null, payslip_show_employer_cost: false })).toBeNull()
    expect(
      issuedPayslipSections({
        payslip_sections_issued_at: '2026-06-24T08:00:00.000Z',
        payslip_show_employer_cost: false,
        payslip_show_breakdown: true,
      }),
    ).toEqual({ employerCost: false, breakdown: false })
    expect(payslipSectionsFor(HIDDEN_NOW, issuedShown)).toEqual({ employerCost: true, breakdown: true })
  })
})

describe('parsePayslipAudienceParam', () => {
  it('reads an absent or employer value as the employer view', () => {
    expect(parsePayslipAudienceParam(null)).toBe('employer')
    expect(parsePayslipAudienceParam('')).toBe('employer')
    expect(parsePayslipAudienceParam('employer')).toBe('employer')
  })

  it('reads employee as the employee copy and refuses anything else', () => {
    expect(parsePayslipAudienceParam('employee')).toBe('employee')
    expect(parsePayslipAudienceParam('Employee')).toBeNull()
    expect(parsePayslipAudienceParam('auditor')).toBeNull()
  })
})

describe('parsePayslipPreviewParam', () => {
  it('reads an absent, empty or off value as no preview', () => {
    expect(parsePayslipPreviewParam(null)).toBe(false)
    expect(parsePayslipPreviewParam('')).toBe(false)
    expect(parsePayslipPreviewParam('0')).toBe(false)
    expect(parsePayslipPreviewParam('false')).toBe(false)
  })

  it('reads 1 or true as a preview and refuses anything else', () => {
    expect(parsePayslipPreviewParam('1')).toBe(true)
    expect(parsePayslipPreviewParam('true')).toBe(true)
    expect(parsePayslipPreviewParam('yes')).toBeNull()
    expect(parsePayslipPreviewParam('TRUE')).toBeNull()
  })
})

describe('buildPayslipData: text rows (lib/salary/text-rows.ts)', () => {
  const company = { name: 'Bolaget AB', org_number: null }

  it('orders base salary, recurring text, manual text, then the rest by sort_order', () => {
    const data = buildPayslipData({
      run,
      sre: sre({
        line_items: [
          { item_type: 'bonus', description: 'Bonus', amount: 5000, sort_order: 1 },
          { item_type: 'text', description: 'Manuell text sist', amount: 0, sort_order: 300, source_recurring_line_id: null },
          { item_type: 'net_deduction_union', description: 'Fackavgift', amount: -450, sort_order: 250, source_recurring_line_id: 'rec-union' },
          { item_type: 'text', description: 'Återkommande text två', amount: 0, sort_order: 11, source_recurring_line_id: 'rec-2' },
          { item_type: 'monthly_salary', description: 'Grundlön', amount: 35000, sort_order: 0 },
          { item_type: 'text', description: 'Manuell text först', amount: 0, sort_order: 5 },
          { item_type: 'text', description: 'Återkommande text ett', amount: 0, sort_order: 10, source_recurring_line_id: 'rec-1' },
          { item_type: 'vacation', description: 'Semester', amount: 336, quantity: 2, sort_order: 20 },
        ],
      }),
      employee,
      company,
      audience: EMPLOYER,
    })

    expect(data.lineItems.map((li) => li.description)).toEqual([
      'Grundlön',
      'Återkommande text ett',
      'Återkommande text två',
      'Manuell text först',
      'Manuell text sist',
      'Bonus',
      'Semester',
      'Fackavgift',
    ])
  })

  it('maps a text row to its words, amount 0 and text: true, and leaves money rows unmarked', () => {
    const data = buildPayslipData({
      run,
      sre: sre({
        line_items: [
          { item_type: 'monthly_salary', description: 'Grundlön', amount: 35000, quantity: 1, unit_price: 35000, sort_order: 0 },
          // A text row carries nothing else; even a stray percentage is not printed.
          { item_type: 'text', description: 'Lön enligt kollektivavtal', amount: 0, quantity: null, unit_price: null, one_off_tax_percent: null, sort_order: 5 },
        ],
      }),
      employee,
      company,
      audience: EMPLOYER,
    })

    expect(data.lineItems[1]).toEqual({ description: 'Lön enligt kollektivavtal', amount: 0, text: true })
    expect(data.lineItems[0].text).toBeUndefined()
    expect(data.lineItems[0]).toMatchObject({ description: 'Grundlön', amount: 35000, quantity: 1, unitPrice: 35000 })
  })

  it('never changes the pay: gross, tax, net and employer cost are the same with and without text rows', () => {
    const lines = [{ item_type: 'monthly_salary', description: 'Grundlön', amount: 35000, sort_order: 0 }]
    const plain = buildPayslipData({ run, sre: sre({ line_items: lines }), employee, company, audience: EMPLOYER })
    const withText = buildPayslipData({
      run,
      sre: sre({
        line_items: [...lines, { item_type: 'text', description: 'Textrad', amount: 0, sort_order: 10, source_recurring_line_id: 'rec-1' }],
      }),
      employee,
      company,
      audience: EMPLOYER,
    })

    const { lineItems: _plainLines, ...plainRest } = plain
    const { lineItems: textLines, ...textRest } = withText
    expect(textRest).toEqual(plainRest)
    expect(textLines).toHaveLength(2)
  })

  it('does not reorder the stored line array it was given', () => {
    const lineItems = [
      { item_type: 'text', description: 'Text', amount: 0, sort_order: 5 },
      { item_type: 'monthly_salary', description: 'Grundlön', amount: 35000, sort_order: 0 },
    ]
    buildPayslipData({ run, sre: sre({ line_items: lineItems }), employee, company, audience: EMPLOYER })
    expect(lineItems.map((li) => li.description)).toEqual(['Text', 'Grundlön'])
  })
})

describe('buildPayslipData: semestersaldo frozen with the run', () => {
  const balance = { vacation_year_start: '2026-01-01', paid_days: 18, paid_days_off: 18, saved_days: 4, unpaid_days: 0 }
  const company = { name: 'Bolaget AB', org_number: '5560000000' }

  it('prints the balance stored on the row of an approved, paid or booked run', () => {
    for (const status of ['approved', 'paid', 'booked']) {
      const data = buildPayslipData({ run: { ...run, status }, sre: sre({ vacation_balance: balance }), employee, company, audience: EMPLOYER })
      expect(data.vacationBalance).toEqual(balance)
    }
  })

  it('prints none for a draft or a run in review: the balance is frozen at approval', () => {
    for (const status of ['draft', 'review']) {
      const data = buildPayslipData({ run: { ...run, status }, sre: sre({ vacation_balance: balance }), employee, company, audience: EMPLOYER })
      expect(data.vacationBalance).toBeNull()
    }
  })

  it('prints none for a row without a balance (approved before it was recorded, or no paid days)', () => {
    const data = buildPayslipData({ run: { ...run, status: 'booked' }, sre: sre(), employee, company, audience: EMPLOYER })
    expect(data.vacationBalance).toBeNull()
  })

  it('prints the same balance on the employee copy', () => {
    const data = buildPayslipData({
      run: { ...run, status: 'approved' },
      sre: sre({ vacation_balance: balance }),
      employee,
      company,
      audience: { kind: 'employee', settings: { salary_payslip_show_employer_cost: false } },
    })
    expect(data.vacationBalance).toEqual(balance)
  })
})
